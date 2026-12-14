/**
 * dsh-env-wallpaper — Host half.
 *
 * Closed loop: resolve a location (manual override, else public-IP lookup) ->
 * local weather -> wallpaper search term -> image search through the installed
 * `dsh-image-hunt` plugin -> the first candidate that passes the quality gate ->
 * applied as the DSH shell background through the installed
 * `dsh-shell-wallpaper` plugin. Old wallpaper files are pruned to `MAX_KEEP`.
 *
 * The image is applied the same way that plugin's own control panel applies a
 * URL import: the file lands in its wallpaper directory and its settings file
 * records `imagePath`, `enabled`. That plugin re-reads the settings on every
 * `/wallpaper/api/info` request and its Client repaints when `revision` changes.
 *
 * A JSON record of every run is written to
 * `$DSH_HOME/storages/env-wallpaper/latest-search.json`, readable without an
 * attached console.
 */
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { randomBytes } from 'node:crypto'
import path from 'node:path'

/** Used when neither the manual override nor IP geolocation yields a location. */
const FALLBACK_LOCATION = {
  label: 'Beijing',
  latitude: 39.9042,
  longitude: 116.4074,
}

/**
 * Manual override. Fill MANUAL_LAT and MANUAL_LON together to pin the location;
 * a proxy makes IP geolocation report the proxy's city, so this wins when set.
 * MANUAL_CITY is only the English name used in the search term.
 */
const MANUAL_CITY = ''
const MANUAL_LAT = null
const MANUAL_LON = null

/** Free, key-less IP geolocation endpoints, tried in order. */
const GEO_ENDPOINTS = [
  {
    url: 'http://ip-api.com/json/',
    pick: (data) => ({ city: data?.city, lat: Number(data?.lat), lon: Number(data?.lon) }),
  },
  {
    url: 'https://ipapi.co/json/',
    pick: (data) => ({ city: data?.city, lat: Number(data?.latitude), lon: Number(data?.longitude) }),
  },
]

/** Give up on one endpoint after this; then fall back silently. */
const GEO_TIMEOUT_MS = 5000

/** Refresh period: 30 minutes. */
const REFRESH_MS = 30 * 60 * 1000

/** Image search engine: bing returns clean original URLs and reachable pages. */
const ENGINE = 'bing'

/** Appended to the composed term to steer Bing away from dusk/night artwork. */
const QUERY_SUFFIX = 'daylight high resolution'

/** Minimum real pixel width of an accepted image. */
const MIN_WIDTH = 1920

/** How many wallpaper files to keep; older ones are deleted after each change. */
const MAX_KEEP = 10

/** Search tool registered by the dsh-image-hunt plugin. */
const SEARCH_TOOL = 'image_search'

/** How many search candidates to consider per run. */
const CANDIDATE_LIMIT = 10

/** Where the run record lands, readable without an attached console. */
const STATE_DIR = path.join(process.env.DSH_HOME ?? '.', 'storages', 'env-wallpaper')
const RESULT_FILE = path.join(STATE_DIR, 'latest-search.json')

/** Directory and settings file owned by dsh-shell-wallpaper. */
const WALLPAPER_DIR = (
  typeof process.env.DSH_WALLPAPER_DIR === 'string' && process.env.DSH_WALLPAPER_DIR.trim() !== ''
    ? process.env.DSH_WALLPAPER_DIR.trim()
    : path.join(homedir(), '.dsh', 'wallpaper')
).replace(/\\/g, '/')
const WALLPAPER_SETTINGS = path.join(WALLPAPER_DIR, 'settings.json')

/** Only files this plugin writes are eligible for pruning. */
const WALLPAPER_FILE = /^wallpaper-[a-z0-9]+-[a-f0-9]+\.(?:jpg|png|gif|webp|bmp)$/i

/** Guard rails while fetching a candidate image. */
const MAX_IMAGE_BYTES = 12 * 1024 * 1024
const FETCH_TIMEOUT_MS = 15000

/**
 * WMO weather interpretation codes mapped to one natural English word.
 * Codes are grouped so the composed term stays readable.
 */
