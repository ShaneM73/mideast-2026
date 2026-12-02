#!/usr/bin/env bash
# Local preview: refresh the live snapshots into web/data and serve the site.
#   scripts/dev.sh            feeds + serve on http://127.0.0.1:8000
#   scripts/dev.sh --sat      also run the satellite analysis (slow: ~3 min per area)
# Optional secrets are read from the environment: AISSTREAM_KEY, OPENSKY_CLIENT_ID/SECRET.
set -euo pipefail
cd "$(dirname "$0")/.."
export MIDEAST_DATA_DIR="$PWD/web/data"
PY="${PYTHON:-python3}"
$PY pipeline/feeds_news.py
$PY pipeline/feeds_flights.py
AIS_BURST_SECONDS="${AIS_BURST_SECONDS:-20}" $PY pipeline/feeds_vessels.py
if [[ "${1:-}" == "--sat" ]]; then $PY pipeline/sentinel_change.py; fi
echo "Serving http://127.0.0.1:8000"
cd web && $PY -m http.server 8000 --bind 127.0.0.1
