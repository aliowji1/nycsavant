"""Nightly metrics. Reads reconstructed arrivals and builds per-trip tables,
then the Savant stat lines.

Definitions (see README for the long version):
  on-schedule   subway: terminal arrival no more than 5 min late (MTA standard);
                bus: between 1 min early and 5 min late
  time saved    typical runtime for the same route, pattern and hour, minus
                this trip's runtime (positive = faster than usual)
  TAR           trips above replacement: on-schedule trips minus what a
                replacement-level vehicle (20th percentile on-schedule rate on
                the same line) would have delivered with the same workload
"""
from __future__ import annotations

import datetime as dt

import numpy as np
import pandas as pd

from . import config

SHRINK_K = 10

_DAYTYPE: dict[str, str] = {}


def daytype(date: str) -> str:
    """Weekday / Saturday / Sunday schedule in effect on a date, from the
    regular subway calendar, so holidays count as what they run (Thanksgiving
    and Christmas run a Sunday schedule). Supplemented schedules use service
    codes like 'L0S2-2-3049' that don't say, hence the regular calendar."""
    if date not in _DAYTYPE:
        from . import gtfs_static
        d = dt.date.fromisoformat(date)
        kinds = {SERVICE_TYPE(s) for s in gtfs_static.active_services(config.STATIC / "subway", d)}
        kinds &= {"Weekday", "Saturday", "Sunday"}
        if len(kinds) == 1:
            _DAYTYPE[date] = kinds.pop()
        else:                       # calendar missing or ambiguous: go by day of week
            w = d.weekday()
            _DAYTYPE[date] = "Weekday" if w < 5 else "Saturday" if w == 5 else "Sunday"
    return _DAYTYPE[date]


SERVICE_TYPE = lambda sid: ("Weekday" if "Weekday" in sid else "Saturday" if "Saturday" in sid
                            else "Sunday" if "Sunday" in sid else sid)


def load_arrivals(kind: str, days: int | None = None) -> pd.DataFrame:
    files = sorted((config.WORK / "arrivals").glob(f"{kind}_*.parquet"))
    if days:
        files = files[-days:]
    if not files:
        return pd.DataFrame()
    return pd.concat([pd.read_parquet(f) for f in files], ignore_index=True)


# ======================================================================= trips
# Each day is condensed once into one row per trip (trip_rows), kept in
# work/trips/. Scoring against the rolling window (typical runtimes, on-time)
# happens at export time on those small tables, never on raw stop events.

def subway_static_meta(dates=None) -> pd.DataFrame:
    """Origin, terminal and scheduled times per trip, from the same schedule
    each day was matched against (supplemented copies included), reading only
    the services that ran on those days."""
    from .reconstruct import load_subway_schedule
    cols = ["trip_id", "trip_key", "station", "seq", "arr", "dep"]
    if dates:
        s = pd.concat([load_subway_schedule(dt.date.fromisoformat(d), cols) for d in dates])
    else:
        s = pd.read_parquet(config.WORK / "static" / "subway_schedule.parquet", columns=cols)
    s = s.drop_duplicates(["trip_id", "seq"]).sort_values(["trip_id", "seq"])
    g = s.groupby("trip_id", sort=False)
    return pd.DataFrame({
        "origin": g.station.first(), "terminal": g.station.last(),
        "sched_start": g.dep.first(), "sched_end": g.arr.last(), "n_sched": g.size(),
        "trip_key": g.trip_key.first(),
    }).reset_index()


END_GAP_S = 360   # an unseen first or last stop this close (scheduled) to a seen one is estimated