const WEATHER_WORDS = new Map([
  [0, 'clear'],
  [1, 'mostly-clear'],
  [2, 'partly-cloudy'],
  [3, 'cloudy'],
  [45, 'foggy'],
  [48, 'foggy'],
  [51, 'drizzle'],
  [53, 'drizzle'],
  [55, 'drizzle'],
  [56, 'freezing-drizzle'],
  [57, 'freezing-drizzle'],
  [61, 'rainy'],
  [63, 'rainy'],
  [65, 'rainy'],
  [66, 'freezing-rain'],
  [67, 'freezing-rain'],
  [71, 'snowy'],
  [73, 'snowy'],
  [75, 'snowy'],
  [77, 'snowy'],
  [80, 'rain-showers'],
  [81, 'rain-showers'],
  [82, 'rain-showers'],
  [85, 'snow-showers'],
  [86, 'snow-showers'],
  [95, 'stormy'],
  [96, 'stormy'],
  [99, 'stormy'],
])

/**
 * Map a WMO weather code to an English word.
 *
 * @param {number} weatherCode WMO weather interpretation code.
 * @returns {string} A single-word English descriptor.
 */
export function weatherWord(weatherCode) {
  return WEATHER_WORDS.get(weatherCode) ?? 'unknown-weather'
}

/**
 * Build the wallpaper search term, for example `Beijing rainy night city wallpaper`.
 *
 * @param {number} weatherCode WMO weather interpretation code.
 * @param {boolean} isDay Whether it is daytime at the location.
 * @param {{ label: string }} [location] Resolved location.
 * @returns {string} The composed term, without the query suffix.
 */
export function buildSearchTerm(weatherCode, isDay, location = FALLBACK_LOCATION) {
  const period = isDay ? 'day' : 'night'
  return `${location.label} ${weatherWord(weatherCode)} ${period} city wallpaper`
}

/**
 * The manual override, when both coordinates are configured.
 *
 * @returns {{ label: string, latitude: number, longitude: number } | null} Override or null.
 */
export function manualLocation() {
  const latitude = Number(MANUAL_LAT)
  const longitude = Number(MANUAL_LON)
  if (MANUAL_LAT === null || MANUAL_LON === null) return null
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null
  if (Math.abs(latitude) > 90 || Math.abs(longitude) > 180) return null

  const label = typeof MANUAL_CITY === 'string' && MANUAL_CITY.trim() !== '' ? MANUAL_CITY.trim() : FALLBACK_LOCATION.label
  return { label, latitude, longitude }
}

/**
 * Resolve the location: manual override first, then IP geolocation, then the
 * built-in default. Never throws — a failed lookup degrades silently.
 *
 * @param {{ label: string, latitude: number, longitude: number } | null} [manual] Override to use.
 * @returns {Promise<{ label: string, latitude: number, longitude: number, source: string }>} Resolved location.
 */
export async function locate(manual = manualLocation()) {
  if (manual !== null) {
    return { ...manual, source: 'manual' }
  }

  for (const endpoint of GEO_ENDPOINTS) {
    try {
      const response = await fetch(endpoint.url, {
        signal: AbortSignal.timeout(GEO_TIMEOUT_MS),
        headers: { accept: 'application/json' },
      })
      if (!response.ok) continue

      const picked = endpoint.pick(await response.json())
      if (!Number.isFinite(picked.lat) || !Number.isFinite(picked.lon)) continue
      if (Math.abs(picked.lat) > 90 || Math.abs(picked.lon) > 180) continue

      const city = typeof picked.city === 'string' ? picked.city.trim() : ''
      return {
        label: city !== '' ? city : FALLBACK_LOCATION.label,
        latitude: picked.lat,
        longitude: picked.lon,
        source: `ip:${new URL(endpoint.url).host}`,
      }
    } catch {
      /* timeout, offline, or malformed payload → try the next endpoint */
    }
  }

  return { ...FALLBACK_LOCATION, source: 'fallback' }
}

/**
 * Append the quality/relevance suffix that is actually sent to the engine.
 *
 * @param {string} term Base term from {@link buildSearchTerm}.
 * @returns {string} The query sent to the image search.
 */
export function buildQuery(term) {
  return `${term} ${QUERY_SUFFIX}`
}

/**
 * Open-Meteo free forecast endpoint for one location; no API key required.
 *
 * @param {{ latitude: number, longitude: number }} location Resolved location.
 * @returns {string} Request URL.
 */
