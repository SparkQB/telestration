// ── Face tracking for blur circles ───────────────────────────────────────────
//
// A track is a time-sorted list of detections in *video pixel* coordinates,
// keyed by the media time of the frame they were found in. Each point has the
// head itself ({ cx, cy, r }, used for matching the next frame) and the blur
// circle to draw ({ bx, by, br }, which may be widened to cover the face too).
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
  const dets = await faceapi.detectAllFaces(canvas, new faceapi.SsdMobilenetv1Options({ minConfidence: 0.2 }))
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

// Pick the detection (face or pose head) that continues this track at time t,
// or null. Gates on distance and size so the blur doesn't hop to someone else.
// A detection is accepted if it fits either of two references:
//  - the whole track, appearance-matched frames included (right when
//    appearance matching followed the head through a gap), or
//  - the last frame a model saw the head, held still rather than extrapolated,
//    with a limit that widens over time (right when appearance matching
//    wandered off onto the background), so a model detection wins the track back.
function gates(allPts, seed, t) {
  if (!allPts.length) {
    // First detection: the circle the user drew
    return [{ ref: seed, maxDist: Math.max(seed.r * 1.5, 30), lo: 0.3, hi: 3 }]
  }
  const out = []
  const p = predict(allPts, t)
  out.push({ ref: p, maxDist: p.r * (1 + 3 * Math.min(p.dt, 1)), lo: 0.5, hi: 2 })
  const model = allPts.filter(q => q.src !== 'look')
  if (model.length && model.length !== allPts.length) {
    const last = nearestPoint(model, t), dt = Math.abs(t - last.t)
    const ref = dt < 0.1 ? predict(model, t) : last
    out.push({ ref, maxDist: last.r * (1 + 6 * Math.min(dt, 1)), lo: 0.5, hi: 2 })
  }
  return out
}

export function matchFace(faces, allPts, seed, t) {
  let best = null, bestScore = Infinity
  for (const g of gates(allPts, seed, t)) {
    for (const f of faces) {
      const d = Math.hypot(f.cx - g.ref.cx, f.cy - g.ref.cy)
      const ratio = f.r / g.ref.r
      if (d > g.maxDist || ratio < g.lo || ratio > g.hi) continue
      const score = d / g.maxDist   // how comfortably it fits this gate
      if (score < bestScore) { bestScore = score; best = f }
    }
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
    return { cx: a.bx + (b.bx - a.bx) * k, cy: a.by + (b.by - a.by) * k, r: a.br + (b.br - a.br) * k }
  }
  const n = nearestPoint(pts, t)
  return { cx: n.bx, cy: n.by, r: n.br }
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
    cx: winP.length ? localLinear(winP, t, sigP, 'bx') : base.cx,
    cy: winP.length ? localLinear(winP, t, sigP, 'by') : base.cy,
    r:  winR.length ? weightedMean(winR, t, sigR, 'br')  : base.r,
  }
}

// ── Appearance fallback (side views, back of head, occlusion) ────────────────
// The face detector is trained mostly on front-facing faces and misses many
// profiles. When it misses, find the head by matching its image patch from the
// nearest tracked frame (normalised cross-correlation), near the predicted
// position. The detector re-anchors the track whenever it fires again.

const TPL = 16          // template half-size after normalising the head to this radius
const SCALES = [0.92, 1, 1.08]
const MIN_SCORE = 0.6
const MIN_TEXTURE = 0.5 // matched patch must have >= this share of the template's contrast
const LOST_FOR = 3      // seconds to keep searching after losing the head (ball in front, etc.)

let scratch = null
function grayPatch(src, cx, cy, half, n) {
  if (!scratch) scratch = document.createElement('canvas')
  scratch.width = n; scratch.height = n
  const ctx = scratch.getContext('2d', { willReadFrequently: true })
  ctx.clearRect(0, 0, n, n)
  ctx.drawImage(src, cx - half, cy - half, half * 2, half * 2, 0, 0, n, n)
  const d = ctx.getImageData(0, 0, n, n).data
  const g = new Float32Array(n * n)
  for (let i = 0; i < g.length; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]
  return g
}

// Head patch at (cx, cy, r) in src-canvas pixels, as a (2*TPL)^2 gray image
export function extractTemplate(src, cx, cy, r) {
  return grayPatch(src, cx, cy, r, TPL * 2)
}

function blend(a, b, k) {
  const out = new Float32Array(a.length)
  for (let i = 0; i < a.length; i++) out[i] = a[i] * (1 - k) + b[i] * k
  return out
}