def _fill_missing_ends(t: pd.DataFrame, a: pd.DataFrame, key: list[str]) -> pd.DataFrame:
    """Some feeds drop a train just before its terminal (SIR trips vanish after
    Tompkinsville) or only pick it up after it leaves the first stop (D trips at
    Norwood). When the missing stop is a short scheduled hop from the nearest one
    seen, estimate it from that stop plus the typical time for that hop, measured
    on trains where both ends were seen that day (the schedule's time if there are
    none), and flag the trip in `ends_estimated`."""
    s = a.dropna(subset=["sched_arr"]).sort_values(key + ["sched_seq"])
    g = s.groupby(key)
    nth = lambda i, cols: s.loc[g.cumcount(ascending=i >= 0) == (i if i >= 0 else -i - 1), key + cols].set_index(key)
    first = nth(1, ["station", "dep", "sched_dep"])
    first.columns = ["f_st", "f_act", "f_sched"]
    head = g[["station", "dep", "sched_dep"]].first()
    head.columns = ["h_st", "h_act", "h_sched"]
    last = g[["station", "arr", "sched_arr"]].last()
    last.columns = ["l_st", "l_act", "l_sched"]
    prev = nth(-2, ["station", "arr", "sched_arr"])
    prev.columns = ["p_st", "p_act", "p_sched"]
    t = t.join(head, on=key).join(first, on=key).join(last, on=key).join(prev, on=key)
    # typical first and last hops, from trips that saw both stops of the hop
    seen_o = t.act_start.notna() & (t.h_st == t.origin)
    hop_o = (t.f_act - t.act_start)[seen_o].groupby([t.route_id, t.origin, t.f_st]).median().rename("hop_o")
    seen_e = t.act_end.notna() & (t.l_st == t.terminal)
    hop_e = (t.act_end - t.p_act)[seen_e].groupby([t.route_id, t.p_st, t.terminal]).median().rename("hop_e")
    t = t.join(hop_o, on=["route_id", "origin", "h_st"]).join(hop_e, on=["route_id", "l_st", "terminal"])
    ms = t.act_start.isna() & t.h_act.notna() & (t.h_st != t.origin) & (t.h_sched - t.sched_start).between(1, END_GAP_S)
    t.loc[ms, "act_start"] = t.h_act[ms] - t.hop_o[ms].fillna(t.h_sched[ms] - t.sched_start[ms])
    me = t.act_end.isna() & t.l_act.notna() & (t.l_st != t.terminal) & (t.sched_end - t.l_sched).between(1, END_GAP_S)
    t.loc[me, "act_end"] = t.l_act[me] + t.hop_e[me].fillna(t.sched_end[me] - t.l_sched[me])
    t.loc[me, "sched_end_obs"] = t.sched_end[me]
    t["ends_estimated"] = ms | me
    return t.drop(columns=[c for c in t.columns if c[:2] in ("h_", "f_", "l_", "p_") or c in ("hop_o", "hop_e")])


def _rematch_old_ids(a: pd.DataFrame, meta: pd.DataFrame) -> pd.DataFrame:
    """Rebuilding an old day after its supplemented schedule was cleaned up falls back
    to the regular timetable, whose trip IDs carry a different prefix. Point those
    trips at the same trip in that timetable by its key (origin time, route,
    direction, pattern), then by the shorter key without the pattern."""
    from .gtfs_static import canon_key, short_key, subway_trip_key
    missing = ~a.trip_id.isin(meta.trip_id)
    if not missing.any():
        return a
    k = meta[["trip_id", "trip_key"]].copy()
    k["canon"] = k.trip_key.map(canon_key)
    k["short"] = k.canon.map(short_key)
    full = k.drop_duplicates("canon").set_index("canon").trip_id
    short = k.drop_duplicates("short").set_index("short").trip_id
    old = pd.Series(a.loc[missing, "trip_id"].unique())
    canon = old.map(lambda x: canon_key(subway_trip_key(x)))
    new = canon.map(full).fillna(canon.map(short_key).map(short))
    remap = dict(zip(old, new))
    a = a.copy()
    a.loc[missing, "trip_id"] = a.loc[missing, "trip_id"].map(remap)
    return a.dropna(subset=["trip_id"])


