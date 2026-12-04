// Change Lab: (A) pipeline analyses of watch areas, (B) live Sentinel imagery for any place,
// computed in the browser from Microsoft Planetary Computer tiles.
import { $, $$, esc, fmt, getJSON, histogram, divergingRGB, rgbCss, ago, download, hashState } from "./util.js";
import { DATA, PC_DATA, REPO } from "./config.js";

const OVERLAYS = [
  ["none", "None"],
  ["s2_baseline_tc", "S2 true colour — baseline"], ["s2_recent_tc", "S2 true colour — recent"],
  ["s2_baseline", "S2 false colour — baseline"], ["s2_recent", "S2 false colour — recent"],
  ["s1_baseline", "S1 radar — baseline"], ["s1_recent", "S1 radar — recent"],
  ["delta_ndvi", "ΔNDVI (vegetation)"], ["delta_nbr", "ΔNBR (burn index)"], ["delta_vv_db", "ΔVV (radar, dB)"],
  ["flags", "Strong-change flags"], ["classes", "K-means classes (recent)"],
];
const PAIRS = {   // swipe pairs: baseline ↔ recent
  s2_baseline_tc: "s2_recent_tc", s2_recent_tc: "s2_baseline_tc", s2_baseline: "s2_recent",
  s2_recent: "s2_baseline", s1_baseline: "s1_recent", s1_recent: "s1_baseline",
};

// An area with its own comparison windows (e.g. a pre-war baseline) says so in the list.
function ownWindows(x, idx) {
  const same = (w, v) => w?.start === v?.start && w?.end === v?.end;
  if (!x.baseline || (same(x.baseline, idx.baseline) && same(x.recent, idx.recent))) return "";
  return `<div class="m">${x.note ? `<b>${esc(x.note)}</b>: ` : ""}baseline ${esc(x.baseline.start)} → ${esc(x.baseline.end)} vs recent ${esc(x.recent?.start)} → ${esc(x.recent?.end)}</div>`;
}
const DELTA_META = {
  delta_ndvi: { label: "ΔNDVI", scheme: "RdYlGn", unit: "", d: 2, neg: "vegetation loss", pos: "vegetation gain" },
  delta_nbr: { label: "ΔNBR", scheme: "RdYlGn", unit: "", d: 2, neg: "burn / bare-soil signal", pos: "recovery" },
  delta_vv_db: { label: "ΔVV", scheme: "RdBu", unit: "dB", d: 1, neg: "backscatter fall", pos: "backscatter rise" },
};
const STATUS = {
  ok: ["good", "✓", "OK"], low_coverage: ["warning", "!", "Low coverage"], partial: ["warning", "!", "Partial"],
  low_overlap: ["critical", "✕", "No overlap"], missing_data: ["critical", "✕", "No scenes"], error: ["critical", "✕", "Error"],
};
export const statusBadge = s => { const [c, i, l] = STATUS[s] || ["", "?", s || "?"]; return `<span class="badge ${c}">${i} ${esc(l)}</span>`; };

// Live products (Planetary Computer mosaic tiles)
const LIVE = {
  truecolor: { label: "True colour", s2: true, q: () => "assets=visual&asset_bidx=visual%7C1%2C2%2C3&nodata=0" },
  falsecolor: { label: "False colour (NIR-R-G)", s2: true, q: off => `assets=B08&assets=B04&assets=B03&rescale=${off},${off + 4500}&nodata=0` },
  ndvi: { label: "NDVI", s2: true, q: off => `expression=${encodeURIComponent(`(B08_b1-B04_b1)/(B08_b1+B04_b1-${2 * off})`)}&rescale=-0.2,0.8&colormap_name=rdylgn&nodata=0` },
  sar: { label: "Radar VV (dB)", s2: false, q: () => `expression=${encodeURIComponent("10*log10(vv_b1)")}&rescale=-25,0&nodata=0` },
  dndvi: { label: "ΔNDVI (computed here)", diff: "ndvi" },
  dvv: { label: "ΔVV dB (computed here)", diff: "sar" },
};
// Raw (greyscale) encodings used for in-browser differencing: value = lo + g/255 * (hi - lo)
const RAW = {
  ndvi: { lo: -1, hi: 1, s2: true, q: off => `expression=${encodeURIComponent(`(B08_b1-B04_b1)/(B08_b1+B04_b1-${2 * off})`)}&rescale=-1,1&nodata=0`, range: 0.3, scheme: "RdYlGn" },
  sar: { lo: -30, hi: 5, s2: false, q: () => `expression=${encodeURIComponent("10*log10(vv_b1)")}&rescale=-30,5&nodata=0`, range: 6, scheme: "RdBu" },
};

