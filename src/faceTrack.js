// ── Face tracking for blur circles ───────────────────────────────────────────
//
// A track is a time-sorted list of detections { t, cx, cy, r } in *video pixel*
// coordinates, keyed by the exact media time of the frame they were found in.
// Display position for any frame is sampled from the track with temporal
// smoothing, so scrubbing, replays and exports all line up with the video.

let faceApiPromise = null

export function loadFaceDetector() {
  if (!faceApiPromise) {
    faceApiPromise = import('face-api.js').then(async (faceapi) => {
      const base = window.location.origin + '/faceapi'
      await faceapi.nets.ssdMobilenetv1.loadFromUri(base)
      return faceapi
    }).catch(e => { faceApiPromise = null; throw e })
  }
  return faceApiPromise
}

// Detect faces in a canvas. Returns [{ cx, cy, r }] in that canvas's pixels.
export async function detectFaces(canvas) {
  const faceapi = await loadFaceDetector()
  const dets = await faceapi.detectAllFaces(canvas, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.35 }))
  return dets.map(d => {
    const b = d.box
    return { cx: b.x + b.width / 2, cy: b.y + b.height / 2, r: Math.max(b.width, b.height) / 2 }
  })
}

// ── Track storage ────────────────────────────────────────────────────────────
function lowerBound(pts, t) {
  let lo = 0, hi = pts.length
  while (lo < hi) { const m = (lo + hi) >> 1; if (pts[m].t < t) lo = m + 1; else hi = m }
  return lo
}

export function hasPointNear(pts, t, tol) {
  const i = lowerBound(pts, t)
  return (i < pts.length && pts[i].t - t <= tol) || (i > 0 && t - pts[i - 1].t <= tol)
}

export function insertPoint(pts, p, tol) {
  const i = lowerBound(pts, p.t - tol)
  if (i < pts.length && Math.abs(pts[i].t - p.t) <= tol) pts[i] = p
  else pts.splice(lowerBound(pts, p.t), 0, p)
}

function nearestPoint(pts, t) {
  if (!pts.length) return null
  const i = lowerBound(pts, t)
  if (i === 0) return pts[0]
  if (i === pts.length) return pts[pts.length - 1]
  return (t - pts[i - 1].t <= pts[i].t - t) ? pts[i - 1] : pts[i]
}

// Where the face should be at time t, from the known detections: interpolate
// between neighbours, or extrapolate the latest velocity a little way.
function predict(pts, t) {
  const i = lowerBound(pts, t)
  const a = pts[i - 1], b = pts[i]
  if (a && b && b.t - a.t <= 1) {
    const k = (t - a.t) / (b.t - a.t)
    return { cx: a.cx + (b.cx - a.cx) * k, cy: a.cy + (b.cy - a.cy) * k, r: a.r + (b.r - a.r) * k, dt: Math.min(t - a.t, b.t - t) }
  }
  // One-sided: p0 = nearest point, p1 = the one beyond it
  const [p0, p1] = a ? [a, pts[i - 2]] : [b, pts[i + 1]]
  let vx = 0, vy = 0
  if (p1 && Math.abs(p0.t - p1.t) <= 0.5) {
    vx = (p0.cx - p1.cx) / (p0.t - p1.t); vy = (p0.cy - p1.cy) / (p0.t - p1.t)
  }
  const d = Math.max(-0.3, Math.min(0.3, t - p0.t))
  return { cx: p0.cx + vx * d, cy: p0.cy + vy * d, r: p0.r, dt: Math.abs(t - p0.t) }
}

// Pick the detected face that continues this track at time t, or null.
// Gates on distance from the predicted position (looser the longer it's been
// since a detection) and on size, so the blur doesn't hop to someone else.
export function matchFace(faces, pts, seed, t) {
  let ref, maxDist, sizeLo, sizeHi
  if (pts.length) {
    ref = predict(pts, t)
    maxDist = ref.r * (1 + 3 * Math.min(ref.dt, 1))
    sizeLo = 0.6; sizeHi = 1.7
  } else {
    ref = seed                       // first detection: the circle the user drew
    maxDist = Math.max(seed.r * 1.5, 30)
    sizeLo = 0.3; sizeHi = 3
  }
  let best = null, bestD = Infinity
  for (const f of faces) {
    const d = Math.hypot(f.cx - ref.cx, f.cy - ref.cy)
    const ratio = f.r / ref.r
    if (d > maxDist || ratio < sizeLo || ratio > sizeHi) continue
    if (d < bestD) { bestD = d; best = f }
  }
  return best
}

// ── Sampling with smoothing ──────────────────────────────────────────────────
// Position: Gaussian-weighted local linear fit around t (smooths detector
// jitter, interpolates between detections, and extrapolates a little past the
// newest one so the blur doesn't trail during live playback).
// Radius: wider Gaussian-weighted mean, since face size changes slowly but
// detector box size is the noisiest part.
function gaussWindow(pts, t, sig) {
  const lo = lowerBound(pts, t - 3 * sig)
  const hi = lowerBound(pts, t + 3 * sig)
  return pts.slice(lo, hi)
}

function localLinear(win, t, sig, key) {
  const tMin = win[0].t, tMax = win[win.length - 1].t
  const te = Math.max(tMin - sig, Math.min(tMax + sig, t)) // limit extrapolation
  let sw = 0, sd = 0, sv = 0, sdd = 0, sdv = 0
  for (const p of win) {
    const d = p.t - te
    const w = Math.exp(-0.5 * (d / sig) ** 2)
    const v = p[key]
    sw += w; sd += w * d; sv += w * v; sdd += w * d * d; sdv += w * d * v
  }
  if (sw < 1e-9) return null
  const den = sw * sdd - sd * sd
  if (win.length < 3 || den < 1e-12 * sw * sw) return sv / sw
  return (sdd * sv - sd * sdv) / den
}

function weightedMean(win, t, sig, key) {
  let sw = 0, sv = 0
  for (const p of win) {
    const w = Math.exp(-0.5 * ((p.t - t) / sig) ** 2)
    sw += w; sv += w * p[key]
  }
  return sw > 1e-9 ? sv / sw : null
}

function lerpGap(pts, t) {
  const i = lowerBound(pts, t)
  const a = pts[i - 1], b = pts[i]
  if (a && b && b.t - a.t <= 1) {
    const k = (t - a.t) / (b.t - a.t)
    return { cx: a.cx + (b.cx - a.cx) * k, cy: a.cy + (b.cy - a.cy) * k, r: a.r + (b.r - a.r) * k }
  }
  const n = nearestPoint(pts, t)
  return { cx: n.cx, cy: n.cy, r: n.r }
}

export function sampleTrack(pts, t, fps) {
  if (!pts || !pts.length) return null
  const frame = 1 / (fps || 30)
  const sigP = Math.max(0.04, 1.5 * frame)
  const sigR = Math.max(0.12, 4 * frame)

  const winP = gaussWindow(pts, t, sigP)
  const winR = gaussWindow(pts, t, sigR)
  const base = (!winP.length || !winR.length) ? lerpGap(pts, t) : null

  return {
    cx: winP.length ? localLinear(winP, t, sigP, 'cx') : base.cx,
    cy: winP.length ? localLinear(winP, t, sigP, 'cy') : base.cy,
    r:  winR.length ? weightedMean(winR, t, sigR, 'r')   : base.r,
  }
}
