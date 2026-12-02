// Shared helpers: data loading, formatting, URL state, small SVG charts, downloads.

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

export async function getJSON(url, { bust = true } = {}) {
  const u = bust ? `${url}${url.includes("?") ? "&" : "?"}t=${Math.floor(Date.now() / 60000)}` : url;
  const r = await fetch(u, { cache: "no-cache" });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

/** Turn {fields, rows} compact tables into objects. */
export function rowsToObjects(t) {
  if (!t || !t.fields || !t.rows) return [];
  const f = t.fields;
  return t.rows.map(r => { const o = {}; f.forEach((k, i) => (o[k] = r[i])); return o; });
}

export const fmt = {
  int: v => (v == null || isNaN(v) ? "—" : Math.round(v).toLocaleString("en-US")),
  num: (v, d = 2) => (v == null || isNaN(v) ? "—" : Number(v).toFixed(d)),
  signed: (v, d = 3) => (v == null || isNaN(v) ? "—" : (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(d)),
  pct: (v, d = 0) => (v == null || isNaN(v) ? "—" : (v * 100).toFixed(d) + "%"),
  ll: (lat, lon, d = 4) => `${Math.abs(lat).toFixed(d)}°${lat >= 0 ? "N" : "S"} ${Math.abs(lon).toFixed(d)}°${lon >= 0 ? "E" : "W"}`,
};

export function parseTime(s) {
  if (!s) return null;
  let t = String(s).trim().replace(" ", "T");
  if (!/[zZ]|[+-]\d\d:?\d\d$/.test(t)) t += "Z";
  const d = new Date(t);
  return isNaN(d) ? null : d;
}

export function ago(s) {
  const d = s instanceof Date ? s : parseTime(s);
  if (!d) return "—";
  const sec = (Date.now() - d.getTime()) / 1000;
  if (sec < 0) return "just now";
  if (sec < 90) return `${Math.round(sec)} s ago`;
  if (sec < 5400) return `${Math.round(sec / 60)} min ago`;
  if (sec < 172800) return `${Math.round(sec / 3600)} h ago`;
  return `${Math.round(sec / 86400)} d ago`;
}

/** Freshness → status class for a feed with expected update period (minutes). */
export function freshness(s, periodMin) {
  const d = s instanceof Date ? s : parseTime(s);
  if (!d) return "critical";
  const m = (Date.now() - d.getTime()) / 60000;
  if (m <= periodMin * 2.5) return "good";
  if (m <= periodMin * 8) return "warning";
  return "critical";
}

// ── URL hash state ───────────────────────────────────────────────────────────
export const hashState = {
  read() {
    const o = {};
    location.hash.replace(/^#/, "").split("&").filter(Boolean).forEach(kv => {
      const [k, v] = kv.split("=");
      o[decodeURIComponent(k)] = decodeURIComponent(v ?? "");
    });
    return o;
  },
  write(patch) {
    const o = { ...this.read(), ...patch };
    Object.keys(o).forEach(k => (o[k] === null || o[k] === undefined || o[k] === "") && delete o[k]);
    const h = Object.entries(o).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    history.replaceState(null, "", h ? `#${h}` : location.pathname + location.search);
  },
};

// ── downloads ────────────────────────────────────────────────────────────────
export function download(name, text, type = "application/json") {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type }));
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
}