function buildForecastUrl(location) {
  return (
    'https://api.open-meteo.com/v1/forecast' +
    `?latitude=${location.latitude}` +
    `&longitude=${location.longitude}` +
    '&current=weather_code,is_day' +
    '&timezone=auto'
  )
}

/**
 * Fetch the current weather code and day/night state from Open-Meteo.
 *
 * @param {{ latitude: number, longitude: number }} [location] Resolved location.
 * @returns {Promise<{ weatherCode: number, isDay: boolean }>} Current conditions.
 */
export async function fetchWeather(location = FALLBACK_LOCATION) {
  const response = await fetch(buildForecastUrl(location))
  if (!response.ok) {
    throw new Error(`Open-Meteo responded with HTTP ${response.status}`)
  }

  const payload = await response.json()
  const current = payload?.current
  if (typeof current?.weather_code !== 'number') {
    throw new Error('Open-Meteo response is missing current.weather_code')
  }

  return {
    weatherCode: current.weather_code,
    isDay: Number(current.is_day) === 1,
  }
}

/**
 * Run the search through the tool that dsh-image-hunt registered.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx Plugin context with `tools`.
 * @param {string} query Search query.
 * @returns {Promise<{ via: string, results: unknown[], total: number, errors: unknown[] }>} Search output.
 */
export async function searchWithTool(ctx, query) {
  const tool = ctx.tools.get(SEARCH_TOOL)
  if (!tool) {
    throw new Error(`${SEARCH_TOOL} is not registered in this scope`)
  }

  const response = await tool.execute({ query, engine: ENGINE, minPixels: MIN_WIDTH }, {})
  return {
    via: `tool:${SEARCH_TOOL}`,
    results: Array.isArray(response?.results) ? response.results : [],
    total: Number(response?.total ?? 0),
    errors: Array.isArray(response?.errors) ? response.errors : [],
  }
}

/**
 * Fallback: call the package's exported search directly when the tool is not
 * reachable from this scope.
 *
 * @param {string} query Search query.
 * @returns {Promise<{ via: string, results: unknown[], total: number, errors: unknown[] }>} Search output.
 */
export async function searchWithPackage(query) {
  const { searchAll } = await import('dsh-image-hunt')
  const response = await searchAll(query, { limit: 20, engine: ENGINE, minPixels: MIN_WIDTH })
  return {
    via: 'package:searchAll',
    results: Array.isArray(response?.results) ? response.results : [],
    total: Number(response?.total ?? 0),
    errors: Array.isArray(response?.errors) ? response.errors : [],
  }
}

/** Keep only what a human needs from a candidate. */
function pickCandidate(candidate) {
  return {
    url: candidate?.full ?? candidate?.url ?? '',
    sourcePage: candidate?.page ?? '',
    title: candidate?.title ?? '',
    engine: candidate?.engine ?? '',
    width: candidate?.width ?? null,
    height: candidate?.height ?? null,
  }
}

