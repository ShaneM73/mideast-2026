// Site configuration. REPO is used for "request analysis" links (GitHub issues).
export const REPO = "ShaneM73/mideast-2026";
export const DATA = "data";
export const PC_DATA = "https://planetarycomputer.microsoft.com/api/data/v1";
export const PC_STAC = "https://planetarycomputer.microsoft.com/api/stac/v1";
// Expected update cadence of each snapshot (minutes) — drives the freshness dots.
export const CADENCE = { flights: 30, vessels: 30, news: 30, analyses: 1440 };
export const REFRESH_MS = 120000;     // re-read snapshots every 2 min
export const REGION = { bounds: [[5, 22], [42, 75]], center: [29, 47], zoom: 5 };
