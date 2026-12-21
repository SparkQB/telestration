import React, { useRef, useEffect, useState, useCallback, useSyncExternalStore } from 'react'
import sparkqbLogo from './assets/sparkqb-logo.svg'
import sparkqbMark from './assets/sparkqb-logomark.svg'
import iconArrow from './assets/icon-arrow.svg'
import LeadGate, { isLeadSubmitted } from './LeadGate.jsx'
import { loadPose, drawPoseOverlay, ANGLE_JOINTS, calcJointAngle } from './pose.js'
import { probeFrameRate, FpsEstimator, frameIndex, lastFrameIndex, frameCenterTime, formatFps } from './video.js'
import { loadFaceDetector, detectFaces, trackStep, insertPoint, hasPointNear, sampleTrack } from './faceTrack.js'
import { loadPoseHead, detectHeads } from './poseHead.js'
import './App.css'

// ── Icons ─────────────────────────────────────────────────────────────────────
const I = ({ d, size = 20, sw = 1.8, fill = 'none' }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill={fill}
    stroke="currentColor" strokeWidth={sw} strokeLinecap="round" strokeLinejoin="round">
    {Array.isArray(d) ? d.map((p,i)=><path key={i} d={p}/>) : <path d={d}/>}
  </svg>
)

const ArrowBox = () => (
  <span className="arrow-box" aria-hidden="true">
    <img src={iconArrow} alt="" width={14} height={14}/>
  </span>
)

// ── Tools ─────────────────────────────────────────────────────────────────────
const TOOLS = [
  { id:'pen',    label:'Pen',   icon:'M12 20h9M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z' },
  { id:'line',   label:'Line',  icon:'M5 19L19 5' },
  { id:'arrow',  label:'Arrow', icon:'M5 12h14M12 5l7 7-7 7' },
  { id:'circle', label:'Circle',icon:'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10z' },
  { id:'rect',   label:'Box',   icon:'M3 3h18v18H3z' },
  { id:'text',   label:'Text',  icon:'M4 7V4h16v3M9 20h6M12 4v16' },
  { id:'blur',   label:'Blur',  icon:null },
  { id:'gonio',  label:'Angle', icon:'M12 22c5.523 0 10-4.477 10-10S17.523 2 12 2 2 6.477 2 12s4.477 10 10 10zM12 12l-4-4M12 12l4-4M12 12v5' },
  { id:'select', label:'Move',  icon:'M5 3l14 9-7 1-4 7z' },
  { id:'eraser', label:'Erase', icon:'M20 20H7L3 16l10-10 7 7-1.5 1.5M6.5 17.5l10-10' },
]

const BLUR_PAD = 1.25 // blur circle radius relative to the face it covers
const PALETTE = ['#B2FF00','#004FFF','#FF0400','#F8F8F8','#FFD600','#FF6B00','#00E5FF','#101214']
const SPEEDS  = [0.1, 0.25, 0.5, 1, 2]

const defaultStyle = () => ({ color: '#B2FF00', lw: 3, opacity: 1, dotted: false, textBg: true, textColor: '#101214' })
const initToolStyles = () => Object.fromEntries(TOOLS.map(t => [t.id, defaultStyle()]))

let _uid = 1
const uid = () => `s${_uid++}`

// ── History ───────────────────────────────────────────────────────────────────
function useHistory(init) {
  const [stack, setStack] = useState([init])
  const [idx, setIdx]     = useState(0)
  const push = useCallback(s => {
    setStack(p => [...p.slice(0, idx + 1), s])
    setIdx(i => i + 1)
  }, [idx])
  const undo = useCallback(() => idx > 0 && setIdx(i => i - 1), [idx])
  const redo = useCallback(() => idx < stack.length - 1 && setIdx(i => i + 1), [idx, stack.length])
  return { shapes: stack[idx], push, undo, redo, canUndo: idx > 0, canRedo: idx < stack.length - 1 }
}

// ── Canvas helpers ────────────────────────────────────────────────────────────
function getPos(e, canvas) {
  const r  = canvas.getBoundingClientRect()
  const sx = canvas.width / r.width
  const sy = canvas.height / r.height
  const s  = e.touches ? e.touches[0] : e
  return { x: (s.clientX - r.left) * sx, y: (s.clientY - r.top) * sy }
}
// getPos already works correctly because getBoundingClientRect reflects
// the CSS transform, so coordinates map directly to canvas space

function drawArrow(ctx, x1, y1, x2, y2, color, lw, opacity) {
  const a  = Math.atan2(y2 - y1, x2 - x1)
  const hl = Math.max(14, lw * 5)
  ctx.save()
  ctx.globalAlpha = opacity ?? 1
  ctx.strokeStyle = color; ctx.lineWidth = lw
  ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke()
  ctx.fillStyle = color
  ctx.beginPath()
  ctx.moveTo(x2, y2)
  ctx.lineTo(x2 - hl * Math.cos(a - Math.PI/6), y2 - hl * Math.sin(a - Math.PI/6))
  ctx.lineTo(x2 - hl * Math.cos(a + Math.PI/6), y2 - hl * Math.sin(a + Math.PI/6))
  ctx.closePath(); ctx.fill()
  ctx.restore()
}

function renderShape(ctx, s, selected = false) {
  ctx.save()
  ctx.globalAlpha = s.opacity ?? 1
  ctx.strokeStyle = s.color; ctx.fillStyle = s.color
  ctx.lineWidth   = s.lw ?? 2
  ctx.lineCap = 'round'; ctx.lineJoin = 'round'
  if (selected) { ctx.shadowColor = '#B2FF00'; ctx.shadowBlur = 14 }

  switch (s.type) {
    case 'pen':
      if (s.pts.length < 2) break
      ctx.beginPath(); ctx.moveTo(s.pts[0].x, s.pts[0].y)
      s.pts.slice(1).forEach(p => ctx.lineTo(p.x, p.y))
      ctx.stroke(); break

    case 'route':
      if (s.pts.length < 2) break
      ctx.setLineDash([9, 5])
      ctx.beginPath(); ctx.moveTo(s.pts[0].x, s.pts[0].y)
      s.pts.slice(1).forEach(p => ctx.lineTo(p.x, p.y))
      ctx.stroke(); ctx.setLineDash([])
      if (s.pts.length >= 2) {
        const n = s.pts.length
        drawArrow(ctx, s.pts[n-2].x, s.pts[n-2].y, s.pts[n-1].x, s.pts[n-1].y, s.color, s.lw, s.opacity)
      }
      break

    case 'line': {
      ctx.restore()
      ctx.save()
      ctx.globalAlpha = s.opacity ?? 1
      ctx.strokeStyle = s.color; ctx.lineWidth = s.lw ?? 2
      ctx.lineCap = 'round'
      if (s.dotted) ctx.setLineDash([8, 6])
      ctx.beginPath(); ctx.moveTo(s.x1, s.y1); ctx.lineTo(s.x2, s.y2); ctx.stroke()
      ctx.setLineDash([])
      ctx.restore()
      return
    }

    case 'arrow':
      ctx.restore()
      drawArrow(ctx, s.x1, s.y1, s.x2, s.y2, s.color, s.lw, s.opacity)
      if (selected) {
        ctx.save()
        ctx.setLineDash([4,4]); ctx.strokeStyle='#B2FF00'; ctx.lineWidth=1.5; ctx.shadowBlur=0
        const b = bounds(s); if(b) ctx.strokeRect(b.x-6,b.y-6,b.w+12,b.h+12)
        ctx.setLineDash([]); ctx.restore()
      }
      return

    case 'circle':
      ctx.beginPath(); ctx.arc(s.cx, s.cy, s.r, 0, Math.PI*2); ctx.stroke(); break

    case 'rect':
      ctx.strokeRect(s.x, s.y, s.w, s.h); break

    case 'text': {
      const fontSize = s.fs || 20
      ctx.font = `700 ${fontSize}px 'Roboto Mono', monospace`
      const tw = ctx.measureText(s.text).width
      const pad = 6
      if (s.textBg !== false) {
        ctx.save()
        ctx.fillStyle = 'rgba(255,255,255,0.92)'
        ctx.fillRect(s.x - pad, s.y - fontSize, tw + pad*2, fontSize + 8)
        ctx.restore()
      }
      ctx.fillStyle = s.textColor || '#101214'
      ctx.textBaseline = 'alphabetic'
      ctx.fillText(s.text, s.x, s.y)
      break
    }

    case 'player-o':
      ctx.lineWidth = 3
      ctx.beginPath(); ctx.arc(s.x, s.y, s.r||20, 0, Math.PI*2); ctx.stroke()
      if (s.label) {
        ctx.font = `700 ${(s.r||20)*1.1}px Anton, sans-serif`
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
        ctx.fillText(s.label, s.x, s.y)
      }
      break

    case 'player-x': {
      const r = s.r||20; ctx.lineWidth = 3
      ctx.beginPath()
      ctx.moveTo(s.x-r, s.y-r); ctx.lineTo(s.x+r, s.y+r)
      ctx.moveTo(s.x+r, s.y-r); ctx.lineTo(s.x-r, s.y+r)
      ctx.stroke(); break
    }

    case 'gonio': {
      if (!s.pts || s.pts.length < 2) break
      const CYAN = '#00E5FF'
      ctx.strokeStyle = CYAN; ctx.lineWidth = 2; ctx.globalAlpha = 1

      const [p0, p1, p2] = s.pts

      // Draw lines
      ctx.beginPath(); ctx.moveTo(p0.x, p0.y); ctx.lineTo(p1.x, p1.y); ctx.stroke()
      if (p2) {
        ctx.beginPath(); ctx.moveTo(p1.x, p1.y); ctx.lineTo(p2.x, p2.y); ctx.stroke()

        // Angle calc at p1 (vertex)
        const vA = { x: p0.x-p1.x, y: p0.y-p1.y }
        const vB = { x: p2.x-p1.x, y: p2.y-p1.y }
        const magA = Math.hypot(vA.x, vA.y)
        const magB = Math.hypot(vB.x, vB.y)
        if (magA > 0.01 && magB > 0.01) {
          const cosA = Math.max(-1, Math.min(1, (vA.x*vB.x + vA.y*vB.y) / (magA*magB)))
          const angle = Math.round(Math.acos(cosA) * 180 / Math.PI)
          if (!isNaN(angle)) {
            // Arc — always draw the shorter arc between the two arms
            const radius = Math.min(magA, magB) * 0.35
            const a1 = Math.atan2(vA.y, vA.x)
            const a2 = Math.atan2(vB.y, vB.x)
            // Calculate angular difference to pick correct arc direction
            let diff = a2 - a1
            while (diff > Math.PI) diff -= 2*Math.PI
            while (diff < -Math.PI) diff += 2*Math.PI
            const counterClockwise = diff < 0
            ctx.beginPath()
            ctx.arc(p1.x, p1.y, radius, a1, a2, counterClockwise)
            ctx.stroke()
            // Label at bisector
            const bx = vA.x/magA + vB.x/magB
            const by = vA.y/magA + vB.y/magB
            const bm = Math.hypot(bx, by) || 1
            const lx = p1.x + (bx/bm) * (radius + 18)
            const ly = p1.y + (by/bm) * (radius + 18)
            ctx.font = `600 13px 'Roboto Mono', monospace`
            ctx.textAlign = 'center'; ctx.textBaseline = 'middle'
            const tw = ctx.measureText(`${angle}°`).width
            ctx.fillStyle = 'rgba(0,0,0,0.7)'; ctx.fillRect(lx-tw/2-4, ly-9, tw+8, 18)
            ctx.fillStyle = CYAN; ctx.fillText(`${angle}°`, lx, ly)
          }
        }
      }

      // Control points
      s.pts.forEach((p, i) => {
        ctx.beginPath(); ctx.arc(p.x, p.y, 6, 0, Math.PI*2)
        ctx.fillStyle = i === 1 ? CYAN : 'rgba(0,229,255,0.5)'; ctx.fill()
        ctx.strokeStyle = 'rgba(0,0,0,0.5)'; ctx.lineWidth = 1; ctx.stroke()
      })
      break
    }
  }

  if (selected) {
    const b = bounds(s)
    if (b) {
      ctx.setLineDash([4,4]); ctx.strokeStyle='#B2FF00'
      ctx.lineWidth=1.5; ctx.shadowBlur=0
      ctx.strokeRect(b.x-6, b.y-6, b.w+12, b.h+12)
      ctx.setLineDash([])
    }
  }
  ctx.restore()
}

