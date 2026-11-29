/* Your commute: trip time and wait time between two stations, across the day. */
S.pages = S.pages || {};

S.pages.commute = async (root, params) => {
  const [meta, net] = await Promise.all([S.load("meta.json"), S.load("network.json")]);
  const mode = params.get("mode") === "x" ? "x" : "one";
  root.innerHTML = `
    <div class="kicker">Your commute</div>
    <h1>How long will it actually take?</h1>
    <div class="controls"><div class="seg" id="c-mode">
      <button data-m="one" class="${mode === "one" ? "on" : ""}">One line</button>
      <button data-m="x" class="${mode === "x" ? "on" : ""}">With a transfer</button></div></div>
    <div id="c-body"></div>`;
  root.querySelectorAll("#c-mode button").forEach((b) => (b.onclick = () => {
    location.hash = b.dataset.m === "x" ? "#/commute?mode=x" : "#/commute";
  }));
  const body = root.querySelector("#c-body");
  return mode === "x" ? transferMode(body, params, meta, net) : singleMode(body, params, meta, net);
};

async function singleMode(root, params, meta, net) {
  const name = new Map(net.stations.map((s) => [s[0], s[1]]));
  const routes = S.sortRoutes(Object.keys(net.lines));
  let route = params.get("route") || "Q";
  if (!routes.includes(route)) route = routes[0];
  // days that ran a weekday schedule: holidays like Thanksgiving run a Sunday schedule and don't count
  const weekdays = meta.dates.filter((d) => meta.daytypes ? meta.daytypes[d] === "Weekday"
    : (new Date(d + "T12:00").getDay() % 6 !== 0));
  root.innerHTML = `
    <p class="lede">Pick a line and two stations. Each dot in the top chart is one train's trip between them, and each dot below is how long
    the gap was since the previous train. The shaded band covers the middle 80% of trips and the dark line is the median.</p>
    <div class="controls"><div class="routes-picker" id="c-rp"></div></div>
    <div class="controls">
      <label>From<select id="c-from"></select></label>
      <label>To<select id="c-to"></select></label>
      <label>Days<select id="c-days">
        <option value="wk5">Last 5 weekdays</option><option value="wk">All weekdays (${weekdays.length})</option>
        ${meta.dates.map((d) => `<option value="${d}">${S.fmt.date(d)}</option>`).join("")}
      </select></label>
    </div>
    <div class="tiles" id="c-tiles"></div>
    <div class="card"><h3 style="margin-top:0">Time on the train</h3><div class="chart" id="c-dur"></div>
      <div class="legend"><span><i style="background:var(--series-1);opacity:.35"></i>Middle 80%</span><span><i style="background:var(--series-1)"></i>Median</span><span>Each dot is one trip</span></div></div>
    <div class="card" style="margin-top:14px"><h3 style="margin-top:0">Time waiting on the platform (gap between trains)</h3><div class="chart" id="c-wait"></div>
      <div class="legend"><span><i style="background:var(--series-2);opacity:.35"></i>Middle 80%</span><span><i style="background:var(--series-2)"></i>Median</span><span>Your average wait is about half the gap</span></div></div>`;
  const rp = root.querySelector("#c-rp");
  rp.innerHTML = routes.map((r) => `<button data-r="${r}" class="${r === route ? "on" : ""}">${S.bullet(r)}</button>`).join("");
  const fromSel = root.querySelector("#c-from"), toSel = root.querySelector("#c-to"), daysSel = root.querySelector("#c-days");
  function fillStations(keep) {
    const st = net.lines[route].dirs["1"].stations;
    const opts = st.map((s, i) => `<option value="${i}">${name.get(s) || s}</option>`).join("");
    fromSel.innerHTML = opts; toSel.innerHTML = opts;
    fromSel.value = keep && params.get("from") != null ? params.get("from") : Math.floor(st.length * 0.25);
    toSel.value = keep && params.get("to") != null ? params.get("to") : Math.floor(st.length * 0.7);
  }
  fillStations(true);
  rp.querySelectorAll("button").forEach((b) => (b.onclick = () => {
    route = b.dataset.r; rp.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b)); fillStations(false); draw();
  }));
  [fromSel, toSel, daysSel].forEach((s) => (s.onchange = draw));

  async function draw() {
    const a = +fromSel.value, b = +toSel.value;
    history.replaceState(null, "", `#/commute?route=${route}&from=${a}&to=${b}`);
    const v = daysSel.value;
    const days = v === "wk5" ? weekdays.slice(-5) : v === "wk" ? weekdays : [v];
    root.querySelector("#c-dur").innerHTML = root.querySelector("#c-wait").innerHTML = `<div class="loading">Loading ${days.length} day${days.length > 1 ? "s" : ""}…</div>`;
    const files = await Promise.all(days.map((d) => S.load(`marey/${d}.json`)));
    const dir = b > a ? 1 : 0;
    const trips = [], waits = [];
    files.forEach((f) => {
      const deps = [];
      for (const t of f[route] || []) {
        if (t[0] !== dir) continue;
        const ia = t[1].indexOf(a), ib = t[1].indexOf(b);
        if (ia < 0 || ib < 0 || ib <= ia) continue;
        const ta = t[2][ia];
        deps.push(ta);
        trips.push({ t: ta, v: (t[2][ib] - ta) / 60, id: t[3] });
      }
      deps.sort((x, y) => x - y);
      for (let i = 1; i < deps.length; i++) waits.push({ t: deps[i], v: (deps[i] - deps[i - 1]) / 60 });
    });
    const q = (arr, p) => d3.quantile(arr.map((d) => d.v).sort(d3.ascending), p);
    const peak = (arr) => arr.filter((d) => d.t >= 7 * 3600 && d.t < 10 * 3600);
    root.querySelector("#c-tiles").innerHTML = trips.length ? `
      <div class="tile"><div class="k">Median ride</div><div class="v">${q(trips, 0.5).toFixed(1)} min</div><div class="s">${trips.length} trips</div></div>
      <div class="tile"><div class="k">Slow day (90th pct)</div><div class="v">${q(trips, 0.9).toFixed(1)} min</div><div class="s">plan for this if it matters</div></div>
      <div class="tile"><div class="k">Rush-hour gap</div><div class="v">${peak(waits).length ? q(peak(waits), 0.5).toFixed(1) : "–"} min</div><div class="s">median, 7 to 10a</div></div>
      <div class="tile"><div class="k">Worst gap</div><div class="v">${d3.max(waits, (d) => d.v)?.toFixed(0) ?? "–"} min</div><div class="s">longest wait seen</div></div>` : "";
    if (a === b || !trips.length) {
      root.querySelector("#c-dur").innerHTML = `<div class="empty">No trains ran between these stations${a === b ? " (pick two different stations)" : ""}.</div>`;
      root.querySelector("#c-wait").innerHTML = "";
      return;
    }
    bandChart(root.querySelector("#c-dur"), trips, "var(--series-1)", "min ride");
    bandChart(root.querySelector("#c-wait"), waits, "var(--series-2)", "min gap");
  }
  draw();
}