export class ChangeLab {
  constructor(ctx) {
    this.ctx = ctx;               // {map, swipe, legend(), drawer, status}
    this.index = null;
    this.selected = null;
    this.overlay = "delta_ndvi";
    this.opacity = 0.8;
    this.compare = false;
    this.mode = "analyses";
    this.aoiLayer = L.layerGroup().addTo(ctx.map);
    this.imgLayers = [];
    this.grid = null;
    this.live = { product: "dndvi", cloud: 20, preset: "yoy", layers: [], ids: {} };
    const today = new Date();
    const iso = d => d.toISOString().slice(0, 10);
    const minus = (d, days) => new Date(d.getTime() - days * 864e5);
    const yago = d => new Date(Date.UTC(d.getUTCFullYear() - 1, d.getUTCMonth(), d.getUTCDate()));
    this.live.recent = { start: iso(minus(today, 30)), end: iso(today) };
    this.live.baseline = { start: iso(yago(minus(today, 30))), end: iso(yago(today)) };
    this.drawRect = null;
    ctx.map.on("mousemove", e => this._inspect(e));
  }

  async load() {
    try {
      this.index = await getJSON(`${DATA}/analyses/index.json`);
    } catch { this.index = { aois: [] }; }
    this.drawAOIs();
    return this.index;
  }

  get aois() { return this.index?.aois || []; }

  drawAOIs() {
    this.aoiLayer.clearLayers();
    for (const a of this.aois) {
      const [lon, lat] = a.center, h = a.half_size_deg;
      const b = a.bounds || [[lat - h, lon - h], [lat + h, lon + h]];
      const st = STATUS[a.status]?.[0];
      const color = st === "critical" ? "#dc3c3d" : "#f2a600";
      const r = L.rectangle(b, { color, weight: a.id === this.selected?.id ? 2.5 : 1.5, fill: true, fillOpacity: 0.04,
        dashArray: a.source === "hotspot" ? "4 4" : a.source === "request" ? "1 4" : null });
      r.bindTooltip(`<b>${esc(a.label)}</b><br>${esc(a.source)} · ${esc(STATUS[a.status]?.[2] || a.status)}`, { sticky: true });
      r.on("click", ev => { ev.originalEvent._handled = true; this.ctx.openPanel("change"); this.select(a.id, true); });
      r.addTo(this.aoiLayer);
    }
  }

  // ── selection & overlays ──────────────────────────────────────────────────
  async select(id, fly = false) {
    const a = this.aois.find(x => x.id === id);
    if (!a) return;
    this.selected = a;
    this.mode = "analyses";
    this.clearLive();
    hashState.write({ aoi: id });
    if (fly && a.bounds) this.ctx.map.flyToBounds(a.bounds, { padding: [40, 40], duration: 0.8 });
    if (a.layers && !a.layers[this.overlay]) this.overlay = a.layers.delta_ndvi ? "delta_ndvi" : Object.keys(a.layers)[0] || "none";
    this.drawAOIs();
    this.applyOverlay();
    this.grid = null;
    getJSON(`${DATA}/analyses/${a.id}/grid.json`).then(g => { this.grid = g; }).catch(() => {});
    this.meta = null;
    getJSON(`${DATA}/analyses/${a.id}/meta.json`).then(m => { this.meta = m; this.ctx.rerender("change"); }).catch(() => {});
    this.ctx.rerender("change");
  }

  clearImages() {
    this.imgLayers.forEach(l => l.remove());
    this.imgLayers = [];
    this.ctx.swipe.disable();
  }

  applyOverlay() {
    this.clearImages();
    const a = this.selected;
    if (!a || !a.layers || this.overlay === "none" || !a.layers[this.overlay] || !a.bounds) { this.ctx.updateLegend(); return; }
    const url = f => `${DATA}/analyses/${a.id}/${f}`;
    const pair = PAIRS[this.overlay];
    if (this.compare && pair && a.layers[pair]) {
      const base = this.overlay.includes("baseline") ? this.overlay : pair;
      const rec = this.overlay.includes("baseline") ? pair : this.overlay;
      this.imgLayers.push(L.imageOverlay(url(a.layers[base]), a.bounds, { pane: "cmpLeft", opacity: this.opacity }).addTo(this.ctx.map));
      this.imgLayers.push(L.imageOverlay(url(a.layers[rec]), a.bounds, { pane: "cmpRight", opacity: this.opacity }).addTo(this.ctx.map));
      this.ctx.swipe.enable(`Baseline ${a.baseline?.start?.slice(0, 7) || ""}`, `Recent ${a.recent?.start?.slice(0, 7) || ""}`);
    } else {
      this.imgLayers.push(L.imageOverlay(url(a.layers[this.overlay]), a.bounds, { opacity: this.opacity, className: "pixelated" }).addTo(this.ctx.map));
    }
    this.ctx.updateLegend();
  }

