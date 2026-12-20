// ── Frame rate detection + frame-accurate stepping ───────────────────────────
//
// Browsers don't expose a video's frame rate, so we get it two ways:
//   1. probeFrameRate(file): read the MP4/MOV container's sample table (exact).
//   2. FpsEstimator: measure it from requestVideoFrameCallback timestamps while
//      the video plays (fallback for WebM, fragmented MP4, etc.).

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts'])

function fourcc(dv, off) {
  return String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3))
}

// Walk the boxes inside dv[start, end), returning [{ type, start, end }] (payload range)
function childBoxes(dv, start, end) {
  const out = []
  let off = start
  while (off + 8 <= end) {
    let size = dv.getUint32(off)
    const type = fourcc(dv, off + 4)
    let header = 8
    if (size === 1) {
      if (off + 16 > end) break
      size = Number(dv.getBigUint64(off + 8)); header = 16
    } else if (size === 0) {
      size = end - off
    }
    if (size < header || off + size > end) break
    out.push({ type, start: off + header, end: off + size })
    off += size
  }
  return out
}

function findBox(dv, start, end, type) {
  return childBoxes(dv, start, end).find(b => b.type === type) || null
}

// Locate the top-level moov box without reading the whole (possibly huge) file
async function readMoov(file) {
  let off = 0
  while (off + 8 <= file.size) {
    const head = new DataView(await file.slice(off, off + 16).arrayBuffer())
    let size = head.getUint32(0)
    const type = fourcc(head, 4)
    let header = 8
    if (size === 1) { size = Number(head.getBigUint64(8)); header = 16 }
    else if (size === 0) size = file.size - off
    if (size < header) return null
    if (type === 'moov') {
      if (size > 256 * 1024 * 1024) return null
      return new DataView(await file.slice(off + header, off + size).arrayBuffer())
    }
    off += size
  }
  return null
}

function parseVideoTrack(dv, trak) {
  const mdia = findBox(dv, trak.start, trak.end, 'mdia'); if (!mdia) return null
  const hdlr = findBox(dv, mdia.start, mdia.end, 'hdlr'); if (!hdlr) return null
  if (fourcc(dv, hdlr.start + 8) !== 'vide') return null

  const mdhd = findBox(dv, mdia.start, mdia.end, 'mdhd'); if (!mdhd) return null
  const version = dv.getUint8(mdhd.start)
  const timescale = dv.getUint32(mdhd.start + (version === 1 ? 20 : 12))
  if (!timescale) return null

  const minf = findBox(dv, mdia.start, mdia.end, 'minf'); if (!minf) return null
  const stbl = findBox(dv, minf.start, minf.end, 'stbl'); if (!stbl) return null
  const stts = findBox(dv, stbl.start, stbl.end, 'stts'); if (!stts) return null

  const entries = dv.getUint32(stts.start + 4)
  let frames = 0, ticks = 0, modeDelta = 0, modeCount = 0
  const counts = new Map()
  for (let i = 0; i < entries; i++) {
    const p = stts.start + 8 + i * 8
    if (p + 8 > stts.end) break
    const count = dv.getUint32(p), delta = dv.getUint32(p + 4)
    if (!count || !delta) continue
    frames += count; ticks += count * delta
    const c = (counts.get(delta) || 0) + count
    counts.set(delta, c)
    if (c > modeCount) { modeCount = c; modeDelta = delta }
  }
  if (!frames || !modeDelta) return null // e.g. fragmented MP4: samples live in moof boxes

  // Most common frame duration = nominal rate (robust to the odd long/short
  // frame that phones write into variable-frame-rate files)
  return { fps: timescale / modeDelta, avgFps: frames * timescale / ticks, frames }
}

export async function probeFrameRate(file) {
  try {
    const dv = await readMoov(file)
    if (!dv) return null
    for (const trak of childBoxes(dv, 0, dv.byteLength).filter(b => b.type === 'trak')) {
      const info = parseVideoTrack(dv, trak)
      if (info && info.fps > 1 && info.fps <= 1000) return info
    }
  } catch (e) {
    console.warn('[SparkQB] Frame rate probe failed:', e)
  }
  return null
}

// ── Runtime fallback: measure from presented frames ──────────────────────────
// mediaTime gaps between presented frames are whole multiples of the frame
// duration (the display may skip frames at high fps or fast playback), so the
// smallest gap that keeps recurring is one frame.
export class FpsEstimator {
  constructor() { this.reset() }
  reset() { this.deltas = []; this.last = null; this.fps = null }

  add(meta) {
    const t = meta.mediaTime
    if (this.last !== null) {
      const d = t - this.last
      if (d > 0.0015 && d < 0.25) {
        this.deltas.push(d)
        if (this.deltas.length > 240) this.deltas.shift()
      }
    }
    this.last = t
    return this.estimate()
  }

  estimate() {
    if (this.deltas.length < 8) return null
    const sorted = [...this.deltas].sort((a, b) => a - b)
    // Timestamps can be rounded to the millisecond (WebM), so a one-frame gap
    // at 60fps shows up as 16 or 17ms: average the whole cluster.
    for (const d of sorted) {
      const cluster = sorted.filter(x => x >= d && x - d <= Math.max(0.0015, d * 0.06))
      if (cluster.length >= 4) {
        const mean = cluster.reduce((a, b) => a + b, 0) / cluster.length
        this.fps = snapFps(1 / mean)
        return this.fps
      }
    }
    return null
  }
}

const STANDARD_RATES = [24000/1001, 24, 25, 30000/1001, 30, 48, 50, 60000/1001, 60, 90, 100, 120, 240]
function snapFps(f) {
  // ms-rounded timestamps can't tell 59.94 from 60; whole rates are far more
  // common outside broadcast footage, so prefer them when it's that close
  const whole = STANDARD_RATES.find(s => Number.isInteger(s) && Math.abs(f - s) / s < 0.005)
  if (whole) return whole
  let best = f, bestErr = 0.02
  for (const s of STANDARD_RATES) {
    const err = Math.abs(f - s) / s
    if (err < bestErr) { bestErr = err; best = s }
  }
  return best
}

// ── Frame math ───────────────────────────────────────────────────────────────
// Frame k is shown for t in [k/fps, (k+1)/fps). Seeking to the exact boundary
// can round onto the previous frame, so we always seek to the frame's middle.
export function frameIndex(t, fps) {
  return Math.max(0, Math.floor(t * fps + 1e-3))
}

export function lastFrameIndex(duration, fps) {
  return Math.max(0, Math.ceil(duration * fps - 1e-3) - 1)
}

export function frameCenterTime(k, fps) {
  return (k + 0.5) / fps
}

export function formatFps(fps) {
  if (!fps) return '–'
  const r = Math.round(fps * 100) / 100
  return Number.isInteger(r) ? String(r) : r.toFixed(2)
}