// ── Circle pixelate blur ─────────────────────────────────────────────────────
function renderCircleBlur(drCtx, bgCanvas, cx, cy, r, selected) {
  if (r < 4) return
  const x = Math.round(cx - r), y = Math.round(cy - r)
  const w = Math.round(r * 2),  h = Math.round(r * 2)
  if (w < 4 || h < 4) return

  const blockSize = 12
  const tmp = document.createElement('canvas')
  tmp.width = w; tmp.height = h
  tmp.getContext('2d').drawImage(bgCanvas, x, y, w, h, 0, 0, w, h)

  const small = document.createElement('canvas')
  small.width  = Math.max(1, Math.round(w / blockSize))
  small.height = Math.max(1, Math.round(h / blockSize))
  const sctx = small.getContext('2d')
  sctx.imageSmoothingEnabled = false
  sctx.drawImage(tmp, 0, 0, small.width, small.height)

  drCtx.save()
  // Clip to circle
  drCtx.beginPath()
  drCtx.arc(cx, cy, r, 0, Math.PI * 2)
  drCtx.clip()

  drCtx.imageSmoothingEnabled = false
  drCtx.drawImage(small, x, y, w, h)
  drCtx.imageSmoothingEnabled = true

  drCtx.fillStyle = 'rgba(16,18,20,0.2)'
  drCtx.fill()

  if (selected) {
    drCtx.setLineDash([4,4])
    drCtx.strokeStyle = '#B2FF00'
    drCtx.lineWidth = 1.5
    drCtx.shadowColor = '#B2FF00'
    drCtx.shadowBlur = 8
    drCtx.beginPath()
    drCtx.arc(cx, cy, r, 0, Math.PI * 2)
    drCtx.stroke()
    drCtx.setLineDash([])
  }
  drCtx.restore()
}

// ── Shape bounds + hit ────────────────────────────────────────────────────────
function bounds(s) {
  switch (s.type) {
    case 'player-o': case 'player-x': return { x:s.x-(s.r||20), y:s.y-(s.r||20), w:(s.r||20)*2, h:(s.r||20)*2 }
    case 'circle': return { x:s.cx-s.r, y:s.cy-s.r, w:s.r*2, h:s.r*2 }
    case 'rect': return { x:Math.min(s.x,s.x+s.w), y:Math.min(s.y,s.y+s.h), w:Math.abs(s.w), h:Math.abs(s.h) }
    case 'blur': return { x: s.cx-s.r, y: s.cy-s.r, w: s.r*2, h: s.r*2 }
    case 'arrow': return { x:Math.min(s.x1,s.x2), y:Math.min(s.y1,s.y2), w:Math.abs(s.x2-s.x1), h:Math.abs(s.y2-s.y1) }
    case 'text':  return { x:s.x, y:s.y-(s.fs||28), w:120, h:(s.fs||28)+8 }
    case 'line': return { x:Math.min(s.x1,s.x2), y:Math.min(s.y1,s.y2), w:Math.abs(s.x2-s.x1), h:Math.abs(s.y2-s.y1) }
    case 'gonio': {
      if (!s.pts?.length) return null
      const xs = s.pts.map(p=>p.x), ys = s.pts.map(p=>p.y)
      return { x:Math.min(...xs), y:Math.min(...ys), w:Math.max(...xs)-Math.min(...xs), h:Math.max(...ys)-Math.min(...ys) }
    }
    default: return null
  }
}

function hitTest(s, x, y) {
  if (s.type === 'gonio') return (s.pts||[]).some(p => Math.hypot(p.x-x, p.y-y) < 18)
  const b = bounds(s)
  if (!b) return (s.pts||[]).some(p => Math.hypot(p.x-x,p.y-y) < 16)
  return x >= b.x-8 && x <= b.x+b.w+8 && y >= b.y-8 && y <= b.y+b.h+8
}

// Find which goniometer point was hit (for per-point dragging)
function gonioHitPoint(s, x, y) {
  if (s.type !== 'gonio') return -1
  return (s.pts||[]).findIndex(p => Math.hypot(p.x-x, p.y-y) < 18)
}

// ── App ───────────────────────────────────────────────────────────────────────
// ── Playback time ──────────────────────────────────────────────────────────────
// The playhead changes every frame. Keeping it out of App state means only the
// scrubber and timecode re-render during playback, not the whole app.
function createTimeStore() {
  let t = 0
  const subs = new Set()
  return {
    get: () => t,
    set(v) { if (v !== t) { t = v; subs.forEach(f => f()) } },
    subscribe(f) { subs.add(f); return () => subs.delete(f) },
  }
}

function fmtTime(t) {
  const m  = Math.floor(t / 60)
  const s  = Math.floor(t % 60)
  const ms = Math.floor((t % 1) * 100)
  return `${m}:${String(s).padStart(2,'0')}.${String(ms).padStart(2,'0')}`
}

function ScrubFill({ store, duration }) {
  const t = useSyncExternalStore(store.subscribe, store.get)
  const pct = duration ? Math.min(100, (t / duration) * 100) : 0
  return (
    <div className="scrub-track">
      <div className="scrub-fill" style={{ width: `${pct}%` }}/>
      <div className="scrub-thumb" style={{ left: `${pct}%` }}/>
    </div>
  )
}

function TimeCode({ store, fps }) {
  const t = useSyncExternalStore(store.subscribe, store.get)
  return <span className="tc">{fmtTime(t)} <span className="tc-frame">F{frameIndex(t, fps)}</span></span>
}