  legendHTML() {
    if (this.mode === "live" && this.live.layers.length) {
      const p = LIVE[this.live.product];
      if (p.diff) {
        const r = RAW[p.diff];
        const ramp = [...Array(11)].map((_, i) => rgbCss(divergingRGB(-1 + i / 5, r.scheme))).join(",");
        return `<div class="sec"><h4>${esc(p.label)}</h4><div class="ramp" style="background:linear-gradient(90deg,${ramp})"></div>
          <div class="ramp-labels"><span>−${r.range}</span><span>0</span><span>+${r.range}</span></div>
          <div class="muted small" style="margin-top:4px">Recent minus baseline. Clouds are not masked in live tiles.</div></div>`;
      }
      return `<div class="sec"><h4>${esc(p.label)}</h4><div class="muted small">Live Sentinel mosaic · least-cloudy first</div></div>`;
    }
    const a = this.selected;
    if (!a || this.overlay === "none" || !a.layers?.[this.overlay]) return "";
    const dm = DELTA_META[this.overlay];
    if (dm) {
      const rng = this.index?.ranges?.[this.overlay] ?? 0.3;
      const ramp = [...Array(11)].map((_, i) => rgbCss(divergingRGB(-1 + i / 5, dm.scheme))).join(",");
      return `<div class="sec"><h4>${dm.label} ${dm.unit ? "(" + dm.unit + ")" : ""} · ${esc(a.label)}</h4>
        <div class="ramp" style="background:linear-gradient(90deg,${ramp})"></div>
        <div class="ramp-labels"><span>−${rng} ${dm.neg}</span><span>+${rng}</span></div>
        <div class="muted small">${dm.pos} → right · fixed scale, comparable across areas</div></div>`;
    }
    if (this.overlay === "flags") {
      return `<div class="sec"><h4>Strong-change flags</h4>${(this.index?.flag_defs || []).map(f =>
        `<div class="row"><i class="swatch" style="background:${f.color}"></i>${esc(f.label)}</div>`).join("")}
        <div class="muted small" style="margin-top:4px">Extreme for this area, large in absolute terms, ≥ 0.5 ha patches</div></div>`;
    }
    if (this.overlay === "classes" && this.meta?.classes) {
      return `<div class="sec"><h4>K-means classes (unsupervised)</h4>${this.meta.classes.map(c =>
        `<div class="row"><i class="swatch" style="background:${c.color}"></i>Class ${c.class} · NDVI ${fmt.num(c.ndvi, 2)} · VV ${fmt.num(c.vv_db, 1)} dB · ${fmt.pct(c.frac)}</div>`).join("")}</div>`;
    }
    const lbl = OVERLAYS.find(o => o[0] === this.overlay)?.[1];
    return `<div class="sec"><h4>${esc(lbl)}</h4><div class="muted small">${esc(a.label)}${this.compare ? " · swipe to compare" : ""}</div></div>`;
  }

  _inspect(e) {
    const sb = $("#sb-pixel");
    if (this.mode !== "analyses" || !this.grid || !this.selected?.bounds) { sb.textContent = ""; return; }
    const [[s, w], [n, ea]] = this.grid.bounds;
    const { lat, lng } = e.latlng;
    if (lat < s || lat > n || lng < w || lng > ea) { sb.textContent = ""; return; }
    const parts = [];
    for (const k of ["delta_ndvi", "delta_nbr", "delta_vv_db"]) {
      const g = this.grid[k];
      if (!g) continue;
      const r = Math.min(g.length - 1, Math.floor(((n - lat) / (n - s)) * g.length));
      const c = Math.min(g[0].length - 1, Math.floor(((lng - w) / (ea - w)) * g[0].length));
      parts.push(`${DELTA_META[k].label} ${fmt.signed(g[r][c], DELTA_META[k].d + 1)}`);
    }
    sb.textContent = parts.join("  ·  ");
  }