def subway_trip_rows(arr: pd.DataFrame) -> pd.DataFrame:
    """One row per (day, train trip), unscored."""
    a = arr.dropna(subset=["trip_id"])
    meta = subway_static_meta(sorted(a.date.unique()))
    a = _rematch_old_ids(a, meta)
    a = a.merge(meta[["trip_id", "origin", "terminal"]], on="trip_id")
    key = ["date", "rt_trip_id"]
    g = a.groupby(key)
    t = g.agg(route_id=("route_id", "first"), direction_id=("direction_id", "first"),
              trip_id=("trip_id", "first"), n_obs=("station", "size")).reset_index()
    o = a[a.station == a.origin].drop_duplicates(key)[key + ["dep"]].rename(columns={"dep": "act_start"})
    e = a[a.station == a.terminal].drop_duplicates(key)[key + ["arr", "sched_arr"]].rename(
        columns={"arr": "act_end", "sched_arr": "sched_end_obs"})
    t = t.merge(o, on=key, how="left").merge(e, on=key, how="left").merge(meta, on="trip_id", how="left")
    t = _fill_missing_ends(t, a, key)
    t["complete"] = t.act_start.notna() & t.act_end.notna() & (t.n_obs >= 0.8 * t.n_sched)
    t["runtime"] = t.act_end - t.act_start
    t["end_delay"] = t.act_end - t.sched_end
    t["hour"] = (t.sched_start // 3600).astype(int)
    t["service"] = t.date.map(daytype)
    # a scheduled trip that stays the same across schedule versions: day type +
    # origin time + route + direction (MTA trip IDs change with each publication)
    from .gtfs_static import short_key
    t["slot"] = t.service + "|" + t.trip_key.map(short_key)
    return t


def score_subway(t: pd.DataFrame) -> pd.DataFrame:
    return _add_trip_scores(t, ["route_id", "direction_id", "origin", "terminal", "service", "hour"], "subway")


def subway_trips(arr: pd.DataFrame) -> pd.DataFrame:
    return score_subway(subway_trip_rows(arr))


def bus_trip_rows(arr: pd.DataFrame) -> pd.DataFrame:
    """One row per (day, bus, trip), unscored.

    BusTime usually switches a bus to its next trip only after it has left the
    first stop, so a trip counts as complete when it was seen from within its
    first three stops to the terminal. Time saved compares the runtime between
    the stops actually observed against the schedule for that same stretch.
    """
    a = arr[["date", "vehicle", "trip_id", "route_id", "direction_id", "seq", "sched_arr", "arr"]]
    a = a.sort_values(["date", "vehicle", "trip_id", "seq"])
    ids = sorted(set(a.trip_id.unique()))
    from .gtfs_static import read_lean
    sched = read_lean(config.WORK / "static" / "bus_schedule.parquet", ["trip_id", "seq", "arr"],
                      [("trip_id", "in", ids)], text_cols=("trip_id",))
    sched["trip_id"] = sched.trip_id.astype(str)
    sched = sched.drop_duplicates(["trip_id", "seq"]).sort_values(["trip_id", "seq"])
    sched["idx"] = sched.groupby("trip_id").cumcount().astype(np.int32)
    sg = sched.groupby("trip_id")
    meta = pd.DataFrame({"last_seq": sg.seq.max(), "n_sched": sg.size(),
                         "sched_start": sg.arr.min(), "sched_end": sg.arr.max()}).reset_index()
    a = a.merge(sched[["trip_id", "seq", "idx"]], on=["trip_id", "seq"], how="left")
    del sched
    key = ["date", "vehicle", "trip_id"]
    g = a.groupby(key, sort=False)
    t = g.agg(route_id=("route_id", "first"), direction_id=("direction_id", "first"),
              n_obs=("seq", "size"), first_idx=("idx", "min"), max_seq=("seq", "max"),
              act_start=("arr", "first"), act_end=("arr", "last"),
              sched_at_start=("sched_arr", "first"), sched_at_end=("sched_arr", "last")).reset_index()
    return finish_bus_trip_rows(t.merge(meta, on="trip_id"))


def finish_bus_trip_rows(t: pd.DataFrame) -> pd.DataFrame:
    """Derived columns for bus trip rows (shared by the nightly bus step, which
    builds the base columns directly, and bus_trip_rows for older days)."""
    t["complete"] = (t.first_idx <= 2) & (t.max_seq == t.last_seq) & (t.n_obs >= 0.8 * t.n_sched)
    t["runtime"] = t.act_end - t.act_start
    t["excess"] = t.runtime - (t.sched_at_end - t.sched_at_start)   # vs schedule, same stretch
    t["end_delay"] = t.act_end - t.sched_end
    t["hour"] = (t.sched_start // 3600).astype(int)
    t["service"] = t.date.map(daytype)
    t["origin"], t["terminal"] = t.first_idx, t.last_seq
    return t


def score_bus(t: pd.DataFrame) -> pd.DataFrame:
    return _add_trip_scores(t, ["route_id", "direction_id", "service", "hour"], "bus", value="excess")


def bus_trips(arr: pd.DataFrame) -> pd.DataFrame:
    return score_bus(bus_trip_rows(arr))


def _median_without_self(v: pd.Series) -> np.ndarray:
    """For each value, the median of the rest of its group (leave-one-out)."""
    x = v.to_numpy(dtype=float)
    n = len(x)
    if n < 2:
        return np.full(n, np.nan)
    order = np.argsort(x, kind="stable")
    srt = x[order]
    pos = np.empty(n, dtype=int)
    pos[order] = np.arange(n)
    m = n - 1                                   # size of the rest

    def kth(k):                                 # k-th smallest of the rest, per element
        return np.where(k < pos, srt[np.minimum(k, n - 1)], srt[np.minimum(k + 1, n - 1)])
    if m % 2:
        return kth(np.full(n, m // 2))
    return (kth(np.full(n, m // 2 - 1)) + kth(np.full(n, m // 2))) / 2


def _add_trip_scores(t: pd.DataFrame, bucket: list[str], mode: str, value: str = "runtime") -> pd.DataFrame:
    """time_saved = typical value for the bucket minus this trip's value
    (value is runtime for the subway, runtime-vs-schedule excess for buses)."""
    t = t.reset_index(drop=True)
    c = t[t.complete]
    # "typical" for a trip is the median of the OTHER trips in its bucket: counting the
    # trip itself makes the middle trip of every small bucket score exactly 0, which
    # pulled about a third of buses to 0:00. Needs 3+ other trips to mean anything.
    g = c.groupby(bucket)[value]
    typical = g.median().where(g.size() >= 4).rename("typical_" + value)
    t = t.join(typical, on=bucket)
    loo = g.transform(_median_without_self).where(g.transform("size") >= 4)
    t.loc[loo.index, "typical_" + value] = loo
    t["time_saved"] = t["typical_" + value] - t[value]
    early, late = config.ON_SCHED[mode]
    t["on_sched"] = t.complete & t.end_delay.between(-early, late)
    return t


# ======================================================================= savant
def stat_lines(t: pd.DataFrame, entity: str, line_col: str = "route_id", min_trips: int | None = None) -> pd.DataFrame:
    """Per-entity stat line, ranked within its line (the route it ran most)."""
    min_trips = min_trips or config.MIN_TRIPS_FOR_RANK
    c = t[t.complete]
    g = c.groupby(entity)
    s = pd.DataFrame({
        "trips": g.size(),
        "on_sched": g.on_sched.sum(),
        "time_saved": g.time_saved.median(),
        "median_delay": g.end_delay.median(),
        "line": g[line_col].agg(lambda x: x.value_counts().index[0]),
        "lines": g[line_col].agg(lambda x: " ".join(x.value_counts().index[:4])),
        "days": g.date.nunique(),
    })
    s["on_sched_rate"] = s.on_sched / s.trips
    # Replacement level uses rates shrunk toward the line average, so a vehicle
    # with few trips can't set the bar by luck (empirical Bayes, prior = K trips).
    line_rate = c.groupby(line_col).on_sched.mean()
    lr = s.line.map(line_rate)
    s["shrunk_rate"] = (s.on_sched + SHRINK_K * lr) / (s.trips + SHRINK_K)
    qual = s[s.trips >= min_trips]
    rep = qual.groupby("line").shrunk_rate.quantile(config.REPLACEMENT_PCTL).rename("replacement_rate")
    s = s.join(rep, on="line")
    s["replacement_rate"] = s.replacement_rate.fillna(qual.shrunk_rate.quantile(config.REPLACEMENT_PCTL))
    s["tar"] = s.on_sched - s.trips * s.replacement_rate
    s["qualified"] = s.trips >= min_trips
    q = s[s.qualified].sort_values(["tar", "time_saved"], ascending=False)
    s["rank_line"] = q.groupby("line").cumcount() + 1          # TAR, ties broken by time saved
    s["line_size"] = s.line.map(q.groupby("line").size())
    s["rank_all"] = pd.Series(range(1, len(q) + 1), index=q.index)
    s["pctl_time_saved"] = q.groupby("line").time_saved.rank(pct=True)
    return s.reset_index()


def line_table(t: pd.DataFrame) -> pd.DataFrame:
    c = t[t.complete]
    g = c.groupby("route_id")
    out = pd.DataFrame({"trips": g.size(), "on_sched_rate": g.on_sched.mean(),
                        "median_delay": g.end_delay.median(), "p90_delay": g.end_delay.quantile(0.9),
                        "time_saved": g.time_saved.median(), "median_runtime": g.runtime.median(),
                        "days": g.date.nunique()})
    t2 = t.assign(daytype=t.service)
    daily = t2.groupby(["route_id", "daytype", "date"]).size().groupby(["route_id", "daytype"]).mean().unstack()
    out = out.join(daily.add_prefix("avg_trips_"))
    out["scheduled"] = t.groupby("route_id").size()
    out["completion"] = g.size() / out.scheduled
    return out.reset_index()


# ======================================================================= segments
def segment_rows(arr: pd.DataFrame) -> pd.DataFrame:
    """Neighbouring stops within a train trip: actual vs scheduled time."""
    a = arr.dropna(subset=["sched_arr"]).sort_values(["date", "rt_trip_id", "arr"])
    same = (a.rt_trip_id.values[1:] == a.rt_trip_id.values[:-1]) & (a.date.values[1:] == a.date.values[:-1])
    prev, nxt = a.iloc[:-1][same], a.iloc[1:][same]
    seg = pd.DataFrame({
        "date": nxt.date.values, "route_id": nxt.route_id.values, "direction_id": nxt.direction_id.values,
        "from": prev.station.values, "to": nxt.station.values, "t": prev.arr.values,
        "actual": nxt.arr.values - prev.arr.values,
        "sched": nxt.sched_arr.values - prev.sched_arr.values,
    })
    # only neighbouring scheduled stops: when a stop in between was dropped in
    # cleaning, the pair would draw as a long chord and mix two segments' times
    adjacent = (nxt.sched_seq.values - prev.sched_seq.values) == 1
    seg = seg[adjacent & (seg.actual > 0) & (seg.sched > 0) & (seg.actual < 3 * 3600)]
    seg["hour"] = (seg.t // 3600).astype(int) % 24
    seg["bin"] = (seg.t // 600).clip(0, 143).astype(int)
    return seg


SEG_KEY = ["route_id", "direction_id", "from", "to"]


def segment_aggregates(arr: pd.DataFrame) -> tuple[pd.DataFrame, pd.DataFrame]:
    """One day's segments condensed to (hourly, ten_minute) totals.
    hourly: n, sum/median of actual, sum of scheduled, seconds lost vs schedule.
    ten_minute: n and sum of actual, for the week-long delay strips."""
    seg = segment_rows(arr)
    seg["lost"] = (seg.actual - seg.sched).clip(lower=0)
    hourly = seg.groupby(["date"] + SEG_KEY + ["hour"]).agg(
        n=("actual", "size"), sum_actual=("actual", "sum"), med_actual=("actual", "median"),
        sum_sched=("sched", "sum"), lost=("lost", "sum")).reset_index()
    bins = seg.groupby(["date"] + SEG_KEY + ["bin"]).agg(
        n=("actual", "size"), sum_actual=("actual", "sum")).reset_index()
    return hourly, bins


def segment_normals(hourly: pd.DataFrame) -> pd.Series:
    """Normal running time per segment and hour: median over days of that day's
    average. Averages, not medians, because the delay index compares an average
    (sum_actual / n) against it; comparing an average to a median reads slow
    whenever running times have a long tail, which they always do."""
    daily = (hourly.sum_actual / hourly.n).rename("avg")
    return (pd.concat([hourly[["route_id", "from", "to", "hour"]], daily], axis=1)
            .groupby(["route_id", "from", "to", "hour"]).avg.median().rename("normal"))
