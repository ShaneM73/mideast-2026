// Canvas layer for thousands of rotated point glyphs (aircraft, vessels, SAR detections).
// Much faster than one DOM marker per object, with nearest-point hover/click hit-testing.

const SHAPES = {
  plane(ctx, s) {
    ctx.beginPath();
    ctx.moveTo(0, -s); ctx.lineTo(s * 0.18, -s * 0.35); ctx.lineTo(s, s * 0.15); ctx.lineTo(s, s * 0.35);
    ctx.lineTo(s * 0.18, s * 0.1); ctx.lineTo(s * 0.14, s * 0.7); ctx.lineTo(s * 0.42, s * 0.95); ctx.lineTo(s * 0.42, s * 1.05);
    ctx.lineTo(0, s * 0.9); ctx.lineTo(-s * 0.42, s * 1.05); ctx.lineTo(-s * 0.42, s * 0.95); ctx.lineTo(-s * 0.14, s * 0.7);
    ctx.lineTo(-s * 0.18, s * 0.1); ctx.lineTo(-s, s * 0.35); ctx.lineTo(-s, s * 0.15); ctx.lineTo(-s * 0.18, -s * 0.35);
    ctx.closePath();
  },
  ship(ctx, s) {
    ctx.beginPath();
    ctx.moveTo(0, -s); ctx.lineTo(s * 0.55, s * 0.2); ctx.lineTo(s * 0.45, s); ctx.lineTo(-s * 0.45, s); ctx.lineTo(-s * 0.55, s * 0.2);
    ctx.closePath();
  },
  diamond(ctx, s) {
    ctx.beginPath(); ctx.moveTo(0, -s); ctx.lineTo(s * 0.7, 0); ctx.lineTo(0, s); ctx.lineTo(-s * 0.7, 0); ctx.closePath();
  },
  circle(ctx, s) { ctx.beginPath(); ctx.arc(0, 0, s * 0.6, 0, Math.PI * 2); },
};

export const GlyphLayer = L.Layer.extend({
  options: { pane: "overlayPane", hitRadius: 9 },

  initialize(options) {
    L.setOptions(this, options);
    this._points = [];
    this._hover = null;
    this._selected = null;
  },

  setPoints(points) { this._points = points || []; this._redraw(); return this; },
  setSelected(p) { this._selected = p; this._redraw(); },

  onAdd(map) {
    this._map = map;
    this._canvas = L.DomUtil.create("canvas", "leaflet-zoom-animated");
    this._canvas.style.pointerEvents = "none";
    this.getPane().appendChild(this._canvas);
    map.on("moveend zoomend resize", this._reset, this);
    map.on("zoomanim", this._animateZoom, this);
    map.on("mousemove", this._onMove, this);
    map.on("click", this._onClick, this);
    this._reset();
  },

  onRemove(map) {
    L.DomUtil.remove(this._canvas);
    map.off("moveend zoomend resize", this._reset, this);
    map.off("zoomanim", this._animateZoom, this);
    map.off("mousemove", this._onMove, this);
    map.off("click", this._onClick, this);
    if (this._hover) { this._hover = null; this._map.getContainer().style.cursor = ""; this.fire("hover", { point: null }); }
  },

  _animateZoom(e) {
    const scale = this._map.getZoomScale(e.zoom);
    const offset = this._map._latLngBoundsToNewLayerBounds(this._map.getBounds(), e.zoom, e.center).min;
    L.DomUtil.setTransform(this._canvas, offset, scale);
  },

  _reset() {
    const size = this._map.getSize();
    const dpr = window.devicePixelRatio || 1;
    const tl = this._map.containerPointToLayerPoint([0, 0]);
    L.DomUtil.setPosition(this._canvas, tl);
    this._canvas.width = size.x * dpr; this._canvas.height = size.y * dpr;
    this._canvas.style.width = `${size.x}px`; this._canvas.style.height = `${size.y}px`;
    this._redraw();
  },

  _redraw() {
    if (!this._map) return;
    const ctx = this._canvas.getContext("2d");
    const dpr = window.devicePixelRatio || 1;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, this._canvas.width, this._canvas.height);
    const size = this._map.getSize();
    const z = this._map.getZoom();
    const zScale = Math.max(0.65, Math.min(1.4, 0.55 + z * 0.09));
    this._screen = [];
    for (const p of this._points) {
      const pt = this._map.latLngToContainerPoint([p.lat, p.lon]);
      if (pt.x < -20 || pt.y < -20 || pt.x > size.x + 20 || pt.y > size.y + 20) continue;
      this._screen.push([pt.x, pt.y, p]);
      const s = (p.size || 7) * zScale;
      ctx.save();
      ctx.translate(pt.x, pt.y);
      if (p.hdg != null && p.shape !== "circle" && p.shape !== "diamond") ctx.rotate((p.hdg * Math.PI) / 180);
      (SHAPES[p.shape] || SHAPES.circle)(ctx, s);
      ctx.fillStyle = p.color;
      ctx.globalAlpha = p.alpha ?? 0.95;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.lineWidth = p === this._selected || p === this._hover ? 2 : 1;
      ctx.strokeStyle = p === this._selected ? "#f2a600" : p === this._hover ? "#ffffff" : "rgba(0,0,0,.65)";
      ctx.stroke();
      ctx.restore();
    }
  },

  _nearest(cp) {
    let best = null, bd = this.options.hitRadius ** 2;
    for (const [x, y, p] of this._screen || []) {
      const d = (x - cp.x) ** 2 + (y - cp.y) ** 2;
      if (d < bd) { bd = d; best = p; }
    }
    return best;
  },

  _onMove(e) {
    const p = this._nearest(e.containerPoint);
    if (p !== this._hover) {
      this._hover = p;
      this._map.getContainer().style.cursor = p ? "pointer" : "";
      this._redraw();
      this.fire("hover", { point: p, containerPoint: e.containerPoint });
    }
  },

  _onClick(e) {
    const p = this._nearest(e.containerPoint);
    if (p) { e.originalEvent._handled = true; this.fire("select", { point: p }); }
  },
});