  // ── live imagery (any place) ──────────────────────────────────────────────
  async mosaicId(collection, win) {
    const key = `${collection}|${win.start}|${win.end}|${collection.includes("2") ? this.live.cloud : ""}`;
    if (this.live.ids[key]) return this.live.ids[key];
    const args = [
      { op: "=", args: [{ property: "collection" }, collection] },
      { op: "anyinteracts", args: [{ property: "datetime" }, { interval: [`${win.start}T00:00:00Z`, `${win.end}T23:59:59Z`] }] },
    ];
    const s2 = collection === "sentinel-2-l2a";
    if (s2) args.push({ op: "<=", args: [{ property: "eo:cloud_cover" }, Number(this.live.cloud)] });
    const body = { "filter-lang": "cql2-json", filter: { op: "and", args },
      sortby: s2 ? [{ field: "eo:cloud_cover", direction: "asc" }] : [{ field: "datetime", direction: "desc" }] };
    const r = await fetch(`${PC_DATA}/mosaic/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    if (!r.ok) throw new Error(`Planetary Computer: HTTP ${r.status}`);
    const j = await r.json();
    return (this.live.ids[key] = j.id || j.searchid);
  }

  tileURL(id, collection, query) {
    return `${PC_DATA}/mosaic/${id}/tiles/WebMercatorQuad/{z}/{x}/{y}@1x.png?collection=${collection}&${query}`;
  }

  clearLive() {
    this.live.layers.forEach(l => l.remove());
    this.live.layers = [];
    if (this.mode === "live") this.ctx.swipe.disable();
  }

  async showLive() {
    this.mode = "live";
    this.clearImages();
    this.clearLive();
    const p = LIVE[this.live.product];
    const map = this.ctx.map;
    const off = d => (d >= "2022-01-25" ? 1000 : 0);    // S2 processing baseline 04.00 DN offset
    this.ctx.toast("Registering Sentinel mosaics…");
    try {
      if (p.diff) {
        const raw = RAW[p.diff];
        const col = raw.s2 ? "sentinel-2-l2a" : "sentinel-1-rtc";
        const [ib, ir] = await Promise.all([this.mosaicId(col, this.live.baseline), this.mosaicId(col, this.live.recent)]);
        const ub = this.tileURL(ib, col, raw.q(off(this.live.baseline.start)));
        const ur = this.tileURL(ir, col, raw.q(off(this.live.recent.start)));
        this.live.layers.push(new DiffLayer({ ub, ur, raw, minZoom: 9, maxNativeZoom: 15, opacity: this.opacity }).addTo(map));
      } else {
        const col = p.s2 ? "sentinel-2-l2a" : "sentinel-1-rtc";
        const [ib, ir] = await Promise.all([this.mosaicId(col, this.live.baseline), this.mosaicId(col, this.live.recent)]);
        const opts = { minZoom: 8, maxNativeZoom: 16, maxZoom: 19, crossOrigin: true, opacity: 1,
          attribution: 'Sentinel data: Copernicus / <a href="https://planetarycomputer.microsoft.com">Microsoft Planetary Computer</a>' };
        this.live.layers.push(L.tileLayer(this.tileURL(ib, col, p.q(off(this.live.baseline.start))), { ...opts, pane: "cmpLeft" }).addTo(map));
        this.live.layers.push(L.tileLayer(this.tileURL(ir, col, p.q(off(this.live.recent.start))), { ...opts, pane: "cmpRight" }).addTo(map));
        this.ctx.swipe.enable(`Baseline ${this.live.baseline.start} → ${this.live.baseline.end}`, `Recent ${this.live.recent.start} → ${this.live.recent.end}`);
      }
      this.ctx.toast(map.getZoom() < 9 ? "Zoom in to level 9+ to load imagery" : "Loading tiles…", 2500);
    } catch (err) {
      this.ctx.toast(`Live imagery failed: ${err.message}`, 5000);
    }
    this.ctx.updateLegend();
  }

  setPreset(p) {
    this.live.preset = p;
    const iso = d => d.toISOString().slice(0, 10);
    const today = new Date();
    const minus = (d, days) => new Date(d.getTime() - days * 864e5);
    const yago = d => new Date(Date.UTC(d.getUTCFullYear() - 1, d.getUTCMonth(), d.getUTCDate()));
    if (p === "yoy") {
      this.live.recent = { start: iso(minus(today, 30)), end: iso(today) };
      this.live.baseline = { start: iso(yago(minus(today, 30))), end: iso(yago(today)) };
    } else if (p === "mom") {
      this.live.recent = { start: iso(minus(today, 30)), end: iso(today) };
      this.live.baseline = { start: iso(minus(today, 60)), end: iso(minus(today, 31)) };
    } else if (p === "war") {
      this.live.baseline = { start: "2026-01-01", end: "2026-02-25" };
      this.live.recent = { start: iso(minus(today, 45)), end: iso(today) };
    }
  }

  // ── area drawing & analysis requests ─────────────────────────────────────
  startDraw() {
    const map = this.ctx.map;
    this.ctx.toast("Drag on the map to draw an area (Esc to cancel)", 4000);
    map.getContainer().classList.add("draw-hint");
    map.dragging.disable();
    let start = null, rect = null;
    const down = e => { start = e.latlng; rect = L.rectangle([start, start], { color: "#f2a600", weight: 2, dashArray: "5 4" }).addTo(map); };
    const move = e => { if (start && rect) rect.setBounds([start, e.latlng]); };
    const up = e => {
      if (!start) return;
      finish();
      const b = L.latLngBounds(start, e.latlng);
      if (this.drawRect) this.drawRect.remove();
      this.drawRect = rect;
      this.drawn = b;
      this.ctx.rerender("change");
    };
    const finish = () => {
      map.off("mousedown", down); map.off("mousemove", move); map.off("mouseup", up);
      map.dragging.enable(); map.getContainer().classList.remove("draw-hint");
      document.removeEventListener("keydown", esc_);
    };
    const esc_ = ev => { if (ev.key === "Escape") { finish(); rect?.remove(); } };
    map.on("mousedown", down); map.on("mousemove", move); map.on("mouseup", up);
    document.addEventListener("keydown", esc_);
  }

  requestURL(center, half, label) {
    const [lat, lon] = center;
    const body = [
      "Please run a full Sentinel-1/2 change analysis for this area.",
      "", "```yaml",
      `label: ${label || `Area ${lat.toFixed(3)}, ${lon.toFixed(3)}`}`,
      `lat: ${lat.toFixed(4)}`, `lon: ${lon.toFixed(4)}`, `half_size_deg: ${half.toFixed(3)}`,
      `baseline: {start: "${this.live.baseline.start}", end: "${this.live.baseline.end}"}`,
      `recent: {start: "${this.live.recent.start}", end: "${this.live.recent.end}"}`,
      "```", "", "_Requests from the repository owner or collaborators run automatically; results appear in the Change Lab._",
    ].join("\n");
    const q = new URLSearchParams({ title: `Analysis request: ${label || `${lat.toFixed(3)}, ${lon.toFixed(3)}`}`, labels: "analysis-request", body });
    return `https://github.com/${REPO}/issues/new?${q}`;
  }

