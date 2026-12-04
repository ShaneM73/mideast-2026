// Mideast INT 2026 — application shell.
import { $, $$, esc, fmt, ago, freshness, hashState, hbar, lineChart, stackBar, parseTime, getJSON } from "./util.js";
import { CADENCE, REFRESH_MS, REGION, REPO, DATA } from "./config.js";
import { Live, CAT_COLORS, CAT_LABELS, COLORS } from "./live.js";
import { ChangeLab, statusBadge } from "./changelab.js";
import { Swipe } from "./swipe.js";

const PANELS = ["overview", "live", "hotspots", "change", "hormuz", "about"];
const state = { panel: "overview", selection: null };

// ── map ──────────────────────────────────────────────────────────────────────
const hs = hashState.read();
const map = L.map("map", { zoomControl: false, worldCopyJump: true, preferCanvas: true, minZoom: 3 })
  .setView(hs.c ? hs.c.split(",").slice(0, 2).map(Number) : REGION.center, hs.c ? Number(hs.c.split(",")[2]) : REGION.zoom);
L.control.zoom({ position: "topright" }).addTo(map);
L.control.scale({ position: "bottomright", imperial: false }).addTo(map);
const bases = {
  "Dark": L.layerGroup([
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}", { maxZoom: 16, maxNativeZoom: 16,
      attribution: "Basemap &copy; Esri, HERE, Garmin, &copy; OpenStreetMap contributors" }),
    L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19, maxNativeZoom: 16, pane: "shadowPane" }),
  ]),
  "Satellite": L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", { maxZoom: 19,
    attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics" }),
  "Streets": L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", { maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>' }),
};
(bases[hs.base] || bases.Dark).addTo(map);
L.control.layers(bases, null, { position: "topright" }).addTo(map);
map.on("baselayerchange", e => hashState.write({ base: e.name }));

const swipe = new Swipe(map);

// ── context shared with modules ─────────────────────────────────────────────
const ctx = {
  map, swipe,
  openPanel, rerender, openObject, updateLegend, toast, refresh, saveLayers,
};
const changeLab = new ChangeLab(ctx);
ctx.changeLab = changeLab;
const live = new Live(ctx);
ctx.live = live;
if (hs.layers) {
  const on = new Set(hs.layers.split(","));
  Object.keys(live.show).forEach(k => (live.show[k] = on.has(k)));
}

function saveLayers() {
  hashState.write({ layers: Object.entries(live.show).filter(([, v]) => v).map(([k]) => k).join(",") });
}

// ── panels ───────────────────────────────────────────────────────────────────
const panelEl = $("#panel");
function openPanel(name) {
  if (!PANELS.includes(name)) name = "overview";
  state.panel = name;
  $("#app").classList.remove("panel-collapsed");
  $$("#rail button").forEach(b => b.classList.toggle("active", b.dataset.panel === name));
  hashState.write({ p: name });
  rerender(name);
  setTimeout(() => map.invalidateSize(), 50);
}
function rerender(name) {
  if (name && name !== state.panel) return;
  const r = panelEl;
  ({ overview: renderOverview, live: () => live.render(r), hotspots: renderHotspots,
     change: () => changeLab.render(r), hormuz: renderHormuz, about: renderAbout }[state.panel] || renderOverview)(r);
}
$$("#rail button").forEach(b => b.onclick = () => {
  if (state.panel === b.dataset.panel && !$("#app").classList.contains("panel-collapsed")) togglePanel();
  else openPanel(b.dataset.panel);
});
function togglePanel() { $("#app").classList.toggle("panel-collapsed"); setTimeout(() => map.invalidateSize(), 50); }
$("#toggle-panel").onclick = togglePanel;

function verdictPill() {
  const v = live.hormuz?.status?.verdict;
  if (!v) return '<span class="status-pill">—</span>';
  const map_ = { closed: ["critical", "✕"], restricted: ["serious", "!"], open: ["good", "✓"] };
  const [c, i] = map_[v.status] || ["warning", "?"];
  return `<span class="status-pill" style="color:var(--${c})"><span class="ico">${i}</span>${esc(v.short || v.status)}</span>`;
}

