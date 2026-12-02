"""News-event density from the GDELT 2.0 event export (15-minute files).

Improvements over the earlier mideast apps:
  * the time window really is `news.hours_back` (default 24 h, was silently capped at 6 h);
  * events geocoded only to a country or province centroid are excluded from clustering
    (they used to create fake "hotspots" at e.g. Iran's centroid 53°E 32°N);
  * each event is classed by CAMEO QuadClass / root code (conflict, protest, cooperation …);
  * clustering uses great-circle distance (DBSCAN, haversine) and hotspots get stable,
    location-based IDs so cached satellite results can never be mixed up between places;
  * each hotspot carries the top place names and source article links.

Writes data/live/news.json and appends a compact record to data/live/news_history.json.
"""
from __future__ import annotations

import io
import zipfile
from collections import Counter, defaultdict
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from urllib.parse import urlparse

import numpy as np
import requests

from common import (DATA_DIR, USER_AGENT, get_logger, in_bbox, load_settings, read_json,
                    rnd, utc_now_iso, write_json)

log = get_logger("news")

GDELT_BASE = "http://data.gdeltproject.org/gdeltv2"

# FIPS 10-4 country codes used by GDELT ActionGeo_CountryCode.
COUNTRIES = {
    "IS": "Israel", "GZ": "Gaza Strip", "WE": "West Bank", "IR": "Iran", "IZ": "Iraq",
    "SY": "Syria", "LE": "Lebanon", "YM": "Yemen", "SA": "Saudi Arabia", "JO": "Jordan",
    "AE": "UAE", "QA": "Qatar", "KU": "Kuwait", "MU": "Oman", "BA": "Bahrain",
    "TU": "Turkey", "EG": "Egypt", "LY": "Libya", "CY": "Cyprus", "AF": "Afghanistan",
    "PK": "Pakistan", "SU": "Sudan", "DJ": "Djibouti", "ER": "Eritrea", "SO": "Somalia",
    "AJ": "Azerbaijan", "AM": "Armenia",
}

# CAMEO root code → category
def category(root: str, quad: str) -> str:
    if root in ("18", "19", "20"):
        return "violence"          # assault, fight, mass violence
    if root in ("15", "16", "17"):
        return "coercion"          # force posture, reduce relations, coerce
    if root == "14":
        return "protest"
    if root in ("10", "11", "12", "13"):
        return "tension"           # demand, disapprove, reject, threaten
    if quad in ("1", "2"):
        return "cooperation"
    return "other"


CATEGORIES = ["violence", "coercion", "protest", "tension", "cooperation", "other"]
PRECISE_GEO = {"3", "4"}           # ActionGeo_Type: 3 = US city, 4 = world city/landmark


