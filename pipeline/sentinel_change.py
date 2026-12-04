"""Sentinel-1/2 before/after change screening for watch areas.

Rebuilt from mideast/mideast2 `mideast_sentinel_analysis.py`, fixing the issues listed
in mideast2/tech_report_2026.md §7:

  * identity: every AOI has a location-based id; outputs and caches are keyed by the
    exact bbox + dates + scene IDs, so results from two places can never be mixed;
  * alignment: baseline and recent composites are loaded onto the *same* grid and the
    run checks their valid-pixel overlap (status "low_overlap" instead of silent nulls);
  * Sentinel-2 quality: pixel-level cloud / shadow / cirrus / snow masking from the SCL
    band, and the +1000 DN offset of processing baseline ≥ 04.00 is removed;
  * season control: "auto" mode compares the last N days with the same dates a year
    earlier;
  * provenance: scene IDs, acquisition dates, cloud cover, valid fractions, grid and
    parameters are stored with every result;
  * comparability: change layers use fixed physical colour ranges (not per-image
    percentiles), so equal colours mean equal change in every AOI;
  * new products: true-colour images, georeferenced K-means class map with class
    centroids, robust-z "strong change" flags, histograms and a coarse value grid for the
    web app's pixel inspector.

Usage:
    python sentinel_change.py                  # fixed AOIs + top news hotspots
    python sentinel_change.py --request FILE   # one ad-hoc AOI from a JSON/YAML spec
"""
from __future__ import annotations

import argparse
import csv
import hashlib
import shutil
import warnings
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

import numpy as np
import yaml

from common import DATA_DIR, get_logger, load_settings, read_json, rnd, utc_now_iso, write_json

log = get_logger("sentinel")
warnings.filterwarnings("ignore", category=RuntimeWarning)   # all-NaN medians are expected

VERSION = "int2026.3"
# SCL classes masked out: 0 no data, 1 saturated, 3 cloud shadow, 8/9 cloud, 10 cirrus, 11 snow
SCL_MASK = (0, 1, 3, 8, 9, 10, 11)
# Fixed display ranges (symmetric) for change layers.
RANGES = {"delta_ndvi": 0.30, "delta_nbr": 0.30, "delta_vv_db": 6.0}
CLASS_COLORS = ["#4e79a7", "#f28e2b", "#59a14f", "#e15759", "#b07aa1",
                "#76b7b2", "#edc948", "#ff9da7"]


@dataclass
class AOI:
    id: str
    label: str
    center: tuple[float, float]
    half_size_deg: float
    source: str = "fixed"            # fixed | hotspot | request
    note: str = ""
    baseline: dict | None = None     # per-AOI override (requests)
    recent: dict | None = None
    extra: dict = field(default_factory=dict)
    mask_cropland: bool = True       # per-area switch: skip WorldCover cropland when flagging

    @property
    def bbox(self) -> list[float]:
        lon, lat = self.center
        h = self.half_size_deg
        return [round(lon - h, 5), round(lat - h, 5), round(lon + h, 5), round(lat + h, 5)]


# ── windows ──────────────────────────────────────────────────────────────────

def windows(scfg: dict) -> tuple[dict, dict]:
    if scfg.get("mode", "auto") == "fixed":
        return dict(scfg["baseline"]), dict(scfg["recent"])
    days = int(scfg.get("recent_days", 45))
    end = datetime.now(timezone.utc).date()
    start = end - timedelta(days=days)

    def year_back(d: date) -> date:
        try:
            return d.replace(year=d.year - 1)
        except ValueError:          # 29 Feb
            return d.replace(year=d.year - 1, day=28)

    return ({"start": year_back(start).isoformat(), "end": year_back(end).isoformat()},
            {"start": start.isoformat(), "end": end.isoformat()})


def area_windows(a: dict, base: dict, rec: dict) -> tuple[dict, dict]:
    """Per-area windows for a watch area. `recent: {start, end}` replaces the recent window.
    `baseline: {start, end}` replaces the baseline; `baseline_year: YYYY` keeps the recent
    window's calendar dates but moves them to that year (season-matched, e.g. pre-war)."""
    r = dict(a["recent"]) if a.get("recent") else dict(rec)
    if a.get("baseline"):
        b = dict(a["baseline"])
    elif a.get("baseline_year"):
        y = int(a["baseline_year"])

        def to_year(iso: str, shift: int) -> str:
            d = date.fromisoformat(iso)
            try:
                return d.replace(year=d.year + shift).isoformat()
            except ValueError:      # 29 Feb
                return d.replace(year=d.year + shift, day=28).isoformat()
        shift = y - date.fromisoformat(r["start"]).year   # same shift for both ends keeps the span
        b = {"start": to_year(r["start"], shift), "end": to_year(r["end"], shift)}
    else:
        b = dict(base)
    for w in (b, r):
        if w["start"] >= w["end"]:
            raise ValueError(f"{a['id']}: window start {w['start']} is not before end {w['end']}")
    return b, r