  // ── panel ────────────────────────────────────────────────────────────────
  render(root) {
    const idx = this.index;
    const tabs = `<div class="seg" style="margin-bottom:12px">
      <button data-mode="analyses" class="${this.mode === "analyses" ? "on" : ""}">Watch-area analyses</button>
      <button data-mode="live" class="${this.mode === "live" ? "on" : ""}">Live imagery · any place</button></div>`;
    root.innerHTML = `<div class="panel-section"><div class="panel-title"><h2>Change Lab</h2>
      <span class="muted small">${idx?.generated ? "run " + ago(idx.generated) : ""}</span></div>${tabs}
      <div id="cl-body"></div></div>`;
    $$("[data-mode]", root).forEach(b => b.onclick = () => {
      this.mode = b.dataset.mode;
      if (this.mode === "live") { this.clearImages(); } else { this.clearLive(); this.applyOverlay(); }
      this.ctx.updateLegend();
      this.render(root);
    });
    const body = $("#cl-body", root);
    if (this.mode === "live") this._renderLive(body); else this._renderAnalyses(body);
  }

  _renderAnalyses(body) {
    const idx = this.index;
    if (!this.aois.length) {
      body.innerHTML = `<div class="callout info">No pipeline analyses published yet. Run the GitHub Actions workflow
        <a href="https://github.com/${REPO}/actions/workflows/analysis.yml" target="_blank" rel="noopener">Satellite change analysis</a>. Meanwhile, use <b>Live imagery</b>.</div>`;
      return;
    }
    const a = this.selected;
    const list = this.aois.map(x => {
      const s = x.summary || {};
      const flagFrac = x.flag_any_frac ?? (x.flags || []).reduce((t, f) => t + (f.frac || 0), 0);
      return `<div class="item ${a?.id === x.id ? "selected" : ""}" data-aoi="${esc(x.id)}">
        <div class="t"><span>${esc(x.label)}</span>${statusBadge(x.status)}</div>
        <div class="m">${esc(x.source)} · ΔNDVI ${fmt.signed(s.delta_ndvi?.mean, 3)} · ΔVV ${fmt.signed(s.delta_vv_db?.mean, 2)} dB${x.flags ? ` · flagged ${fmt.pct(flagFrac, 1)}` : ""}</div>${ownWindows(x, idx)}</div>`;
    }).join("");
    body.innerHTML = `<div class="muted small" style="margin-bottom:8px">Baseline <b>${esc(idx.baseline?.start)} → ${esc(idx.baseline?.end)}</b> vs recent
      <b>${esc(idx.recent?.start)} → ${esc(idx.recent?.end)}</b> (${idx.mode === "auto" ? "same dates one year apart" : "fixed windows"}).</div>
      <div class="list">${list}</div><div id="cl-detail"></div>`;
    $$("[data-aoi]", body).forEach(el => el.onclick = () => this.select(el.dataset.aoi, true));
    if (a) this._renderDetail($("#cl-detail", body), a);
  }

