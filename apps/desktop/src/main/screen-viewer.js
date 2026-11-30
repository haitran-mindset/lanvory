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
let h264Decoder;
let h264DecoderConfigured = false;
let h264DecoderSize = '';

function parseLVH1(base64Data) {
  const binary = atob(base64Data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  if (bytes.byteLength <= 11 || bytes[0] !== 0x4c || bytes[1] !== 0x56 || bytes[2] !== 0x48 || bytes[3] !== 0x31) {
    return null;
  }
  const view = new DataView(bytes.buffer);
  const keyframe = (bytes[4] & 0x01) !== 0;
  const width = view.getUint16(5, false);
  const height = view.getUint16(7, false);
  const descLen = view.getUint16(9, false);
  if (width === 0 || height === 0 || 11 + descLen >= bytes.byteLength) return null;
  const description = descLen > 0 ? bytes.subarray(11, 11 + descLen) : undefined;
  const data = bytes.subarray(11 + descLen);
  return { keyframe, width, height, description, data };
}

async function probeViewerH264Decoder(description) {
  if (typeof VideoDecoder !== 'function') return null;
  for (const codec of ['avc1.42002a', 'avc1.42001f']) {
    for (const hw of ['prefer-hardware', 'no-preference']) {
      const cfg = {
        codec,
        optimizeForLatency: true,
        hardwareAcceleration: hw,
        ...(description && description.length > 0 ? { description } : {}),
      };
      const support = await VideoDecoder.isConfigSupported(cfg).catch(() => null);
      if (support?.supported) return cfg;
    }
  }
  return null;
}

async function drawH264(frameB64, baseB64) {
  const parsed = parseLVH1(frameB64);
  if (!parsed) return;
  const sizeKey = `${parsed.width}x${parsed.height}`;
  if (!h264Decoder || h264Decoder.state === 'closed' || h264DecoderSize !== sizeKey) {
    h264Decoder?.close();
    h264DecoderConfigured = false;
    h264DecoderSize = sizeKey;
    h264Decoder = new VideoDecoder({
      output: (decodedFrame) => {
        try {
          if (regionCanvas.width !== decodedFrame.displayWidth) regionCanvas.width = decodedFrame.displayWidth;
          if (regionCanvas.height !== decodedFrame.displayHeight) regionCanvas.height = decodedFrame.displayHeight;
          const ctx = regionCanvas.getContext('2d', { alpha: false });
          ctx?.drawImage(decodedFrame, 0, 0);
          image.hidden = true;
          regionCanvas.hidden = false;
          waiting.hidden = true;
          dimensions.textContent = `${decodedFrame.displayWidth} × ${decodedFrame.displayHeight}`;
        } finally {
          decodedFrame.close();
        }
      },
      error: () => {
        h264DecoderConfigured = false;
      },
    });
  }
  if (!h264DecoderConfigured) {
    if (!parsed.keyframe && typeof baseB64 === 'string' && baseB64.startsWith('TFZIM')) {
      const baseParsed = parseLVH1(baseB64);
      if (baseParsed?.keyframe) {
        const cfg = await probeViewerH264Decoder(baseParsed.description);
        if (!cfg) return;
        h264Decoder.configure(cfg);
        h264DecoderConfigured = true;
        h264Decoder.decode(new EncodedVideoChunk({
          type: 'key',
          timestamp: Math.round(performance.now() * 1000),
          data: baseParsed.data,
        }));
      }
    }
    if (!h264DecoderConfigured) {
      if (!parsed.keyframe) return;
      const cfg = await probeViewerH264Decoder(parsed.description);
      if (!cfg) return;
      h264Decoder.configure(cfg);
      h264DecoderConfigured = true;
    }
  }
  h264Decoder.decode(new EncodedVideoChunk({
    type: parsed.keyframe ? 'key' : 'delta',
    timestamp: Math.round(performance.now() * 1000),
    data: parsed.data,
  }));
  await h264Decoder.flush();
}

async function draw() {
  if (drawing) return;
  drawing = true;
  try {
    while (latest) {
      const packet = latest;
      latest = undefined;
      const rawFrame = typeof packet === 'string' ? packet : packet.frame;
      if (typeof rawFrame === 'string' && rawFrame.startsWith('TFZIM')) {
        await drawH264(rawFrame, typeof packet === 'string' ? undefined : packet.baseFrame).catch(() => {});
        continue;
      }
      const frame = typeof packet === 'string' ? packet : packet.baseFrame;
      const reuseBase =
        typeof packet !== 'string' &&
        packet.region &&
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