function refreshBox() {
  const wf = f => `https://github.com/${REPO}/actions/workflows/${f}`;
  return `<details class="callout info" style="margin-top:10px"><summary>Data are refreshed on demand. How to update.</summary>
    <ol class="small" style="padding-left:18px;margin:6px 0 0">
      <li><a href="${wf("live.yml")}" target="_blank" rel="noopener">Live feeds</a> → <b>Run workflow</b> (≈2 min): aircraft, ships, news hotspots, Hormuz.</li>
      <li><a href="${wf("analysis.yml")}" target="_blank" rel="noopener">Satellite change analysis</a> → <b>Run workflow</b> (≈30 min): watch areas + top hotspots from the last live run.</li>
    </ol><div class="small muted" style="margin-top:4px">Needs write access to the repository. Or from a terminal: <code>gh workflow run live.yml -R ${REPO}</code>. This page reloads the data on its own once a run has finished.</div></details>`;
}

function renderOverview(root) {
  const n = live.news || {};
  const air = live.flights.filter(a => !a.gnd).length;
  const src = live.meta.vessels?.sources || {};
  const conflict = (n.by_category?.violence || 0) + (n.by_category?.coercion || 0);
  const aois = changeLab.aois;
  const flagged = aois.filter(a => (a.flag_any_frac ?? (a.flags || []).reduce((t, f) => t + (f.frac || 0), 0)) > 0.01);
  root.innerHTML = `
    <div class="panel-section"><div class="panel-title"><h2>Overview</h2><span class="muted small">snapshot ${ago(n.generated)}</span></div>
      <div class="kpis">
        <div class="kpi" data-go="live"><div class="label">Aircraft airborne</div><div class="value">${fmt.int(air)}</div>
          <div class="sub">${esc(live.meta.flights?.source || "—")} · ${ago(live.meta.flights?.observed)}</div></div>
        <div class="kpi" data-go="live"><div class="label">Vessels tracked</div><div class="value">${fmt.int((src.ais_live || 0) + (src.sar || 0))}</div>
          <div class="sub">${fmt.int(src.ais_live)} AIS · ${fmt.int(src.sar)} SAR</div></div>
        <div class="kpi" data-go="hotspots"><div class="label">News events (${n.hours_back || 24} h)</div><div class="value">${fmt.int(n.total_events)}</div>
          <div class="sub">${fmt.pct(n.total_events ? conflict / n.total_events : null)} violence/coercion</div></div>
        <div class="kpi" data-go="change"><div class="label">Watch areas</div><div class="value">${fmt.int(aois.length)}</div>
          <div class="sub">${flagged.length} with &gt;1% of land flagged as strong change</div></div>
        <div class="kpi wide" data-go="hormuz"><div class="row between"><div class="label">Strait of Hormuz</div>${verdictPill()}</div>
          <div class="sub" style="margin-top:4px">${esc(live.hormuz?.status?.verdict?.long || "Status unavailable.")}</div></div>
      </div>${refreshBox()}
    </div>
    <div class="panel-section"><h3>Top news hotspots</h3><div class="list" id="ov-hs"></div>
      <button class="btn sm" style="margin-top:8px" data-go="hotspots">All hotspots →</button></div>
    <div class="panel-section"><h3>News events by category</h3><div id="ov-cat"></div></div>
    <div class="panel-section"><h3>Events by country (top 8)</h3><div id="ov-country"></div></div>
    <div class="panel-section"><h3>News events per update — last 14 days</h3><div id="ov-hist"></div>
      <div class="muted small">Events counted in each rolling ${n.hours_back || 24}-hour window.</div></div>
    <div class="panel-section"><div class="callout">Every layer is a snapshot of public data at the time shown. News density reflects media attention, not verified incidents;
      satellite differences show change, not its cause.</div></div>`;
  $$("[data-go]", root).forEach(el => el.onclick = () => openPanel(el.dataset.go));
  const hsList = (n.hotspots || []).slice(0, 5);
  $("#ov-hs", root).innerHTML = hsList.length ? hsList.map((h, i) => hotspotItem(h, i)).join("") : '<div class="muted small">No hotspots in the current snapshot.</div>';
  bindHotspotItems(root);
  const cats = (n.categories || []).map(k => ({ key: k, value: n.by_category?.[k] || 0 }));
  if (cats.length) stackBar($("#ov-cat", root), cats, CAT_COLORS, CAT_LABELS);
  if (n.by_country) hbar($("#ov-country", root), n.by_country.slice(0, 8).map(c => ({ label: c.name, value: c.events })));
  lineChart($("#ov-hist", root), (live.history || []).map(h => ({ t: parseTime(h.t), v: h.total })).filter(p => p.t), { yLabel: "events" });
}