function bandChart(el, pts, color, unit) {
  el.innerHTML = "";
  const W = Math.max(600, el.clientWidth), H = 240, m = { t: 10, r: 16, b: 28, l: 44 };
  const x = d3.scaleLinear([4 * 3600, 26 * 3600], [m.l, W - m.r]);
  const y = d3.scaleLinear([0, d3.quantile(pts.map((d) => d.v).sort(d3.ascending), 0.995) * 1.1], [H - m.b, m.t]).nice();
  const svg = d3.select(el).append("svg").attr("width", W).attr("height", H);
  svg.append("g").attr("class", "gridline").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickSize(-(W - m.l - m.r)).tickFormat(""));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickFormat((d) => `${d}m`));
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`)
    .call(d3.axisBottom(x).tickValues(d3.range(4, 27, 2).map((h) => h * 3600)).tickFormat(S.fmt.clock));
  // rolling 30-min window quantiles every 10 min
  const sorted = pts.slice().sort((a, b) => a.t - b.t);
  const band = [];
  for (let t = 4 * 3600; t <= 26 * 3600; t += 600) {
    const w = sorted.filter((d) => Math.abs(d.t - t) <= 1800).map((d) => d.v).sort(d3.ascending);
    if (w.length >= 4) band.push({ t, lo: d3.quantile(w, 0.1), mid: d3.quantile(w, 0.5), hi: d3.quantile(w, 0.9) });
  }
  svg.append("path").datum(band).attr("fill", color).attr("fill-opacity", 0.18)
    .attr("d", d3.area().x((d) => x(d.t)).y0((d) => y(d.lo)).y1((d) => y(d.hi)).curve(d3.curveMonotoneX));
  svg.append("g").selectAll("circle").data(pts.filter((d) => d.t >= 4 * 3600 && d.t <= 26 * 3600)).join("circle")
    .attr("cx", (d) => x(d.t)).attr("cy", (d) => y(Math.min(d.v, y.domain()[1]))).attr("r", 1.8).attr("fill", color).attr("fill-opacity", 0.45);
  svg.append("path").datum(band).attr("fill", "none").attr("stroke", color).attr("stroke-width", 2)
    .attr("d", d3.line().x((d) => x(d.t)).y((d) => y(d.mid)).curve(d3.curveMonotoneX));
  const cross = svg.append("line").attr("y1", m.t).attr("y2", H - m.b).attr("stroke", "var(--ink-3)").style("display", "none");
  svg.append("rect").attr("x", m.l).attr("y", m.t).attr("width", W - m.l - m.r).attr("height", H - m.t - m.b).attr("fill", "transparent")
    .on("mousemove", (ev) => {
      const [px] = d3.pointer(ev);
      const t = x.invert(px);
      const b = band.reduce((p, c) => (Math.abs(c.t - t) < Math.abs(p.t - t) ? c : p), band[0]);
      if (!b) return;
      cross.style("display", null).attr("x1", x(b.t)).attr("x2", x(b.t));
      S.tip(`<b>Around ${S.fmt.clock(b.t)}</b><br>Median ${b.mid.toFixed(1)} ${unit}<br>Middle 80%: ${b.lo.toFixed(1)} to ${b.hi.toFixed(1)}`, ev);
    }).on("mouseleave", () => { cross.style("display", "none"); S.untip(); });
}

/* ---------- with a transfer ----------
   Replays every real train on the first line, then puts you on the first train of
   the second line(s) that reached the transfer station after you arrived plus the
   time to change platforms. Shown next to staying on the first line, if it goes there. */

const XFER_RADIUS_M = 350;     // stations this close count as one transfer point

function transferIndex(net) {
  if (S._xfer) return S._xfer;
  const geo = S.trainGeo(net);
  const st = new Map(net.stations.map((s) => [s[0], s]));
  const dist = (a, b) => {
    const p = st.get(a), q = st.get(b);
    if (!p || !q) return Infinity;
    const k = Math.cos((p[2] * Math.PI) / 180) * 111320;
    return Math.hypot((p[3] - q[3]) * k, (p[2] - q[2]) * 110540);
  };
  // for every station id: the lines you can change to there, and which of their stations
  const at = new Map();
  for (const [r, g] of Object.entries(geo)) {
    g.ids.forEach((id) => {
      for (const [r2, g2] of Object.entries(geo)) {
        if (r2 === r) continue;
        let best = null, bd = XFER_RADIUS_M;
        for (const id2 of g2.ids) { const d = id2 === id ? 0 : dist(id, id2); if (d <= bd) { bd = d; best = id2; } }
        if (best) {
          if (!at.has(id)) at.set(id, new Map());
          at.get(id).set(r2, { id: best, m: bd });
        }
      }
    });
  }
  S._xfer = { at, geo, dist };
  return S._xfer;
}

async function transferMode(root, params, meta, net) {
  const name = new Map(net.stations.map((s) => [s[0], s[1]]));
  const { at, geo } = transferIndex(net);
  const routes = S.sortRoutes(Object.keys(net.lines));
  const weekdays = meta.dates.filter((d) => meta.daytypes ? meta.daytypes[d] === "Weekday" : (new Date(d + "T12:00").getDay() % 6 !== 0));
  let r1 = params.get("route") || "1";
  if (!routes.includes(r1)) r1 = routes[0];

  root.innerHTML = `
    <p class="lede">Ride one line, change trains, ride another. This replays every real train on the first line and puts you
    on the first train of the second line that pulled in after you got there, allowing time to change platforms. If the
    first line also goes where you're going, staying on it is shown alongside, so you can see when the transfer pays off.</p>
    <div class="controls"><div class="routes-picker" id="x-rp"></div></div>
    <div class="controls">
      <label>From<select id="x-from"></select></label>
      <label>Change at<select id="x-at"></select></label>
    </div>
    <div class="controls"><span class="muted" style="align-self:center">Then take</span><div class="routes-picker" id="x-r2"></div></div>
    <div class="controls">
      <label>To<select id="x-to"></select></label>
      <label>Time to change<select id="x-min">
        ${[0.5, 1, 2, 3, 5].map((v) => `<option value="${v}">${v} min</option>`).join("")}</select></label>
      <label>Days<select id="x-days">
        <option value="wk5">Last 5 weekdays</option><option value="wk">All weekdays (${weekdays.length})</option>
        ${meta.dates.map((d) => `<option value="${d}">${S.fmt.date(d)}</option>`).join("")}</select></label>
    </div>
    <div class="tiles" id="x-tiles"></div>
    <div class="card"><h3 style="margin-top:0">Time on trains, by when you board</h3><div class="chart" id="x-dur"></div>
      <div class="legend" id="x-leg"></div></div>
    <div class="card" style="margin-top:14px"><h3 style="margin-top:0">Waiting for the connection</h3><div class="chart" id="x-wait"></div>
      <div class="legend"><span><i style="background:var(--series-2);opacity:.35"></i>Middle 80%</span><span><i style="background:var(--series-2)"></i>Median</span>
      <span>From stepping off the first train to the second one arriving, after the time to change</span></div></div>
    <p class="note">Train times only: add your walk to the platform and the wait for the first train. Uses the trains that actually
    ran, so late-night and weekend changes (a line running local, skipping stations, or not running) are already in the numbers.</p>`;

  const rp = root.querySelector("#x-rp"), r2p = root.querySelector("#x-r2");
  const fromSel = root.querySelector("#x-from"), atSel = root.querySelector("#x-at"), toSel = root.querySelector("#x-to");
  const minSel = root.querySelector("#x-min"), daysSel = root.querySelector("#x-days");
  rp.innerHTML = routes.map((r) => `<button data-r="${r}" class="${r === r1 ? "on" : ""}">${S.bullet(r)}</button>`).join("");
  let r2s = new Set((params.get("lines") || "").split(",").filter(Boolean));

  const ids1 = () => geo[r1].ids;
  // lines you can change to at a station, other than the one you're on
  const linesAt = (id) => new Map([...(at.get(id) || new Map())].filter(([r]) => r !== r1));
  function fillFrom(keep) {
    fromSel.innerHTML = ids1().map((id) => `<option value="${id}">${name.get(id) || id}</option>`).join("");
    const want = keep && params.get("from");
    fromSel.value = want && ids1().includes(want) ? want : ids1()[Math.floor(ids1().length * 0.2)];
  }
  function fillAt(keep) {
    const opts = ids1().filter((id) => id !== fromSel.value && linesAt(id).size);
    atSel.innerHTML = opts.map((id) => `<option value="${id}">${name.get(id) || id} (${S.sortRoutes([...linesAt(id).keys()]).map(S.label).filter((v, i, a) => a.indexOf(v) === i).join(", ")})</option>`).join("");
    const want = keep && params.get("at");
    if (want && opts.includes(want)) atSel.value = want;
    else {   // nearest transfer point past the origin
      const i0 = ids1().indexOf(fromSel.value);
      atSel.value = opts.slice().sort((a, b) => Math.abs(ids1().indexOf(a) - i0) - Math.abs(ids1().indexOf(b) - i0))[0] || "";
    }
  }
  function fillR2(keep) {
    const here = linesAt(atSel.value);
    const opts = S.sortRoutes([...here.keys()]);
    if (!keep || ![...r2s].some((r) => here.has(r))) r2s = new Set(opts.length <= 3 ? opts : opts.slice(0, 2));
    r2s = new Set([...r2s].filter((r) => here.has(r)));
    r2p.innerHTML = opts.map((r) => `<button data-r="${r}" class="${r2s.has(r) ? "on" : ""}" title="${here.get(r).m > 0 ? Math.round(here.get(r).m) + " m walk" : "same station"}">${S.bullet(r)}</button>`).join("");
    r2p.querySelectorAll("button").forEach((b) => (b.onclick = () => {
      r2s.has(b.dataset.r) ? r2s.delete(b.dataset.r) : r2s.add(b.dataset.r);
      if (!r2s.size) r2s.add(b.dataset.r);
      b.classList.toggle("on", r2s.has(b.dataset.r));
      fillTo(true); draw();
    }));
    // a walk between stations takes longer than crossing a platform
    const far = d3.max([...r2s], (r) => here.get(r).m) || 0;
    if (!(keep && params.get("min"))) minSel.value = far > 150 ? "3" : far > 0 ? "2" : "1";
  }
  function fillTo(keep) {
    const here = linesAt(atSel.value);
    const seen = new Set(), opts = [];
    for (const r of S.sortRoutes([...r2s])) for (const id of geo[r].ids) {
      if (id === here.get(r).id || seen.has(id)) continue;
      seen.add(id); opts.push(id);
    }
    const cur = toSel.value;
    toSel.innerHTML = opts.map((id) => `<option value="${id}">${name.get(id) || id}</option>`).join("");
    const want = (keep && (cur || params.get("to"))) || "";
    if (opts.includes(want)) { toSel.value = want; return; }
    // default: a few stops on from the transfer, carrying on the way you were going
    const r = S.sortRoutes([...r2s])[0], ids = geo[r].ids, ix = ids.indexOf(here.get(r).id);
    const i1 = ids1(), goingUp = i1.indexOf(atSel.value) > i1.indexOf(fromSel.value);
    const pick = ids[Math.max(0, Math.min(ids.length - 1, ix + (goingUp ? 6 : -6)))];
    toSel.value = opts.includes(pick) ? pick : opts[0] || "";
  }
  const init = () => { fillFrom(true); fillAt(true); fillR2(true); fillTo(true); if (params.get("min")) minSel.value = params.get("min"); };
  init();
  rp.querySelectorAll("button").forEach((b) => (b.onclick = () => {
    r1 = b.dataset.r; rp.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    fillFrom(false); fillAt(false); fillR2(false); fillTo(false); draw();
  }));
  fromSel.onchange = () => { fillAt(false); fillR2(false); fillTo(false); draw(); };
  atSel.onchange = () => { fillR2(false); fillTo(false); draw(); };
  [toSel, minSel, daysSel].forEach((s) => (s.onchange = draw));

  async function draw() {
    const from = fromSel.value, xat = atSel.value, to = toSel.value, xmin = +minSel.value;
    history.replaceState(null, "", `#/commute?mode=x&route=${r1}&from=${from}&at=${xat}&lines=${[...r2s].join(",")}&to=${to}&min=${xmin}`);
    const v = daysSel.value;
    const days = v === "wk5" ? weekdays.slice(-5) : v === "wk" ? weekdays : [v];
    const durEl = root.querySelector("#x-dur"), waitEl = root.querySelector("#x-wait");
    durEl.innerHTML = waitEl.innerHTML = `<div class="loading">Loading ${days.length} day${days.length > 1 ? "s" : ""}…</div>`;
    const files = await Promise.all(days.map((d) => S.load(`marey/${d}.json`)));
    const here = linesAt(xat);
    const g1 = geo[r1], iFrom = g1.ids.indexOf(from), iAt = g1.ids.indexOf(xat), iTo1 = g1.ids.indexOf(to);
    const via = [], direct = [], waits = [];
    let missed = 0;
    files.forEach((f) => {
      // every second-line train: when it reached the transfer station and the destination
      const legs = [];
      for (const r of r2s) {
        const g2 = geo[r], a2 = g2.ids.indexOf(here.get(r).id), b2 = g2.ids.indexOf(to);
        if (a2 < 0 || b2 < 0) continue;
        for (const t of f[r] || []) {
          const ia = t[1].indexOf(a2), ib = t[1].indexOf(b2);
          if (ia < 0 || ib < 0 || ib <= ia) continue;
          legs.push([t[2][ia], t[2][ib], r]);
        }
      }
      legs.sort((p, q) => p[0] - q[0]);
      const boards = legs.map((l) => l[0]);
      for (const t of f[r1] || []) {
        const ia = t[1].indexOf(iFrom), ix = t[1].indexOf(iAt);
        if (ia < 0) continue;
        const dep = t[2][ia];
        if (ix > ia) {
          const ready = t[2][ix] + xmin * 60;
          // first connection that gets there soonest (an express a minute later can beat a local now)
          let best = null;
          for (let k = d3.bisectLeft(boards, ready); k < legs.length && legs[k][0] < ready + 1800; k++) {
            if (!best || legs[k][1] < best[1]) best = legs[k];
          }
          if (best) {
            via.push({ t: dep, v: (best[1] - dep) / 60, r: best[2] });
            waits.push({ t: dep, v: (best[0] - t[2][ix]) / 60 });
          } else missed++;
        }
        const ib = iTo1 >= 0 ? t[1].indexOf(iTo1) : -1;
        if (ib > ia) direct.push({ t: dep, v: (t[2][ib] - dep) / 60 });
      }
    });
    const med = (a) => d3.median(a, (d) => d.v);
    const peak = (a) => a.filter((d) => d.t >= 7 * 3600 && d.t < 10 * 3600);
    let faster = null;
    if (direct.length && via.length) {
      const dm = new Map(direct.map((d) => [d.t, d.v]));
      const both = via.filter((d) => dm.has(d.t));
      if (both.length) faster = both.filter((d) => d.v < dm.get(d.t)).length / both.length;
    }
    const n2 = S.sortRoutes([...r2s]).map(S.label).filter((x, i, a) => a.indexOf(x) === i).join("/");
    root.querySelector("#x-tiles").innerHTML = via.length ? `
      <div class="tile"><div class="k">With the transfer</div><div class="v">${med(via).toFixed(1)} min</div><div class="s">median, ${S.fmt.num(via.length)} trips</div></div>
      ${direct.length ? `<div class="tile"><div class="k">Staying on the ${S.label(r1)}</div><div class="v">${med(direct).toFixed(1)} min</div><div class="s">median, same trains</div></div>` : ""}
      ${faster != null ? `<div class="tile"><div class="k">Transfer wins</div><div class="v">${Math.round(faster * 100)}%</div><div class="s">of trips${peak(via).length ? `, ${Math.round(100 * peakWin(via, direct))}% at 7 to 10a` : ""}</div></div>` : ""}
      <div class="tile"><div class="k">Connection wait</div><div class="v">${med(waits).toFixed(1)} min</div><div class="s">median${peak(waits).length ? `, ${med(peak(waits)).toFixed(1)} at 7 to 10a` : ""}</div></div>` : "";
    if (!via.length) {
      durEl.innerHTML = `<div class="empty">No connections found${!g1.ids.length || iAt < iFrom ? "" : ""}. Check that the first line reaches
        the transfer station going this way and that the ${n2} goes on to ${name.get(to) || "there"}.</div>`;
      waitEl.innerHTML = "";
      root.querySelector("#x-leg").innerHTML = "";
      return;
    }
    const series = [{ pts: via, color: "var(--series-1)", label: `${S.label(r1)} then ${n2}` }];
    if (direct.length) series.push({ pts: direct, color: "var(--series-2)", label: `${S.label(r1)} all the way` });
    multiChart(durEl, series, "min");
    root.querySelector("#x-leg").innerHTML = series.map((s) => `<span><i style="background:${s.color}"></i>${s.label}</span>`).join("")
      + `<span>Each dot is one trip, the line is the median${missed ? `. ${missed} trip${missed > 1 ? "s" : ""} had no connection within 30 min` : ""}</span>`;
    bandChart(waitEl, waits, "var(--series-2)", "min wait");
  }
  draw();
}

