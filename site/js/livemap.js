/* Map: replay a whole day, every train moving at once. */
S.pages = S.pages || {};

const SPEEDS = [[60, "1 min / sec"], [300, "5 min / sec"], [900, "15 min / sec"]];
const DAY0 = 4 * 3600, DAY1 = 27 * 3600;           // 4 AM to 3 AM the next morning

S.pages.map = async (root, params) => {
  const [meta, net] = await Promise.all([S.load("meta.json"), S.load("network.json")]);
  let date = params.get("date") || meta.dates[meta.dates.length - 1];
  let t = (+params.get("t") || 8 * 3600);
  let speed = 300, playing = false, only = null, hovered = null;

  root.innerHTML = `
    <div class="kicker">The map</div>
    <h1>A day on the subway, every train at once.</h1>
    <p class="lede">Every dot is a real train, placed where the MTA's feeds put it, replayed from 4 AM to 3 AM the next
    morning. Press play to watch the rush hours swell and the night service thin out. Hover a train to see where it's
    headed, click it to open that line's Marey diagram, or pick a line to follow it alone.</p>
    <div class="controls">
      <label>Day<select id="m-date">${meta.dates.map((d) => `<option value="${d}" ${d === date ? "selected" : ""}>${S.fmt.date(d)}</option>`).join("")}</select></label>
      <label>Speed<select id="m-speed">${SPEEDS.map(([v, l]) => `<option value="${v}" ${v === speed ? "selected" : ""}>${l}</option>`).join("")}</select></label>
    </div>
    <div class="controls"><div class="routes-picker" id="m-rp"></div></div>
    <div class="card" style="padding:12px">
      <div class="map-bar">
        <button id="m-play" class="playbtn" aria-label="Play">▶</button>
        <div class="map-clock" id="m-clock"></div>
        <div class="map-count" id="m-count"></div>
      </div>
      <input type="range" id="m-time" min="${DAY0}" max="${DAY1}" step="30" value="${t}" class="timeline" aria-label="Time of day">
      <div id="m-spark" class="chart"></div>
      <div id="m-map"></div>
    </div>
    <p class="note">Positions between stations are estimated from the times each train reached them, so a train sitting at a
    red signal shows as creeping along slowly. Lines with no live data that day (planned work, or a feed outage) are missing.</p>`;

  const routes = S.sortRoutes(Object.keys(net.lines));
  const rp = root.querySelector("#m-rp");
  rp.innerHTML = `<button data-r="" class="on allbtn">All lines</button>` + routes.map((r) => `<button data-r="${r}">${S.bullet(r)}</button>`).join("");
  rp.querySelectorAll("button").forEach((b) => (b.onclick = () => {
    only = b.dataset.r || null;
    rp.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    render();
  }));

  const playBtn = root.querySelector("#m-play"), slider = root.querySelector("#m-time");
  const clockEl = root.querySelector("#m-clock"), countEl = root.querySelector("#m-count");
  const geo = S.trainGeo(net);
  let day = {}, map, spark;

  const setPlaying = (on) => {
    playing = on;
    playBtn.textContent = on ? "❚❚" : "▶";
    playBtn.setAttribute("aria-label", on ? "Pause" : "Play");
    if (!on) render();
    if (on) { if (t >= DAY1 - 60) t = DAY0; last = null; requestAnimationFrame(tick); }
  };
  playBtn.onclick = () => setPlaying(!playing);
  slider.oninput = () => { t = +slider.value; render(); };
  root.querySelector("#m-speed").onchange = (e) => { speed = +e.target.value; };
  root.querySelector("#m-date").onchange = async (e) => { date = e.target.value; await load(); };

  let last = null;
  function tick(now) {
    if (!playing || !root.isConnected) return;
    if (last != null) t = Math.min(DAY1, t + ((now - last) / 1000) * speed);
    last = now;
    render();
    if (t >= DAY1) { setPlaying(false); return; }
    requestAnimationFrame(tick);
  }

  function positions() {
    const out = [];
    for (const r of only ? [only] : Object.keys(day)) {
      if (!geo[r] || !day[r]) continue;
      out.push(...S.positionsAt(day[r], geo[r], t, r));
    }
    return out;
  }
  function render() {
    slider.value = t;
    clockEl.textContent = S.fmt.clock(t);
    const pos = positions();
    countEl.textContent = `${S.fmt.num(pos.length)} train${pos.length === 1 ? "" : "s"} running`;
    map.draw(pos, { highlight: hovered && hovered.trip });
    spark && spark.cursor(t);
    // browsers limit how often the URL can change, so only while paused
    if (!playing) history.replaceState(null, "", `#/map?date=${date}&t=${Math.round(t)}`);
  }

  async function load() {
    day = await S.load(`marey/${date}.json`);
    map = new S.TrainMap(root.querySelector("#m-map"), net, {
      height: Math.min(720, Math.round((root.querySelector("#m-map").clientWidth || 700) * 0.95)),
      onHover: (p, ev) => {
        hovered = p;
        if (p) S.tip(S.tripTip(p, net) + `<br><span class="muted">click to open the ${S.label(p.route)} line</span>`, ev); else S.untip();
        if (!playing) render();
      },
      onClick: (p) => {
        const h = t / 3600;
        const w = h < 10 ? "am" : h < 15 ? "mid" : h < 20 ? "pm" : "night";
        location.hash = `#/trains?route=${p.route}&date=${date}&w=${w}`;
      },
    });
    spark = sparkline(root.querySelector("#m-spark"), day, (v) => { t = v; render(); });
    render();
  }
  await load();
  if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches && !params.get("t")) setPlaying(true);
};

// trains in service through the day, with a cursor; click to jump
function sparkline(el, day, onPick) {
  el.innerHTML = "";
  const W = el.clientWidth || 700, H = 54, m = { l: 4, r: 4, t: 4, b: 16 };
  const step = 300, n = (DAY1 - DAY0) / step;
  const counts = new Array(n + 1).fill(0);
  for (const trips of Object.values(day)) {
    for (const tr of trips) {
      const a = Math.max(0, Math.ceil((tr[2][0] - DAY0) / step)), b = Math.min(n, Math.floor((tr[2][tr[2].length - 1] - DAY0) / step));
      for (let i = a; i <= b; i++) counts[i]++;
    }
  }
  const x = d3.scaleLinear([DAY0, DAY1], [m.l, W - m.r]);
  const y = d3.scaleLinear([0, d3.max(counts) || 1], [H - m.b, m.t]);
  const svg = d3.select(el).append("svg").attr("width", W).attr("height", H).style("cursor", "pointer");
  svg.append("path").attr("fill", "var(--grid)").attr("stroke", "var(--ink-3)").attr("stroke-width", 1)
    .attr("d", d3.area().x((_, i) => x(DAY0 + i * step)).y0(H - m.b).y1((d) => y(d))(counts));
  svg.append("g").selectAll("text").data(d3.range(6, 27, 3)).join("text").attr("x", (h) => x(h * 3600)).attr("y", H - 3)
    .attr("text-anchor", "middle").attr("font-size", 10).attr("fill", "var(--ink-3)").text((h) => S.fmt.clock(h * 3600));
  const cur = svg.append("line").attr("y1", m.t).attr("y2", H - m.b).attr("stroke", "var(--ink)").attr("stroke-width", 1.5);
  svg.on("click", (ev) => onPick(Math.round(x.invert(d3.pointer(ev)[0]))));
  return { cursor: (t) => cur.attr("x1", x(t)).attr("x2", x(t)) };
}