function hotspotItem(h, i) {
  const trend = h.prev_events == null ? "" : h.events > h.prev_events * 1.25 ? `<span class="trend-up" title="vs. 24 h earlier">▲ ${fmt.int(h.prev_events)}→${fmt.int(h.events)}</span>`
    : h.events < h.prev_events * 0.8 ? `<span class="trend-down" title="vs. 24 h earlier">▼</span>` : `<span class="trend-down">≈</span>`;
  return `<div class="item ${state.selection?.id === h.id ? "selected" : ""}" data-hs="${i}">
    <div class="t"><span><span class="rank">#${i + 1}</span>${esc(h.place)} <span class="muted small">${esc(h.country)}</span></span><span class="small num">${fmt.int(h.events)} ${trend}</span></div>
    <div class="m">${fmt.pct(h.conflict_share)} violence/coercion · tone ${fmt.num(h.tone, 1)} · ${(h.places || []).slice(1, 3).map(esc).join(", ")}</div></div>`;
}
function bindHotspotItems(root) {
  $$("[data-hs]", root).forEach(el => el.onclick = () => {
    const i = +el.dataset.hs, h = live.news.hotspots[i];
    map.flyTo([h.lat, h.lon], Math.max(map.getZoom(), 9), { duration: 0.8 });
    openObject("hotspot", { ...h, rank: i + 1 });
  });
}

function renderHotspots(root) {
  const n = live.news || {};
  root.innerHTML = `<div class="panel-section"><div class="panel-title"><h2>News hotspots</h2><span class="muted small">${ago(n.generated)}</span></div>
    <div class="muted small" style="margin-bottom:10px">Clusters of GDELT event reports (last ${n.hours_back || 24} h) geocoded to a city or landmark, ranked by event count weighted
      toward violence and coercion. ${fmt.int(n.precise_events)} of ${fmt.int(n.total_events)} events had a precise location; the rest were
      geocoded to a country or province and are left out of clustering. ▲ = more than 25% up on 24 h earlier.</div>
    <label class="toggle"><span class="lbl">Only ≥20% violence/coercion</span><span class="switch"><input type="checkbox" id="hs-conf" ${live.filter.conflictOnly ? "checked" : ""}><span></span></span></label>
    <div class="list" id="hs-list"></div></div>`;
  const list = (n.hotspots || []).map((h, i) => [h, i]).filter(([h]) => !live.filter.conflictOnly || (h.conflict_share || 0) >= 0.2);
  $("#hs-list", root).innerHTML = list.length ? list.map(([h, i]) => hotspotItem(h, i)).join("") : '<div class="muted small">No hotspots match.</div>';
  bindHotspotItems(root);
  $("#hs-conf", root).onchange = e => { live.filter.conflictOnly = e.target.checked; live.redraw(); renderHotspots(root); };
}

