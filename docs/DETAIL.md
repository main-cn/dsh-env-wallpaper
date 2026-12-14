# Environment wallpaper

Locates you, derives a wallpaper search term from the local weather and
day/night state, and swaps the shell background to imagery that matches the sky
outside.

## What it does

- Resolves the location first: the `MANUAL_CITY` / `MANUAL_LAT` / `MANUAL_LON`
  override when set, otherwise a free IP geolocation lookup
  (`ip-api.com`, then `ipapi.co`, 5 s timeout each). A failed lookup degrades
  silently to Beijing, `39.9042, 116.4074`.
- Requests the free [Open-Meteo](https://open-meteo.com/) forecast for that
  location, asking only for `weather_code` and `is_day`.
- Maps the WMO weather code to one English word, such as `clear`, `rainy`,
  `snowy`, or `foggy`, and combines it with the day/night state.
- Composes a term like `Beijing rainy night city wallpaper`.
- Searches images for that term through the `dsh-image-hunt` plugin's
  `image_search` tool (`engine: bing`, whose original URLs and source pages are
  clean and reachable).
- Downloads candidates in order and applies the first one that is a real image
  (verified by magic bytes) and at least `MIN_WIDTH` (default 1920) pixels wide,
  measured from the downloaded header rather than the engine's metadata.
- Prunes older images, keeping the newest 10.
- Writes the outcome to `$DSH_HOME/storages/env-wallpaper/latest-search.json`,
  which holds the resolved location and its `source` (`manual`, `ip:<host>`, or
  `fallback`), the term, the weather, the tool path used, the applied image, and
  every download attempt.
- Repeats once at activation and then every 30 minutes.

## How the wallpaper is applied

`dsh-shell-wallpaper` keeps its state in `settings.json` inside its wallpaper
directory (default `~/.dsh/wallpaper`) and re-reads it on every
`/wallpaper/api/info` request, so the Client repaints within about a second.
This plugin does what that plugin's own `/wallpaper/api/import-url` route does:
download the URL, save the bytes under the wallpaper directory, then record
`imagePath` and `enabled: true` in `settings.json` (atomically, preserving other
keys). It does not go through HTTP, so it needs no Web authentication token.

Guard rails: only public `http(s)` URLs, 15 s timeout, 12 MiB cap, and magic-byte
image detection. A candidate that fails any check is skipped and the next one is
tried.

## Using it

Enable the bundle in **Plugins**. It runs on the Host and needs no API key. The
only optional configuration is the manual location override. `dsh-image-hunt`
must be installed **and enabled as a bundle** in
the same profile: with the plugin row disabled its tools are never registered,
so the search falls back to the package export recorded in `via`. Read the latest
outcome from the JSON file above; the Host console also prints the term and each
candidate, but a packaged GUI has no attached console.

## Limitations

- Automatic location comes from the public IP, so a VPN or proxy reports the
  proxy's city; set the manual override when that matters.
- The wallpaper follows the weather only on refresh; there is no manual trigger yet.
- `dsh-shell-wallpaper` must be enabled; when it is not, the files are still
  written but nothing visible changes.
- When `ctx.tools` cannot resolve `image_search`, the plugin falls back to the
  package's exported `searchAll`, and the JSON `via` field records which path ran.
- A failed request keeps the plugin alive, logs a warning, and rewrites the JSON
  with `failed: true` instead of results.