export function toCSV(objs, cols) {
  cols = cols || [...new Set(objs.flatMap(o => Object.keys(o)))];
  const q = v => (v == null ? "" : /[",\n]/.test(String(v)) ? `"${String(v).replace(/"/g, '""')}"` : String(v));
  return [cols.join(","), ...objs.map(o => cols.map(c => q(o[c])).join(","))].join("\n");
}

export function toGeoJSON(objs) {
  return JSON.stringify({
    type: "FeatureCollection",
    features: objs.filter(o => o.lat != null && o.lon != null).map(o => ({
      type: "Feature", geometry: { type: "Point", coordinates: [o.lon, o.lat] },
      properties: Object.fromEntries(Object.entries(o).filter(([k]) => k !== "lat" && k !== "lon")),
    })),
  });
}

// ── tiny SVG charts (single axis, thin marks, hover tooltips) ────────────────
const NS = "http://www.w3.org/2000/svg";
function el(tag, attrs = {}, parent) {
  const e = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  if (parent) parent.appendChild(e);
  return e;
}
function tipFor(container) {
  let tip = container.querySelector(".tip");
  if (!tip) { tip = document.createElement("div"); tip.className = "tip hidden"; container.appendChild(tip); }
  return tip;
}
function showTip(container, tip, x, y, html) {
  tip.innerHTML = html; tip.classList.remove("hidden");
  tip.style.left = `${x}px`; tip.style.top = `${y}px`;
}
function niceMax(v) {
  if (!(v > 0)) return 1;
  const p = Math.pow(10, Math.floor(Math.log10(v)));
  const n = v / p;
  return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * p;
}

/** Horizontal bars, one series. items: [{label, value, title?}] */
export function hbar(container, items, { color = "var(--series-1)", fmtV = fmt.int, max } = {}) {
  container.classList.add("chart");
  container.innerHTML = "";
  const rowH = 20, labelW = 108, W = 320, H = items.length * rowH;
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img" }, container);
  const m = max ?? niceMax(Math.max(...items.map(d => d.value), 0));
  const bw = W - labelW - 50;
  const tip = tipFor(container);
  items.forEach((d, i) => {
    const y = i * rowH;
    const t = el("text", { x: labelW - 6, y: y + 14, "text-anchor": "end", class: "lbl" }, svg);
    t.textContent = d.label.length > 17 ? d.label.slice(0, 16) + "…" : d.label;
    const w = Math.max(2, (d.value / m) * bw);
    el("rect", { x: labelW, y: y + 4, width: w, height: rowH - 8, rx: 3, fill: color }, svg);
    const v = el("text", { x: labelW + w + 5, y: y + 14, class: "lbl" }, svg);
    v.textContent = fmtV(d.value);
    const hit = el("rect", { x: 0, y, width: W, height: rowH, class: "hit" }, svg);
    hit.addEventListener("mousemove", ev => {
      const r = container.getBoundingClientRect();
      showTip(container, tip, ev.clientX - r.left, ev.clientY - r.top, `<b>${esc(d.title || d.label)}</b><br>${esc(fmtV(d.value))}`);
    });
    hit.addEventListener("mouseleave", () => tip.classList.add("hidden"));
  });
}

/** Line/area over time, one series. pts: [{t: Date, v: number, label?}] */
export function lineChart(container, pts, { color = "var(--series-1)", height = 110, fmtV = fmt.int, yLabel = "", area = true } = {}) {
  container.classList.add("chart");
  container.innerHTML = "";
  if (!pts.length) { container.innerHTML = '<div class="muted small">No data yet.</div>'; return; }
  const W = 320, H = height, L = 34, R = 6, T = 8, B = 18;
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img", "aria-label": yLabel }, container);
  const t0 = pts[0].t.getTime(), t1 = pts[pts.length - 1].t.getTime() || t0 + 1;
  const vmax = niceMax(Math.max(...pts.map(p => p.v), 0));
  const x = t => L + ((t - t0) / Math.max(t1 - t0, 1)) * (W - L - R);
  const y = v => T + (1 - v / vmax) * (H - T - B);
  const g = el("g", { class: "grid" }, svg);
  [0, 0.5, 1].forEach(f => {
    el("line", { x1: L, x2: W - R, y1: y(vmax * f), y2: y(vmax * f) }, g);
    const tx = el("text", { x: L - 4, y: y(vmax * f) + 3, "text-anchor": "end", class: "lbl" }, svg);
    tx.textContent = fmtV(vmax * f);
  });
  const dfmt = d => d.toISOString().slice(5, 10);
  [pts[0], pts[pts.length - 1]].forEach((p, i) => {
    const tx = el("text", { x: x(p.t.getTime()), y: H - 4, "text-anchor": i ? "end" : "start", class: "lbl" }, svg);
    tx.textContent = dfmt(p.t);
  });
  const d = pts.map((p, i) => `${i ? "L" : "M"}${x(p.t.getTime()).toFixed(1)},${y(p.v).toFixed(1)}`).join("");
  if (area && pts.length > 1) {
    el("path", { d: `${d}L${x(t1)},${y(0)}L${x(t0)},${y(0)}Z`, fill: color, opacity: 0.14 }, svg);
  }
  el("path", { d, fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round" }, svg);
  const cross = el("line", { y1: T, y2: H - B, stroke: "#777", "stroke-width": 1, opacity: 0 }, svg);
  const dot = el("circle", { r: 4, fill: color, stroke: "var(--surface-1)", "stroke-width": 2, opacity: 0 }, svg);
  if (pts.length === 1) { dot.setAttribute("cx", x(t0)); dot.setAttribute("cy", y(pts[0].v)); dot.setAttribute("opacity", 1); }
  const tip = tipFor(container);
  const hit = el("rect", { x: L, y: 0, width: W - L - R, height: H, class: "hit" }, svg);
  hit.addEventListener("mousemove", ev => {
    const r = svg.getBoundingClientRect();
    const sx = ((ev.clientX - r.left) / r.width) * W;
    let best = pts[0];
    for (const p of pts) if (Math.abs(x(p.t.getTime()) - sx) < Math.abs(x(best.t.getTime()) - sx)) best = p;
    const px = x(best.t.getTime()), py = y(best.v);
    cross.setAttribute("x1", px); cross.setAttribute("x2", px); cross.setAttribute("opacity", 1);
    dot.setAttribute("cx", px); dot.setAttribute("cy", py); dot.setAttribute("opacity", 1);
    const cr = container.getBoundingClientRect();
    showTip(container, tip, (px / W) * r.width + (r.left - cr.left), (py / H) * r.height + (r.top - cr.top),
      `<b>${esc(best.label || best.t.toISOString().slice(0, 16).replace("T", " "))}</b><br>${esc(fmtV(best.v))} ${esc(yLabel)}`);
  });
  hit.addEventListener("mouseleave", () => { tip.classList.add("hidden"); cross.setAttribute("opacity", 0); if (pts.length > 1) dot.setAttribute("opacity", 0); });
}

/** Histogram with a zero line; bins coloured by a diverging ramp function. */
export function histogram(container, counts, range, { colorAt, fmtV = v => v.toFixed(2), unit = "" } = {}) {
  container.classList.add("chart");
  container.innerHTML = "";
  const W = 320, H = 90, B = 16, n = counts.length;
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img" }, container);
  const m = Math.max(...counts, 1);
  const bw = W / n;
  const tip = tipFor(container);
  counts.forEach((c, i) => {
    const lo = range[0] + (i / n) * (range[1] - range[0]);
    const hi = range[0] + ((i + 1) / n) * (range[1] - range[0]);
    const h = (c / m) * (H - B - 4);
    el("rect", { x: i * bw + 1, y: H - B - h, width: Math.max(bw - 2, 1), height: Math.max(h, c ? 1 : 0), rx: 1.5,
      fill: colorAt ? colorAt((lo + hi) / 2) : "var(--series-1)" }, svg);
    const hit = el("rect", { x: i * bw, y: 0, width: bw, height: H, class: "hit" }, svg);
    hit.addEventListener("mousemove", ev => {
      const r = container.getBoundingClientRect();
      const tot = counts.reduce((a, b) => a + b, 0) || 1;
      showTip(container, tip, ev.clientX - r.left, ev.clientY - r.top,
        `${esc(fmtV(lo))} … ${esc(fmtV(hi))} ${esc(unit)}<br><b>${(100 * c / tot).toFixed(1)}%</b> of pixels`);
    });
    hit.addEventListener("mouseleave", () => tip.classList.add("hidden"));
  });
  el("line", { x1: W / 2, x2: W / 2, y1: 0, y2: H - B, stroke: "#888", "stroke-dasharray": "2 3" }, svg);
  [[0, "start", range[0]], [W / 2, "middle", 0], [W, "end", range[1]]].forEach(([xx, a, v]) => {
    const t = el("text", { x: xx, y: H - 3, "text-anchor": a, class: "lbl" }, svg);
    t.textContent = `${v > 0 ? "+" : ""}${fmtV(v)}${unit ? " " + unit : ""}`;
  });
}

/** One stacked horizontal bar (parts of a whole) with a legend. */
export function stackBar(container, parts, colors, labels) {
  container.classList.add("chart");
  const tot = parts.reduce((a, b) => a + b.value, 0) || 1;
  const W = 320, H = 14;
  container.innerHTML = "";
  const svg = el("svg", { viewBox: `0 0 ${W} ${H}`, role: "img" }, container);
  const tip = tipFor(container);
  let x0 = 0;
  parts.forEach(p => {
    const w = (p.value / tot) * W;
    if (w <= 0) return;
    const r = el("rect", { x: x0 + (x0 ? 1 : 0), y: 0, width: Math.max(w - (x0 ? 1 : 0) - 1, 1), height: H, rx: 3, fill: colors[p.key] }, svg);
    r.addEventListener("mousemove", ev => {
      const b = container.getBoundingClientRect();
      showTip(container, tip, ev.clientX - b.left, ev.clientY - b.top, `<b>${esc(labels[p.key] || p.key)}</b><br>${fmt.int(p.value)} (${(100 * p.value / tot).toFixed(0)}%)`);
    });
    r.addEventListener("mouseleave", () => tip.classList.add("hidden"));
    x0 += w;
  });
  const lg = document.createElement("div");
  lg.className = "legend";
  lg.innerHTML = parts.filter(p => p.value > 0).map(p =>
    `<span><i class="swatch" style="background:${colors[p.key]}"></i>${esc(labels[p.key] || p.key)} <span class="num">${fmt.int(p.value)}</span></span>`).join("");
  container.appendChild(lg);
}

// Diverging ramp (red ↔ grey ↔ blue/green) used for legends and in-browser change tiles.
export function divergingRGB(t, scheme = "RdYlGn") {
  // t in [-1, 1]
  const stops = scheme === "RdBu"
    ? [[33, 102, 172], [146, 197, 222], [56, 56, 56], [244, 165, 130], [178, 24, 43]]   // blue (−) … red (+)
    : [[165, 0, 38], [244, 109, 67], [56, 56, 56], [102, 189, 99], [0, 104, 55]];      // red (−) … green (+)
  const x = Math.max(-1, Math.min(1, t)) * 2 + 2;
  const i = Math.min(3, Math.floor(x)), f = x - i;
  return stops[i].map((c, k) => Math.round(c + (stops[i + 1][k] - c) * f));
}
export const rgbCss = a => `rgb(${a[0]},${a[1]},${a[2]})`;