function peakWin(via, direct) {
  const dm = new Map(direct.map((d) => [d.t, d.v]));
  const p = via.filter((d) => d.t >= 7 * 3600 && d.t < 10 * 3600 && dm.has(d.t));
  return p.length ? p.filter((d) => d.v < dm.get(d.t)).length / p.length : 0;
}

// several series of dots on one time-of-day axis, each with a rolling median
function multiChart(el, series, unit) {
  el.innerHTML = "";
  const W = Math.max(600, el.clientWidth), H = 260, m = { t: 10, r: 16, b: 28, l: 44 };
  const all = series.flatMap((s) => s.pts.map((d) => d.v)).sort(d3.ascending);
  const x = d3.scaleLinear([4 * 3600, 26 * 3600], [m.l, W - m.r]);
  const y = d3.scaleLinear([0, d3.quantile(all, 0.995) * 1.1], [H - m.b, m.t]).nice();
  const svg = d3.select(el).append("svg").attr("width", W).attr("height", H);
  svg.append("g").attr("class", "gridline").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickSize(-(W - m.l - m.r)).tickFormat(""));
  svg.append("g").attr("class", "axis").attr("transform", `translate(${m.l},0)`).call(d3.axisLeft(y).ticks(5).tickFormat((d) => `${d}m`));
  svg.append("g").attr("class", "axis").attr("transform", `translate(0,${H - m.b})`)
    .call(d3.axisBottom(x).tickValues(d3.range(4, 27, 2).map((h) => h * 3600)).tickFormat(S.fmt.clock));
  const bands = series.map((s) => {
    const sorted = s.pts.slice().sort((a, b) => a.t - b.t), band = [];
    for (let t = 4 * 3600; t <= 26 * 3600; t += 600) {
      const w = sorted.filter((d) => Math.abs(d.t - t) <= 1800).map((d) => d.v).sort(d3.ascending);
      if (w.length >= 4) band.push({ t, mid: d3.quantile(w, 0.5) });
    }
    return band;
  });
  series.forEach((s) => svg.append("g").selectAll("circle").data(s.pts.filter((d) => d.t >= 4 * 3600 && d.t <= 26 * 3600)).join("circle")
    .attr("cx", (d) => x(d.t)).attr("cy", (d) => y(Math.min(d.v, y.domain()[1]))).attr("r", 1.8).attr("fill", s.color).attr("fill-opacity", 0.4));
  series.forEach((s, i) => svg.append("path").datum(bands[i]).attr("fill", "none").attr("stroke", s.color).attr("stroke-width", 2.2)
    .attr("d", d3.line().x((d) => x(d.t)).y((d) => y(d.mid)).curve(d3.curveMonotoneX)));
  const cross = svg.append("line").attr("y1", m.t).attr("y2", H - m.b).attr("stroke", "var(--ink-3)").style("display", "none");
  svg.append("rect").attr("x", m.l).attr("y", m.t).attr("width", W - m.l - m.r).attr("height", H - m.t - m.b).attr("fill", "transparent")
    .on("mousemove", (ev) => {
      const t = x.invert(d3.pointer(ev)[0]);
      const rows = series.map((s, i) => {
        const b = bands[i].reduce((p, c) => (!p || Math.abs(c.t - t) < Math.abs(p.t - t) ? c : p), null);
        return b ? `<i style="display:inline-block;width:8px;height:8px;border-radius:2px;background:${s.color}"></i> ${s.label}: ${b.mid.toFixed(1)} ${unit}` : "";
      }).filter(Boolean);
      cross.style("display", null).attr("x1", x(t)).attr("x2", x(t));
      S.tip(`<b>Boarding around ${S.fmt.clock(Math.round(t / 600) * 600)}</b><br>${rows.join("<br>")}`, ev);
    }).on("mouseleave", () => { cross.style("display", "none"); S.untip(); });
}
