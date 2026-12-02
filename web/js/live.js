// Live layers: aircraft, vessels, SAR detections, news-event density and hotspots.
import { $, $$, esc, fmt, getJSON, rowsToObjects, ago, download, toCSV, toGeoJSON } from "./util.js";
import { DATA } from "./config.js";
import { GlyphLayer } from "./glyphs.js";

export const COLORS = {
  aircraft: "#338ced",            // series-1
  ais_live: "#00a888",            // series-3
  ais_hormuz: "#8d939b",          // neutral grey: archived positions
  sar: "#9887ef",                 // series-7
  news: "#e76624",                // series-2
};
export const SRC_LABEL = { ais_live: "Live AIS", ais_hormuz: "Hormuz AIS archive", sar: "Sentinel-1 SAR detection" };
export const CAT_COLORS = {       // fixed categorical order (dark slots 1–6)
  violence: "#338ced", coercion: "#e76624", tension: "#00a888", protest: "#d28e05", cooperation: "#e24d8b", other: "#0aac23",
};
export const CAT_LABELS = {
  violence: "Violence (assault, fight)", coercion: "Coercion (force posture, sanctions)", tension: "Tension (threats, demands)",
  protest: "Protest", cooperation: "Cooperation / diplomacy", other: "Other",
};
const NAV = { 0: "Underway", 1: "At anchor", 2: "Not under command", 3: "Restricted", 4: "Constrained", 5: "Moored", 6: "Aground", 7: "Fishing", 8: "Sailing", [-1]: "Radar detection" };

export class Live {
  constructor(ctx) {
    this.ctx = ctx;
    this.flights = []; this.vessels = []; this.news = null; this.hormuz = null; this.history = [];
    this.meta = {};
    this.show = { flights: true, vessels: true, sar: true, archive: false, heat: true, hotspots: true, aois: true };
    this.filter = { q: "", altMin: 0, altMax: 15000, ground: false, cat: "total", conflictOnly: false };
    const map = ctx.map;
    this.planeLayer = new GlyphLayer().addTo(map);
    this.shipLayer = new GlyphLayer().addTo(map);
    this.heatRenderer = L.canvas({ padding: 0.3 });
    this.heatLayer = L.layerGroup().addTo(map);
    this.hotspotLayer = L.layerGroup().addTo(map);
    for (const lyr of [this.planeLayer, this.shipLayer]) {
      lyr.on("select", e => this.ctx.openObject(e.point.kind, e.point.data, lyr));
      lyr.on("hover", e => this._hoverTip(e));
    }
    this.tip = L.tooltip({ direction: "top", offset: [0, -8], opacity: 1 });
  }

  _hoverTip(e) {
    const map = this.ctx.map;
    if (!e.point) { map.closeTooltip(this.tip); return; }
    const d = e.point.data;
    const html = e.point.kind === "aircraft"
      ? `<b>${esc(d.cs || d.id)}</b> · ${fmt.int((d.alt_m || 0) / 0.3048)} ft · ${fmt.int((d.spd_ms || 0) * 1.944)} kn`
      : `<b>${esc(d.name || "MMSI " + d.id)}</b> · ${esc(SRC_LABEL[d.src])}${d.sog_kn != null ? " · " + fmt.num(d.sog_kn, 1) + " kn" : ""}`;
    this.tip.setLatLng([e.point.lat, e.point.lon]).setContent(html);
    map.openTooltip(this.tip);
  }

  async load() {
    const results = await Promise.allSettled([
      getJSON(`${DATA}/live/flights.json`), getJSON(`${DATA}/live/vessels.json`),
      getJSON(`${DATA}/live/news.json`), getJSON(`${DATA}/live/hormuz.json`), getJSON(`${DATA}/live/news_history.json`),
    ]);
    const [f, v, n, h, hist] = results.map(r => (r.status === "fulfilled" ? r.value : null));
    if (f) { this.flights = rowsToObjects(f); this.meta.flights = f; }
    if (v) { this.vessels = rowsToObjects(v); this.meta.vessels = v; }
    if (n) { this.news = n; this.meta.news = n; }
    if (h) this.hormuz = h;
    if (hist) this.history = hist;
    this.redraw();
    return this;
  }