// Best match for template tpl within `search` head radii of (cx, cy, r) in src.
// Returns { cx, cy, r, score } or null.
function matchTemplate(src, tpl, cx, cy, r, search) {
  const n = TPL * 2, m = Math.round(TPL * (1 + search)) * 2
  let tSum = 0, tSq = 0
  for (const v of tpl) { tSum += v; tSq += v * v }
  const N = n * n, tMean = tSum / N
  const tStd = Math.sqrt(Math.max(1e-6, tSq / N - tMean * tMean))
  if (tStd < 2) return null // flat patch: nothing to lock onto

  const span = m - n + 1, mid = (span - 1) / 2
  let best = null
  for (const s of SCALES) {
    const unit = (r * s) / TPL                 // src px per patch px
    const S = grayPatch(src, cx, cy, (m / 2) * unit, m)
    const scores = new Float32Array(span * span).fill(-1)
    let bi = -1, bRank = -Infinity
    for (let oy = 0; oy < span; oy++) {
      for (let ox = 0; ox < span; ox++) {
        let sSum = 0, sSq = 0, cross = 0
        for (let y = 0; y < n; y++) {
          const row = (oy + y) * m + ox, trow = y * n
          for (let x = 0; x < n; x++) {
            const v = S[row + x]
            sSum += v; sSq += v * v; cross += v * tpl[trow + x]
          }
        }
        const sMean = sSum / N
        const sStd = Math.sqrt(Math.max(1e-6, sSq / N - sMean * sMean))
        const i = oy * span + ox
        scores[i] = (cross / N - sMean * tMean) / (sStd * tStd)
        // Sky, grass and other flat areas can correlate by chance: skip them
        if (sStd < tStd * MIN_TEXTURE) continue
        // Prefer the nearer of two similar matches (distance in head radii)
        const rank = scores[i] - 0.04 * Math.hypot(ox - mid, oy - mid) / TPL
        if (rank > bRank) { bRank = rank; bi = i }
      }
    }
    if (bi < 0 || (best && bRank <= best.rank)) continue
    // Sub-pixel peak: fit a parabola through the neighbours in x and y, so
    // small rounding errors don't add up frame after frame
    const ox = bi % span, oy = (bi / span) | 0
    const sub = (a, b, c) => { const d = a - 2 * b + c; return d < 0 ? Math.max(-0.5, Math.min(0.5, 0.5 * (a - c) / d)) : 0 }
    const fx = ox > 0 && ox < span - 1 ? sub(scores[bi - 1], scores[bi], scores[bi + 1]) : 0
    const fy = oy > 0 && oy < span - 1 ? sub(scores[bi - span], scores[bi], scores[bi + span]) : 0
    best = {
      rank: bRank,
      score: scores[bi],
      cx: cx + (ox + fx + TPL - m / 2) * unit,
      cy: cy + (oy + fy + TPL - m / 2) * unit,
      r: r * s,
    }
  }
  return best
}

// Smallest circle covering both circles
function enclose(a, b) {
  const d = Math.hypot(b.cx - a.cx, b.cy - a.cy)
  if (d + b.r <= a.r) return { cx: a.cx, cy: a.cy, r: a.r }
  if (d + a.r <= b.r) return { cx: b.cx, cy: b.cy, r: b.r }
  const R = (d + a.r + b.r) / 2, k = (R - a.r) / d
  return { cx: a.cx + (b.cx - a.cx) * k, cy: a.cy + (b.cy - a.cy) * k, r: R }
}

// One tracking step for frame t. `faces` (face detector) and `heads` (pose
// model) are in video px; snap is the frame image, `scale` = snap px per video
// px. Returns the new point or null.
//
// Priority: the pose head (works from any angle), widened to also cover the
// face when the face detector sees it; then the face alone; then appearance
// matching for frames where neither model finds the head.
export function trackStep(faces, heads, snap, scale, td, t) {
  const head = matchFace(heads, td.pts, td.seed, t)
  const face = matchFace(faces, td.pts, td.seed, t)
  const point = (core, show, src, tpl) => ({ t, cx: core.cx, cy: core.cy, r: core.r, bx: show.cx, by: show.cy, br: show.r, src, tpl })
  const tplOf = c => extractTemplate(snap, c.cx * scale, c.cy * scale, c.r * scale)

  if (head && face && Math.hypot(head.cx - face.cx, head.cy - face.cy) < head.r + face.r) {
    // Track the head; draw a circle that also covers the face
    return point(head, enclose(head, { ...face, r: face.r * 0.85 }), 'pose+face', tplOf(head))
  }
  if (head) return point(head, head, 'pose', tplOf(head))
  if (face) return point(face, face, 'face', tplOf(face))

  if (!td.pts.length) {
    // Nothing found under the circle on the first frame: track what was circled
    return point(td.seed, td.seed, 'seed', tplOf(td.seed))
  }
  const ref = nearestPoint(td.pts, t)
  const gap = Math.abs(ref.t - t)
  if (!ref.tpl || gap > LOST_FOR) return null
  // Just lost it: search around the predicted position. Lost for a while
  // (e.g. the ball passed in front): search wider around where it was last seen.
  const fresh = gap < 0.1
  const c = fresh ? predict(td.pts, t) : ref
  const search = fresh ? 1 : Math.min(3, 1 + 4 * gap)
  const m = matchTemplate(snap, ref.tpl, c.cx * scale, c.cy * scale, ref.r * scale, search)
  if (!m || m.score < MIN_SCORE) return null
  const core = { cx: m.cx / scale, cy: m.cy / scale, r: m.r / scale }
  // Keep the last drawn circle's size relative to the head
  const k = ref.br / ref.r
  const show = { cx: core.cx + (ref.bx - ref.cx), cy: core.cy + (ref.by - ref.cy), r: core.r * k }
  // Adapt gradually to the head turning, without drifting off it in one step
  return point(core, show, 'look', blend(ref.tpl, extractTemplate(snap, m.cx, m.cy, m.r), 0.2))
}