def _file_urls(hours: int) -> list[str]:
    now = datetime.now(timezone.utc) - timedelta(minutes=5)   # newest file may lag
    t = now - timedelta(hours=hours)
    t = t.replace(minute=(t.minute // 15) * 15, second=0, microsecond=0)
    urls = []
    while t <= now:
        urls.append(f"{GDELT_BASE}/{t:%Y%m%d%H%M%S}.export.CSV.zip")
        t += timedelta(minutes=15)
    return urls


def _fetch(url: str, bbox: list[float]) -> list[tuple]:
    try:
        r = requests.get(url, timeout=30, headers={"User-Agent": USER_AGENT})
        if r.status_code != 200:
            return []
        out = []
        with zipfile.ZipFile(io.BytesIO(r.content)) as z, z.open(z.namelist()[0]) as f:
            for raw in f:
                c = raw.decode("utf-8", errors="replace").rstrip("\n").split("\t")
                if len(c) < 61 or c[53] not in COUNTRIES:
                    continue
                try:
                    lat, lon = float(c[56]), float(c[57])
                except ValueError:
                    continue
                if not in_bbox(lon, lat, bbox):
                    continue
                out.append((
                    c[0], lat, lon, c[53], c[51], c[52], category(c[28], c[29]),
                    int(c[33] or 1), float(c[30] or 0), float(c[34] or 0), c[60], c[59],
                ))
        return out
    except Exception as exc:  # noqa: BLE001
        log.debug("%s: %s", url, exc)
        return []


def _cluster(lat: np.ndarray, lon: np.ndarray, eps_deg: float, min_samples: int,
             weights: np.ndarray) -> np.ndarray:
    from sklearn.cluster import DBSCAN
    X = np.radians(np.c_[lat, lon])
    eps = np.radians(eps_deg)           # ~22 km for 0.20°
    return DBSCAN(eps=eps, min_samples=min_samples, metric="haversine",
                  algorithm="ball_tree").fit_predict(X, sample_weight=weights)


def main() -> None:
    cfg = load_settings()
    ncfg = cfg["news"]
    bbox = cfg["region"]["bbox"]
    urls = _file_urls(int(ncfg["hours_back"]))
    with ThreadPoolExecutor(max_workers=12) as ex:
        chunks = list(ex.map(lambda u: _fetch(u, bbox), urls))
    files_ok = sum(1 for c in chunks if c)
    events = {e[0]: e for chunk in chunks for e in chunk}      # de-duplicate by event ID
    ev = list(events.values())
    log.info("GDELT: %d events from %d/%d files", len(ev), files_ok, len(urls))
    if not ev:
        prev = read_json(DATA_DIR / "live" / "news.json", {}) or {}
        prev.update({"last_attempt": utc_now_iso(), "error": "no GDELT events retrieved"})
        write_json(DATA_DIR / "live" / "news.json", prev)
        return

    by_country = Counter(e[3] for e in ev)
    by_cat = Counter(e[6] for e in ev)

    # Density grid (0.25°) per category for the heat layer — all geocoded events.
    grid: dict[tuple, Counter] = defaultdict(Counter)
    for e in ev:
        if e[4] not in PRECISE_GEO:
            continue
        grid[(round(e[1] * 4) / 4, round(e[2] * 4) / 4)][e[6]] += 1
    heat = [[la, lo, sum(c.values()), *[c.get(k, 0) for k in CATEGORIES]]
            for (la, lo), c in grid.items()]

    # Hotspots: precise geocodes only.
    precise = [e for e in ev if e[4] in PRECISE_GEO]
    hotspots = []
    if len(precise) >= ncfg["dbscan_min_samples"]:
        lat = np.array([e[1] for e in precise])
        lon = np.array([e[2] for e in precise])
        w = np.ones(len(precise))
        labels = _cluster(lat, lon, float(ncfg["dbscan_eps_deg"]),
                          int(ncfg["dbscan_min_samples"]), w)
        for lab in sorted(set(labels) - {-1}):
            idx = np.where(labels == lab)[0]
            members = [precise[i] for i in idx]
            cats = Counter(m[6] for m in members)
            places = Counter(m[5].split(",")[0] for m in members)
            arts = sum(m[7] for m in members)
            clat, clon = float(lat[idx].mean()), float(lon[idx].mean())
            # Source links: most-mentioned first, one per domain.
            seen_dom, links = set(), []
            for m in sorted(members, key=lambda m: -m[7]):
                dom = urlparse(m[10]).netloc.replace("www.", "")
                if not dom or dom in seen_dom:
                    continue
                seen_dom.add(dom)
                links.append({"url": m[10], "domain": dom, "cat": m[6]})
                if len(links) >= 8:
                    break
            hotspots.append({
                "id": f"hs_{clat:+07.2f}_{clon:+07.2f}".replace("+", "p").replace("-", "m"),
                "lat": rnd(clat, 4), "lon": rnd(clon, 4),
                "place": places.most_common(1)[0][0],
                "places": [p for p, _ in places.most_common(5)],
                "country": Counter(m[3] for m in members).most_common(1)[0][0],
                "events": len(members), "articles": int(arts),
                "categories": dict(cats),
                "conflict_share": rnd((cats["violence"] + cats["coercion"]) / len(members), 3),
                "goldstein": rnd(float(np.mean([m[8] for m in members])), 2),
                "tone": rnd(float(np.mean([m[9] for m in members])), 2),
                "radius_km": rnd(float(np.max(np.hypot(
                    (lat[idx] - clat) * 111.0,
                    (lon[idx] - clon) * 111.0 * np.cos(np.radians(clat))))), 1),
                "links": links,
            })
    # Rank: events weighted toward conflict.
    for h in hotspots:
        h["score"] = rnd(h["events"] * (1 + 2 * (h["conflict_share"] or 0)), 1)
    hotspots.sort(key=lambda h: -h["score"])
    hotspots = hotspots[: int(ncfg["top_k"])]

    # Trend versus the history (events at roughly the same place 1 day earlier).
    hist_path = DATA_DIR / "live" / "news_history.json"
    history = read_json(hist_path, []) or []
    cutoff = (datetime.now(timezone.utc) - timedelta(days=int(ncfg["history_days"]))
              ).strftime("%Y-%m-%dT%H:%M:%SZ")
    history = [h for h in history if h.get("t", "") >= cutoff]
    day_ago = (datetime.now(timezone.utc) - timedelta(hours=24)).strftime("%Y-%m-%dT%H:%M:%SZ")
    ref = next((h for h in reversed(history) if h["t"] <= day_ago), None)
    for h in hotspots:
        h["prev_events"] = None
        if ref:
            near = [p for p in ref.get("hotspots", [])
                    if abs(p[0] - h["lat"]) < 0.3 and abs(p[1] - h["lon"]) < 0.3]
            h["prev_events"] = sum(p[2] for p in near) if near else 0

    now = utc_now_iso()
    history.append({
        "t": now, "total": len(ev), "by_cat": dict(by_cat),
        "by_country": dict(by_country.most_common(12)),
        "hotspots": [[h["lat"], h["lon"], h["events"], h["place"]] for h in hotspots],
    })
    write_json(hist_path, history)

    newest = max((e[11] for e in ev), default="")
    write_json(DATA_DIR / "live" / "news.json", {
        "generated": now, "hours_back": ncfg["hours_back"], "files": [files_ok, len(urls)],
        "newest_event_added": newest, "total_events": len(ev),
        "precise_events": len(precise), "categories": CATEGORIES,
        "by_category": dict(by_cat),
        "by_country": [{"code": k, "name": COUNTRIES.get(k, k), "events": v}
                       for k, v in by_country.most_common()],
        "heat_fields": ["lat", "lon", "total", *CATEGORIES], "heat": heat,
        "hotspots": hotspots,
    })
    log.info("news: %d hotspots, %d heat cells", len(hotspots), len(heat))


if __name__ == "__main__":
    main()