export default function App() {
  const bgRef   = useRef(null)
  const drRef   = useRef(null)
  const ovRef   = useRef(null)
  const vidRef  = useRef(null)
  const fileRef = useRef(null)
  const txtRef  = useRef(null)
  const wrapRef = useRef(null)
  const rafRef  = useRef(null)

  // Face tracking refs
  const trackingRef    = useRef({})    // shapeId -> bool
  const trackDataRef   = useRef({})    // shapeId -> { pts: [{t,cx,cy,r}], seed } in video px
  const detectBusy     = useRef(false) // only one face detection in flight at a time
  const snapRef        = useRef(null)  // offscreen canvas holding the frame being analysed
  const frameTimeRef   = useRef(0)     // media time of the frame currently on screen
  const fpsRef         = useRef(30)
  const fpsEstRef      = useRef(new FpsEstimator())
  const passRef        = useRef(null)  // running tracking pass { cancel }

  const hist = useHistory([])
  const { shapes, push, undo, redo, canUndo, canRedo } = hist

  const [tool,        setTool]        = useState('pen')
  const [toolStyles,  setToolStyles]  = useState(initToolStyles)
  const [popover,     setPopover]     = useState(null)
  const [videoMeta,   setVideoMeta]   = useState(null)
  const [playing,     setPlaying]     = useState(false)
  const timeStore = useRef(null)
  if (!timeStore.current) timeStore.current = createTimeStore()
  const setCurrentT = t => timeStore.current.set(t)
  const [duration,    setDuration]    = useState(0)
  const [speedIdx,    setSpeedIdx]    = useState(3)
  const [selId,         setSelId]         = useState(null)
  const [editingTextId, setEditingTextId] = useState(null)
  const [editingText,   setEditingText]   = useState('')
  const [pendingTxt,    setPendingTxt]    = useState(null)
  const [txtVal,      setTxtVal]      = useState('')
  const [lblModal,    setLblModal]    = useState(null)
  const [lblVal,      setLblVal]      = useState('')


  const [tfStatus,    setTfStatus]    = useState('idle') // idle|loading|ready|error
  const [trackJob,    setTrackJob]    = useState(null)   // { id, progress } while a tracking pass runs
  const [tracking,    setTracking]    = useState({})     // shapeId -> bool (reactive mirror of trackingRef)

  const [unlocked, setUnlocked] = useState(isLeadSubmitted())

  const drawing      = useRef(false)
  const scrubbing    = useRef(false)
  const seekTarget   = useRef(null)  // latest scrub position waiting for the current seek
  const dirtyRef     = useRef(true)  // canvases need a redraw
  const dragPreview  = useRef(null)  // shape being dragged, drawn in place of the original
  const selIdRef     = useRef(null)
  const scrubTrack   = useRef(null)
  const stroke  = useRef(null)
  const dragSt  = useRef(null)
  const csz     = useRef({ w: 1280, h: 720 })
  const shapesRef = useRef(shapes)

  // ── Pose state ───────────────────────────────────────────────────────────────
  const [poseEnabled,   setPoseEnabled]   = useState(false)
  const poseEnabledRef = useRef(false)
  const [poseStatus,    setPoseStatus]    = useState('idle') // idle|loading|ready|error
  const [showAnglePanel,setShowAnglePanel]= useState(false)
  const [enabledAngles, setEnabledAngles] = useState(
    Object.fromEntries(ANGLE_JOINTS.map(j => [j.name, true]))
  )
  const enabledAnglesRef = useRef(Object.fromEntries(ANGLE_JOINTS.map(j => [j.name, true])))
  const [anglesVisible,    setAnglesVisible]    = useState(true)
  const anglesVisibleRef   = useRef(true)
  const poseCanvasRef       = useRef(null)
  const poseLandmarks       = useRef(null)
  const poseWorldLandmarks  = useRef(null)
  const poseDetecting       = useRef(false)
  const POSE_INTERVAL  = 60  // ms between pose detections

  // ── Zoom / pan state ─────────────────────────────────────────────────────────
  const [zoom,    setZoom]    = useState(1)
  const [pan,     setPan]     = useState({ x: 0, y: 0 })
  const zoomRef   = useRef(1)
  const panRef    = useRef({ x: 0, y: 0 })
  const isPanning = useRef(false)
  const panStart  = useRef({ x: 0, y: 0, px: 0, py: 0 })
  const pinchRef  = useRef(null) // { dist, zoom, px, py }

  function resetView() {
    zoomRef.current = 1; panRef.current = { x: 0, y: 0 }
    setZoom(1); setPan({ x: 0, y: 0 })
  }

  // ── Goniometer state ─────────────────────────────────────────────────────────
  const gonioRef = useRef(null)  // in-progress goniometer { id, pts[] }
  const gonioDragPoint = useRef(-1) // which point is being dragged in select mode
  const lastTapRef = useRef({ id: null, time: 0 }) // for double-tap detection on touch

  // ── Table drag state ─────────────────────────────────────────────────────────
  const [tablePos,     setTablePos]     = useState({ x: null, y: null })
  const tableDragRef = useRef(null)

  function clampPan(px, py, z) {
    const cw = csz.current.w, ch = csz.current.h
    const maxX = (cw * z - cw) / 2
    const maxY = (ch * z - ch) / 2
    return { x: Math.max(-maxX, Math.min(maxX, px)), y: Math.max(-maxY, Math.min(maxY, py)) }
  }

  useEffect(() => { shapesRef.current = shapes }, [shapes])

  const ts = toolStyles[tool]

  // ── Layout ────────────────────────────────────────────────────────────────────
  const layout = useCallback(() => {
    if (!wrapRef.current) return
    const { clientWidth: aw, clientHeight: ah } = wrapRef.current
    const ratio = videoMeta ? videoMeta.w / videoMeta.h : 16/9
    let w = aw, h = aw / ratio
    if (h > ah) { h = ah; w = ah * ratio }
    w = Math.floor(w); h = Math.floor(h)
    csz.current = { w, h }
    ;[bgRef, drRef, poseCanvasRef, ovRef].forEach(r => {
      if (!r.current) return
      r.current.width  = w; r.current.height = h
      r.current.style.width  = w + 'px'; r.current.style.height = h + 'px'
    })
    renderBg()
    drawScene()
  }, [videoMeta, shapes])

  useEffect(() => {
    const ro = new ResizeObserver(layout)
    if (wrapRef.current) ro.observe(wrapRef.current)
    layout()
    return () => ro.disconnect()
  }, [layout])

  // ── Background ────────────────────────────────────────────────────────────────
  const renderBg = useCallback(() => {
    const c = bgRef.current; if (!c) return
    const ctx = c.getContext('2d')
    if (videoMeta && vidRef.current) {
      ctx.drawImage(vidRef.current, 0, 0, c.width, c.height)
    } else {
      ctx.fillStyle = '#101214'
      ctx.fillRect(0, 0, c.width, c.height)
    }
  }, [videoMeta])

  // ── Shapes render ─────────────────────────────────────────────────────────────
  const renderShapes = useCallback((list, active = null, sel = null, trackMap = null) => {
    const c  = drRef.current; if (!c) return
    const bg = bgRef.current
    const ctx = c.getContext('2d')
    ctx.clearRect(0, 0, c.width, c.height)
    list.forEach(s => {
      if (s.type === 'blur') {
        const p = trackedBlurPos(s, c)
        renderCircleBlur(ctx, bg, p.cx, p.cy, p.r, s.id === sel)
      } else renderShape(ctx, s, s.id === sel)
    })
    if (active) {
      if (active.type === 'blur') {
        renderCircleBlur(ctx, bg, active.cx, active.cy, active.r, false)
      } else renderShape(ctx, active, false)
    }
  }, [])

  // Draw every committed shape, with the one being dragged at its new position
  function drawScene() {
    const d = dragPreview.current
    const list = d ? shapesRef.current.map(s => s.id === d.id ? d : s) : shapesRef.current
    renderShapes(list, null, d ? d.id : selIdRef.current)
  }

  useEffect(() => { selIdRef.current = selId; drawScene() }, [shapes, selId, renderShapes])
  useEffect(() => { renderPoseOverlay() }, [enabledAngles])
  useEffect(() => { poseEnabledRef.current = poseEnabled }, [poseEnabled])
  useEffect(() => { enabledAnglesRef.current = enabledAngles; renderPoseOverlay() }, [enabledAngles])
  useEffect(() => { anglesVisibleRef.current = anglesVisible; renderPoseOverlay() }, [anglesVisible])

  // ── Video frame loop ──────────────────────────────────────────────────────────
  useEffect(() => {
    if (!videoMeta) return
    let lastT = -1
    const loop = (ts) => {
      const v = vidRef.current
      // Redraw only when the picture can have changed: playing, a new frame
      // after a seek, or an edit. Idle while paused costs nothing.
      if (v && (dirtyRef.current || !v.paused || v.currentTime !== lastT)) {
        dirtyRef.current = false
        lastT = v.currentTime
        renderBg()
        drawScene()
      }
      if (v && !scrubbing.current) setCurrentT(v.currentTime)

      // Browsers without requestVideoFrameCallback: approximate frame time
      if (vidRef.current && !vidRef.current.requestVideoFrameCallback) {
        frameTimeRef.current = vidRef.current.currentTime
        onFramePresented(frameTimeRef.current)
      }

      // Fire pose detection in background
      if (poseEnabledRef.current && !poseDetecting.current && ts - (loop._lastPose||0) > POSE_INTERVAL) {
        loop._lastPose = ts
        runPoseDetection()
      }

      rafRef.current = requestAnimationFrame(loop)
    }
    rafRef.current = requestAnimationFrame(loop)
    return () => cancelAnimationFrame(rafRef.current)
  }, [videoMeta, renderBg])

  // ── Presented-frame tracking ──────────────────────────────────────────────────
  // requestVideoFrameCallback tells us exactly which frame is on screen (its
  // media time), which drives frame-rate measurement and face tracking.
  useEffect(() => {
    const v = vidRef.current
    if (!videoMeta || !v) return
    let handle = null
    const onFrame = (_now, meta) => {
      frameTimeRef.current = meta.mediaTime
      dirtyRef.current = true
      if (videoMeta.fpsSource !== 'container' && !v.paused) {
        const est = fpsEstRef.current.add(meta)
        if (est && (videoMeta.fpsSource === 'default' || Math.abs(est - fpsRef.current) / fpsRef.current > 0.01)) {
          fpsRef.current = est
          setVideoMeta(m => m && ({ ...m, fps: est, fpsSource: 'measured' }))
        }
      }
      onFramePresented(meta.mediaTime)
      handle = v.requestVideoFrameCallback(onFrame)
    }
    if (v.requestVideoFrameCallback) handle = v.requestVideoFrameCallback(onFrame)

    // Some browsers don't present a frame callback for seeks while paused
    const onSeeked = () => {
      dirtyRef.current = true
      if (seekTarget.current !== null) {
        // Scrubbing moved on while this seek ran: go to the newest position
        const t = seekTarget.current; seekTarget.current = null
        v.currentTime = t
        return
      }
      if (!v.paused) return
      frameTimeRef.current = v.currentTime
      onFramePresented(v.currentTime)
    }
    const onSeeking = () => fpsEstRef.current.last = null // gap isn't a frame delta
    v.addEventListener('seeked', onSeeked)
    v.addEventListener('seeking', onSeeking)
    return () => {
      if (handle !== null) v.cancelVideoFrameCallback(handle)
      v.removeEventListener('seeked', onSeeked)
      v.removeEventListener('seeking', onSeeking)
    }
  }, [videoMeta])

  // ── Face tracking ─────────────────────────────────────────────────────────────
  // Track points are stored against the middle of their frame, so a frame
  // seen during playback (timestamp = frame start) and the same frame reached
  // by stepping (timestamp = frame middle) are recognised as one frame.
  const frameKey = t => frameCenterTime(frameIndex(t, fpsRef.current), fpsRef.current)

  // Video px -> canvas px for a blur shape (tracked shapes follow their track)
  function trackedBlurPos(s, canvas) {
    const td = trackingRef.current[s.id] && trackDataRef.current[s.id]
    const v = vidRef.current
    if (!td || !td.pts.length || !v?.videoWidth) return s
    const p = sampleTrack(td.pts, frameKey(frameTimeRef.current), fpsRef.current)
    const k = canvas.width / v.videoWidth
    return { cx: p.cx * k, cy: p.cy * (canvas.height / v.videoHeight), r: p.r * k * BLUR_PAD }
  }

  function untrackedIds(t) {
    const tol = 0.25 / fpsRef.current
    return Object.keys(trackingRef.current).filter(id =>
      trackingRef.current[id] && trackDataRef.current[id] && !hasPointNear(trackDataRef.current[id].pts, t, tol))
  }

  // Detect faces in the frame the video is showing right now and extend the
  // given tracks with the result, stored against frame time t.
  async function detectForFrame(ids, t) {
    const v = vidRef.current
    if (!v || !v.videoWidth) return
    // Copy the frame now: the video may move on while the detector runs
    // 1280px keeps enough detail for a distant athlete's head
    const scale = Math.min(1, 1280 / Math.max(v.videoWidth, v.videoHeight))
    const snap = snapRef.current || (snapRef.current = document.createElement('canvas'))
    snap.width = Math.round(v.videoWidth * scale)
    snap.height = Math.round(v.videoHeight * scale)
    snap.getContext('2d').drawImage(v, 0, 0, snap.width, snap.height)

    const toVideo = f => ({ cx: f.cx / scale, cy: f.cy / scale, r: f.r / scale })
    const heads = (await detectHeads(snap)).map(toVideo)
    const faces = (await detectFaces(snap)).map(toVideo)
    ids.forEach(id => {
      const td = trackDataRef.current[id]
      if (!td || !trackingRef.current[id]) return // untracked/erased meanwhile
      const p = trackStep(faces, heads, snap, scale, td, t)
      if (p) insertPoint(td.pts, p, 0.25 / fpsRef.current)
    })
    dirtyRef.current = true // show the new track point even while paused
  }

  // Called for every frame shown (playback, stepping, scrubbing). Fills in
  // frames the tracking pass didn't cover, e.g. scrubbing back before the
  // point where tracking started. Never runs more than one detection at once.
  function onFramePresented(rawT) {
    if (detectBusy.current || passRef.current) return
    const t = frameKey(rawT)
    const ids = untrackedIds(t)
    if (!ids.length) return
    detectBusy.current = true
    detectForFrame(ids, t)
      .catch(e => console.warn('[SparkQB] Face detection error:', e))
      .finally(() => {
        detectBusy.current = false
        // While paused nothing else will trigger a pass for the new frame
        const v = vidRef.current
        if (v && v.paused && frameKey(frameTimeRef.current) !== t) onFramePresented(frameTimeRef.current)
      })
  }

  function seekAndWait(v, t) {
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); v.removeEventListener('seeked', done); resolve() }
      const timer = setTimeout(done, 2000)
      v.addEventListener('seeked', done)
      v.currentTime = t
    })
  }

  // Tracking pass: step through the clip from the current frame to the end,
  // detecting every frame (every few frames for high-fps video). This makes
  // the track dense and accurate however fast or slow the device is.
  async function runTrackPass(id) {
    const v = vidRef.current; if (!v) return
    v.pause(); setPlaying(false)
    passRef.current = { cancel: false }
    const job = passRef.current
    while (detectBusy.current) await new Promise(r => setTimeout(r, 20))

    const fps = fpsRef.current
    const stride = Math.max(1, Math.round(fps / 30)) // ~30 samples per second of video
    const k0 = frameIndex(v.currentTime, fps)
    const kLast = lastFrameIndex(v.duration, fps)
    setTrackJob({ id, progress: 0 })
    try {
      for (let k = k0; k <= kLast && !job.cancel && trackingRef.current[id]; k += stride) {
        const t = frameCenterTime(k, fps)
        await seekAndWait(v, t)
        frameTimeRef.current = t
        await detectForFrame([id], t)
        setTrackJob({ id, progress: (k - k0 + 1) / (kLast - k0 + 1) })
      }
    } catch (e) {
      console.error('[SparkQB] Tracking pass failed:', e)
    } finally {
      passRef.current = null
      setTrackJob(null)
      // Back to where tracking started
      const t0 = frameCenterTime(k0, fps)
      await seekAndWait(v, t0)
      frameTimeRef.current = t0
      setCurrentT(t0)
    }
  }

  function stopTracking(id) {
    if (passRef.current) passRef.current.cancel = true
    delete trackingRef.current[id]
    delete trackDataRef.current[id]
    setTracking({ ...trackingRef.current })
  }

  // ── Pose detection ───────────────────────────────────────────────────────────
  async function enablePose() {
    if (poseStatus === 'loading') return
    setPoseStatus('loading')
    try {
      await loadPose((results) => {
        poseLandmarks.current = results.poseLandmarks || null
        poseWorldLandmarks.current = results.poseWorldLandmarks || null
        poseDetecting.current = false
        renderPoseOverlay()
      })
      console.log('[SparkQB] Pose ready, enabled')
      setPoseStatus('ready')
      setPoseEnabled(true)
    } catch(e) {
      console.error('[SparkQB] Pose load error:', e)
      setPoseStatus('error')
    }
  }

  

  function renderPoseOverlay() {
    const c = poseCanvasRef.current; if (!c) return
    const ctx = c.getContext('2d')
    ctx.clearRect(0, 0, c.width, c.height)
    if (!poseLandmarks.current) return
    const anglesEnabled = anglesVisibleRef.current ? enabledAnglesRef.current : {}
    drawPoseOverlay(ctx, poseLandmarks.current, poseWorldLandmarks.current, anglesEnabled, c.width, c.height)
  }

  async function runPoseDetection() {
    const { getPoseInstance } = await import('./pose.js')
    const pose = getPoseInstance()
    if (!pose) return
    if (!vidRef.current) return
    poseDetecting.current = true
    try {
      await pose.send({ image: vidRef.current })
    } catch(e) {
      console.error('[SparkQB] pose.send error:', e)
      poseDetecting.current = false
    }
  }

  function togglePose() {
    if (!poseEnabled) {
      enablePose()
    } else {
      setPoseEnabled(false)
      poseLandmarks.current = null
      const c = poseCanvasRef.current
      if (c) c.getContext('2d').clearRect(0, 0, c.width, c.height)
    }
  }

  // Toggle tracking on a blur shape
  async function toggleTracking(shapeId) {
    if (trackingRef.current[shapeId]) { stopTracking(shapeId); return }
    const shape = shapes.find(sh => sh.id === shapeId)
    const v = vidRef.current, c = drRef.current
    if (!shape || !v?.videoWidth || !c) return
    setTfStatus('loading')
    try {
      // Preload both models (shows spinner). Pose is optional: if it can't
      // run on this device, tracking falls back to face + appearance.
      await Promise.all([loadFaceDetector(), loadPoseHead().catch(e => console.warn('[SparkQB] Pose unavailable:', e))])
      setTfStatus('ready')
    } catch(e) {
      console.error('[SparkQB] Model load failed:', e)
      setTfStatus('error')
      alert('Could not load the face tracking model. Check your connection and try again.')
      return
    }
    // Seed the track with the drawn circle, converted to video pixels
    const k = v.videoWidth / c.width
    trackDataRef.current[shapeId] = {
      pts: [],
      seed: { cx: shape.cx * k, cy: shape.cy * (v.videoHeight / c.height), r: (shape.r / BLUR_PAD) * k },
    }
    trackingRef.current = { ...trackingRef.current, [shapeId]: true }
    setTracking({ ...trackingRef.current })
    runTrackPass(shapeId)
  }

  // ── Pointer events ────────────────────────────────────────────────────────────
  function onDown(e) {
    e.preventDefault()
    setPopover(null)
    const pos = getPos(e, ovRef.current)

    if (tool === 'select') {
      const hit = [...shapes].reverse().find(s => hitTest(s, pos.x, pos.y))
      setSelId(hit?.id || null)
      if (hit) {
        // Check if clicking a goniometer control point
        const ptIdx = gonioHitPoint(hit, pos.x, pos.y)
        if (ptIdx >= 0) {
          gonioDragPoint.current = ptIdx
          dragSt.current = { id: hit.id, sx: pos.x, sy: pos.y, orig: JSON.parse(JSON.stringify(hit)), gonioPt: ptIdx }
        } else {
          gonioDragPoint.current = -1
          dragSt.current = { id: hit.id, sx: pos.x, sy: pos.y, orig: JSON.parse(JSON.stringify(hit)) }
        }
      }
      return
    }
    if (tool === 'eraser') {
      const hit = [...shapes].reverse().find(s => hitTest(s, pos.x, pos.y))
      if (hit) {
        // Clean up tracking
        stopTracking(hit.id)
        push(shapes.filter(s => s.id !== hit.id))
      }
      return
    }
    if (tool === 'text') {
      // Double-tap existing text to edit it
      const now = Date.now()
      const hitText = [...shapes].reverse().find(s => s.type === 'text' && hitTest(s, pos.x, pos.y))
      const isDouble = hitText && (
        e.detail === 2 ||
        (lastTapRef.current.id === hitText.id && now - lastTapRef.current.time < 400)
      )
      if (hitText) lastTapRef.current = { id: hitText.id, time: now }
      if (isDouble) {
        setEditingTextId(hitText.id); setEditingText(hitText.text); return
      }
      // Single tap on empty area — create new text
      if (!hitText) { setPendingTxt(pos); setTxtVal(''); setTimeout(() => txtRef.current?.focus(), 60) }
      return
    }
    if (tool === 'player-o') { setLblModal({ ...pos }); setLblVal(''); return }
    if (tool === 'player-x') { push([...shapes, { id: uid(), type: 'player-x', x: pos.x, y: pos.y, r: 20, ...ts }]); return }

    // Goniometer — tap to place points one at a time
    if (tool === 'gonio') {
      if (!gonioRef.current) {
        gonioRef.current = { id: uid(), type: 'gonio', pts: [pos], color: '#00E5FF', lw: 2, opacity: 1 }
      } else {
        gonioRef.current.pts.push(pos)
        if (gonioRef.current.pts.length === 3) {
          push([...shapes, gonioRef.current])
          gonioRef.current = null
        }
      }
      const oc = ovRef.current; if (oc) {
        const octx = oc.getContext('2d')
        octx.clearRect(0, 0, oc.width, oc.height)
        if (gonioRef.current) renderShape(octx, gonioRef.current, false)
      }
      return
    }

    drawing.current = true
    if (tool==='pen') stroke.current = { id:uid(), type:'pen', pts:[pos], ...ts }
    else if (tool==='line')   stroke.current = { id:uid(), type:'line',   x1:pos.x, y1:pos.y, x2:pos.x, y2:pos.y, ...ts }
    else if (tool==='arrow')  stroke.current = { id:uid(), type:'arrow',  x1:pos.x, y1:pos.y, x2:pos.x, y2:pos.y, ...ts }
    else if (tool==='circle') stroke.current = { id:uid(), type:'circle', cx:pos.x, cy:pos.y, r:0, ...ts }
    else if (tool==='rect')   stroke.current = { id:uid(), type:'rect',   x:pos.x, y:pos.y, w:0, h:0, ...ts }
    else if (tool==='blur')   stroke.current = { id:uid(), type:'blur',   cx:pos.x, cy:pos.y, r:0 }
  }

  function onMove(e) {
    e.preventDefault()
    const pos = getPos(e, ovRef.current)

    if (dragSt.current) {
      const dx = pos.x - dragSt.current.sx, dy = pos.y - dragSt.current.sy
      const o = dragSt.current.orig; let m
      if (o.type === 'gonio' && dragSt.current.gonioPt >= 0) {
        // Drag individual goniometer point
        const newPts = o.pts.map((p, i) =>
          i === dragSt.current.gonioPt ? { x: pos.x, y: pos.y } : p
        )
        m = { ...o, pts: newPts }
      } else if (o.type==='pen'||o.type==='route') m = { ...o, pts: o.pts.map(p=>({x:p.x+dx,y:p.y+dy})) }
      else if (o.type==='line' || o.type==='arrow') m = { ...o, x1:o.x1+dx, y1:o.y1+dy, x2:o.x2+dx, y2:o.y2+dy }
      else if (o.type==='circle' || o.type==='blur') m = { ...o, cx:o.cx+dx, cy:o.cy+dy }
      else m = { ...o, x:o.x+dx, y:o.y+dy }
      if (m) { dragPreview.current = m; drawScene() }
      return
    }

    // Goniometer in-progress preview — show last placed point to cursor
    if (tool === 'gonio' && gonioRef.current) {
      const oc = ovRef.current; if (!oc) return
      const octx = oc.getContext('2d')
      octx.clearRect(0, 0, oc.width, oc.height)
      const preview = { ...gonioRef.current, pts: [...gonioRef.current.pts, pos] }
      renderShape(octx, preview, false)
      return
    }

    if (!drawing.current || !stroke.current) return
    const s = stroke.current
    if (s.type==='pen') s.pts.push(pos)
    else if (s.type==='line')   { s.x2=pos.x; s.y2=pos.y }
    else if (s.type==='arrow')  { s.x2=pos.x; s.y2=pos.y }
    else if (s.type==='circle') s.r = Math.hypot(pos.x-s.cx, pos.y-s.cy)
    else if (s.type==='rect') { s.w=pos.x-s.x; s.h=pos.y-s.y }
    else if (s.type==='blur') { s.r = Math.hypot(pos.x-s.cx, pos.y-s.cy) }

    // Draw live preview on overlay canvas
    const oc = ovRef.current; if (!oc) return
    const octx = oc.getContext('2d')
    octx.clearRect(0, 0, oc.width, oc.height)
    if (s.type === 'blur') {
      octx.save()
      octx.strokeStyle = '#B2FF00'; octx.lineWidth = 2
      octx.setLineDash([6, 4])
      octx.beginPath(); octx.arc(s.cx, s.cy, Math.max(1, s.r), 0, Math.PI*2); octx.stroke()
      octx.setLineDash([])
      octx.restore()
    } else {
      renderShape(octx, s, false)
    }
  }

  function onUp(e) {
    e.preventDefault()
    if (dragSt.current) {
      const oc = ovRef.current
      const r  = oc.getBoundingClientRect()
      const src = e.changedTouches ? e.changedTouches[0] : e
      const pos = { x:(src.clientX-r.left)*(oc.width/r.width), y:(src.clientY-r.top)*(oc.height/r.height) }
      const dx = pos.x-dragSt.current.sx, dy = pos.y-dragSt.current.sy
      const o = dragSt.current.orig; let m
      if (o.type === 'gonio' && dragSt.current.gonioPt >= 0) {
        const newPts = o.pts.map((p, i) =>
          i === dragSt.current.gonioPt ? { x: pos.x, y: pos.y } : p
        )
        m = { ...o, pts: newPts }
      } else if (o.type==='pen') m = { ...o, pts: o.pts.map(p=>({x:p.x+dx,y:p.y+dy})) }
      else if (o.type==='line')   m = { ...o, x1:o.x1+dx,y1:o.y1+dy,x2:o.x2+dx,y2:o.y2+dy }
      else if (o.type==='arrow')  m = { ...o, x1:o.x1+dx,y1:o.y1+dy,x2:o.x2+dx,y2:o.y2+dy }
      else if (o.type==='circle' || o.type==='blur') m = { ...o, cx:o.cx+dx,cy:o.cy+dy }
      else m = { ...o, x:o.x+dx, y:o.y+dy }
      dragPreview.current = null
      if (m) push(shapes.map(s=>s.id===m.id?m:s))
      dragSt.current = null; gonioDragPoint.current = -1; return
    }

    // Goniometer — place point on finger lift
    if (tool === 'gonio') {
      const oc = ovRef.current
      const r  = oc.getBoundingClientRect()
      const src = e.changedTouches ? e.changedTouches[0] : e
      const pos = { x:(src.clientX-r.left)*(oc.width/r.width), y:(src.clientY-r.top)*(oc.height/r.height) }
      if (!gonioRef.current) {
        gonioRef.current = { id: uid(), type: 'gonio', pts: [pos], color: '#00E5FF', lw: 2, opacity: 1 }
      } else {
        gonioRef.current.pts.push(pos)
        if (gonioRef.current.pts.length === 3) {
          push([...shapes, gonioRef.current])
          gonioRef.current = null
          const octx = oc.getContext('2d')
          octx.clearRect(0, 0, oc.width, oc.height)
        }
      }
      if (gonioRef.current) {
        const octx = oc.getContext('2d')
        octx.clearRect(0, 0, oc.width, oc.height)
        renderShape(octx, gonioRef.current, false)
      }
      return
    }

    if (!drawing.current || !stroke.current) return
    drawing.current = false
    const s = stroke.current; stroke.current = null

    // Clear the live preview from overlay canvas
    const oc = ovRef.current
    if (oc) oc.getContext('2d').clearRect(0, 0, oc.width, oc.height)
    const valid = s.type==='pen' ? s.pts.length>2
      : s.type==='line'   ? Math.hypot(s.x2-s.x1,s.y2-s.y1)>8
      : s.type==='arrow'  ? Math.hypot(s.x2-s.x1,s.y2-s.y1)>8
      : s.type==='circle' ? s.r>5
      : s.type==='rect' ? Math.abs(s.w)>10&&Math.abs(s.h)>10
      : s.type==='blur' ? s.r > 10 : false
    if (valid) {
      const committed = s.type === 'blur'
        ? { ...s, r: s.r * BLUR_PAD }
        : s
      push([...shapes, committed])
    }
    else drawScene()
  }

  // ── Text / label ──────────────────────────────────────────────────────────────
  function commitTxt() {
    if (!pendingTxt || !txtVal.trim()) { setPendingTxt(null); return }
    push([...shapes, { id:uid(), type:'text', x:pendingTxt.x, y:pendingTxt.y, text:txtVal, fs:22,
      textBg: ts.textBg !== false, textColor: ts.textColor || '#101214', ...ts }])
    setPendingTxt(null); setTxtVal('')
  }

  function commitLabel() {
    if (!lblModal) { setLblModal(null); return }
    push([...shapes, { id:uid(), type:'player-o', x:lblModal.x, y:lblModal.y, r:20, label:lblVal, ...ts }])
    setLblModal(null); setLblVal('')
  }

  // ── Tool style ────────────────────────────────────────────────────────────────
  function updateStyle(key, val) {
    setToolStyles(prev => ({ ...prev, [tool]: { ...prev[tool], [key]: val } }))
  }

  // ── Video ─────────────────────────────────────────────────────────────────────
  function onFileLoad(e) {
    const file = e.target.files?.[0]; if (!file) return
    e.target.value = '' // allow re-loading the same file
    // Revoke previous URL to avoid memory leak
    if (vidRef.current.src) URL.revokeObjectURL(vidRef.current.src)
    // Tracks belong to the old clip
    trackingRef.current = {}; trackDataRef.current = {}; setTracking({})
    fpsEstRef.current.reset()
    frameTimeRef.current = 0
    setPlaying(false)

    const fpsProbe = probeFrameRate(file) // reads the MP4/MOV header in parallel
    const url = URL.createObjectURL(file)
    const v   = vidRef.current
    v.muted   = true
    v.src     = url
    v.load()  // required on Safari to trigger metadata load
    v.onloadedmetadata = async () => {
      const info = await fpsProbe
      if (v.src !== url) return // another file was picked meanwhile
      // Without container info, start at 30 and refine from playback
      const fps = info?.fps || 30
      fpsRef.current = fps
      console.log('[SparkQB] Frame rate:', info ? `${fps} (container)` : 'unknown, measuring during playback')
      setVideoMeta({ w: v.videoWidth, h: v.videoHeight, fps, fpsSource: info ? 'container' : 'default' })
      setDuration(v.duration)
      setCurrentT(0)
      resetView()
      // Show first frame immediately
      v.currentTime = frameCenterTime(0, fps)
    }
    v.onerror = (err) => console.error('Video load error:', err)
  }

  function togglePlay() {
    const v = vidRef.current; if (!v) return
    v.playbackRate = SPEEDS[speedIdx]
    v.muted = true  // required for autoplay on Safari
    if (v.paused) {
      v.play().then(() => setPlaying(true)).catch(err => {
        console.warn('Play failed:', err)
        setPlaying(false)
      })
    } else {
      v.pause()
      setPlaying(false)
    }
  }

  // Safari restarts a seek every time currentTime is set, so setting it on
  // every pointer move during a scrub never lets a frame finish decoding.
  // Run one seek at a time and jump to the newest position when it lands.
  function seek(val) {
    const v = vidRef.current; if (!v) return
    const t = parseFloat(val)
    setCurrentT(t)
    if (v.seeking) { seekTarget.current = t; return }
    seekTarget.current = null
    v.currentTime = t
  }

  function scrubFromPointer(e) {
    const track = scrubTrack.current; if (!track || !duration) return
    const r = track.getBoundingClientRect()
    const clientX = e.touches ? e.touches[0].clientX : (e.clientX ?? 0)
    const ratio = Math.max(0, Math.min(1, (clientX - r.left) / r.width))
    seek(ratio * duration)
  }

  function stepFrame(dir) {
    const v = vidRef.current; if (!v) return
    v.pause(); setPlaying(false)
    const fps = fpsRef.current
    const k = frameIndex(v.currentTime, fps) + dir
    const last = lastFrameIndex(v.duration || duration, fps)
    const t = frameCenterTime(Math.max(0, Math.min(last, k)), fps)
    seekTarget.current = null
    v.currentTime = t; setCurrentT(t)
  }

  function cycleSpeed() {
    const next = (speedIdx + 1) % SPEEDS.length
    setSpeedIdx(next)
    if (vidRef.current) vidRef.current.playbackRate = SPEEDS[next]
  }




  // ── Export ────────────────────────────────────────────────────────────────────
  function exportImg() {
    const tmp = document.createElement('canvas')
    tmp.width = csz.current.w; tmp.height = csz.current.h
    const ctx = tmp.getContext('2d')
    ctx.drawImage(bgRef.current, 0, 0)
    ctx.drawImage(drRef.current, 0, 0)
    const a = document.createElement('a')
    a.download = 'sparkqb-film.png'; a.href = tmp.toDataURL('image/png'); a.click()
  }



  function handleToolClick(id) {
    if (tool === id) setPopover(popover === id ? null : id)
    else { setTool(id); setSelId(null); setPopover(null) }
  }

  const isPortrait = videoMeta ? videoMeta.h > videoMeta.w : false
  const selectedShape = shapes.find(s => s.id === selId)
  const selectedIsBlur = selectedShape?.type === 'blur'

  // Also show track UI when blur tool is active and hovering over a blur shape
  // Find the most recently placed blur shape to show controls on
  const activeBlurId = selectedIsBlur ? selId :
    (tool === 'blur' ? shapes.filter(s => s.type === 'blur').slice(-1)[0]?.id : null)
  const activeBlurShape = shapes.find(s => s.id === activeBlurId)

  if (!unlocked) return <LeadGate onUnlock={() => setUnlocked(true)} />

  return (
    <div className={`app ${isPortrait ? 'portrait' : 'landscape'}`} onClick={() => setPopover(null)}>

      {/* Top bar */}
      <header className="topbar">
        <img src={sparkqbLogo} alt="SparkQB" className="sl-logo sl-logo-full" />
        <img src={sparkqbMark} alt="SparkQB" className="sl-logo sl-logo-mark" />
        <div className="topbar-actions">
          <div className="tb-group">
          <button className="tb-btn" disabled={!canUndo} onClick={undo} title="Undo">
            <I d="M9 14L4 9l5-5M4 9h11a5 5 0 010 10h-3" size={18}/>
          </button>
          <button className="tb-btn" disabled={!canRedo} onClick={redo} title="Redo">
            <I d="M15 14l5-5-5-5M19 9H8a5 5 0 000 10h3" size={18}/>
          </button>


          <button className="tb-btn" onClick={exportImg} title="Export PNG">
            <I d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4M7 10l5 5 5-5M12 15V3" size={18}/>
          </button>
          <button className="tb-btn red" onClick={() => { push([]); setSelId(null); trackingRef.current = {}; trackDataRef.current = {}; setTracking({}) }} title="Clear all">
            <I d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" size={18}/>
          </button>
          </div>
          <button className={`pose-btn ${poseEnabled ? 'active' : ''}`}
            onClick={togglePose} title="Toggle pose detection"
            disabled={poseStatus === 'loading'}>
            {poseStatus === 'loading'
              ? <><span className="spin">⟳</span> <span className="pose-label">Pose…</span></>
              : <><I d="M12 2a5 5 0 015 5 5 5 0 01-5 5 5 5 0 01-5-5 5 5 0 015-5M5 20a7 7 0 0114 0" size={16}/> <span className="pose-label">Joints</span></>
            }
          </button>

          <button className="load-btn" onClick={() => fileRef.current?.click()}>
            <span>Load<span className="load-label-long"> film</span></span>
            <ArrowBox/>
          </button>
        </div>
      </header>

      {/* Stage */}
      <div className="stage" ref={wrapRef}
        onWheel={e => {
          e.preventDefault()
          const delta = e.deltaY > 0 ? 0.9 : 1.1
          const newZoom = Math.max(1, Math.min(8, zoomRef.current * delta))
          const newPan = clampPan(panRef.current.x, panRef.current.y, newZoom)
          zoomRef.current = newZoom; panRef.current = newPan
          setZoom(newZoom); setPan(newPan)
        }}
      >
        <div className="canvas-transform" style={{
          transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom})`,
          transformOrigin: 'center center',
        }}>
        <canvas ref={bgRef} className="layer layer-bg"/>
        <canvas ref={drRef} className="layer layer-dr"/>
        <canvas ref={poseCanvasRef} className="layer layer-pose"/>
        <canvas ref={ovRef} className="layer layer-ov"
          style={{ cursor: zoom > 1 && tool==='select' ? 'grab' : tool==='select'?'grab':tool==='eraser'?'cell':'crosshair' }}
          onMouseDown={e => {
            // Two-finger pan on desktop (middle mouse or space+drag)
            if (e.button === 1 || e.altKey) {
              e.preventDefault()
              isPanning.current = true
              panStart.current = { x: e.clientX, y: e.clientY, px: panRef.current.x, py: panRef.current.y }
              return
            }
            onDown(e)
          }}
          onMouseMove={e => {
            if (isPanning.current) {
              const dx = e.clientX - panStart.current.x
              const dy = e.clientY - panStart.current.y
              const newPan = clampPan(panStart.current.px + dx, panStart.current.py + dy, zoomRef.current)
              panRef.current = newPan; setPan(newPan)
              return
            }
            onMove(e)
          }}
          onMouseUp={e => { isPanning.current = false; onUp(e) }}
          onMouseLeave={e => { isPanning.current = false; onUp(e) }}
          onTouchStart={e => {
            if (e.touches.length === 2) {
              e.preventDefault()
              const dx = e.touches[0].clientX - e.touches[1].clientX
              const dy = e.touches[0].clientY - e.touches[1].clientY
              const dist = Math.hypot(dx, dy)
              const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2
              const my = (e.touches[0].clientY + e.touches[1].clientY) / 2
              pinchRef.current = { dist, zoom: zoomRef.current, px: panRef.current.x, py: panRef.current.y, mx, my }
              return
            }
            onDown(e)
          }}
          onTouchMove={e => {
            if (e.touches.length === 2 && pinchRef.current) {
              e.preventDefault()
              const dx = e.touches[0].clientX - e.touches[1].clientX
              const dy = e.touches[0].clientY - e.touches[1].clientY
              const dist = Math.hypot(dx, dy)
              const scale = dist / pinchRef.current.dist
              const newZoom = Math.max(1, Math.min(8, pinchRef.current.zoom * scale))
              // Pan toward pinch center
              const mx = (e.touches[0].clientX + e.touches[1].clientX) / 2
              const my = (e.touches[0].clientY + e.touches[1].clientY) / 2
              const dpx = (mx - pinchRef.current.mx) 
              const dpy = (my - pinchRef.current.my)
              const newPan = clampPan(pinchRef.current.px + dpx, pinchRef.current.py + dpy, newZoom)
              zoomRef.current = newZoom; panRef.current = newPan
              setZoom(newZoom); setPan(newPan)
              return
            }
            onMove(e)
          }}
          onTouchEnd={e => {
            if (pinchRef.current && e.touches.length < 2) { pinchRef.current = null; return }
            onUp(e)
          }}
        />

        </div>{/* end canvas-transform */}

        {!videoMeta && (
          <div className="empty-state">
            <div className="empty-card" onClick={e => e.stopPropagation()}>
              <span className="empty-tag">Film tool</span>
              <h1 className="empty-title">Load your film</h1>
              <p className="empty-body">Pick a clip to draw on it, measure angles and step through it frame by frame.</p>
              <button className="load-btn lg" onClick={() => fileRef.current?.click()}>
                Load film
                <ArrowBox/>
              </button>
            </div>
          </div>
        )}

        {/* Zoom reset button — only shows when zoomed */}
        {zoom > 1.05 && (
          <button className="zoom-reset" onClick={resetView} title="Reset zoom">
            <I d="M21 21l-4.35-4.35M17 11A6 6 0 115 11a6 6 0 0112 0zM11 8v3M11 11h3" size={16}/>
            {Math.round(zoom * 10) / 10}×
          </button>
        )}

        {/* Tool palette */}
        <div className={`palette ${isPortrait ? 'palette-right' : 'palette-bottom'}`}
          onClick={e => e.stopPropagation()}>
          {TOOLS.map(t => (
            <div key={t.id} className="pal-item">
              <button className={`pal-btn ${tool===t.id?'active':''} ${t.id==='blur'?'pal-btn-text':''}`}
                title={t.label} onClick={() => handleToolClick(t.id)}>
                {t.icon ? <I d={t.icon} size={20}/> : <span className="pal-text-label">{t.label}</span>}
              </button>
              {popover === t.id && tool === t.id && (
                <div className={`tool-popover ${isPortrait ? 'pop-left' : 'pop-top'}`}
                  onClick={e => e.stopPropagation()}>
                  <div className="pop-head">{t.label.toUpperCase()}</div>
                  {(t.id === 'line' || t.id === 'arrow') && (
                  <div className="pop-dotted-row">
                    <span className="pop-label">STYLE</span>
                    <div className="pop-dotted-btns">
                      <button className={`pop-dot-btn ${!ts.dotted ? 'active' : ''}`}
                        onClick={() => updateStyle('dotted', false)}>──</button>
                      <button className={`pop-dot-btn ${ts.dotted ? 'active' : ''}`}
                        onClick={() => updateStyle('dotted', true)}>- -</button>
                    </div>
                  </div>
                )}
                {t.id === 'text' && (
                  <div className="pop-text-options">
                    <div className="pop-label">TEXT COLOR</div>
                    <div className="pop-swatches">
                      {PALETTE.map(c => (
                        <button key={c} className={`pop-sw ${ts.textColor===c?'sel':''}`}
                          style={{ background:c, border: c==='#101214'?'1px solid rgba(255,255,255,0.2)':'none' }}
                          onClick={() => updateStyle('textColor', c)}/>
                      ))}
                    </div>
                    <div className="pop-label">BACKGROUND</div>
                    <div className="pop-dotted-btns">
                      <button className={`pop-dot-btn ${ts.textBg!==false?'active':''}`}
                        onClick={() => updateStyle('textBg', true)}>ON</button>
                      <button className={`pop-dot-btn ${ts.textBg===false?'active':''}`}
                        onClick={() => updateStyle('textBg', false)}>OFF</button>
                    </div>
                  </div>
                )}
                {t.id !== 'blur' && t.id !== 'eraser' && t.id !== 'select' && t.id !== 'text' && (
                    <>
                      <div className="pop-label">COLOR</div>
                      <div className="pop-swatches">
                        {PALETTE.map(c => (
                          <button key={c} className={`pop-sw ${ts.color===c?'sel':''}`}
                            style={{background:c, border: c==='#101214'?'1px solid rgba(255,255,255,0.2)':'none'}}
                            onClick={() => updateStyle('color', c)}/>
                        ))}
                        <input type="color" value={ts.color} onChange={e => updateStyle('color', e.target.value)} title="Custom"/>
                      </div>
                      <div className="pop-label">THICKNESS</div>
                      <div className="pop-slider-wrap">
                        <input type="range" min={1} max={14} step={1} value={ts.lw}
                          onChange={e => updateStyle('lw', +e.target.value)} className="pop-slider"/>
                        <span className="pop-val">{ts.lw}px</span>
                      </div>
                      <div className="pop-label">OPACITY</div>
                      <div className="pop-slider-wrap">
                        <input type="range" min={0.1} max={1} step={0.05} value={ts.opacity}
                          onChange={e => updateStyle('opacity', +e.target.value)} className="pop-slider"/>
                        <span className="pop-val">{Math.round(ts.opacity*100)}%</span>
                      </div>
                    </>
                  )}
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Floating blur controls — bottom left when a blur is selected */}
        {activeBlurShape && (
          <div className="blur-controls" onClick={e => e.stopPropagation()}>
            <span className="blur-controls-label">BLUR</span>
            <button
              className={`track-btn ${tracking[activeBlurId] ? 'tracking' : ''}`}
              onClick={() => toggleTracking(activeBlurId)}
              disabled={tfStatus === 'loading'}
            >
              {tfStatus === 'loading' ? (
                <><span className="spin">⟳</span> LOADING…</>
              ) : tracking[activeBlurId] ? (
                <>● TRACKING</>
              ) : (
                <>TRACK FACE</>
              )}
            </button>
            <button className="blur-del-btn"
              onPointerDown={e => e.stopPropagation()}
              onClick={e => { e.stopPropagation(); push(shapes.filter(s => s.id !== activeBlurId)); stopTracking(activeBlurId); setSelId(null) }}>
              <I d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" size={13}/> DELETE
            </button>
          </div>
        )}

        {/* Inline text input */}
        {pendingTxt && (() => {
          const c = bgRef.current
          return (
            <div className="txt-overlay"
              style={{ left:(pendingTxt.x/(c?.width||1)*100)+'%', top:(pendingTxt.y/(c?.height||1)*100)+'%' }}>
              <input ref={txtRef} value={txtVal} style={{ color: '#101214' }}
                onChange={e => setTxtVal(e.target.value)}
                onKeyDown={e => { if(e.key==='Enter') commitTxt(); if(e.key==='Escape') setPendingTxt(null) }}
                placeholder="Type…" className="txt-input" autoFocus/>
              <button className="txt-ok" onClick={commitTxt}>OK</button>
            </div>
          )
        })()}

        {editingTextId && (() => {
          const s = shapes.find(sh => sh.id === editingTextId)
          if (!s) return null
          const c = bgRef.current
          const commitEdit = () => {
            if (editingText.trim()) push(shapes.map(sh => sh.id === editingTextId ? { ...sh, text: editingText } : sh))
            setEditingTextId(null); setEditingText('')
          }
          return (
            <div className="txt-overlay"
              style={{ left:(s.x/(c?.width||1)*100)+'%', top:(s.y/(c?.height||1)*100)+'%' }}>
              <input value={editingText} style={{ color: s.textColor || '#101214' }}
                onChange={e => setEditingText(e.target.value)}
                onKeyDown={e => { if(e.key==='Enter') commitEdit(); if(e.key==='Escape') { setEditingTextId(null); setEditingText('') } }}
                className="txt-input" autoFocus/>
              <button className="txt-ok" onClick={commitEdit}>OK</button>
            </div>
          )
        })()}

        {/* Generic delete for non-blur selected */}
        {selId && !selectedIsBlur && (
          <button className="del-btn"
            onClick={() => { push(shapes.filter(s => s.id !== selId)); setSelId(null) }}>
            <I d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6" size={14}/> Delete
          </button>
        )}
      </div>

      {/* Video controls */}
      {videoMeta && (
        <div className="vbar">
          <button className="vb" onClick={() => stepFrame(-10)} title="-10 frames"><I d="M19 20L9 12l10-8v16zM5 4v16" size={15}/></button>
          <button className="vb" onClick={() => stepFrame(-1)}  title="-1 frame"><I d="M15 19l-7-7 7-7" size={15}/></button>
          <button className="vb play" onClick={togglePlay}>
            {playing ? <I d="M6 4h4v16H6zM14 4h4v16h-4" size={17}/> : <I d="M5 3l14 9-14 9V3z" size={17} fill="currentColor" sw={0}/>}
          </button>
          <button className="vb" onClick={() => stepFrame(1)}   title="+1 frame"><I d="M9 5l7 7-7 7" size={15}/></button>
          <button className="vb" onClick={() => stepFrame(10)}  title="+10 frames"><I d="M5 4l10 8-10 8V4zM19 4v16" size={15}/></button>
          <div className="scrub-wrap" ref={scrubTrack}
            onPointerDown={e => {
              e.currentTarget.setPointerCapture(e.pointerId)
              scrubbing.current = true
              scrubFromPointer(e)
            }}
            onPointerMove={e => { if (scrubbing.current) scrubFromPointer(e) }}
            onPointerUp={e => { scrubFromPointer(e); scrubbing.current = false }}
            onPointerCancel={() => { scrubbing.current = false }}
          >
            <ScrubFill store={timeStore.current} duration={duration}/>
          </div>
          <button className="speed-btn" onClick={cycleSpeed}>{SPEEDS[speedIdx]}×</button>
          <TimeCode store={timeStore.current} fps={videoMeta.fps}/>
          <span className="fps-badge" title={videoMeta.fpsSource === 'container' ? 'Frame rate read from file'
            : videoMeta.fpsSource === 'measured' ? 'Frame rate measured during playback'
            : 'Frame rate unknown — press play to measure it'}>
            {videoMeta.fpsSource === 'default' ? '?' : formatFps(videoMeta.fps)}fps
          </span>

        </div>
      )}

      <video ref={vidRef} className="src-video" playsInline loop muted onEnded={() => setPlaying(false)}/>
      <input ref={fileRef} type="file" accept="video/*" style={{display:'none'}} onChange={onFileLoad}/>

      {/* Floating joint angle table — draggable, inline toggles */}
      {poseEnabled && (() => {
        const defaultX = window.innerWidth - 220
        const defaultY = window.innerHeight - 320
        const tx = tablePos.x ?? defaultX
        const ty = tablePos.y ?? defaultY
        return (
          <div className="joint-table"
            style={{ left: tx, top: ty }}
            onMouseDown={e => {
              if (e.target.closest('.jt-toggle')) return
              e.stopPropagation()
              const startX = e.clientX - tx, startY = e.clientY - ty
              tableDragRef.current = { startX, startY }
              const onMv = ev => setTablePos({ x: ev.clientX - tableDragRef.current.startX, y: ev.clientY - tableDragRef.current.startY })
              const onUp = () => { tableDragRef.current = null; window.removeEventListener('mousemove', onMv); window.removeEventListener('mouseup', onUp) }
              window.addEventListener('mousemove', onMv); window.addEventListener('mouseup', onUp)
            }}
            onTouchStart={e => {
              if (e.target.closest('.jt-toggle')) return
              e.stopPropagation()
              const t0 = e.touches[0]
              const startX = t0.clientX - tx, startY = t0.clientY - ty
              tableDragRef.current = { startX, startY }
              const onMv = ev => { const t1=ev.touches[0]; setTablePos({ x: t1.clientX-tableDragRef.current.startX, y: t1.clientY-tableDragRef.current.startY }) }
              const onEnd = () => { tableDragRef.current = null; window.removeEventListener('touchmove', onMv); window.removeEventListener('touchend', onEnd) }
              window.addEventListener('touchmove', onMv); window.addEventListener('touchend', onEnd)
            }}
          >
            <div className="joint-table-head">
              <span>JOINT ANGLES</span>
              <button className={`jt-master-toggle ${anglesVisible ? 'on' : 'off'}`}
                onClick={() => setAnglesVisible(v => !v)}>
                <span className={`jt-dot ${anglesVisible ? 'on' : 'off'}`}/>
              </button>
            </div>
            <table className="joint-table-body">
              <tbody>
                {ANGLE_JOINTS.map(j => {
                  const val = poseLandmarks.current ? calcJointAngle(j, poseWorldLandmarks.current) : null
                  const on = enabledAngles[j.name]
                  return (
                    <tr key={j.name} className={on ? '' : 'jt-off'}>
                      <td className="jt-name">{j.name}</td>
                      <td className="jt-val">{on && anglesVisible && val !== null ? `${val}°` : '–'}</td>
                      <td className="jt-toggle" onClick={() => setEnabledAngles(prev => ({ ...prev, [j.name]: !prev[j.name] }))}>
                        <span className={`jt-dot ${on ? 'on' : 'off'}`}/>
                      </td>
                    </tr>
                  )
                })}

              </tbody>
            </table>
          </div>
        )
      })()}



      {/* Tracking pass progress — blocks input while the video is being stepped */}
      {trackJob && (
        <div className="track-job">
          <div className="track-job-card">
            <div className="track-job-title"><span className="spin">⟳</span> TRACKING FACE</div>
            <div className="track-job-bar"><div style={{ width: `${Math.round(trackJob.progress * 100)}%` }}/></div>
            <div className="track-job-row">
              <span className="track-job-pct">{Math.round(trackJob.progress * 100)}%</span>
              <button className="btn-sec" onClick={() => { if (passRef.current) passRef.current.cancel = true }}>
                Stop here
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Player label modal */}
      {lblModal && (
        <div className="modal-bg" onClick={() => setLblModal(null)}>
          <div className="modal" onClick={e => e.stopPropagation()}>
            <h3>Player label</h3>
            <label className="modal-label" htmlFor="player-label">Label</label>
            <input id="player-label" value={lblVal} onChange={e => setLblVal(e.target.value)}
              onKeyDown={e => e.key==='Enter' && commitLabel()}
              placeholder="QB, WR, 12…" className="modal-input" autoFocus/>
            <div className="modal-row">
              <button className="btn-sec" onClick={() => setLblModal(null)}>Cancel</button>
              <button className="btn-pri" onClick={commitLabel}>Place <ArrowBox/></button>
            </div>
          </div>
        </div>
      )}


    </div>
  )
}