  // ── filtering ────────────────────────────────────────────────────────────
  visibleFlights() {
    const q = this.filter.q.trim().toLowerCase();
    return this.flights.filter(a => {
      if (a.gnd && !this.filter.ground) return false;
      const alt = a.alt_m || 0;
      if (!a.gnd && (alt < this.filter.altMin || alt > this.filter.altMax)) return false;
      if (q && !`${a.cs} ${a.id} ${a.reg} ${a.type} ${a.country}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  visibleVessels() {
    const q = this.filter.q.trim().toLowerCase();
    return this.vessels.filter(v => {
      if (v.src === "sar" && !this.show.sar) return false;
      if (v.src === "ais_hormuz" && !this.show.archive) return false;
      if (v.src === "ais_live" && !this.show.vessels) return false;
      if (q && !`${v.name} ${v.id} ${v.dest}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }

  redraw() {
    const map = this.ctx.map;
    // aircraft
    this.planeLayer.setPoints(this.show.flights ? this.visibleFlights().map(a => ({
      lat: a.lat, lon: a.lon, hdg: a.hdg, shape: "plane", size: 7, color: COLORS.aircraft, alpha: a.gnd ? 0.5 : 0.95, kind: "aircraft", data: a,
    })) : []);
    // vessels + SAR
    this.shipLayer.setPoints(this.visibleVessels().map(v => {
      const moving = v.sog_kn != null && v.sog_kn >= 0.5;
      return {
        lat: v.lat, lon: v.lon, hdg: moving ? v.hdg : null, kind: "vessel", data: v,
        shape: v.src === "sar" ? "diamond" : moving ? "ship" : "circle",
        size: v.src === "sar" ? 4.5 : 6.5, color: COLORS[v.src] || COLORS.ais_live, alpha: v.src === "ais_hormuz" ? 0.7 : 0.95,
      };
    }));
    // news density
    this.heatLayer.clearLayers();
    if (this.show.heat && this.news?.heat) {
      const fi = this.news.heat_fields.indexOf(this.filter.cat);
      const col = this.filter.cat === "total" ? COLORS.news : CAT_COLORS[this.filter.cat];
      const max = Math.max(1, ...this.news.heat.map(r => r[fi]));
      for (const r of this.news.heat) {
        const v = r[fi];
        if (!v) continue;
        L.circleMarker([r[0], r[1]], {
          renderer: this.heatRenderer, radius: 3 + 16 * Math.sqrt(v / max), stroke: false,
          fillColor: col, fillOpacity: 0.18 + 0.45 * Math.sqrt(v / max), interactive: true,
        }).bindTooltip(`<b>${fmt.int(v)}</b> ${this.filter.cat === "total" ? "events" : esc(CAT_LABELS[this.filter.cat])} · 0.25° cell`, { sticky: true })
          .addTo(this.heatLayer);
      }
    }
    // hotspots
    this.hotspotLayer.clearLayers();
    if (this.show.hotspots && this.news?.hotspots) {
      this.news.hotspots.forEach((h, i) => {
        if (this.filter.conflictOnly && (h.conflict_share || 0) < 0.2) return;
        const size = 22 + Math.min(14, Math.sqrt(h.events) / 3);
        const icon = L.divIcon({
          className: "", iconSize: [size, size], iconAnchor: [size / 2, size / 2],
          html: `<div style="width:${size}px;height:${size}px;border-radius:50%;border:2px solid #f2a600;background:rgba(25,25,25,.85);
            color:#f2a600;font:700 11px/1 var(--mono);display:grid;place-items:center;box-shadow:0 0 0 3px rgba(242,166,0,.18)">${i + 1}</div>`,
        });
        L.marker([h.lat, h.lon], { icon, riseOnHover: true, zIndexOffset: 500 })
          .bindTooltip(`<b>#${i + 1} ${esc(h.place)}</b><br>${fmt.int(h.events)} events · ${fmt.pct(h.conflict_share)} conflict`, { direction: "top", offset: [0, -size / 2] })
          .on("click", ev => { ev.originalEvent._handled = true; this.ctx.openObject("hotspot", { ...h, rank: i + 1 }); })
          .addTo(this.hotspotLayer);
      });
    }
    this.ctx.updateLegend();
  }

  legendHTML() {
    const s = [];
    const items = [];
    if (this.show.flights) items.push(`<div class="row"><i class="swatch" style="background:${COLORS.aircraft}"></i>Aircraft (heading-rotated)</div>`);
    if (this.show.vessels) items.push(`<div class="row"><i class="swatch" style="background:${COLORS.ais_live}"></i>Live AIS — ▲ moving, ● stationary</div>`);
    if (this.show.sar) items.push(`<div class="row"><i class="swatch" style="background:${COLORS.sar};transform:rotate(45deg) scale(.8)"></i>SAR ship detections</div>`);
    if (this.show.archive) items.push(`<div class="row"><i class="swatch" style="background:${COLORS.ais_hormuz}"></i>Hormuz AIS archive (stale)</div>`);
    if (this.show.heat) items.push(`<div class="row"><i class="swatch" style="border-radius:50%;background:${this.filter.cat === "total" ? COLORS.news : CAT_COLORS[this.filter.cat]}"></i>News events per 0.25° — ${this.filter.cat === "total" ? "all" : esc(CAT_LABELS[this.filter.cat])}</div>`);
    if (this.show.hotspots) items.push(`<div class="row"><i class="swatch" style="border-radius:50%;border:2px solid #f2a600"></i>Ranked news hotspots</div>`);
    if (items.length) s.push(`<div class="sec"><h4>Live layers</h4>${items.join("")}</div>`);
    return s.join("");
  }

  // ── Live panel ───────────────────────────────────────────────────────────
  render(root) {
    const vf = this.visibleFlights(), vv = this.visibleVessels();
    const src = this.meta.vessels?.sources || {};
    const tog = (k, label, color, count) => `<label class="toggle"><span class="lbl"><i class="swatch" style="background:${color}"></i>${label}
      <span class="muted small num">${count ?? ""}</span></span><span class="switch"><input type="checkbox" data-show="${k}" ${this.show[k] ? "checked" : ""}><span></span></span></label>`;
    const cats = ["total", ...(this.news?.categories || [])];
    root.innerHTML = `
      <div class="panel-section"><div class="panel-title"><h2>Live layers</h2><button class="btn sm" id="lv-reload">↻ Reload</button></div>
        <input type="search" id="lv-q" placeholder="Filter: callsign, registration, ship name, MMSI…" value="${esc(this.filter.q)}">
      </div>
      <div class="panel-section"><h3>Air</h3>
        ${tog("flights", "Aircraft", COLORS.aircraft, `${fmt.int(vf.length)} / ${fmt.int(this.flights.length)}`)}
        <div class="muted small">Source: ${esc(this.meta.flights?.source || "—")} · observed ${ago(this.meta.flights?.observed || this.meta.flights?.generated)}</div>
        <div class="field" style="margin-top:8px"><span>Altitude ${fmt.int(this.filter.altMin / 0.3048)}–${fmt.int(this.filter.altMax / 0.3048)} ft</span>
          <div class="grid2"><input type="range" id="lv-amin" min="0" max="15000" step="250" value="${this.filter.altMin}">
          <input type="range" id="lv-amax" min="0" max="15000" step="250" value="${this.filter.altMax}"></div></div>
        <label class="toggle"><span class="lbl">Include aircraft on the ground</span><span class="switch"><input type="checkbox" id="lv-gnd" ${this.filter.ground ? "checked" : ""}><span></span></span></label>
      </div>
      <div class="panel-section"><h3>Sea</h3>
        ${tog("vessels", "Live AIS", COLORS.ais_live, fmt.int(src.ais_live))}
        ${tog("sar", "Sentinel-1 SAR detections (Hormuz)", COLORS.sar, fmt.int(src.sar))}
        ${tog("archive", "Hormuz AIS archive", COLORS.ais_hormuz, fmt.int(src.ais_hormuz))}
        <div class="muted small">${this.meta.vessels?.archive?.last ? `Archive last updated ${esc(this.meta.vessels.archive.last.slice(0, 10))} (${ago(this.meta.vessels.archive.last)}) — not current positions.` : ""}
        SAR = radar returns of vessel-sized objects, independent of AIS transponders.</div>
      </div>
      <div class="panel-section"><h3>News events (GDELT)</h3>
        ${tog("heat", "Event density", COLORS.news, fmt.int(this.news?.precise_events))}
        ${tog("hotspots", "Ranked hotspots", "#f2a600", this.news?.hotspots?.length)}
        <label class="field" style="margin-top:6px"><span>Density by category</span><select id="lv-cat">${cats.map(c => `<option value="${c}" ${this.filter.cat === c ? "selected" : ""}>${c === "total" ? "All events" : esc(CAT_LABELS[c])}</option>`).join("")}</select></label>
        <label class="toggle"><span class="lbl">Only hotspots with ≥20% conflict events</span><span class="switch"><input type="checkbox" id="lv-conf" ${this.filter.conflictOnly ? "checked" : ""}><span></span></span></label>
      </div>
      <div class="panel-section"><h3>Watch areas</h3>
        ${tog("aois", "Satellite watch areas", "#f2a600", this.ctx.changeLab.aois.length)}
      </div>
      <div class="panel-section"><h3>Export what is visible</h3>
        <div class="row" style="flex-wrap:wrap">
          <button class="btn sm" data-exp="flights-csv">Aircraft CSV</button><button class="btn sm" data-exp="flights-geojson">Aircraft GeoJSON</button>
          <button class="btn sm" data-exp="vessels-csv">Vessels CSV</button><button class="btn sm" data-exp="vessels-geojson">Vessels GeoJSON</button>
          <button class="btn sm" data-exp="hotspots-geojson">Hotspots GeoJSON</button>
        </div>
      </div>`;
    $$("[data-show]", root).forEach(cb => cb.onchange = () => {
      this.show[cb.dataset.show] = cb.checked;
      if (cb.dataset.show === "aois") this.ctx.changeLab.aoiLayer[cb.checked ? "addTo" : "remove"](this.ctx.map);
      this.redraw(); this.render(root); this.ctx.saveLayers();
    });
    const q = $("#lv-q", root);
    q.oninput = () => { this.filter.q = q.value; this.redraw(); };
    q.onchange = () => this.render(root);
    const amin = $("#lv-amin", root), amax = $("#lv-amax", root);
    const onAlt = () => {
      this.filter.altMin = Math.min(+amin.value, +amax.value); this.filter.altMax = Math.max(+amin.value, +amax.value);
      amin.closest(".field").querySelector("span").textContent = `Altitude ${fmt.int(this.filter.altMin / 0.3048)}–${fmt.int(this.filter.altMax / 0.3048)} ft`;
      this.redraw();
    };
    amin.oninput = amax.oninput = onAlt;
    $("#lv-gnd", root).onchange = e => { this.filter.ground = e.target.checked; this.redraw(); this.render(root); };
    $("#lv-cat", root).onchange = e => { this.filter.cat = e.target.value; this.redraw(); };
    $("#lv-conf", root).onchange = e => { this.filter.conflictOnly = e.target.checked; this.redraw(); };
    $("#lv-reload", root).onclick = async () => { await this.ctx.refresh(); };
    $$("[data-exp]", root).forEach(b => b.onclick = () => {
      const [what, kind] = b.dataset.exp.split("-");
      const stamp = new Date().toISOString().slice(0, 16).replace(/[:T]/g, "");
      const objs = what === "flights" ? this.visibleFlights() : what === "vessels" ? this.visibleVessels()
        : (this.news?.hotspots || []).map(({ links, categories, places, ...h }) => ({ ...h, ...Object.fromEntries(Object.entries(categories || {}).map(([k, v]) => [`n_${k}`, v])) }));
      if (kind === "csv") download(`${what}_${stamp}.csv`, toCSV(objs), "text/csv");
      else download(`${what}_${stamp}.geojson`, toGeoJSON(objs), "application/geo+json");
    });
  }

  // ── drawer content ───────────────────────────────────────────────────────
  aircraftHTML(a) {
    return `<dl class="kv">
      <dt>Callsign</dt><dd>${esc(a.cs || "—")}</dd><dt>ICAO24</dt><dd class="mono">${esc(a.id)}</dd>
      ${a.reg ? `<dt>Registration</dt><dd>${esc(a.reg)}</dd>` : ""}${a.type ? `<dt>Type</dt><dd>${esc(a.type)}</dd>` : ""}
      ${a.country ? `<dt>Country of registry</dt><dd>${esc(a.country)}</dd>` : ""}
      <dt>Altitude</dt><dd>${a.gnd ? "on ground" : `${fmt.int((a.alt_m || 0) / 0.3048)} ft (${fmt.int(a.alt_m)} m)`}</dd>
      <dt>Ground speed</dt><dd>${fmt.int((a.spd_ms || 0) * 1.944)} kn</dd><dt>Track</dt><dd>${fmt.int(a.hdg)}°</dd>
      ${a.vr_ms ? `<dt>Vertical rate</dt><dd>${fmt.int(a.vr_ms * 196.85)} ft/min</dd>` : ""}${a.squawk ? `<dt>Squawk</dt><dd class="mono">${esc(a.squawk)}</dd>` : ""}
      <dt>Position</dt><dd class="mono">${fmt.ll(a.lat, a.lon, 3)}</dd>
      <dt>Snapshot</dt><dd>${esc(this.meta.flights?.source || "")} · ${ago(this.meta.flights?.observed)}</dd></dl>
      <div class="row" style="margin-top:12px;flex-wrap:wrap"><a class="btn sm" target="_blank" rel="noopener" href="https://globe.adsb.lol/?icao=${encodeURIComponent(a.id)}">Track on adsb.lol ↗</a>
      <a class="btn sm" target="_blank" rel="noopener" href="https://opensky-network.org/aircraft-profile?icao24=${encodeURIComponent(a.id)}">OpenSky profile ↗</a></div>`;
  }

  vesselHTML(v) {
    const isSar = v.src === "sar";
    return `<dl class="kv">
      ${isSar ? "" : `<dt>Name</dt><dd>${esc(v.name || "—")}</dd><dt>MMSI</dt><dd class="mono">${esc(v.id)}</dd>`}
      <dt>Source</dt><dd>${esc(SRC_LABEL[v.src] || v.src)}</dd>
      ${isSar ? `<dt>Est. length</dt><dd>${fmt.int(v.len_m)} m</dd><dt>Orientation</dt><dd>${fmt.int(v.hdg)}°</dd>` :
      `<dt>Status</dt><dd>${esc(NAV[v.status] || "—")}</dd><dt>Speed</dt><dd>${v.sog_kn == null ? "—" : fmt.num(v.sog_kn, 1) + " kn"}</dd><dt>Heading</dt><dd>${fmt.int(v.hdg)}°</dd>
      ${v.dest ? `<dt>Destination</dt><dd>${esc(v.dest)}</dd>` : ""}${v.len_m ? `<dt>Length</dt><dd>${fmt.int(v.len_m)} m</dd>` : ""}`}
      <dt>Position</dt><dd class="mono">${fmt.ll(v.lat, v.lon, 3)}</dd><dt>Observed</dt><dd>${esc((v.time || "").replace("T", " "))} UTC<br><span class="muted">${ago(v.time)}</span></dd></dl>
      ${isSar ? `<div class="callout info" style="margin-top:10px">A bright, vessel-sized radar return on open water from a Sentinel-1 pass. It may be a ship with AIS switched off, a platform or a false alarm.</div>` :
      `<div class="row" style="margin-top:12px"><a class="btn sm" target="_blank" rel="noopener" href="https://www.marinetraffic.com/en/ais/details/ships/mmsi:${encodeURIComponent(v.id)}">MarineTraffic ↗</a></div>`}
      ${v.src === "ais_hormuz" ? `<div class="callout" style="margin-top:10px">Archived position from a public Hormuz AIS dataset — may be months old.</div>` : ""}`;
  }
}