# ── STAC search ──────────────────────────────────────────────────────────────

def open_catalog(url: str):
    import planetary_computer
    from pystac_client import Client
    return Client.open(url, modifier=planetary_computer.sign_inplace)


def _coverage(item, bbox) -> float:
    from shapely.geometry import box, shape
    a = box(*bbox)
    try:
        return shape(item.geometry).intersection(a).area / a.area
    except Exception:  # noqa: BLE001
        return 0.0


def search(catalog, collection: str, bbox, win: dict, max_items: int,
           cloud_max: float | None = None) -> list:
    query = {"eo:cloud_cover": {"lt": cloud_max}} if cloud_max is not None else None
    items = list(catalog.search(collections=[collection], bbox=bbox,
                                datetime=f"{win['start']}/{win['end']}", query=query,
                                max_items=200).items())
    # Prefer scenes that cover the AOI, then the clearest (S2) / most recent (S1).
    if cloud_max is not None:
        items.sort(key=lambda it: (-round(_coverage(it, bbox), 1),
                                   it.properties.get("eo:cloud_cover", 100)))
    else:
        items.sort(key=lambda it: (-round(_coverage(it, bbox), 1),
                                   -datetime.fromisoformat(
                                       it.properties["datetime"].replace("Z", "+00:00")).timestamp()))
    if cloud_max is None:   # radar: need both polarisations (some scenes are VV-only)
        items = [it for it in items if {"vv", "vh"} <= set(it.assets)]
    return [it for it in items if _coverage(it, bbox) > 0.05][:max_items]


# ── loading & compositing ────────────────────────────────────────────────────

def target_grid(bbox, res) -> dict:
    """The one output grid every scene is warped onto (pixel edges snap to `res`)."""
    w, s, e, n = bbox
    w, s = np.floor(w / res) * res, np.floor(s / res) * res
    e, n = np.ceil(e / res) * res, np.ceil(n / res) * res
    width, height = int(round((e - w) / res)), int(round((n - s) / res))
    return {"west": float(w), "south": float(s), "east": float(w + width * res),
            "north": float(s + height * res), "shape": [height, width], "res": res,
            "north_up": True}


def _read_band(href: str, grid: dict, nearest: bool = False) -> np.ndarray:
    import rasterio
    from rasterio.enums import Resampling
    from rasterio.transform import from_origin
    from rasterio.vrt import WarpedVRT
    h, w = grid["shape"]
    tr = from_origin(grid["west"], grid["north"], grid["res"], grid["res"])
    env = {"GDAL_DISABLE_READDIR_ON_OPEN": "EMPTY_DIR", "GDAL_HTTP_MAX_RETRY": "4",
           "GDAL_HTTP_RETRY_DELAY": "2", "VSI_CACHE": "TRUE"}
    with rasterio.Env(**env), rasterio.open(href) as src:
        with WarpedVRT(src, crs="EPSG:4326", transform=tr, width=w, height=h,
                       resampling=Resampling.nearest if nearest else Resampling.bilinear,
                       src_nodata=src.nodata if src.nodata is not None else 0,
                       nodata=0) as vrt:
            return vrt.read(1).astype("float32")


def _load_item(item, bands, grid):
    return {b: _read_band(item.assets[b].href, grid, nearest=(b == "SCL")) for b in bands}


def _load_many(items, bands, grid):
    from concurrent.futures import ThreadPoolExecutor
    with ThreadPoolExecutor(max_workers=4) as ex:
        return list(ex.map(lambda it: _load_item(it, bands, grid), items))


def s2_composite(items, grid):
    """Cloud-masked, offset-corrected median reflectance (0–1) for B02 B03 B04 B08 B12."""
    bands = ["B02", "B03", "B04", "B08", "B12"]
    stacks = {b: [] for b in bands}
    water_n = obs_n = 0
    for it, ds in zip(items, _load_many(items, bands + ["SCL"], grid)):
        scl = ds["SCL"]
        mask = np.isin(scl, SCL_MASK)
        water_n = water_n + (scl == 6)               # SCL 6 = water
        obs_n = obs_n + ~mask
        pb = str(it.properties.get("s2:processing_baseline", "00.00"))
        offset = 1000.0 if pb >= "04.00" else 0.0
        for b in bands:
            v = ds[b]
            v = np.where((v == 0) | mask, np.nan, (v - offset) / 10000.0)
            v[v <= 0] = np.nan
            stacks[b].append(v)
    comp = {b: np.nanmedian(np.stack(s), axis=0) for b, s in stacks.items()}
    with np.errstate(invalid="ignore", divide="ignore"):
        comp["water"] = (water_n / np.maximum(obs_n, 1)) > 0.5   # water in most clear looks
    return comp


