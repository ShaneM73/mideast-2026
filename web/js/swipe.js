// Before/after swipe comparison between two Leaflet panes ("cmpLeft", "cmpRight").
// Layers added to cmpLeft show left of the divider, cmpRight to the right.

export class Swipe {
  constructor(map) {
    this.map = map;
    this.left = map.createPane("cmpLeft");
    this.right = map.createPane("cmpRight");
    this.left.style.zIndex = 390;   // above tiles (200), below overlays (400)
    this.right.style.zIndex = 391;
    this.ratio = 0.5;
    this.active = false;
    this.el = document.createElement("div");
    this.el.className = "swipe hidden";
    this.el.innerHTML = '<div class="bar"></div><div class="tag l"></div><div class="tag r"></div><div class="handle" title="Drag to compare" role="slider" aria-label="Comparison divider" tabindex="0">⇆</div>';
    map.getContainer().appendChild(this.el);
    const handle = this.el.querySelector(".handle");
    let drag = false;
    const move = ev => {
      if (!drag) return;
      const r = map.getContainer().getBoundingClientRect();
      const x = (ev.touches ? ev.touches[0].clientX : ev.clientX) - r.left;
      this.ratio = Math.min(0.98, Math.max(0.02, x / r.width));
      this.update();
    };
    handle.addEventListener("mousedown", e => { drag = true; map.dragging.disable(); e.preventDefault(); });
    handle.addEventListener("touchstart", e => { drag = true; map.dragging.disable(); e.preventDefault(); }, { passive: false });
    window.addEventListener("mousemove", move);
    window.addEventListener("touchmove", move, { passive: true });
    const up = () => { if (drag) { drag = false; map.dragging.enable(); } };
    window.addEventListener("mouseup", up);
    window.addEventListener("touchend", up);
    handle.addEventListener("keydown", e => {
      if (e.key === "ArrowLeft") { this.ratio = Math.max(0.02, this.ratio - 0.05); this.update(); }
      if (e.key === "ArrowRight") { this.ratio = Math.min(0.98, this.ratio + 0.05); this.update(); }
    });
    map.on("move zoom resize", () => this.update());
  }

  enable(leftLabel, rightLabel) {
    this.active = true;
    this.el.classList.remove("hidden");
    this.el.querySelector(".tag.l").textContent = leftLabel || "Before";
    this.el.querySelector(".tag.r").textContent = rightLabel || "After";
    this.update();
  }

  disable() {
    this.active = false;
    this.el.classList.add("hidden");
    this.left.style.clip = this.right.style.clip = "";
  }

  update() {
    if (!this.active) return;
    const size = this.map.getSize();
    const x = size.x * this.ratio;
    this.el.style.left = `${x}px`;
    const nw = this.map.containerPointToLayerPoint([0, 0]);
    const se = this.map.containerPointToLayerPoint(size);
    const cx = this.map.containerPointToLayerPoint([x, 0]).x;
    this.left.style.clip = `rect(${nw.y}px, ${cx}px, ${se.y}px, ${nw.x}px)`;
    this.right.style.clip = `rect(${nw.y}px, ${se.x}px, ${se.y}px, ${cx}px)`;
  }
}
