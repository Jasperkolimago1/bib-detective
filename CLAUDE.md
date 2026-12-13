# Bib Detective: notes for Claude Code

Static site, no build step, no dependencies to install. Hosted with GitHub Pages from `main` / root.

## Files
- `index.html`: markup and all CSS (race-bib design: track-red header with lane lines, white paper bibs).
- `app.js`: all logic, wrapped in one block. Sections: reading photos (exifr from jsDelivr), clustering into race days, drawing bibs, OpenStreetMap reverse geocoding, Claude API call with web search, sharing (copy list, CSV), wiring.
- `README.md`: user-facing setup.

## How a lookup works
1. `cluster()` groups photos by local date and distance (< 30 km) into events with ids like `2024-04-13@42.35,-71.08`.
2. `geocode()` calls Nominatim reverse geocoding (max 1 request per second, cached in localStorage under `bibdet:geo`).
3. `askOne()` sends one Messages API request per event from the browser with the user's key (`anthropic-dangerous-direct-browser-access: true`), with the `web_search` server tool. It handles `stop_reason: "pause_turn"` by sending the assistant content back. Claude ends with a JSON object in a ```json fence; citations and search result URLs are used to validate `source_url`.
4. Results are stored per event id in localStorage (`bibdet:results`), so re-adding the same photos restores names and user edits (`edited: true` is never overwritten by a lookup).

## Rules
- Never commit an API key. The key lives only in the user's browser (`bibdet:key`).
- Anything from the API, OpenStreetMap or photo metadata is text: escape it with `esc()` before it goes into HTML; only link to `https://` URLs.
- Keep it a plain static site that works when opened from GitHub Pages.

## Test locally
`python3 -m http.server 8000`, open http://localhost:8000, drop photos that have GPS and date in their EXIF.