function renderHormuz(root) {
  const h = live.hormuz || {};
  const st = h.status || {};
  const box = h.in_box || {};
  root.innerHTML = `<div class="panel-section"><div class="panel-title"><h2>Strait of Hormuz</h2><button class="btn sm" id="hz-fly">Zoom to strait</button></div>
      <div class="row between" style="margin-bottom:8px"><span class="muted small">Transit status · straits.live</span>${verdictPill()}</div>
      <div style="font-size:12.5px">${esc(st.verdict?.long || "")}</div>
      ${st.narrative?.summary ? `<details style="margin-top:8px"><summary>Situation summary (${esc(st.narrative.arcUpdated || "")})</summary>
        <p class="small" style="color:var(--text-secondary)">${esc(st.narrative.summary)}</p><a class="small" href="https://straits.live" target="_blank" rel="noopener">straits.live ↗</a></details>` : ""}
    </div>
    <div class="panel-section"><h3>Objects in the strait watch box</h3>
      <div class="kpis"><div class="kpi"><div class="label">SAR detections</div><div class="value">${fmt.int(box.sar)}</div><div class="sub">latest Sentinel-1 pass</div></div>
      <div class="kpi"><div class="label">Live AIS</div><div class="value">${fmt.int(box.ais_live)}</div><div class="sub">transponders heard</div></div></div>
      <div class="muted small" style="margin-top:6px">A large gap between radar detections and AIS reports suggests many vessels are not transmitting AIS (or the AIS sample is short).</div></div>
    <div class="panel-section"><h3>Vessel-sized SAR detections per pass</h3><div id="hz-sar"></div>
      <div class="muted small">Each Sentinel-1 pass covers a different footprint, so counts are not strictly comparable from pass to pass.</div></div>
    <div class="panel-section"><h3>Gate crossings per day (archive)</h3><div id="hz-tr"></div>
      <div class="muted small">${h.archive?.last ? `Archived AIS dataset, ${esc(h.archive.first?.slice(0, 10))} → ${esc(h.archive.last.slice(0, 10))}.` : ""}</div></div>`;
  $("#hz-fly", root).onclick = () => { const b = h.box || [55.6, 25.6, 57.4, 27.2]; map.flyToBounds([[b[1], b[0]], [b[3], b[2]]], { duration: 0.8 }); };
  lineChart($("#hz-sar", root), (h.sar_series || []).map(s => ({ t: parseTime(s.acq_time), v: s.vessels, label: `${s.date} · ${s.platform}` })).filter(p => p.t), { color: COLORS.sar, yLabel: "detections", area: false });
  lineChart($("#hz-tr", root), (h.transits || []).map(s => ({ t: parseTime(s.date + "T12:00:00Z"), v: (s.inbound || 0) + (s.outbound || 0), label: `${s.date}: ${s.inbound || 0} in / ${s.outbound || 0} out` })).filter(p => p.t), { color: COLORS.ais_hormuz, yLabel: "crossings" });
  // Live status straight from straits.live (CORS-enabled) — fresher than the snapshot.
  if (!state.straitsFetched) {
    state.straitsFetched = true;
    fetch("https://straits.live/status").then(r => r.json()).then(d => {
      if (d?.verdict) { live.hormuz = { ...(live.hormuz || {}), status: { ...d, fetched: new Date().toISOString() } }; rerender("hormuz"); rerender("overview"); }
    }).catch(() => {});
  }
}

