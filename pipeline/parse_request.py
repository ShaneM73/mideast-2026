"""Turn an 'analysis-request' GitHub issue body into a validated request spec.

Reads the issue body from $ISSUE_BODY, writes request.yaml, prints a one-line summary.
Exit code 2 = invalid request (the workflow comments the reason back on the issue).
"""
from __future__ import annotations

import os
import re
import sys
from datetime import date

import yaml

from common import in_bbox, load_settings


def fail(msg: str) -> None:
    print(msg)
    with open(os.environ.get("GITHUB_OUTPUT", os.devnull), "a", encoding="utf-8") as f:
        f.write("error=" + " ".join(str(msg).split())[:300] + "\n")
    sys.exit(2)


def check_window(w, name):
    if w is None:
        return None
    try:
        s, e = date.fromisoformat(str(w["start"])), date.fromisoformat(str(w["end"]))
    except (KeyError, TypeError, ValueError):
        fail(f"{name} needs start and end dates as YYYY-MM-DD.")
    if s >= e:
        fail(f"{name} start must be before its end.")
    if (e - s).days > 120:
        fail(f"{name} window is longer than 120 days.")
    if s < date(2016, 1, 1):
        fail(f"{name} starts before 2016.")
    return {"start": s.isoformat(), "end": e.isoformat()}


def main() -> None:
    body = os.environ.get("ISSUE_BODY", "")
    m = re.search(r"```(?:ya?ml)?\s*\n(.*?)```", body, re.S)
    if not m:
        fail("No ```yaml block found in the issue body.")
    try:
        spec = yaml.safe_load(m.group(1)) or {}
    except yaml.YAMLError as exc:
        fail(f"YAML could not be parsed: {exc}")
    try:
        lat, lon = float(spec["lat"]), float(spec["lon"])
    except (KeyError, TypeError, ValueError):
        fail("lat and lon are required numbers.")
    bbox = load_settings()["region"]["bbox"]
    if not in_bbox(lon, lat, bbox):
        fail(f"Location {lat}, {lon} is outside the covered region {bbox}.")
    half = float(spec.get("half_size_deg", 0.1))
    if not 0.02 <= half <= 0.25:
        fail("half_size_deg must be between 0.02 and 0.25.")
    b = check_window(spec.get("baseline"), "baseline")
    r = check_window(spec.get("recent"), "recent")
    if b and r and b["end"] >= r["start"]:
        fail("The baseline must end before the recent window starts.")
    label = str(spec.get("label") or f"Request {lat:.3f}, {lon:.3f}")[:80]
    out = {"lat": lat, "lon": lon, "half_size_deg": half, "label": label,
           "requested_by": os.environ.get("ISSUE_AUTHOR", ""),
           "note": f"GitHub issue #{os.environ.get('ISSUE_NUMBER', '?')}"}
    if b:
        out["baseline"] = b
    if r:
        out["recent"] = r
    with open("request.yaml", "w", encoding="utf-8") as f:
        yaml.safe_dump(out, f)
    aid = f"req_{lat:+.3f}_{lon:+.3f}".replace("+", "p").replace("-", "m").replace(".", "_")
    with open(os.environ.get("GITHUB_OUTPUT", os.devnull), "a", encoding="utf-8") as f:
        f.write(f"aoi_id={aid}\n")
    print(f"OK {label} @ {lat},{lon} ±{half}°")


if __name__ == "__main__":
    main()
