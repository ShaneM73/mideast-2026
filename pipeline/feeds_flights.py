"""Aircraft snapshot: OpenSky (primary) → adsb.lol → adsb.fi fallbacks.

Writes data/live/flights.json as a compact column table:
    {"generated", "source", "observed", "fields": [...], "rows": [[...], ...]}

Credentials (all optional; read from the environment / GitHub secrets):
    OPENSKY_CLIENT_ID + OPENSKY_CLIENT_SECRET   OAuth2 client (current OpenSky accounts)
    OPENSKY_USERNAME  + OPENSKY_PASSWORD        legacy basic auth
Without credentials OpenSky is tried anonymously (lower quota).
"""
from __future__ import annotations

import time
from concurrent.futures import ThreadPoolExecutor

import requests

from common import (DATA_DIR, USER_AGENT, get_logger, in_bbox, iso_from_unix,
                    load_settings, rnd, secret, utc_now_iso, write_json)

log = get_logger("flights")

OPENSKY_STATES = "https://opensky-network.org/api/states/all"
OPENSKY_TOKEN = ("https://auth.opensky-network.org/auth/realms/opensky-network/"
                 "protocol/openid-connect/token")
ADSBLOL_POINT = "https://api.adsb.lol/v2/point/{lat}/{lon}/{r}"
ADSBFI_POINT = "https://opendata.adsb.fi/api/v2/lat/{lat}/lon/{lon}/dist/{r}"

FIELDS = ["id", "cs", "reg", "type", "lat", "lon", "alt_m", "spd_ms", "hdg",
          "vr_ms", "gnd", "country", "squawk"]


def _grid(bbox: list[float], step: float = 6.0) -> list[tuple[float, float]]:
    """Centres of 250-nm circles tiling the region (the APIs cap radius at 250 nm)."""
    w, s, e, n = bbox
    pts = []
    lat = s + 3
    while lat <= n + 0.1:
        lon = w + 3
        while lon <= e + 0.1:
            pts.append((round(lat, 2), round(lon, 2)))
            lon += step
        lat += step
    return pts


def _opensky(bbox: list[float]) -> tuple[list[list], int]:
    w, s, e, n = bbox
    params = {"lamin": s, "lomin": w, "lamax": n, "lomax": e}
    headers = {"User-Agent": USER_AGENT}
    auth = None
    cid, csec = secret("OPENSKY_CLIENT_ID"), secret("OPENSKY_CLIENT_SECRET")
    if cid and csec:
        tok = requests.post(OPENSKY_TOKEN, timeout=20, data={
            "grant_type": "client_credentials", "client_id": cid, "client_secret": csec})
        tok.raise_for_status()
        headers["Authorization"] = f"Bearer {tok.json()['access_token']}"
    elif secret("OPENSKY_USERNAME") and secret("OPENSKY_PASSWORD"):
        auth = (secret("OPENSKY_USERNAME"), secret("OPENSKY_PASSWORD"))
    r = requests.get(OPENSKY_STATES, params=params, headers=headers, auth=auth, timeout=30)
    if r.status_code == 429:
        raise RuntimeError(f"OpenSky rate-limited (retry in "
                           f"{r.headers.get('X-Rate-Limit-Retry-After-Seconds', '?')} s)")
    r.raise_for_status()
    body = r.json()
    rows = []
    for st in body.get("states") or []:
        lon, lat = st[5], st[6]
        if lon is None or lat is None:
            continue
        rows.append([
            st[0] or "", (st[1] or "").strip(), "", "",
            rnd(lat, 4), rnd(lon, 4),
            rnd(st[7] if st[7] is not None else st[13], 0),
            rnd(st[9], 1), rnd(st[10], 0), rnd(st[11], 1),
            bool(st[8]), st[2] or "", st[14] or "",
        ])
    return rows, int(body.get("time") or time.time())


def _readsb_point(url_tmpl: str, key: str, bbox: list[float]) -> tuple[list[list], int]:
    """adsb.lol / adsb.fi share the readsb JSON schema."""
    seen: dict[str, list] = {}
    session = requests.Session()
    session.headers["User-Agent"] = USER_AGENT

    def one(pt):
        lat, lon = pt
        try:
            r = session.get(url_tmpl.format(lat=lat, lon=lon, r=250), timeout=25)
            r.raise_for_status()
            return r.json().get(key) or []
        except Exception as exc:  # noqa: BLE001 — one tile failing is not fatal
            log.debug("tile %s failed: %s", pt, exc)
            return []

    ok_tiles = 0
    with ThreadPoolExecutor(max_workers=4) as ex:
        for acs in ex.map(one, _grid(bbox)):
            ok_tiles += bool(acs)
            for ac in acs:
                hexid = ac.get("hex", "")
                if not hexid or hexid in seen or ac.get("lat") is None:
                    continue
                if not in_bbox(ac["lon"], ac["lat"], bbox):
                    continue
                alt = ac.get("alt_baro")
                gnd = alt == "ground"
                alt_m = 0.0 if gnd or alt is None else float(alt) * 0.3048
                seen[hexid] = [
                    hexid, (ac.get("flight") or "").strip(), ac.get("r", ""), ac.get("t", ""),
                    rnd(ac["lat"], 4), rnd(ac["lon"], 4), rnd(alt_m, 0),
                    rnd(float(ac.get("gs") or 0) * 0.514444, 1), rnd(ac.get("track"), 0),
                    rnd(float(ac.get("baro_rate") or 0) * 0.00508, 1), gnd, "",
                    ac.get("squawk", ""),
                ]
    if not seen and not ok_tiles:
        raise RuntimeError("no tiles answered")
    return list(seen.values()), int(time.time())


def main() -> None:
    cfg = load_settings()
    bbox = cfg["region"]["bbox"]
    out = DATA_DIR / "live" / "flights.json"
    attempts = [
        ("OpenSky", lambda: _opensky(bbox)),
        ("adsb.lol", lambda: _readsb_point(ADSBLOL_POINT, "ac", bbox)),
        ("adsb.fi", lambda: _readsb_point(ADSBFI_POINT, "aircraft", bbox)),
    ]
    errors = []
    for name, fn in attempts:
        try:
            rows, ts = fn()
            if not rows:
                errors.append(f"{name}: 0 aircraft")
                continue
            write_json(out, {"generated": utc_now_iso(), "source": name,
                             "observed": iso_from_unix(ts), "errors": errors,
                             "fields": FIELDS, "rows": rows})
            log.info("flights: %d aircraft from %s", len(rows), name)
            return
        except Exception as exc:  # noqa: BLE001
            log.warning("%s failed: %s", name, exc)
            errors.append(f"{name}: {exc}")
    # Every feed failed: keep the previous snapshot (the UI shows its age) and record why.
    log.error("all aircraft feeds failed: %s", errors)
    from common import read_json
    prev = read_json(out, {}) or {}
    prev.update({"errors": errors, "last_attempt": utc_now_iso()})
    prev.setdefault("fields", FIELDS)
    prev.setdefault("rows", [])
    write_json(out, prev)


if __name__ == "__main__":
    main()