function renderAbout(root) {
  const m = live.meta;
  const row = (name, gen, cad, note) => `<tr><td>${name}</td><td><span class="dot ${freshness(gen, cad)}" style="display:inline-block"></span> ${ago(gen)}</td><td class="small muted">${note}</td></tr>`;
  root.innerHTML = `<div class="panel-section"><div class="panel-title"><h2>Methods & sources</h2></div>
    <p>An open-source situational-awareness dashboard for the Middle East. It brings together public flight, ship, news-event and
      Copernicus Sentinel satellite data. GitHub Actions workflows, run on demand, collect the data, and the page is served by GitHub Pages.</p>
    <h3>Data freshness</h3><table class="tbl">
      ${row("Aircraft", m.flights?.observed || m.flights?.generated, CADENCE.flights, esc(m.flights?.source || ""))}
      ${row("Vessels", m.vessels?.generated, CADENCE.vessels, "AISStream · SAR · archive")}
      ${row("News", m.news?.generated, CADENCE.news, `GDELT ${m.news?.files ? m.news.files[0] + "/" + m.news.files[1] + " files" : ""}`)}
      ${row("Satellite", changeLab.index?.generated, CADENCE.analyses, "pipeline run")}</table>${refreshBox()}</div>
    <div class="panel-section"><h3>Sources</h3><ul class="small" style="padding-left:18px;margin:0">
      <li><b>Aircraft</b>: OpenSky Network state vectors, with adsb.lol and adsb.fi as fall-backs (ADS-B/MLAT). Aircraft that do not broadcast are absent.</li>
      <li><b>Vessels</b>: AISStream.io live AIS (a short sample each run, kept up to 45 min); Sentinel-1 SAR vessel detections and archived AIS for the Strait of Hormuz from the public <a href="https://huggingface.co/datasets/yasumorishima/hormuz-ais" target="_blank" rel="noopener">hormuz-ais</a> dataset.</li>
      <li><b>News events</b>: <a href="https://www.gdeltproject.org" target="_blank" rel="noopener">GDELT 2.0</a> event export (machine-coded from news). Categories follow CAMEO root codes; clustering is DBSCAN on great-circle distance (~22 km).</li>
      <li><b>Satellite</b>: Copernicus Sentinel-2 L2A and Sentinel-1 RTC via <a href="https://planetarycomputer.microsoft.com" target="_blank" rel="noopener">Microsoft Planetary Computer</a>.</li>
      <li><b>Hormuz status</b>: <a href="https://straits.live" target="_blank" rel="noopener">straits.live</a>.</li></ul></div>
    <div class="panel-section"><h3>Satellite change screening</h3><ul class="small" style="padding-left:18px;margin:0">
      <li>Median composites for a baseline and a recent window. By default the windows are the same calendar dates one year apart, to control for season. An area can have its own windows; the Gaza Strip compares against the same dates in 2022, before the war.</li>
      <li>Sentinel-2: clouds, shadow, cirrus and snow masked per pixel (SCL); the processing-baseline 04.00 offset is removed. Indices: NDVI, NBR, NDBI.</li>
      <li>Sentinel-1: median γ⁰ VV/VH in dB. ΔVV = recent − baseline.</li>
      <li>Both windows are warped onto one grid; areas with too little valid overlap are flagged rather than reported.</li>
      <li>Water (Sentinel-2 scene classification) is excluded from all change layers and statistics.</li>
      <li>Strong-change flags need all three: a robust z-score &gt; 3.5 against the area's own distribution, an absolute change (ΔNDVI or ΔNBR ≤ −0.35, |ΔVV| ≥ 6 dB), and a patch of at least ~0.5 ha. Cropland (ESA WorldCover) is not flagged, because fields sown one year and fallow the next would otherwise dominate; the Δ layers still show it. The mask can be switched off per area, or inside a drawn zone; it is off inside the Gaza Strip, where damage to farmland matters, but stays on for the fields just outside it. K-means (k = 5) classes are unsupervised and have no fixed meaning.</li>
      <li>Live imagery in the Change Lab is not cloud-masked; use it for a quick look, and request a pipeline run for statistics.</li></ul></div>
    <div class="panel-section"><h3>Limitations</h3><div class="callout">Coverage is incomplete and delayed: transponders can be switched off, news geocoding is automatic, and satellite
      revisits are irregular. Nothing here confirms a specific event. Check anything important against independent reporting.</div>
      <p class="small muted">Keyboard: 1–6 panels · [ toggle panel · F aircraft · S ships · H news density · Esc close details.</p>
      <p class="small"><a href="https://github.com/${REPO}" target="_blank" rel="noopener">Source code & pipeline on GitHub ↗</a></p></div>`;
}

// ── drawer (object details) ─────────────────────────────────────────────────
function openObject(kind, data, layer) {
  state.selection = { kind, id: data.id, data };
  [live.planeLayer, live.shipLayer].forEach(l => l.setSelected(null));
  if (layer) layer.setSelected(layer._points.find(p => p.data === data));
  const t = $("#drawer-title"), b = $("#drawer-body");
  if (kind === "aircraft") { t.textContent = `✈ ${data.cs || data.id}`; b.innerHTML = live.aircraftHTML(data); }
  else if (kind === "vessel") { t.textContent = data.src === "sar" ? "◆ SAR detection" : `⛴ ${data.name || "MMSI " + data.id}`; b.innerHTML = live.vesselHTML(data); }
  else if (kind === "hotspot") { t.textContent = `#${data.rank} ${data.place}`; b.innerHTML = hotspotHTML(data); bindHotspotDrawer(b, data); }
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
  if (state.panel === "hotspots" || state.panel === "overview") rerender(state.panel);
}
function closeDrawer() {
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  state.selection = null;
  [live.planeLayer, live.shipLayer].forEach(l => l.setSelected(null));
}
$("#drawer-close").onclick = closeDrawer;

