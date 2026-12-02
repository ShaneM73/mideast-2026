# Mideast INT 2026

An open-source situational-awareness web app for the Middle East, served by **GitHub Pages**.
Data are collected by **GitHub Actions** workflows that run **only when started manually**. Nothing runs on a schedule.

It replaces the earlier `mideast` (Streamlit) and `mideast2` (Dash) apps, which needed a Python server.
This version is a static page plus on-demand data jobs, so there is no server to run, and API keys stay
in GitHub Secrets instead of a local `credentials.json`.

## What it does

| Panel | Contents |
|---|---|
| **Overview** | KPI tiles (aircraft airborne, vessels, news events, watch areas, Hormuz status), top hotspots, event mix, events by country, 14-day trend |
| **Live layers** | Aircraft (OpenSky → adsb.lol → adsb.fi fallback), live AIS ships, Sentinel-1 SAR ship detections, archived Hormuz AIS, GDELT event density by category, ranked hotspots, watch areas. Filters (callsign/MMSI search, altitude, on-ground), CSV/GeoJSON export |
| **News hotspots** | GDELT clusters with event counts, violence/coercion share, Goldstein/tone, 24 h trend, category breakdown and the most-cited source articles |
| **Change Lab — watch areas** | Daily Sentinel-1/2 pipeline results: true/false colour and radar before/after with a **swipe comparator**, ΔNDVI / ΔNBR / ΔVV on fixed scales, strong-change flags, K-means classes, histograms, a pixel inspector, scene-level provenance, downloads |
| **Change Lab — live imagery** | Sentinel-2/1 mosaics for **any place**, streamed from Microsoft Planetary Computer. ΔNDVI and ΔVV are computed in the browser, with year-on-year, month-on-month and pre-Feb-28 presets. *Draw an area → request a full analysis* (opens a GitHub issue) |
| **Strait of Hormuz** | straits.live transit verdict and situation summary (fetched live), SAR vs AIS counts in the strait, SAR detections per pass, archived gate crossings |
| **About** | Data freshness, sources, methods, limitations |

Other features: a feed-freshness indicator for each source, place search (OpenStreetMap Nominatim, `lat, lon`, hotspots and
watch areas), shareable URLs (map view, panel, layers and selected area are kept in the `#hash`), keyboard shortcuts
(1–6 panels, `[` panel, F/S/H layers, Esc), a detail drawer for aircraft, vessels and hotspots, and a mobile layout.

## Fixes carried over from `mideast2/tech_report_2026.md`

* **Cache identity**: results are keyed by the exact bbox, dates and scene IDs (a fingerprint). Hotspot IDs are based on
  location, so baseline and recent images from two different places can no longer be mixed (the cause of the four null
  hotspot records).
* **Alignment**: every scene is warped onto one shared grid with rasterio. Results with too little overlap get the status
  `low_overlap` or `low_coverage` instead of silent nulls. The odc-stac loader was dropped because it failed on newer Sentinel-1 RTC items.
* **Sentinel-2 quality**: per-pixel SCL cloud/shadow/cirrus/snow mask, and removal of the processing-baseline ≥ 04.00
  `+1000` DN offset.
* **Season control**: by default the windows are the last 45 days vs the same dates one year earlier.
* **News**: the time window really is 24 h (it was silently capped at 6 h). Events geocoded only to a country or province centroid are
  excluded from clustering; they used to create a fake "hotspot" at Iran's centroid. FIPS codes are corrected (Kuwait `KU`,
  Oman `MU`). Clustering uses haversine distance, and events are classed by CAMEO category.
* **Provenance**: scene IDs, dates, cloud cover, grid, parameters and pipeline version are stored with every result.
* **Downloads**: the summary CSV and per-area `meta.json` actually download (the old button had no callback).
* **Secrets**: GitHub Actions secrets instead of a `credentials.json` next to the code.

## How it runs

```
You start a workflow (Actions tab or gh CLI)     data branch (single force-pushed commit)      GitHub Pages
 Live feeds                 (~2 min)  ──► live/flights.json, vessels.json, news.json …  ──┐
 Satellite change analysis  (~30 min) ──► analyses/<area>/*.png, meta.json, index.json  ──┼─► web/ + data/  →  site
 analysis-request issue (collaborators) ► analyses/req_*/…                              ──┘
```

Refresh the data:

```bash
gh workflow run live.yml     -R ShaneM73/mideast-2026   # aircraft, ships, news hotspots, Hormuz
gh workflow run analysis.yml -R ShaneM73/mideast-2026   # Sentinel change screening (uses the last live run's hotspots)
```

The site shows each snapshot's age in the header and reloads the data on its own once a run has published. A push to
`main` only redeploys the site with the stored data; it downloads nothing. The page itself never starts a workflow,
because that would need a GitHub token inside a public page.

* `web/`: the static app (Leaflet; vanilla ES modules; no build step).
* `pipeline/`: Python data jobs (`feeds_flights.py`, `feeds_vessels.py`, `feeds_news.py`, `sentinel_change.py`,
  `parse_request.py`).
* `config/settings.yaml`: watch areas, windows, thresholds, region box.
* The `data` branch holds only the latest snapshot (one commit, force-pushed), so `main` never grows with data.

### One-time setup

1. Repository → Settings → Pages → Source: **GitHub Actions**.
2. Repository → Settings → Secrets and variables → Actions (all optional):
   * `AISSTREAM_KEY`: live AIS (without it, only SAR and archived AIS are shown);
   * `OPENSKY_CLIENT_ID` / `OPENSKY_CLIENT_SECRET` (OAuth2 API client), or legacy `OPENSKY_USERNAME` / `OPENSKY_PASSWORD`.
     Without them OpenSky is queried anonymously, with adsb.lol/adsb.fi as fallbacks.
3. Create the label `analysis-request` (used by the request button).
4. Run **Live feeds**, then **Satellite change analysis**, from the Actions tab whenever you want fresh data.

### Local preview

```bash
python -m venv .venv && . .venv/bin/activate
pip install -r pipeline/requirements.txt
scripts/dev.sh          # refresh feeds into web/data and serve on http://127.0.0.1:8000
scripts/dev.sh --sat    # also run the satellite analysis (~3 min per area)
```

## Caveats

Every layer is a snapshot of public data. Transponders can be off, GDELT geocoding and coding are automatic, satellite
revisits are irregular, and live imagery tiles are not cloud-masked. News density reflects media attention, and image differences
show change, not its cause. **Nothing here confirms a specific event**; check against independent reporting.

## Data sources & terms

OpenSky Network · adsb.lol (ODbL) · adsb.fi · AISStream.io · GDELT Project · Copernicus Sentinel data via Microsoft Planetary
Computer · `yasumorishima/hormuz-ais` (Hugging Face) · straits.live · basemaps © Esri, OpenStreetMap contributors.
Respect each provider's terms and rate limits.
