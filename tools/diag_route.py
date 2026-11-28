"""Why isn't a route matching its schedule? Prints realtime vs scheduled trip ids.

    python tools/diag_route.py 2026-11-27 SI
"""
import datetime as dt
import sys

import pandas as pd

sys.path.insert(0, ".")
from savant import config, gtfs_static, reconstruct  # noqa: E402

date = dt.date.fromisoformat(sys.argv[1])
route = sys.argv[2] if len(sys.argv) > 2 else "SI"

arr = pd.read_parquet(config.WORK / "arrivals" / f"subway_{date}.parquet")
r = arr[arr.route_id == route]
print(f"arrivals rows for {route}: {len(r)}, trips: {r.rt_trip_id.nunique()}, "
      f"matched trips: {r.dropna(subset=['trip_id']).rt_trip_id.nunique() if 'trip_id' in r else 'n/a'}")
print("route_ids in arrivals:", sorted(arr.route_id.astype(str).unique()))
print("sample realtime trip ids:", list(r.rt_trip_id.drop_duplicates().head(8)))

feed_dir, path = gtfs_static.subway_schedule_for(date)
services = sorted(gtfs_static.active_services(feed_dir, date))
print("schedule used:", feed_dir)
s = reconstruct.load_subway_schedule(date)
sr = s[s.route_id == route]
print(f"scheduled {route} trips that day: {sr.trip_id.nunique()}")
print("active services with", route, ":", sorted(sr.service_id.unique())[:10])
print("sample scheduled trip_key:", list(sr.trip_key.drop_duplicates().head(5)))
print("sample scheduled short_key:", list(sr.short_key.drop_duplicates().head(5)))
print("sample scheduled trip_id:", list(sr.trip_id.drop_duplicates().head(3)))

# is the route scheduled under any service that day at all, under any name?
allsched = gtfs_static.read_lean(path, ["trip_id", "route_id", "service_id"], None,
                                 text_cols=("trip_id", "route_id", "service_id"))
allsched = allsched.astype(str).drop_duplicates("trip_id")
any_r = allsched[allsched.route_id == route]
print(f"{route} trips in the schedule file (any day): {len(any_r)}; services:",
      any_r.service_id.value_counts().head(8).to_dict())
print("services active that day:", services[:20])