function hotspotHTML(h) {
  const near = changeLab.aois.find(a => Math.abs(a.center[0] - h.lon) < 0.15 && Math.abs(a.center[1] - h.lat) < 0.15);
  return `<dl class="kv"><dt>Country</dt><dd>${esc(h.country)}</dd><dt>Events (${live.news?.hours_back || 24} h)</dt><dd>${fmt.int(h.events)}${h.prev_events != null ? ` <span class="muted">(24 h earlier ${fmt.int(h.prev_events)})</span>` : ""}</dd>
    <dt>Articles</dt><dd>${fmt.int(h.articles)}</dd><dt>Violence/coercion</dt><dd>${fmt.pct(h.conflict_share)}</dd>
    <dt>Avg. Goldstein</dt><dd title="−10 most conflictual … +10 most cooperative">${fmt.num(h.goldstein, 1)}</dd><dt>Avg. tone</dt><dd>${fmt.num(h.tone, 1)}</dd>
    <dt>Cluster radius</dt><dd>${fmt.num(h.radius_km, 0)} km</dd><dt>Places</dt><dd>${(h.places || []).map(esc).join(", ")}</dd>
    <dt>Centre</dt><dd class="mono">${fmt.ll(h.lat, h.lon, 3)}</dd></dl>
    <h3 style="margin-top:12px">Event mix</h3><div id="dh-cat"></div>
    <h3 style="margin-top:12px">Most-cited sources</h3>
    <div class="list">${(h.links || []).map(l => `<a class="item" style="text-decoration:none;color:inherit" href="${esc(l.url)}" target="_blank" rel="noopener noreferrer">
      <div class="t"><span>${esc(l.domain)}</span><span class="badge">${esc(l.cat)}</span></div><div class="m" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(l.url.replace(/^https?:\/\//, ""))}</div></a>`).join("") || '<div class="muted small">None.</div>'}</div>
    <div class="row" style="margin-top:12px;flex-wrap:wrap">
      ${near ? `<button class="btn sm primary" id="dh-aoi">Satellite analysis: ${esc(near.label.slice(0, 22))}</button>` : ""}
      <button class="btn sm" id="dh-live">Live imagery here</button>
      <a class="btn sm" target="_blank" rel="noopener" href="${changeLab.requestURL([h.lat, h.lon], 0.12, `${h.place} (hotspot)`)}">Request full analysis</a></div>
    <div class="callout" style="margin-top:12px">Machine-coded from news reports. Several reports may describe one event, and locations can be wrong.</div>`;
}
function bindHotspotDrawer(b, h) {
  stackBar($("#dh-cat", b), (live.news?.categories || []).map(k => ({ key: k, value: h.categories?.[k] || 0 })), CAT_COLORS, CAT_LABELS);
  const aoiBtn = $("#dh-aoi", b);
  const near = changeLab.aois.find(a => Math.abs(a.center[0] - h.lon) < 0.15 && Math.abs(a.center[1] - h.lat) < 0.15);
  if (aoiBtn && near) aoiBtn.onclick = () => { openPanel("change"); changeLab.select(near.id, true); };
  $("#dh-live", b).onclick = () => {
    map.flyTo([h.lat, h.lon], 11, { duration: 0.8 });
    changeLab.mode = "live";
    openPanel("change");
    map.once("moveend", () => changeLab.showLive());
  };
}

// ── legend, toast, header feeds, status bar ─────────────────────────────────
function updateLegend() {
  $("#map-legend").innerHTML = (changeLab.legendHTML() || "") + live.legendHTML();
}
let toastTimer;
function toast(msg, ms = 2500) {
  let t = $(".map-toast");
  if (!t) { t = document.createElement("div"); t.className = "map-toast"; $("#map").appendChild(t); }
  t.textContent = msg; t.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), ms);
}

function renderFeeds() {
  const m = live.meta;
  const chips = [
    ["Aircraft", m.flights?.observed || m.flights?.generated, CADENCE.flights],
    ["Ships", m.vessels?.generated, CADENCE.vessels],
    ["News", m.news?.generated, CADENCE.news],
    ["Satellite", changeLab.index?.generated, CADENCE.analyses],
  ];
  $("#feeds").innerHTML = chips.map(([n, g, c]) => {
    const f = freshness(g, c);
    return `<span class="chip" title="${n}: ${g ? "updated " + esc(g) : "no data"}"><i class="dot ${f}"></i>${n} <span class="muted">${ago(g)}</span></span>`;
  }).join("");
}

setInterval(() => { $("#clock").textContent = new Date().toISOString().slice(11, 19) + " UTC"; }, 1000);
map.on("mousemove", e => { $("#sb-cursor").textContent = fmt.ll(e.latlng.lat, e.latlng.lng, 4); });
map.on("zoomend", () => { $("#sb-zoom").textContent = `z ${map.getZoom()}`; });
map.on("moveend", () => { const c = map.getCenter(); hashState.write({ c: `${c.lat.toFixed(3)},${c.lng.toFixed(3)},${map.getZoom()}` }); });
map.on("click", e => { if (!e.originalEvent._handled && !e.originalEvent.defaultPrevented && state.selection) {
  // a glyph click is handled by GlyphLayer (it stops propagation); a click on empty map closes details
  setTimeout(() => { if (!state._justSelected) closeDrawer(); state._justSelected = false; }, 0);
} });
[live.planeLayer, live.shipLayer].forEach(l => l.on("select", () => { state._justSelected = true; }));

// ── search (place names via Nominatim, or "lat, lon") ───────────────────────
const sIn = $("#search"), sRes = $("#search-results");
let sTimer;
sIn.addEventListener("input", () => {
  clearTimeout(sTimer);
  const q = sIn.value.trim();
  if (!q) { sRes.classList.add("hidden"); return; }
  const m = q.match(/^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/);
  if (m) {
    sRes.innerHTML = `<div data-ll="${m[1]},${m[2]}">Go to ${esc(m[1])}, ${esc(m[2])}</div>`;
    sRes.classList.remove("hidden");
  } else {
    sTimer = setTimeout(async () => {
      const local = [
        ...(live.news?.hotspots || []).filter(h => h.place.toLowerCase().includes(q.toLowerCase())).map(h => ({ name: `${h.place} — news hotspot`, lat: h.lat, lon: h.lon })),
        ...changeLab.aois.filter(a => a.label.toLowerCase().includes(q.toLowerCase())).map(a => ({ name: `${a.label} — watch area`, lat: a.center[1], lon: a.center[0], aoi: a.id })),
      ];
      let remote = [];
      try {
        const r = await fetch(`https://nominatim.openstreetmap.org/search?format=json&limit=6&q=${encodeURIComponent(q)}`, { headers: { "Accept-Language": "en" } });
        remote = (await r.json()).map(x => ({ name: x.display_name, lat: +x.lat, lon: +x.lon }));
      } catch { /* offline or rate-limited */ }
      const all = [...local, ...remote].slice(0, 8);
      sRes.innerHTML = all.length ? all.map(x => `<div data-ll="${x.lat},${x.lon}" ${x.aoi ? `data-aoi="${esc(x.aoi)}"` : ""}>${esc(x.name)}</div>`).join("") : "<div>No results</div>";
      sRes.classList.remove("hidden");
    }, 350);
  }
});
sRes.addEventListener("click", e => {
  const d = e.target.closest("[data-ll]");
  if (!d) return;
  const [la, lo] = d.dataset.ll.split(",").map(Number);
  if (d.dataset.aoi) { openPanel("change"); changeLab.select(d.dataset.aoi, true); }
  else map.flyTo([la, lo], Math.max(map.getZoom(), 10), { duration: 0.8 });
  sRes.classList.add("hidden");
  sIn.blur();
});
document.addEventListener("click", e => { if (!e.target.closest(".map-search")) sRes.classList.add("hidden"); });

