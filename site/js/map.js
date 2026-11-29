/* Train positions on a map: shared by the live-map page and the Trains page.
   Marey files store each trip as [dir, stationIdx[], secs[], id, fromStart], where
   stationIdx points into the line's station order (dirs["1"], or the first dir). */

S.trainGeo = (net) => {
  if (S._geo) return S._geo;
  const st = new Map(net.stations.map((s) => [s[0], s]));
  const geo = {};
  for (const [r, L] of Object.entries(net.lines)) {
    const order = L.dirs["1"] || Object.values(L.dirs)[0];
    geo[r] = {
      ids: order.stations,
      ll: order.stations.map((id) => { const s = st.get(id); return s ? [s[3], s[2]] : null; }),
      shapes: Object.values(L.dirs).map((d) => d.shape).filter((s) => s && s.length > 1),
    };
  }
  S._geo = geo;
  return geo;
};

// where each trip of one line is at time t (seconds after service-day midnight)
S.positionsAt = (trips, g, t, route) => {
  const out = [];
  for (const tr of trips) {
    const ts = tr[2];
    if (t < ts[0] || t > ts[ts.length - 1]) continue;
    const k = d3.bisectRight(ts, t);
    const i0 = Math.max(0, k - 1), i1 = Math.min(ts.length - 1, k);
    const a = g.ll[tr[1][i0]], b = g.ll[tr[1][i1]];
    if (!a || !b) continue;
    const f = ts[i1] === ts[i0] ? 0 : (t - ts[i0]) / (ts[i1] - ts[i0]);
    out.push({ route, trip: tr, lon: a[0] + f * (b[0] - a[0]), lat: a[1] + f * (b[1] - a[1]),
      from: g.ids[tr[1][i0]], to: g.ids[tr[1][i1]], dwell: i0 === i1 || f === 0 });
  }
  return out;
};

/* A canvas map: line shapes underneath, train dots on top.
   opts: focus (route to zoom to and colour; others grey), height, onHover(p), onClick(p) */
S.TrainMap = function (el, net, opts = {}) {
  const geo = S.trainGeo(net);
  const W = el.clientWidth || 600, H = opts.height || Math.round(W * 1.05);
  const dpr = window.devicePixelRatio || 1;
  el.innerHTML = "";
  el.style.position = "relative";
  const mk = () => {
    const c = document.createElement("canvas");
    c.width = W * dpr; c.height = H * dpr;
    c.style.cssText = `width:${W}px;height:${H}px;position:absolute;left:0;top:0`;
    el.appendChild(c);
    const ctx = c.getContext("2d");
    ctx.scale(dpr, dpr);
    return [c, ctx];
  };
  el.style.height = `${H}px`;
  const [, base] = mk();
  const [top, ctx] = mk();

  const focus = opts.focus;
  const pts = (focus ? geo[focus].ll : net.stations.map((s) => [s[3], s[2]])).filter(Boolean);
  const proj = d3.geoMercator().fitExtent([[14, 14], [W - 14, H - 14]], { type: "MultiPoint", coordinates: pts });
  const P = (lon, lat) => proj([lon, lat]);

  // base layer
  const grid = S.css("--grid") || "#333", ink3 = S.css("--ink-3") || "#888";
  base.lineCap = "round"; base.lineJoin = "round";
  const drawShape = (shape, color, w, alpha) => {
    base.globalAlpha = alpha; base.strokeStyle = color; base.lineWidth = w;
    base.beginPath();
    shape.forEach(([lon, lat], i) => { const [x, y] = P(lon, lat); i ? base.lineTo(x, y) : base.moveTo(x, y); });
    base.stroke();
  };
  for (const [r, g] of Object.entries(geo)) {
    if (r === focus) continue;
    const color = focus ? grid : (S.lineInfo[r] || {}).color || ink3;
    g.shapes.forEach((s) => drawShape(s, color, focus ? 2 : 2.2, focus ? 1 : 0.35));
  }
  if (focus) {
    const color = (S.lineInfo[focus] || {}).color || ink3;
    geo[focus].shapes.forEach((s) => drawShape(s, color, 3, 0.9));
    base.globalAlpha = 1;
    base.fillStyle = S.css("--surface-1") || "#111"; base.strokeStyle = ink3; base.lineWidth = 1;
    geo[focus].ll.forEach((p) => { if (!p) return; const [x, y] = P(...p); base.beginPath(); base.arc(x, y, 2.4, 0, 7); base.fill(); base.stroke(); });
    // label the two ends
    const name = new Map(net.stations.map((s) => [s[0], s[1]]));
    base.fillStyle = ink3; base.font = "11px system-ui, sans-serif";
    [0, geo[focus].ids.length - 1].forEach((i) => {
      const p = geo[focus].ll[i]; if (!p) return;
      const [x, y] = P(...p);
      base.textAlign = x > W / 2 ? "right" : "left";
      base.fillText(name.get(geo[focus].ids[i]) || "", x + (x > W / 2 ? -7 : 7), y + 4);
    });
  }
  base.globalAlpha = 1;

  let drawn = [];
  const outline = S.css("--surface-1") || "#111", inkC = S.css("--ink") || "#fff";
  this.draw = (positions, { highlight } = {}) => {
    ctx.clearRect(0, 0, W, H);
    drawn = positions.map((p) => { const [x, y] = P(p.lon, p.lat); return { ...p, x, y }; });
    const r = focus ? 4.2 : 3.1;
    for (const p of drawn) {
      const hi = highlight && p.trip === highlight;
      const dim = highlight && !hi;
      ctx.globalAlpha = dim ? 0.35 : 1;
      ctx.fillStyle = (S.lineInfo[p.route] || {}).color || "#888";
      // one line on its own coloured track: outline the trains in ink so they stand out from it
      ctx.strokeStyle = focus ? inkC : outline; ctx.lineWidth = focus ? 1.6 : 1.2;
      ctx.beginPath(); ctx.arc(p.x, p.y, hi ? r + 3 : r, 0, 7); ctx.fill(); ctx.stroke();
      if (hi) { ctx.strokeStyle = S.css("--ink") || "#fff"; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(p.x, p.y, r + 6, 0, 7); ctx.stroke(); }
    }
    ctx.globalAlpha = 1;
  };
  const nearest = (ev) => {
    const b = top.getBoundingClientRect(), mx = ev.clientX - b.left, my = ev.clientY - b.top;
    let best = null, bd = 100;
    for (const p of drawn) { const d = (p.x - mx) ** 2 + (p.y - my) ** 2; if (d < bd) { bd = d; best = p; } }
    return best;
  };
  top.addEventListener("mousemove", (ev) => { const p = nearest(ev); top.style.cursor = p && opts.onClick ? "pointer" : "default"; opts.onHover && opts.onHover(p, ev); });
  top.addEventListener("mouseleave", () => opts.onHover && opts.onHover(null));
  top.addEventListener("click", (ev) => { const p = nearest(ev); if (p && opts.onClick) opts.onClick(p); });
};

S.tripTip = (p, net) => {
  const name = S._stName || (S._stName = new Map(net.stations.map((s) => [s[0], s[1]])));
  const g = S.trainGeo(net)[p.route], t = p.trip;
  const first = name.get(g.ids[t[1][0]]), last = name.get(g.ids[t[1][t[1].length - 1]]);
  const where = p.dwell ? `at ${name.get(p.from)}` : `between ${name.get(p.from)} and ${name.get(p.to)}`;
  return `${S.bullet(p.route, "sm")} to <b>${last}</b><br>${where}<br><span class="muted">left ${first} ${S.fmt.clock(t[2][0])}</span>`;
};