  _renderDetail(el, a) {
    const m = this.meta && this.meta.id === a.id ? this.meta : null;
    const radios = OVERLAYS.map(([k, l]) => {
      const ok = k === "none" || a.layers?.[k];
      return `<label class="${ok ? "" : "disabled"}"><input type="radio" name="ov" value="${k}" ${this.overlay === k ? "checked" : ""} ${ok ? "" : "disabled"}> ${l}</label>`;
    }).join("");
    const canCompare = !!PAIRS[this.overlay];
    const st = m?.stats || {};
    const statRows = Object.entries(DELTA_META).map(([k, d]) => st[k] ? `<tr><td>${d.label}${d.unit ? " (" + d.unit + ")" : ""}</td>
      <td class="r">${fmt.signed(st[k].mean, d.d + 1)}</td><td class="r">${fmt.signed(st[k].p05, d.d)}</td><td class="r">${fmt.signed(st[k].p95, d.d)}</td><td class="r">${fmt.pct(st[k].valid_frac)}</td></tr>` : "").join("");
    const scenes = m?.scenes ? Object.entries(m.scenes).map(([k, v]) => `<details><summary>${k.replace("_", " ")} — ${v.length} scene(s)</summary>
      <table class="tbl"><tr><th>Date</th><th>Scene</th><th class="r">Cloud</th></tr>${v.map(s => `<tr><td class="mono">${esc(s.datetime.slice(0, 10))}</td>
      <td class="mono small" title="${esc(s.id)}">${esc(s.id.slice(0, 26))}…</td><td class="r">${s.cloud ?? "—"}</td></tr>`).join("")}</table></details>`).join("") : "";
    el.innerHTML = `<div style="margin-top:14px">
      <h3>Map overlay</h3>
      <div class="radio-list">${radios}</div>
      <div class="grid2" style="margin-top:8px;align-items:center">
        <label class="toggle" style="padding:0"><span class="lbl">Swipe compare</span><span class="switch"><input type="checkbox" id="cl-compare" ${this.compare ? "checked" : ""} ${canCompare ? "" : "disabled"}><span></span></span></label>
        <div class="field"><span>Opacity ${Math.round(this.opacity * 100)}%</span><input type="range" id="cl-op" min="0.1" max="1" step="0.05" value="${this.opacity}"></div>
      </div>
      ${a.status !== "ok" ? `<div class="callout" style="margin-top:10px">${statusBadge(a.status)} ${a.status === "low_overlap" ? "Baseline and recent images barely overlap — statistics are not meaningful." :
        a.status === "low_coverage" ? "Less than half of the area has valid pixels in both windows (clouds or gaps)." : esc(m?.error || (m?.missing || []).join(", ") || "")}</div>` : ""}
      <h3 style="margin-top:14px">Change statistics</h3>
      ${statRows ? `<table class="tbl"><tr><th></th><th class="r">Mean</th><th class="r">P5</th><th class="r">P95</th><th class="r">Valid</th></tr>${statRows}</table>` : '<div class="muted small">Loading…</div>'}
      ${DELTA_META[this.overlay] && st[this.overlay]?.hist ? `<h3 style="margin-top:14px">${DELTA_META[this.overlay].label} distribution</h3><div id="cl-hist"></div>` : ""}
      ${m?.flags ? `<h3 style="margin-top:14px">Strong-change flags</h3><table class="tbl">${m.flags.map(f => `<tr><td><i class="swatch" style="background:${f.color}"></i> ${esc(f.label)}</td><td class="r">${fmt.pct(f.frac, 2)}</td></tr>`).join("")}
        ${m.flag_any_frac != null ? `<tr><td><b>Any flag</b></td><td class="r"><b>${fmt.pct(m.flag_any_frac, 2)}</b></td></tr>` : ""}</table>
        ${m.flag_rule ? `<div class="muted small" style="margin-top:4px">Flagged = robust z &gt; ${m.flag_rule.robust_z} <i>and</i> ΔNDVI/ΔNBR ≤ ${m.flag_rule.min_change.ndvi} or |ΔVV| ≥ ${m.flag_rule.min_change.vv} dB, in patches ≥ ${m.flag_rule.min_patch_ha} ha${m.flag_rule.cropland_excluded ? `, outside cropland (${m.flag_rule.cropland_source}${m.cropland_frac != null ? `, ${fmt.pct(m.cropland_frac)} of land here` : ""}), so crop rotation isn't flagged${m.cropland_mask_off_zones?.length ? ` (except inside ${m.cropland_mask_off_zones.join(", ")}, where damage to farmland is flagged)` : ""}; the Δ layers still show cropland` : m.flag_rule.cropland_mask_setting === "off" ? "; the cropland mask is <b>off</b> for this area, so damage to farmland is flagged (and so is crop rotation)" : ""}. Shares are of land pixels.</div>` : ""}` : ""}
      ${m?.water_frac ? `<div class="muted small" style="margin-top:8px">Water (${fmt.pct(m.water_frac)} of the area, from the Sentinel-2 scene classification) is excluded from all change layers and statistics.</div>` : ""}
      ${m?.levels ? `<div class="muted small" style="margin-top:8px">Mean NDVI ${fmt.num(m.levels.ndvi.baseline, 3)} → ${fmt.num(m.levels.ndvi.recent, 3)} · NDBI ${fmt.num(m.levels.ndbi.baseline, 3)} → ${fmt.num(m.levels.ndbi.recent, 3)}</div>` : ""}
      <h3 style="margin-top:14px">Provenance</h3>
      <div class="muted small">Grid ${m?.params?.resolution_deg ?? "—"}° · cloud &lt; ${m?.params?.cloud_cover_max ?? "—"}% · SCL cloud/shadow mask · fingerprint <span class="mono">${esc(m?.fingerprint || "")}</span> · ${esc(m?.version || "")}</div>
      ${scenes}
      <div class="row" style="margin-top:10px;flex-wrap:wrap">
        <a class="btn sm" href="${DATA}/analyses/${a.id}/meta.json" download>meta.json</a>
        <a class="btn sm" href="${DATA}/analyses/summary.csv" download>summary.csv (all)</a>
        <button class="btn sm" id="cl-live-here">Live imagery here</button>
      </div>
      <div class="callout" style="margin-top:12px">Pixel values under the cursor appear in the status bar. Differences describe image change only — not its cause.</div>
    </div>`;
    $$("input[name=ov]", el).forEach(r => r.onchange = () => { this.overlay = r.value; if (!PAIRS[this.overlay]) this.compare = false; this.applyOverlay(); this._renderDetail(el, a); });
    $("#cl-compare", el).onchange = e => { this.compare = e.target.checked; this.applyOverlay(); };
    $("#cl-op", el).oninput = e => { this.opacity = +e.target.value; this.imgLayers.forEach(l => l.setOpacity(this.opacity)); e.target.previousElementSibling.textContent = `Opacity ${Math.round(this.opacity * 100)}%`; };
    $("#cl-live-here", el).onclick = () => { this.mode = "live"; this.clearImages(); this.ctx.map.fitBounds(a.bounds); this.ctx.rerender("change"); this.showLive(); };
    const h = $("#cl-hist", el);
    if (h) {
      const d = DELTA_META[this.overlay], s = st[this.overlay];
      histogram(h, s.hist, s.hist_range, { colorAt: v => rgbCss(divergingRGB(v / s.hist_range[1], d.scheme)), fmtV: v => v.toFixed(d.d), unit: d.unit });
    }
  }

  _renderLive(body) {
    const L_ = this.live;
    const prods = Object.entries(LIVE).map(([k, p]) => `<label><input type="radio" name="lp" value="${k}" ${L_.product === k ? "checked" : ""}> ${p.label}</label>`).join("");
    const drawn = this.drawn;
    body.innerHTML = `<div class="callout info" style="margin-bottom:10px">Sentinel-2 and Sentinel-1 mosaics streamed from Microsoft Planetary Computer for
      wherever the map is. Δ products are computed in your browser. Zoom to level 9+.</div>
      <h3>Product</h3><div class="radio-list">${prods}</div>
      <h3 style="margin-top:12px">Comparison windows</h3>
      <div class="seg" style="margin-bottom:8px">
        <button data-preset="yoy" class="${L_.preset === "yoy" ? "on" : ""}" title="Last 30 days vs same dates last year">Year-on-year</button>
        <button data-preset="mom" class="${L_.preset === "mom" ? "on" : ""}" title="Last 30 days vs previous 30 days">Month-on-month</button>
        <button data-preset="war" class="${L_.preset === "war" ? "on" : ""}" title="Jan–Feb 2026 vs last 45 days">Pre-Feb 28</button></div>
      <div class="grid2">
        <label class="field"><span>Baseline start</span><input type="date" id="lb0" value="${L_.baseline.start}"></label>
        <label class="field"><span>Baseline end</span><input type="date" id="lb1" value="${L_.baseline.end}"></label>
        <label class="field"><span>Recent start</span><input type="date" id="lr0" value="${L_.recent.start}"></label>
        <label class="field"><span>Recent end</span><input type="date" id="lr1" value="${L_.recent.end}"></label>
      </div>
      <div class="field" style="margin-top:8px"><span>Max scene cloud cover (S2): <b id="lcv">${L_.cloud}%</b></span><input type="range" id="lc" min="5" max="80" step="5" value="${L_.cloud}"></div>
      <div class="field" style="margin-top:8px"><span>Opacity ${Math.round(this.opacity * 100)}%</span><input type="range" id="lop" min="0.1" max="1" step="0.05" value="${this.opacity}"></div>
      <div class="row" style="margin-top:10px"><button class="btn primary block" id="lgo">Show imagery</button><button class="btn" id="lclear">Clear</button></div>
      <div id="lerr" class="small" style="color:var(--critical);margin-top:6px"></div>
      <h3 style="margin-top:16px">Request a full analysis</h3>
      <div class="muted small" style="margin-bottom:6px">Draw an area (or use the map centre) to queue a cloud-masked pipeline run with statistics, flags and classes.
        Requests are GitHub issues; they run automatically for the repository's collaborators.</div>
      <div class="row"><button class="btn" id="ldraw">Draw area</button>
        <a class="btn ${drawn ? "primary" : ""}" id="lreq" target="_blank" rel="noopener">Request for ${drawn ? "drawn area" : "map centre"}</a></div>`;
    $$("input[name=lp]", body).forEach(r => r.onchange = () => { L_.product = r.value; });
    $$("[data-preset]", body).forEach(b => b.onclick = () => { this.setPreset(b.dataset.preset); this._renderLive(body); });
    const err = $("#lerr", body);
    const readDates = () => {
      const v = id => $(id, body).value;
      const nb = { start: v("#lb0"), end: v("#lb1") }, nr = { start: v("#lr0"), end: v("#lr1") };
      if (!nb.start || !nb.end || !nr.start || !nr.end) return "All four dates are required.";
      if (nb.start > nb.end || nr.start > nr.end) return "Each window must start before it ends.";
      if (nb.end >= nr.start) return "The baseline window must end before the recent window starts.";
      if (nr.start < "2015-06-23") return "Sentinel-2 data start in mid-2015.";
      L_.baseline = nb; L_.recent = nr; L_.preset = "custom";
      return null;
    };
    $("#lc", body).oninput = e => { L_.cloud = +e.target.value; $("#lcv", body).textContent = `${L_.cloud}%`; };
    $("#lop", body).oninput = e => { this.opacity = +e.target.value; e.target.previousElementSibling.textContent = `Opacity ${Math.round(this.opacity * 100)}%`; L_.layers.forEach(l => l.setOpacity?.(this.opacity)); };
    $("#lgo", body).onclick = () => { const m = readDates(); err.textContent = m || ""; if (!m) this.showLive(); };
    $("#lclear", body).onclick = () => { this.clearLive(); this.ctx.swipe.disable(); this.ctx.updateLegend(); };
    $("#ldraw", body).onclick = () => this.startDraw();
    const req = $("#lreq", body);
    const setReq = () => {
      if (drawn) {
        const c = drawn.getCenter();
        const half = Math.min(0.25, Math.max(0.02, Math.max(drawn.getNorth() - drawn.getSouth(), drawn.getEast() - drawn.getWest()) / 2));
        req.href = this.requestURL([c.lat, c.lng], half);
      } else {
        const c = this.ctx.map.getCenter();
        req.href = this.requestURL([c.lat, c.lng], 0.1);
      }
    };
    setReq();
    req.onmouseenter = setReq;
    req.onfocus = setReq;
  }
}

// GridLayer that differences two greyscale-encoded tiles pixel by pixel.
const DiffLayer = L.GridLayer.extend({
  initialize(opts) { L.setOptions(this, opts); },
  createTile(coords, done) {
    const tile = document.createElement("canvas");
    tile.width = tile.height = 256;
    const { ub, ur, raw } = this.options;
    const sub = u => u.replace("{z}", coords.z).replace("{x}", coords.x).replace("{y}", coords.y);
    const load = u => new Promise((res, rej) => { const im = new Image(); im.crossOrigin = "anonymous"; im.onload = () => res(im); im.onerror = rej; im.src = sub(u); });
    Promise.all([load(ub), load(ur)]).then(([a, b]) => {
      const off = document.createElement("canvas"); off.width = off.height = 256;
      const c = off.getContext("2d", { willReadFrequently: true });
      c.drawImage(a, 0, 0, 256, 256); const da = c.getImageData(0, 0, 256, 256).data;
      c.clearRect(0, 0, 256, 256);
      c.drawImage(b, 0, 0, 256, 256); const db = c.getImageData(0, 0, 256, 256).data;
      const ctx = tile.getContext("2d");
      const out = ctx.createImageData(256, 256);
      const span = raw.hi - raw.lo;
      for (let i = 0; i < da.length; i += 4) {
        if (da[i + 3] < 128 || db[i + 3] < 128) continue;
        const d = ((db[i] - da[i]) / 255) * span;
        const t = Math.max(-1, Math.min(1, d / raw.range));
        const rgb = divergingRGB(t, raw.scheme);
        out.data[i] = rgb[0]; out.data[i + 1] = rgb[1]; out.data[i + 2] = rgb[2];
        out.data[i + 3] = Math.round(70 + 185 * Math.min(1, Math.abs(t) * 1.6));
      }
      ctx.putImageData(out, 0, 0);
      done(null, tile);
    }).catch(e => done(e, tile));
    return tile;
  },
});
