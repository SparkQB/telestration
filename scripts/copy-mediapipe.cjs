// Copies the MediaPipe vision runtime (WASM) into public/ so it's served with
// the app instead of from a CDN. Runs automatically after `npm install`.
const fs = require('fs')
const path = require('path')

const src = path.join(__dirname, '..', 'node_modules', '@mediapipe', 'tasks-vision', 'wasm')
const dest = path.join(__dirname, '..', 'public', 'mediapipe', 'wasm')
const files = ['vision_wasm_internal.js', 'vision_wasm_internal.wasm']

if (!fs.existsSync(src)) {
  console.warn('[copy-mediapipe] @mediapipe/tasks-vision not installed, skipping')
  process.exit(0)
}
fs.mkdirSync(dest, { recursive: true })
for (const f of files) fs.copyFileSync(path.join(src, f), path.join(dest, f))
console.log(`[copy-mediapipe] copied ${files.length} files to public/mediapipe/wasm`)