/** Reject anything that is not a public http(s) URL before fetching it. */
export function isPublicHttpUrl(raw) {
  let url
  try {
    url = new URL(raw)
  } catch {
    return false
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  if (url.username !== '' || url.password !== '') return false

  const host = url.hostname.toLowerCase()
  if (host === '' || host === 'localhost' || host.endsWith('.localhost')) return false

  const octets = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (octets !== null) {
    const [a, b] = [Number(octets[1]), Number(octets[2])]
    if (a === 0 || a === 10 || a === 127) return false
    if (a === 100 && b >= 64 && b <= 127) return false
    if (a === 169 && b === 254) return false
    if (a === 172 && b >= 16 && b <= 31) return false
    if (a === 192 && b === 168) return false
    if (a === 198 && (b === 18 || b === 19)) return false
  }
  if (host === '::1' || host.startsWith('[')) return false
  return true
}

/** Recognise a real image by its magic bytes; never trust the extension/type. */
export function sniffImage(buffer) {
  const b = buffer
  if (b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { ext: '.jpg', type: 'image/jpeg' }
  if (
    b.length > 8 &&
    b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  ) {
    return { ext: '.png', type: 'image/png' }
  }
  if (b.length > 6 && /^GIF8[79]a$/.test(b.subarray(0, 6).toString('ascii'))) {
    return { ext: '.gif', type: 'image/gif' }
  }
  if (
    b.length > 12 &&
    b.subarray(0, 4).toString('ascii') === 'RIFF' &&
    b.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return { ext: '.webp', type: 'image/webp' }
  }
  if (b.length > 2 && b[0] === 0x42 && b[1] === 0x4d) return { ext: '.bmp', type: 'image/bmp' }
  return null
}

/**
 * Read the real pixel size from the image header, so the width gate uses the
 * bytes actually downloaded rather than a search engine's reported metadata.
 *
 * @param {Buffer} b Image bytes.
 * @param {string} ext Extension from {@link sniffImage}.
 * @returns {{ width: number, height: number } | null} Pixel size, or null when unreadable.
 */
export function imageSize(b, ext) {
  try {
    if (ext === '.jpg') {
      let i = 2
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) {
          i += 1
          continue
        }
        const marker = b[i + 1]
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
          i += 2
          continue
        }
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: b.readUInt16BE(i + 5), width: b.readUInt16BE(i + 7) }
        }
        i += 2 + b.readUInt16BE(i + 2)
      }
      return null
    }
    if (ext === '.png') {
      return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) }
    }
    if (ext === '.gif') {
      return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) }
    }
    if (ext === '.bmp') {
      return { width: Math.abs(b.readInt32LE(18)), height: Math.abs(b.readInt32LE(22)) }
    }
    if (ext === '.webp') {
      const fourcc = b.subarray(12, 16).toString('ascii')
      if (fourcc === 'VP8X') {
        return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) }
      }
      if (fourcc === 'VP8 ') {
        return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff }
      }
      if (fourcc === 'VP8L') {
        const bits = b.readUInt32LE(21)
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 }
      }
    }
  } catch {
    /* truncated or unexpected header */
  }
  return null
}

/**
 * Download one candidate and prove it is an image.
 *
 * @param {string} url Public image URL.
 * @returns {Promise<{ buffer: Buffer, ext: string, type: string, size: { width: number, height: number } | null }>} Downloaded image.
 */
