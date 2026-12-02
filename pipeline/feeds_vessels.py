"""Vessel snapshot: live AISStream burst + Strait of Hormuz SAR detections + Hormuz AIS archive.

Writes:
    data/live/vessels.json   compact table of vessels (source per row)
    data/live/hormuz.json    strait summary: counts in the watch box, SAR detections per
                             scene (time series), transit-gate crossings per day

Secrets: AISSTREAM_KEY (optional; without it the live AIS layer is skipped).
"""
from __future__ import annotations

import calendar
import json
import os
import re
import threading
import time
from collections import Counter, defaultdict

import pandas as pd
import requests

from common import (DATA_DIR, USER_AGENT, get_logger, in_bbox, load_settings, read_json,
                    rnd, secret, utc_now_iso, write_json)

log = get_logger("vessels")

AIS_WS = "wss://stream.aisstream.io/v0/stream"
HF_REPO = "yasumorishima/hormuz-ais"
HF_TREE = f"https://huggingface.co/api/datasets/{HF_REPO}/tree/main/"
HF_FILE = f"https://huggingface.co/datasets/{HF_REPO}/resolve/main/"

FIELDS = ["id", "name", "lat", "lon", "sog_kn", "hdg", "status", "src", "time",
          "type", "dest", "len_m"]

# AIS navigational status → short label (index = code)
NAV_STATUS = {0: "underway", 1: "anchored", 2: "not under command", 3: "restricted",
              4: "constrained", 5: "moored", 6: "aground", 7: "fishing", 8: "sailing"}


def ais_burst(bbox: list[float], seconds: float) -> list[list]:
    key = secret("AISSTREAM_KEY")
    if not key:
        log.info("AISSTREAM_KEY not set — skipping live AIS")
        return []
    import websocket  # websocket-client

    w, s, e, n = bbox
    vessels: dict[int, list] = {}
    static: dict[int, dict] = {}
    lock = threading.Lock()

    def on_open(ws):
        ws.send(json.dumps({"APIKey": key, "BoundingBoxes": [[[s, w], [n, e]]],
                            "FilterMessageTypes": ["PositionReport", "ShipStaticData"]}))

    def on_message(ws, raw):
        try:
            d = json.loads(raw)
        except ValueError:
            return
        meta = d.get("MetaData", {})
        mmsi = meta.get("MMSI")
        if not mmsi:
            return
        mt = d.get("MessageType")
        if mt == "ShipStaticData":
            sd = d.get("Message", {}).get("ShipStaticData", {})
            dim = sd.get("Dimension") or {}
            with lock:
                static[mmsi] = {"type": sd.get("Type"), "dest": (sd.get("Destination") or "").strip(),
                                "len": (dim.get("A") or 0) + (dim.get("B") or 0)}
            return
        if mt != "PositionReport":
            return
        pr = d.get("Message", {}).get("PositionReport", {})
        lat, lon = meta.get("latitude"), meta.get("longitude")
        if lat is None or lon is None:
            return
        hdg = pr.get("TrueHeading", 511)
        if hdg in (None, 511):
            hdg = pr.get("Cog", 0)
        row = [int(mmsi), (meta.get("ShipName") or "").strip(), rnd(lat, 4), rnd(lon, 4),
               rnd(pr.get("Sog"), 1), rnd(hdg, 0), int(pr.get("NavigationalStatus") or 0),
               "ais_live", (meta.get("time_utc") or "")[:19], None, "", None]
        with lock:
            vessels[int(mmsi)] = row

    ws = websocket.WebSocketApp(AIS_WS, on_open=on_open, on_message=on_message,
                                header=[f"User-Agent: {USER_AGENT}"])
    t = threading.Thread(target=ws.run_forever, kwargs={"ping_interval": 20}, daemon=True)
    t.start()
    time.sleep(seconds)
    ws.close()
    t.join(timeout=5)
    with lock:
        for mmsi, row in vessels.items():
            st = static.get(mmsi)
            if st:
                row[9], row[10], row[11] = st["type"], st["dest"], st["len"] or None
        log.info("AIS live: %d vessels in %.0f s", len(vessels), seconds)
        return list(vessels.values())


def _hf_list(path: str) -> list[dict]:
    r = requests.get(HF_TREE + path, timeout=30, headers={"User-Agent": USER_AGENT})
    r.raise_for_status()
    return r.json()


_SCENE_RE = re.compile(r"_(\d{8}T\d{6})_")


def sar_detections(max_scene_days: int = 20) -> tuple[list[list], list[dict]]:
    """Latest pass's vessel-sized detections + a per-pass count time series."""
    files = [f["path"] for f in _hf_list("sar/det/v1") if f["path"].endswith(".parquet")]
    by_day: dict[str, list[str]] = defaultdict(list)
    for p in files:
        m = _SCENE_RE.search(p.rsplit("/", 1)[-1])
        if m:
            by_day[m.group(1)[:8]].append(p)
    days = sorted(by_day)[-max_scene_days:]
    series, latest_rows = [], []
    for day in days:
        frames = []
        for p in by_day[day]:
            try:
                frames.append(pd.read_parquet(HF_FILE + p))
            except Exception as exc:  # noqa: BLE001
                log.warning("SAR file %s: %s", p, exc)
        if not frames:
            continue
        df = pd.concat(frames, ignore_index=True)
        ok = df[(df["vessel_sized"] == True) & (df["dist_to_land_km"] > 0.5)]  # noqa: E712
        acq = str(df["acq_time"].iloc[0])[:19]
        series.append({"date": f"{day[:4]}-{day[4:6]}-{day[6:]}", "acq_time": acq,
                       "vessels": int(len(ok)), "candidates": int(len(df)),
                       "platform": str(df["platform"].iloc[0])})
        if day == days[-1]:
            for i, r in enumerate(ok.itertuples()):
                ori = float(r.orientation_deg or 0) % 360
                latest_rows.append([880000000 + i, f"SAR detection ({r.length_m:.0f} m)",
                                    rnd(r.latitude, 4), rnd(r.longitude, 4), None, rnd(ori, 0),
                                    -1, "sar", str(r.acq_time)[:19], None, "",
                                    rnd(r.length_m, 0)])
    log.info("SAR: %d detections in latest pass, %d passes in series", len(latest_rows), len(series))
    return latest_rows, series