def s1_composite(items, grid):
    """Median linear gamma0 (RTC) VV/VH."""
    stacks = {"vv": [], "vh": []}
    for ds in _load_many(items, ["vv", "vh"], grid):
        for b in stacks:
            v = ds[b]
            v[~np.isfinite(v) | (v <= 0)] = np.nan
            stacks[b].append(v)
    return {b: np.nanmedian(np.stack(s), axis=0) for b, s in stacks.items()}


# ── features & statistics ────────────────────────────────────────────────────

def nd(a, b):
    with np.errstate(divide="ignore", invalid="ignore"):
        d = a + b
        out = (a - b) / d
    out[np.abs(d) < 1e-8] = np.nan
    return out


def s2_features(c):
    return {"ndvi": nd(c["B08"], c["B04"]), "nbr": nd(c["B08"], c["B12"]),
            "ndbi": nd(c["B12"], c["B08"])}


def s1_features(c):
    vv = 10 * np.log10(np.clip(c["vv"], 1e-6, None))
    vh = 10 * np.log10(np.clip(c["vh"], 1e-6, None))
    vv[~np.isfinite(c["vv"])] = np.nan
    vh[~np.isfinite(c["vh"])] = np.nan
    return {"vv_db": vv, "vh_db": vh, "ratio_db": vv - vh}


def stats(d: np.ndarray, rng: float, land: np.ndarray | None = None) -> dict:
    """Statistics of finite pixels; valid_frac is relative to land pixels when a mask is given."""
    f = d[np.isfinite(d)]
    denom = int(land.sum()) if land is not None else d.size
    if f.size == 0 or denom == 0:
        return {"valid_frac": 0.0}
    hist, edges = np.histogram(np.clip(f, -rng, rng), bins=40, range=(-rng, rng))
    return {
        "valid_frac": rnd(min(1.0, f.size / denom), 4), "mean": rnd(f.mean(), 4),
        "median": rnd(np.median(f), 4), "std": rnd(f.std(), 4),
        "p01": rnd(np.percentile(f, 1), 4), "p05": rnd(np.percentile(f, 5), 4),
        "p95": rnd(np.percentile(f, 95), 4), "p99": rnd(np.percentile(f, 99), 4),
        "hist": hist.tolist(), "hist_range": [-rng, rng],
    }


def robust_z(d):
    f = d[np.isfinite(d)]
    if f.size < 100:
        return np.full_like(d, np.nan)
    med = np.median(f)
    mad = 1.4826 * np.median(np.abs(f - med)) or 1e-6
    return (d - med) / mad


def kmeans_classes(feats: list[np.ndarray], k: int):
    from sklearn.cluster import KMeans
    X = np.stack([f.ravel() for f in feats], axis=1)
    valid = np.isfinite(X).all(axis=1)
    labels = np.full(X.shape[0], -1, dtype=np.int16)
    centroids = []
    if valid.sum() > k * 50:
        Xv = X[valid]
        mu, sd = Xv.mean(0), Xv.std(0) + 1e-9
        rng = np.random.default_rng(42)
        sample = Xv[rng.choice(len(Xv), size=min(len(Xv), 60000), replace=False)]
        km = KMeans(n_clusters=k, random_state=42, n_init="auto").fit((sample - mu) / sd)
        labels[valid] = km.predict((Xv - mu) / sd)
        for c in range(k):
            m = labels == c
            centroids.append({"class": c, "frac": rnd(m.sum() / valid.sum(), 4),
                              **{n: rnd(np.nanmean(X[m, i]), 3) for i, n in
                                 enumerate(["ndvi", "nbr", "ndbi", "vv_db", "ratio_db"])}})
    return labels.reshape(feats[0].shape), centroids