// ── keyboard ─────────────────────────────────────────────────────────────────
document.addEventListener("keydown", e => {
  if (e.target.matches("input, select, textarea")) return;
  if (e.key >= "1" && e.key <= "6") openPanel(PANELS[+e.key - 1]);
  else if (e.key === "[") togglePanel();
  else if (e.key === "Escape") closeDrawer();
  else if (["f", "s", "h"].includes(e.key.toLowerCase())) {
    const k = { f: "flights", s: "vessels", h: "heat" }[e.key.toLowerCase()];
    live.show[k] = !live.show[k];
    if (k === "vessels") live.show.sar = live.show[k];
    live.redraw(); saveLayers(); if (state.panel === "live") rerender("live");
    toast(`${k} ${live.show[k] ? "on" : "off"}`, 1200);
  }
});

// ── data refresh loop ───────────────────────────────────────────────────────
async function refresh() {
  await Promise.all([live.load(), changeLab.load()]);
  if (!live.show.aois) changeLab.aoiLayer.remove();
  renderFeeds();
  $("#sb-refresh").textContent = `refreshed ${new Date().toISOString().slice(11, 16)} UTC`;
  if (state.panel !== "change") rerender(state.panel);
  updateLegend();
}

$("#sb-zoom").textContent = `z ${map.getZoom()}`;
(async function init() {
  openPanel(hs.p || "overview");
  await refresh();
  if (hs.aoi) changeLab.select(hs.aoi, !hs.c);
  rerender(state.panel);
  setInterval(refresh, REFRESH_MS);
  setInterval(renderFeeds, 30000);
})();
