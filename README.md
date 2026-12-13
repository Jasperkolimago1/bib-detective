# Bib Detective

Drop in race-day photos and Bib Detective works out which running race each one came from.

1. It reads the date and GPS location saved in each photo (in your browser; photos are never uploaded).
2. It groups photos taken on the same day within 30 km of each other into one race day.
3. For each race day it looks up the spot on OpenStreetMap, then asks Claude to search the web for the race held there on that date.
4. Each race day shows up as a bib with the race name, distance, how sure it is, and a link to the page that confirms it. You can edit any name, then copy the list or download a CSV.

## What you need

- A Claude API key from [platform.claude.com](https://platform.claude.com) (API keys), with some credits on the account.
- Web search enabled for your API organization (it is on unless an admin turned it off).

Paste the key into the key box on the page and press **Save**. It's stored only in that browser's local storage and sent only to `api.anthropic.com`. It is never part of this repository.

## Cost

Each race day uses up to 5 web searches ($10 per 1,000 searches) plus the tokens Claude reads, billed to your API account. Turning on "Also show Claude two photos" adds image tokens.

## Run it

It's a static site with no build step.

- **On GitHub Pages:** Settings → Pages → Build and deployment → Source: *Deploy from a branch*, Branch: `main`, folder `/ (root)`. The site appears at `https://<your-username>.github.io/bib-detective/`.
- **Locally:** `python3 -m http.server 8000` in this folder, then open http://localhost:8000.

## Privacy

- Photos stay on your device. Thumbnails are made in the browser.
- For each race day, the GPS point goes to OpenStreetMap's Nominatim service (to name the spot), and the date, times, GPS point and place name go to Anthropic. With "Also show Claude two photos" on, two downsized photos per race day go to Anthropic too.
- Results, typed place names and your key are kept in this browser's local storage.

## Settings in the code

At the top of `app.js`:

- `MODEL`: the Claude model used (default `claude-sonnet-5-5`).
- `SEARCH_TOOL`: the web search tool version and `max_uses` per race day.
- `PARALLEL`: how many race days are looked up at once.

Place names © OpenStreetMap contributors.