export async function downloadImage(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'follow' })
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`)
  }

  const buffer = Buffer.from(await response.arrayBuffer())
  if (buffer.length === 0) throw new Error('empty body')
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error(`too large (${buffer.length} bytes)`)

  const sniffed = sniffImage(buffer)
  if (sniffed === null) throw new Error('not a recognised image')
  return { buffer, ...sniffed, size: imageSize(buffer, sniffed.ext) }
}

/** Read dsh-shell-wallpaper's settings file, tolerating a missing or torn file. */
async function readWallpaperSettings() {
  try {
    const parsed = JSON.parse(await readFile(WALLPAPER_SETTINGS, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed
  } catch {
    /* no settings yet, or unreadable → start from an empty patch */
  }
  return {}
}

/** Atomically persist dsh-shell-wallpaper's settings file. */
async function writeWallpaperSettings(next) {
  await mkdir(WALLPAPER_DIR, { recursive: true })
  const temp = `${WALLPAPER_SETTINGS}.${randomBytes(4).toString('hex')}.tmp`
  await writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  await rename(temp, WALLPAPER_SETTINGS)
}

/**
 * Delete all but the newest `keep` wallpaper files this plugin wrote.
 * `settings.json`, `README.md`, and anything else in the directory stay.
 *
 * @param {number} keep How many images to keep.
 * @returns {Promise<string[]>} Names that were removed.
 */
export async function pruneWallpapers(keep = MAX_KEEP) {
  let names
  try {
    names = await readdir(WALLPAPER_DIR)
  } catch {
    return []
  }

  const files = []
  for (const name of names) {
    if (!WALLPAPER_FILE.test(name)) continue
    try {
      const info = await stat(path.join(WALLPAPER_DIR, name))
      files.push({ name, mtimeMs: info.mtimeMs })
    } catch {
      /* vanished while listing */
    }
  }

  files.sort((left, right) => right.mtimeMs - left.mtimeMs)
  const removed = []
  for (const file of files.slice(keep)) {
    try {
      await unlink(path.join(WALLPAPER_DIR, file.name))
      removed.push(file.name)
    } catch {
      /* already gone */
    }
  }
  return removed
}

/**
 * Save already-downloaded bytes and point dsh-shell-wallpaper at them, taking
 * the same steps as its own `/wallpaper/api/import-url` route.
 *
 * @param {Awaited<ReturnType<typeof downloadImage>>} image Downloaded image.
 * @returns {Promise<{ imagePath: string, bytes: number, contentType: string, width: number, height: number }>} What was applied.
 */
async function commitImage(image) {
  await mkdir(WALLPAPER_DIR, { recursive: true })
  const imagePath = path
    .join(WALLPAPER_DIR, `wallpaper-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}${image.ext}`)
    .replace(/\\/g, '/')
  await writeFile(imagePath, image.buffer)

  const settings = await readWallpaperSettings()
  await writeWallpaperSettings({ ...settings, imagePath, enabled: true })

  return {
    imagePath,
    bytes: image.buffer.length,
    contentType: image.type,
    width: image.size?.width ?? 0,
    height: image.size?.height ?? 0,
  }
}

/** Apply the first candidate that passes every quality gate. */
async function applyFirstUsable(candidates) {
  const attempts = []
  for (const candidate of candidates) {
    if (!candidate.url) continue
    if (!isPublicHttpUrl(candidate.url)) {
      attempts.push({ url: candidate.url, skipped: 'not-a-public-http-url' })
      continue
    }
    try {
      const image = await downloadImage(candidate.url)
      if (image.size === null) {
        attempts.push({ url: candidate.url, skipped: 'unknown-dimensions' })
        continue
      }
      if (image.size.width < MIN_WIDTH) {
        attempts.push({ url: candidate.url, skipped: `too-narrow (${image.size.width}px)` })
        continue
      }

      const applied = await commitImage(image)
      return { applied: { ...applied, url: candidate.url, sourcePage: candidate.sourcePage }, attempts }
    } catch (error) {
      attempts.push({ url: candidate.url, error: error instanceof Error ? error.message : String(error) })
    }
  }
  return { applied: null, attempts }
}

/** Persist the run record. */
async function writeResult(record) {
  await mkdir(STATE_DIR, { recursive: true })
  await writeFile(RESULT_FILE, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
}

/**
 * Host plugin entry: build the query, search images, apply the first usable one,
 * prune old files, then repeat.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx Plugin context.
 */
export function apply(ctx) {
  ctx.effect(() => {
    let timer

    const refresh = async () => {
      const startedAt = new Date().toISOString()
      try {
        const location = await locate()
        const { weatherCode, isDay } = await fetchWeather(location)
        const term = buildSearchTerm(weatherCode, isDay, location)
        const query = buildQuery(term)
        console.log(`🎉 [dsh-env-wallpaper] 当前位置 ${location.label} (${location.source})，搜索词：${query}`)

        let search
        try {
          search = await searchWithTool(ctx, query)
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error)
          console.warn(`[dsh-env-wallpaper] 工具调用失败，改用包导出函数：${reason}`)
          search = await searchWithPackage(query)
        }

        const candidates = search.results.slice(0, CANDIDATE_LIMIT).map(pickCandidate)
        const { applied, attempts } = await applyFirstUsable(candidates)
        const pruned = await pruneWallpapers()

        await writeResult({
          generatedAt: startedAt,
          term,
          query,
          location,
          weather: { code: weatherCode, isDay },
          via: search.via,
          total: search.total,
          minWidth: MIN_WIDTH,
          top: candidates.slice(0, 2),
          wallpaper: applied,
          attempts,
          pruned,
          errors: search.errors,
        })

        if (applied === null) {
          console.warn('[dsh-env-wallpaper] 没有满足条件的图片，壁纸未更换')
        } else {
          console.log(`🖼️ [dsh-env-wallpaper] 壁纸已自动更换：${applied.url} (${applied.width}x${applied.height})`)
        }
        if (pruned.length > 0) {
          console.log(`🧹 [dsh-env-wallpaper] 清理旧壁纸 ${pruned.length} 张`)
        }
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        console.warn(`[dsh-env-wallpaper] 链路失败：${reason}`)
        try {
          await writeResult({ generatedAt: startedAt, failed: true, error: reason })
        } catch {}
      }
    }

    void refresh()
    timer = setInterval(() => {
      void refresh()
    }, REFRESH_MS)

    return () => {
      clearInterval(timer)
    }
  }, 'env-wallpaper-refresh')
}

/** Host tools are required: the search step runs through `ctx.tools`. */
export const inject = ['tools']
