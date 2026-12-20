# SparkQB Film

QB film annotation tool — built with React + Vite.

## Features (Phase 1)
- Load any video (9:16 or 16:9) — canvas auto-fits the aspect ratio
- Auto-detects frame rate (supports up to 240fps)
- Frame-by-frame stepping (±1 frame, ±10 frames)
- Precision scrubber
- Playback speeds: 0.1×, 0.25×, 0.5×, 1×, 2×
- Drawing tools: Pen, Arrow, Dashed Route, Circle, Box, Text, Offensive player (O), Defensive player (X), Move, Eraser
- Per-tool color, thickness, and opacity — tap an active tool to style it
- Animate routes
- Playbook — save & reload named plays with thumbnails
- Export as PNG
- Undo / Redo
- Football field mode for play drawing
- SparkQB brand — SpinLab logo, Anton / Roboto Mono / Inter typography

## Face blur tracking

Draw a **Blur** circle over an athlete's head, then tap **TRACK FACE**. The app
steps through the clip from the current frame to the end and finds the head in
every frame, so the blur stays locked on during playback, scrubbing and export.

Each frame it uses, in order:

1. **Pose model** (MediaPipe Pose Landmarker, lite): finds the person from any
   angle (front, side or back) and places the head from the ears, eyes, nose
   and shoulders.
2. **Face detector** (face-api.js SSD MobileNet): when it also sees the face,
   the blur circle is widened to cover it.
3. **Appearance matching**: for frames where neither model finds the head
   (head cut off at the frame edge, ball in front of it), the head's image patch
   from nearby frames is matched instead.

Positions are smoothed over time and stored per frame.

Model files are served by the app itself:

- `public/models/pose_landmarker_lite.task` (committed)
- `public/faceapi/` (committed)
- `public/mediapipe/wasm/` (copied from `node_modules` by `npm install`; not committed)

## Frame stepping

The frame rate is read from the MP4/MOV file itself (iPhone, Android and most
cameras). For files that don't store it (e.g. WebM), it's measured the first
time the clip plays. Frame steps always land on the exact next/previous frame.

---

## Local Development

```bash
npm install
npm run dev
```

Open http://localhost:5173

## Build

```bash
npm run build
```

Output goes to `/dist`

---

## Deploy to GitHub + Vercel

### 1. Create a GitHub repo

1. Go to https://github.com/new
2. Name it `spinlab-film` (or whatever you like)
3. Set to Private
4. Don't add a README — you already have one
5. Click **Create repository**

### 2. Push the code

In your terminal, from this project folder:

```bash
git init
git add .
git commit -m "Initial build — SpinLab Film Phase 1"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/spinlab-film.git
git push -u origin main
```

Replace `YOUR_USERNAME` with your GitHub username.

### 3. Deploy on Vercel

1. Go to https://vercel.com and sign in with GitHub
2. Click **Add New → Project**
3. Import your `spinlab-film` repo
4. Vercel auto-detects Vite — no config needed
5. Click **Deploy**

You'll get a live URL like `spinlab-film.vercel.app` in ~30 seconds.

### 4. Auto-deploy on updates

Every time you push to `main`, Vercel automatically redeploys. So the workflow going forward is:

```bash
git add .
git commit -m "describe your change"
git push
```

Done — live in ~20 seconds.

---

## Custom Domain (optional)

In Vercel → your project → Settings → Domains — add any custom domain you own.