def _txt(v) -> str:
    return v.strip() if isinstance(v, str) else ""


def hormuz_ais_archive() -> tuple[list[list], dict, list[dict]]:
    """Latest Hormuz AIS position per MMSI and daily gate crossings (dataset may be stale)."""
    pos = pd.read_parquet(HF_FILE + "positions.parquet")
    latest = pos.sort_values("timestamp").groupby("mmsi").last().reset_index()
    rows = []
    for r in latest.itertuples():
        spd = float(r.speed or 0)
        if spd >= 100:   # 102.3 = "not available"
            spd = None
        hdg = r.heading if (pd.notna(r.heading) and r.heading < 360) else r.course
        rows.append([int(r.mmsi), _txt(r.ship_name), rnd(r.latitude, 4),
                     rnd(r.longitude, 4), rnd(spd, 1), rnd(hdg, 0),
                     1 if (spd is not None and spd < 0.5) else 0, "ais_hormuz",
                     str(r.timestamp)[:19], rnd(r.ship_type, 0), _txt(r.destination),
                     rnd(r.length, 0)])
    meta = {"first": str(pos["timestamp"].min())[:19], "last": str(pos["timestamp"].max())[:19],
            "vessels": len(rows)}
    transits = []
    try:
        tr = pd.read_parquet(HF_FILE + "transit_events.parquet")
        tr["day"] = tr["crossed_at"].astype(str).str[:10]
        g = tr.groupby(["day", "direction"]).size().unstack(fill_value=0)
        for day, row in g.iterrows():
            transits.append({"date": day, **{k.lower(): int(v) for k, v in row.items()}})
    except Exception as exc:  # noqa: BLE001
        log.warning("transit events: %s", exc)
    return rows, meta, transits


def straits_status() -> dict | None:
    try:
        r = requests.get("https://straits.live/status", timeout=20,
                         headers={"User-Agent": USER_AGENT})
        r.raise_for_status()
        d = r.json()
        return {"verdict": d.get("verdict"), "narrative": d.get("narrative"),
                "fetched": utc_now_iso()}
    except Exception as exc:  # noqa: BLE001
        log.warning("straits.live: %s", exc)
        return None


def main() -> None:
    cfg = load_settings()
    bbox = cfg["region"]["bbox"]
    hbox = cfg["hormuz_box"]
    out = DATA_DIR / "live" / "vessels.json"
    errors: list[str] = []

    live = ais_burst(bbox, float(os.environ.get("AIS_BURST_SECONDS", 60)))
    # Keep live AIS seen in the previous snapshot for up to 45 min (sparse coverage).
    prev = read_json(out, {}) or {}
    now = time.time()
    if prev.get("rows"):
        live_ids = {r[0] for r in live}
        fields = prev.get("fields", FIELDS)
        it, isrc = fields.index("time"), fields.index("src")
        for r in prev["rows"]:
            if r[isrc] != "ais_live" or r[0] in live_ids:
                continue
            try:
                age = now - calendar.timegm(time.strptime(r[it], "%Y-%m-%d %H:%M:%S"))
            except (ValueError, TypeError):
                continue
            if age < 2700:
                live.append(r)

    try:
        sar_rows, sar_series = sar_detections()
    except Exception as exc:  # noqa: BLE001
        errors.append(f"SAR: {exc}")
        sar_rows, sar_series = [], []
    try:
        arch_rows, arch_meta, transits = hormuz_ais_archive()
    except Exception as exc:  # noqa: BLE001
        errors.append(f"Hormuz AIS: {exc}")
        arch_rows, arch_meta, transits = [], {}, []

    # Live AIS wins over the archive for the same MMSI.
    live_ids = {r[0] for r in live}
    rows = live + sar_rows + [r for r in arch_rows if r[0] not in live_ids]
    write_json(out, {"generated": utc_now_iso(), "fields": FIELDS, "rows": rows,
                     "sources": {"ais_live": len(live), "sar": len(sar_rows),
                                 "ais_hormuz": len(arch_rows)},
                     "archive": arch_meta, "errors": errors})

    in_box = Counter(r[7] for r in rows if r[2] is not None and in_bbox(r[3], r[2], hbox))
    write_json(DATA_DIR / "live" / "hormuz.json", {
        "generated": utc_now_iso(), "box": hbox, "in_box": dict(in_box),
        "sar_series": sar_series, "transits": transits, "archive": arch_meta,
        "status": straits_status(),
    })
    log.info("vessels: %d rows (%s)", len(rows), dict(Counter(r[7] for r in rows)))


if __name__ == "__main__":
    main()
