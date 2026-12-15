// Renders widget icons (widgets/<id>/icon.png, 256x256) with Electron: the window and taskbar icon (#149).
// Same frame as the engine icon (scripts/make-icon.js), with the widget's own mark.
// Usage: npx electron scripts/make-widget-icons.js
const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');

const SIZE = 256;
const FRAME = `
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#2a3550"/>
      <stop offset="1" stop-color="#151a26"/>
    </linearGradient>
  </defs>
  <rect x="16" y="16" width="480" height="480" rx="112" fill="url(#bg)"/>
  <rect x="16.5" y="16.5" width="479" height="479" rx="111.5" fill="none" stroke="rgba(255,255,255,0.12)" stroke-width="3"/>`;

const ICONS = {
  // A note with a checked line and two text lines (할 일 노트).
  todonote: `
  <path d="M136 104 h196 l60 60 v228 a16 16 0 0 1 -16 16 h-240 a16 16 0 0 1 -16 -16 v-272 a16 16 0 0 1 16 -16 z" fill="#ffe08a"/>
  <path d="M332 104 v44 a16 16 0 0 0 16 16 h44 z" fill="#e0b84c"/>
  <path d="M164 228 l26 26 l48 -54" fill="none" stroke="#2f7d5b" stroke-width="22" stroke-linecap="round" stroke-linejoin="round"/>
  <rect x="262" y="218" width="96" height="22" rx="11" fill="#8a6d1f"/>
  <rect x="164" y="292" width="194" height="22" rx="11" fill="#8a6d1f"/>
  <rect x="164" y="344" width="132" height="22" rx="11" fill="#8a6d1f"/>`,
};

const page = (mark) => `<!doctype html><html style="margin:0;overflow:hidden;background:transparent"><body style="margin:0;overflow:hidden;background:transparent">
<svg xmlns="http://www.w3.org/2000/svg" width="${SIZE}" height="${SIZE}" viewBox="0 0 512 512">${FRAME}${mark}</svg></body></html>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({ width: SIZE, height: SIZE, show: false, transparent: true, frame: false, useContentSize: true });
  for (const [id, mark] of Object.entries(ICONS)) {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page(mark))}`);
    await new Promise((r) => setTimeout(r, 300));
    const image = await win.capturePage({ x: 0, y: 0, width: SIZE, height: SIZE });
    const out = path.join(__dirname, '..', 'widgets', id, 'icon.png');
    fs.writeFileSync(out, image.resize({ width: SIZE, height: SIZE }).toPNG());
    console.log(`Wrote ${out}`);
  }
  app.quit();
});
