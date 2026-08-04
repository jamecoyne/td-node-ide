// Copy xterm's browser assets into src/renderer/vendor so the renderer can load
// them same-origin (keeps the CSP simple). Runs on prestart; safe to re-run.
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const dest = path.join(root, 'src', 'renderer', 'vendor');
fs.mkdirSync(dest, { recursive: true });

const files = [
  ['@xterm/xterm/lib/xterm.js', 'xterm.js'],
  ['@xterm/xterm/css/xterm.css', 'xterm.css'],
  ['@xterm/addon-fit/lib/addon-fit.js', 'addon-fit.js'],
];
for (const [from, to] of files) {
  const src = path.join(root, 'node_modules', from);
  if (!fs.existsSync(src)) { console.error('[vendor] missing', from); process.exit(1); }
  fs.copyFileSync(src, path.join(dest, to));
}

// Monaco editor: copy its whole min/vs tree (loader + workers + languages).
const monacoSrc = path.join(root, 'node_modules', 'monaco-editor', 'min', 'vs');
const monacoDest = path.join(dest, 'monaco', 'vs');
if (fs.existsSync(monacoSrc)) {
  fs.rmSync(path.join(dest, 'monaco'), { recursive: true, force: true });
  fs.cpSync(monacoSrc, monacoDest, { recursive: true });
} else {
  console.error('[vendor] missing monaco-editor/min/vs');
}
console.log('[vendor] xterm + monaco assets copied to src/renderer/vendor');
