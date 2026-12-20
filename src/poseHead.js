// ── Head location from body pose ─────────────────────────────────────────────
// The face detector needs to see a face. A pose model finds the whole person
// from any angle (front, side or back) and estimates where the head is from
// the ears, eyes, nose and shoulders, so it keeps the blur on the head when the
// athlete is side-on or turned away. Runs on self-hosted MediaPipe assets.

import { FilesetResolver, PoseLandmarker } from '@mediapipe/tasks-vision'

let landmarkerPromise = null

export function loadPoseHead() {
  if (!landmarkerPromise) {
    landmarkerPromise = (async () => {
      const base = window.location.origin
      const fileset = await FilesetResolver.forVisionTasks(`${base}/mediapipe/wasm`)
      const make = delegate => PoseLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: `${base}/models/pose_landmarker_lite.task`, delegate },
        runningMode: 'IMAGE',   // each frame stands alone, so seeking/scrubbing is fine
        numPoses: 3,
        minPoseDetectionConfidence: 0.4,
        minPosePresenceConfidence: 0.4,
      })
      try { return await make('GPU') } catch (e) {
        console.warn('[SparkQB] Pose GPU delegate unavailable, using CPU:', e)
        return make('CPU')
      }
    })().catch(e => { landmarkerPromise = null; throw e })
  }
  return landmarkerPromise
}

const NOSE = 0, L_EYE = 2, R_EYE = 5, L_EAR = 7, R_EAR = 8, L_SH = 11, R_SH = 12

// Estimate each person's head as { cx, cy, r } in the canvas's pixels.
// Returns [] if the pose model can't run on this device.
export async function detectHeads(canvas) {
  let lm
  try { lm = await loadPoseHead() } catch { return [] }
  const res = lm.detect(canvas)
  const W = canvas.width, H = canvas.height
  return (res.landmarks || []).map(pose => {
    const p = i => ({ x: pose[i].x * W, y: pose[i].y * H })
    const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 })
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y)
    const ears = mid(p(L_EAR), p(R_EAR))
    const shoulders = mid(p(L_SH), p(R_SH))
    // Head centre: mostly the ears (visible from any side), a little toward the
    // eyes/nose, and raised a touch since the skull sits above the ear line
    const nose = p(NOSE), eyes = mid(p(L_EYE), p(R_EYE))
    // Size: the widest of a few cues, so it holds up when the head is side-on
    // (ears overlap) or the body is turned (shoulders foreshortened)
    const r = Math.max(dist(p(L_EAR), p(R_EAR)) * 0.8, dist(shoulders, ears) * 0.5, dist(p(L_SH), p(R_SH)) * 0.3)
    const c = { x: ears.x * 0.8 + eyes.x * 0.1 + nose.x * 0.1, y: ears.y * 0.8 + eyes.y * 0.1 + nose.y * 0.1 - r * 0.3 }
    return { cx: c.x, cy: c.y, r }
  }).filter(h => h.r > 2 && isFinite(h.cx) && isFinite(h.cy))
}
