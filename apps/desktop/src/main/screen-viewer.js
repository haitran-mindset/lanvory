const image = document.getElementById('frame');
const regionCanvas = document.getElementById('region-frame');
const dimensions = document.getElementById('dimensions');
const waiting = document.getElementById('waiting');
const fullscreen = document.getElementById('fullscreen');
let isFullscreen = false;
let latest;
let drawing = false;
let decodedBase;
let previousRegion;

async function draw() {
  if (drawing) return;
  drawing = true;
  try {
    while (latest) {
      const packet = latest;
      latest = undefined;
      const frame = typeof packet === 'string' ? packet : packet.baseFrame;
      const reuseBase =
        typeof packet !== 'string' &&
        decodedBase?.sequence === packet.region.base;
      const next = reuseBase ? decodedBase.image : new Image();
      const mime = frame.startsWith('iVBORw0KGgo') ? 'image/png' : 'image/jpeg';
      if (!reuseBase) next.src = `data:${mime};base64,${frame}`;
      try {
        if (!reuseBase) await next.decode();
        if (typeof packet === 'string') {
          image.src = next.src;
          image.hidden = false;
          regionCanvas.hidden = true;
          decodedBase = undefined;
          previousRegion = undefined;
        } else {
          const patch = new Image();
          patch.src = `data:image/jpeg;base64,${packet.frame}`;
          await patch.decode();
          const { x, y, w, h } = packet.region;
          if (
            patch.naturalWidth !== w ||
            patch.naturalHeight !== h ||
            x < 0 ||
            y < 0 ||
            x + w > next.naturalWidth ||
            y + h > next.naturalHeight
          )
            continue;
          if (!reuseBase) {
            regionCanvas.width = next.naturalWidth;
            regionCanvas.height = next.naturalHeight;
          }
          const context = regionCanvas.getContext('2d', { alpha: false });
          if (!context) continue;
          if (reuseBase && previousRegion) {
            const { x: px, y: py, w: pw, h: ph } = previousRegion;
            context.drawImage(next, px, py, pw, ph, px, py, pw, ph);
          } else {
            context.drawImage(next, 0, 0);
          }
          context.drawImage(patch, x, y);
          decodedBase = { sequence: packet.region.base, image: next };
          previousRegion = packet.region;
          image.hidden = true;
          regionCanvas.hidden = false;
        }
        waiting.hidden = true;
        dimensions.textContent = `${next.naturalWidth} × ${next.naturalHeight}`;
      } catch {
        // A later frame can replace an invalid image.
      }
    }
  } finally {
    drawing = false;
  }
}

window.screenViewer.onFrame((frame) => {
  latest = frame;
  void draw();
});
window.screenViewer.onFullscreen((active) => {
  isFullscreen = active;
  fullscreen.setAttribute('aria-pressed', String(active));
  fullscreen.textContent = active ? 'Exit full screen' : 'Full screen';
});
fullscreen.addEventListener(
  'click',
  () => void window.screenViewer.fullscreen(!isFullscreen),
);
document
  .getElementById('close')
  .addEventListener('click', () => void window.screenViewer.close());
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && isFullscreen)
    void window.screenViewer.fullscreen(false);
});