def coarse_grid(arr: np.ndarray, target: int = 100) -> list:
    h, w = arr.shape
    fy, fx = max(1, h // target), max(1, w // target)
    a = arr[: h - h % fy, : w - w % fx].reshape(h // fy, fy, w // fx, fx)
    m = np.nanmean(a, axis=(1, 3))
    return [[None if not np.isfinite(v) else round(float(v), 3) for v in row] for row in m]


# ── image writers ────────────────────────────────────────────────────────────

def _save_rgba(path: Path, rgba: np.ndarray, max_px: int = 1400) -> None:
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    h, w = rgba.shape[:2]
    step = int(np.ceil(max(h, w) / max_px))
    if step > 1:
        rgba = rgba[::step, ::step]
    plt.imsave(path, np.clip(rgba, 0, 1))


def save_rgb(path, r, g, b, lo=None, hi=None):
    chans = []
    for c in (r, g, b):
        f = c[np.isfinite(c)]
        if f.size == 0:
            chans.append(np.zeros_like(c))
            continue
        l = np.percentile(f, 2) if lo is None else lo
        h = np.percentile(f, 98) if hi is None else hi
        chans.append(np.clip((c - l) / max(h - l, 1e-9), 0, 1))
    rgb = np.stack(chans, -1)
    alpha = (np.isfinite(r) & np.isfinite(g) & np.isfinite(b)).astype(float)[..., None]
    _save_rgba(path, np.concatenate([np.nan_to_num(rgb), alpha], -1))


# Same stops as the web app's divergingRGB(): neutral grey midpoint, no hue at zero.
DIVERGING = {
    "RdYlGn": [(165, 0, 38), (244, 109, 67), (56, 56, 56), (102, 189, 99), (0, 104, 55)],   # loss … gain
    "RdBu_r": [(33, 102, 172), (146, 197, 222), (56, 56, 56), (244, 165, 130), (178, 24, 43)],  # fall … rise
}


def save_diverging(path, d, rng, cmap):
    stops = np.array(DIVERGING[cmap], dtype=float) / 255
    t = np.clip(d / rng, -1, 1)
    x = (np.nan_to_num(t) + 1) * 2                      # 0..4 across the 5 stops
    i = np.clip(np.floor(x).astype(int), 0, 3)
    f = (x - i)[..., None]
    rgb = stops[i] * (1 - f) + stops[i + 1] * f
    alpha = np.where(np.isfinite(d), 0.30 + 0.70 * np.clip(np.abs(np.nan_to_num(t)) * 1.6, 0, 1), 0.0)
    _save_rgba(path, np.concatenate([rgb, alpha[..., None]], -1))


def save_classes(path, labels, colors):
    rgba = np.zeros(labels.shape + (4,))
    for c, hexc in enumerate(colors):
        m = labels == c
        rgba[m, :3] = [int(hexc[i:i + 2], 16) / 255 for i in (1, 3, 5)]
        rgba[m, 3] = 1
    _save_rgba(path, rgba)


FLAG_DEFS = [  # bit, key, label, colour
    (1, "ndvi_loss", "Strong vegetation loss (ΔNDVI)", "#d7301f"),
    (2, "nbr_drop", "Strong burn-index drop (ΔNBR)", "#fd8d3c"),
    (4, "sar_rise", "Radar backscatter rise (ΔVV)", "#2171b5"),
    (8, "sar_fall", "Radar backscatter fall (ΔVV)", "#6a51a3"),
]


MIN_PATCH_PX = 12       # ≈0.5 ha at 20 m pixels; smaller blobs are treated as noise
FLAG_MIN = {"ndvi": -0.35, "nbr": -0.35, "vv": 6.0}
CROPLAND_CLASS = 40     # ESA WorldCover "Cropland": year-to-year crop rotation, not flagged


def zone_mask(grid: dict, zones: list[dict]) -> tuple[np.ndarray, list[str]]:
    """Pixels inside any `cropland_mask_off` polygon ([lon, lat] vertices) on the analysis grid,
    plus the names of the zones that touch it. Inside these, cropland is flagged like any land."""
    from matplotlib.path import Path as MplPath
    h, w = grid["shape"]
    res = grid["res"]
    lon = grid["west"] + (np.arange(w) + 0.5) * res
    lat = grid["north"] - (np.arange(h) + 0.5) * res
    out = np.zeros((h, w), dtype=bool)
    names = []
    for z in zones:
        poly = np.asarray(z.get("polygon") or [], dtype=float)
        if len(poly) < 3:
            continue
        if (poly[:, 0].max() < lon[0] or poly[:, 0].min() > lon[-1]
                or poly[:, 1].max() < lat[-1] or poly[:, 1].min() > lat[0]):
            continue
        xx, yy = np.meshgrid(lon, lat)
        inside = MplPath(poly).contains_points(np.c_[xx.ravel(), yy.ravel()]).reshape(h, w)
        if inside.any():
            out |= inside
            names.append(z.get("name", "zone"))
    return out, names


def cropland_mask(catalog, bbox, grid: dict) -> tuple[np.ndarray | None, str | None]:
    """ESA WorldCover cropland (newest edition) on the analysis grid. Fields that were sown one
    year and left fallow the next show large NDVI/NBR drops that are not events, so flags skip
    them. Returns (None, None) if WorldCover can't be read; flags are then left unmasked."""
    try:
        items = list(catalog.search(collections=["esa-worldcover"], bbox=bbox).items())
        if not items:
            return None, None
        when = lambda it: it.properties.get("datetime") or it.properties.get("start_datetime") or ""
        year = max(when(it) for it in items)[:4]
        out = np.zeros(grid["shape"], dtype=np.uint8)
        for it in items:
            if when(it).startswith(year):
                a = np.nan_to_num(_read_band(it.assets["map"].href, grid, nearest=True)).astype(np.uint8)
                out = np.where(out == 0, a, out)
        return out == CROPLAND_CLASS, year
    except Exception as e:  # noqa: BLE001
        log.warning("WorldCover unavailable for %s: %s", bbox, e)
        return None, None


def _keep_patches(m: np.ndarray, min_px: int) -> np.ndarray:
    from scipy import ndimage
    lab, n = ndimage.label(m, structure=np.ones((3, 3)))
    if n == 0:
        return m
    sizes = np.bincount(lab.ravel())
    keep = sizes >= min_px
    keep[0] = False
    return keep[lab]


def change_flags(d_ndvi, d_nbr, d_vv, z=3.5, min_px=MIN_PATCH_PX):
    """A pixel is flagged only if the change is extreme for this area (robust z), large in
    absolute terms (FLAG_MIN), and part of a patch of at least `min_px` pixels."""
    zn, zb, zv = robust_z(d_ndvi), robust_z(d_nbr), robust_z(d_vv)
    flags = np.zeros(d_ndvi.shape, dtype=np.uint8)
    tests = [
        (1, (zn < -z) & (d_ndvi <= FLAG_MIN["ndvi"])),
        (2, (zb < -z) & (d_nbr <= FLAG_MIN["nbr"])),
        (4, (zv > z) & (d_vv >= FLAG_MIN["vv"])),
        (8, (zv < -z) & (d_vv <= -FLAG_MIN["vv"])),
    ]
    for bit, m in tests:
        flags[_keep_patches(np.nan_to_num(m, nan=0).astype(bool), min_px)] |= bit
    return flags


def save_flags(path, flags):
    rgba = np.zeros(flags.shape + (4,))
    for bit, _, _, hexc in FLAG_DEFS:        # later bits drawn on top
        m = (flags & bit) > 0
        rgba[m, :3] = [int(hexc[i:i + 2], 16) / 255 for i in (1, 3, 5)]
        rgba[m, 3] = 1
    _save_rgba(path, rgba)


# ── one AOI ──────────────────────────────────────────────────────────────────

def item_info(items) -> list[dict]:
    return [{"id": it.id, "datetime": it.properties.get("datetime", "")[:19],
             "cloud": rnd(it.properties.get("eo:cloud_cover"), 1),
             "baseline": it.properties.get("s2:processing_baseline"),
             "orbit": it.properties.get("sat:orbit_state")} for it in items]


def analyse(catalog, aoi: AOI, base: dict, rec: dict, scfg: dict, out_root: Path) -> dict:
    bbox, res = aoi.bbox, float(scfg.get("resolution_deg", 0.0002))
    cloud, nmax = float(scfg["cloud_cover_max"]), int(scfg["max_items_per_window"])
    col = scfg["collections"]
    out = out_root / aoi.id
    meta = {"id": aoi.id, "label": aoi.label, "source": aoi.source, "note": aoi.note,
            "center": list(aoi.center), "half_size_deg": aoi.half_size_deg, "bbox": bbox,
            "baseline": base, "recent": rec, "generated": utc_now_iso(), "version": VERSION,
            "params": {"resolution_deg": res, "cloud_cover_max": cloud, "max_items": nmax,
                       "scl_mask": list(SCL_MASK), "kmeans_k": int(scfg["kmeans_clusters"])},
            **aoi.extra}

    s2b = search(catalog, col["sentinel2"], bbox, base, nmax, cloud)
    s2r = search(catalog, col["sentinel2"], bbox, rec, nmax, cloud)
    s1b = search(catalog, col["sentinel1"], bbox, base, nmax)
    s1r = search(catalog, col["sentinel1"], bbox, rec, nmax)
    meta["scenes"] = {"s2_baseline": item_info(s2b), "s2_recent": item_info(s2r),
                      "s1_baseline": item_info(s1b), "s1_recent": item_info(s1r)}
    meta["fingerprint"] = hashlib.sha1(
        repr((bbox, res, cloud, aoi.mask_cropland, scfg.get("cropland_mask_off"), [i.id for i in s2b + s2r + s1b + s1r])).encode()).hexdigest()[:12]

    prev = read_json(out / "meta.json")
    if prev and prev.get("fingerprint") == meta["fingerprint"] and prev.get("version") == VERSION:
        log.info("%s: unchanged inputs (%s) — reusing", aoi.id, meta["fingerprint"])
        prev["checked"] = utc_now_iso()
        write_json(out / "meta.json", prev, compact=False)
        return prev

    missing = [k for k, v in {"S2 baseline": s2b, "S2 recent": s2r, "S1 baseline": s1b,
                              "S1 recent": s1r}.items() if not v]
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    layers = {}

    grid = target_grid(bbox, res)
    c2b = c2r = c1b = c1r = None
    water = None
    if s2b and s2r:
        c2b, c2r = s2_composite(s2b, grid), s2_composite(s2r, grid)
    if s1b and s1r:
        c1b, c1r = s1_composite(s1b, grid), s1_composite(s1r, grid)
    if c2b is None and c1b is None:
        meta.update({"status": "missing_data", "missing": missing})
        write_json(out / "meta.json", meta, compact=False)
        return meta
    meta["grid"] = grid
    meta["bounds"] = [[grid["south"], grid["west"]], [grid["north"], grid["east"]]]

    stats_out, grids, deltas = {}, {}, {}
    if c2b is not None:
        f2b, f2r = s2_features(c2b), s2_features(c2r)
        save_rgb(out / "s2_baseline_tc.png", c2b["B04"], c2b["B03"], c2b["B02"], 0.0, 0.30)
        save_rgb(out / "s2_recent_tc.png", c2r["B04"], c2r["B03"], c2r["B02"], 0.0, 0.30)
        save_rgb(out / "s2_baseline.png", c2b["B08"], c2b["B04"], c2b["B03"], 0.0, 0.45)
        save_rgb(out / "s2_recent.png", c2r["B08"], c2r["B04"], c2r["B03"], 0.0, 0.45)
        layers.update({"s2_baseline_tc": "s2_baseline_tc.png", "s2_recent_tc": "s2_recent_tc.png",
                       "s2_baseline": "s2_baseline.png", "s2_recent": "s2_recent.png"})
        water = c2b["water"] | c2r["water"]
        meta["water_frac"] = rnd(water.mean(), 4)
        for f_ in (f2b, f2r):                     # indices are meaningless over water
            for k in f_:
                f_[k] = np.where(water, np.nan, f_[k])
        deltas["delta_ndvi"] = f2r["ndvi"] - f2b["ndvi"]
        deltas["delta_nbr"] = f2r["nbr"] - f2b["nbr"]
        meta["s2_valid_frac"] = {"baseline": rnd(np.isfinite(f2b["ndvi"]).mean(), 3),
                                 "recent": rnd(np.isfinite(f2r["ndvi"]).mean(), 3)}
        meta["levels"] = {"ndvi": {"baseline": rnd(np.nanmean(f2b["ndvi"]), 4),
                                   "recent": rnd(np.nanmean(f2r["ndvi"]), 4)},
                          "ndbi": {"baseline": rnd(np.nanmean(f2b["ndbi"]), 4),
                                   "recent": rnd(np.nanmean(f2r["ndbi"]), 4)}}
    if c1b is not None:
        f1b, f1r = s1_features(c1b), s1_features(c1r)
        save_rgb(out / "s1_baseline.png", f1b["vv_db"], f1b["vh_db"], f1b["ratio_db"])
        save_rgb(out / "s1_recent.png", f1r["vv_db"], f1r["vh_db"], f1r["ratio_db"])
        layers.update({"s1_baseline": "s1_baseline.png", "s1_recent": "s1_recent.png"})
        dvv = f1r["vv_db"] - f1b["vv_db"]
        if water is not None:                     # sea-state and passing ships, not land change
            dvv = np.where(water, np.nan, dvv)
        deltas["delta_vv_db"] = dvv

    cmaps = {"delta_ndvi": "RdYlGn", "delta_nbr": "RdYlGn", "delta_vv_db": "RdBu_r"}
    for k, d in deltas.items():
        save_diverging(out / f"{k}.png", d, RANGES[k], cmaps[k])
        layers[k] = f"{k}.png"
        stats_out[k] = stats(d, RANGES[k], None if water is None else ~water)
        grids[k] = coarse_grid(d)
    meta["stats"] = stats_out
    meta["ranges"] = RANGES

    if len(deltas) == 3:
        fl = change_flags(deltas["delta_ndvi"], deltas["delta_nbr"], deltas["delta_vv_db"])
        crop, wc_year = cropland_mask(catalog, bbox, grid) if aoi.mask_cropland else (None, None)
        if crop is not None:
            off, off_names = zone_mask(grid, scfg.get("cropland_mask_off") or [])
            if off_names:
                crop &= ~off
                meta["cropland_mask_off_zones"] = off_names
            land = ~water if water is not None else np.ones(fl.shape, bool)
            meta["cropland_frac"] = rnd(crop[land].sum() / max(1, land.sum()), 4)
            fl[crop] = 0
        save_flags(out / "flags.png", fl)
        layers["flags"] = "flags.png"
        land_n = max(1, int((~water).sum()) if water is not None else fl.size)
        meta["flags"] = [{"key": key, "label": lab, "color": colr,
                          "frac": rnd(((fl & bit) > 0).sum() / land_n, 5)}
                         for bit, key, lab, colr in FLAG_DEFS]
        meta["flag_any_frac"] = rnd((fl > 0).sum() / land_n, 5)
        meta["flag_rule"] = {"robust_z": 3.5, "min_change": FLAG_MIN, "min_patch_px": MIN_PATCH_PX,
                             "min_patch_ha": rnd(MIN_PATCH_PX * (res * 111320) ** 2 / 1e4, 2),
                             "cropland_excluded": crop is not None,
                             "cropland_mask_setting": "on" if aoi.mask_cropland else "off",
                             "cropland_source": f"ESA WorldCover {wc_year}" if crop is not None else None}
        labels, cents = kmeans_classes(
            [f2r["ndvi"], f2r["nbr"], f2r["ndbi"], f1r["vv_db"], f1r["ratio_db"]],
            int(scfg["kmeans_clusters"]))
        if cents:
            colors = CLASS_COLORS[: len(cents)]
            save_classes(out / "classes.png", labels, colors)
            layers["classes"] = "classes.png"
            for c, col_ in zip(cents, colors):
                c["color"] = col_
            meta["classes"] = cents

    # Validity: both windows must actually overlap on enough pixels.
    vf = min((s.get("valid_frac", 0) for s in stats_out.values()), default=0)
    if missing:
        status = "partial"
    elif vf < 0.10:
        status = "low_overlap"
    elif vf < 0.50:
        status = "low_coverage"
    else:
        status = "ok"
    meta.update({"status": status, "missing": missing, "layers": layers,
                 "min_valid_frac": rnd(vf, 3)})
    write_json(out / "grid.json", {"bounds": meta["bounds"], **grids})
    write_json(out / "meta.json", meta, compact=False)
    log.info("%s: %s (valid %.0f%%, layers %d)", aoi.id, status, 100 * vf, len(layers))
    return meta


# ── driver ───────────────────────────────────────────────────────────────────

def summary_row(m: dict) -> dict:
    s = m.get("stats", {})
    row = {"id": m["id"], "label": m["label"], "source": m["source"], "status": m.get("status"),
           "lon": m["center"][0], "lat": m["center"][1],
           "baseline": f"{m['baseline']['start']}..{m['baseline']['end']}",
           "recent": f"{m['recent']['start']}..{m['recent']['end']}"}
    for k in ("s2_baseline", "s2_recent", "s1_baseline", "s1_recent"):
        row[f"n_{k}"] = len(m.get("scenes", {}).get(k, []))
    for k in RANGES:
        for q in ("mean", "p05", "p95", "valid_frac"):
            row[f"{k}_{q}"] = s.get(k, {}).get(q)
    for f in m.get("flags", []):
        row[f"flag_{f['key']}"] = f["frac"]
    return row


def write_index(out_root: Path, metas: list[dict], base: dict, rec: dict, scfg: dict) -> None:
    keep = ("id", "label", "source", "status", "center", "half_size_deg", "bounds", "layers",
            "baseline", "recent", "generated", "min_valid_frac", "flags", "flag_any_frac",
            "water_frac", "cropland_frac", "cropland_mask_off_zones", "note",
            "hotspot_place", "requested_by")
    entries = []
    for m in metas:
        e = {k: m.get(k) for k in keep if k in m}
        e["summary"] = {k: {q: v.get(q) for q in ("mean", "p05", "p95", "valid_frac")}
                        for k, v in m.get("stats", {}).items()}
        e["scene_counts"] = {k: len(v) for k, v in m.get("scenes", {}).items()}
        entries.append(e)
    write_json(out_root / "index.json", {
        "generated": utc_now_iso(), "version": VERSION, "mode": scfg.get("mode", "auto"),
        "baseline": base, "recent": rec, "ranges": RANGES,
        "flag_defs": [{"key": k, "label": l, "color": c} for _, k, l, c in FLAG_DEFS],
        "aois": entries}, compact=False)
    rows = [summary_row(m) for m in metas]
    if rows:
        cols = sorted({k for r in rows for k in r}, key=lambda k: list(rows[0]).index(k)
                      if k in rows[0] else 999)
        with open(out_root / "summary.csv", "w", newline="", encoding="utf-8") as f:
            w = csv.DictWriter(f, fieldnames=cols)
            w.writeheader()
            w.writerows(rows)


def load_existing(out_root: Path) -> dict[str, dict]:
    out = {}
    for p in out_root.glob("*/meta.json"):
        m = read_json(p)
        if m:
            out[m["id"]] = m
    return out


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--request", help="JSON/YAML file with one AOI spec to analyse")
    ap.add_argument("--only", help="comma-separated AOI ids to (re)run")
    ap.add_argument("--no-hotspots", action="store_true")
    args = ap.parse_args()

    cfg = load_settings()
    scfg = cfg["sentinel"]
    out_root = DATA_DIR / "analyses"
    out_root.mkdir(parents=True, exist_ok=True)
    base, rec = windows(scfg)
    catalog = open_catalog(scfg["stac"])
    existing = load_existing(out_root)

    if args.request:
        spec = yaml.safe_load(Path(args.request).read_text(encoding="utf-8"))
        lon, lat = float(spec["lon"]), float(spec["lat"])
        h = min(max(float(spec.get("half_size_deg", 0.1)), 0.02), 0.25)
        aid = spec.get("id") or f"req_{lat:+.3f}_{lon:+.3f}".replace("+", "p").replace("-", "m").replace(".", "_")
        b = spec.get("baseline") or base
        r = spec.get("recent") or rec
        aoi = AOI(aid, spec.get("label") or f"Request {lat:.3f}, {lon:.3f}", (lon, lat), h,
                  source="request", note=spec.get("note", ""),
                  extra={"requested_by": spec.get("requested_by", "")})
        existing[aid] = analyse(catalog, aoi, b, r, scfg, out_root)
        write_index(out_root, list(existing.values()), base, rec, scfg)
        return

    aois = []
    for a in cfg["aois"]:
        ab, ar = area_windows(a, base, rec)
        aois.append(AOI(a["id"], a.get("label", a["id"]), tuple(a["center"]), float(a["half_size_deg"]),
                        note=a.get("window_note", ""),
                        baseline=ab if ab != base else None, recent=ar if ar != rec else None,
                        mask_cropland=bool(a.get("mask_cropland", True))))
    if not args.no_hotspots and int(scfg.get("hotspot_aois", 0)) > 0:
        news = read_json(DATA_DIR / "live" / "news.json", {}) or {}
        hs_half = float(scfg.get("hotspot_half_size_deg", 0.12))
        for hsp in (news.get("hotspots") or [])[: int(scfg["hotspot_aois"])]:
            if any(abs(hsp["lon"] - a.center[0]) < hs_half and abs(hsp["lat"] - a.center[1]) < hs_half
                   for a in aois):
                continue     # already covered by a watch area
            aois.append(AOI(hsp["id"], f"{hsp['place']} (news hotspot)", (hsp["lon"], hsp["lat"]),
                            hs_half, source="hotspot",
                            note=f"{hsp['events']} GDELT events in {news.get('hours_back')} h",
                            extra={"hotspot_place": hsp["place"]}))
    if args.only:
        wanted = set(args.only.split(","))
        aois = [a for a in aois if a.id in wanted]

    metas = {}
    for i, aoi in enumerate(aois, 1):
        log.info("[%d/%d] %s %s", i, len(aois), aoi.id, aoi.bbox)
        try:
            metas[aoi.id] = analyse(catalog, aoi, aoi.baseline or base, aoi.recent or rec, scfg, out_root)
        except Exception as exc:  # noqa: BLE001 — one AOI failing must not stop the run
            log.exception("%s failed", aoi.id)
            metas[aoi.id] = {"id": aoi.id, "label": aoi.label, "source": aoi.source,
                             "center": list(aoi.center), "half_size_deg": aoi.half_size_deg,
                             "baseline": aoi.baseline or base, "recent": aoi.recent or rec, "status": "error",
                             "error": str(exc)[:300], "generated": utc_now_iso()}

    # Keep recent ad-hoc requests (30 days); drop hotspot AOIs that fell out of the top list.
    cutoff = (datetime.now(timezone.utc) - timedelta(days=30)).strftime("%Y-%m-%dT%H:%M:%SZ")
    for aid, m in existing.items():
        if aid in metas:
            continue
        if m.get("source") == "request" and m.get("generated", "") >= cutoff:
            metas[aid] = m
        elif not args.only:
            shutil.rmtree(out_root / aid, ignore_errors=True)
        else:
            metas[aid] = m
    write_index(out_root, list(metas.values()), base, rec, scfg)


if __name__ == "__main__":
    main()
