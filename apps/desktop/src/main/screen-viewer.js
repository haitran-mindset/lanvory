const image = document.getElementById('frame');
const videoFrame = document.getElementById('video-frame');
const regionCanvas = document.getElementById('region-frame');
const regionCtx = regionCanvas.getContext('2d', {
  alpha: false,
  desynchronized: true,
});
const dimensions = document.getElementById('dimensions');
const streamCodec = document.getElementById('stream-codec');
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
let lastDimText = '';
let lastCodecText = '';
const h264Queue = [];
let h264Draining = false;
let pendingVideoFrame = null;
let renderScheduled = false;
let videoTrack;
let videoWriter;
let videoTrackFailed = false;

function ensureVideoTrack() {
  if (videoTrackFailed || !videoFrame || typeof MediaStreamTrackGenerator !== 'function') {
    return null;
  }
  if (videoWriter && videoTrack?.readyState === 'live') return videoWriter;
  try {
    videoTrack?.stop();
    videoTrack = new MediaStreamTrackGenerator({ kind: 'video' });
    videoWriter = videoTrack.writable.getWriter();
    videoFrame.srcObject = new MediaStream([videoTrack]);
    void videoFrame.play().catch(() => {});
    return videoWriter;
  } catch {
    videoTrackFailed = true;
    videoTrack = undefined;
    videoWriter = undefined;
    return null;
  }
}

function showVideoFrame(decodedFrame) {
  const w = decodedFrame.displayWidth;
  const h = decodedFrame.displayHeight;
  const writer = ensureVideoTrack();
  if (writer) {
    image.hidden = true;
    regionCanvas.hidden = true;
    videoFrame.hidden = false;
    waiting.hidden = true;
    setCodecBadge('h264', 'H.264 · WebCodecs');
    const dimText = `${w} × ${h}`;
    if (lastDimText !== dimText) {
      lastDimText = dimText;
      dimensions.textContent = dimText;
    }
    void writer.write(decodedFrame).catch(() => {
      videoTrackFailed = true;
      decodedFrame.close();
    });
    return;
  }
  scheduleVideoFrame(decodedFrame);
}

function scheduleVideoFrame(decodedFrame) {
  if (pendingVideoFrame) pendingVideoFrame.close();
  pendingVideoFrame = decodedFrame;
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    const frameToDraw = pendingVideoFrame;
    pendingVideoFrame = null;
    if (!frameToDraw) return;
    try {
      if (regionCanvas.width !== frameToDraw.displayWidth) {
        regionCanvas.width = frameToDraw.displayWidth;
      }
      if (regionCanvas.height !== frameToDraw.displayHeight) {
        regionCanvas.height = frameToDraw.displayHeight;
      }
      regionCtx?.drawImage(frameToDraw, 0, 0);
      image.hidden = true;
      regionCanvas.hidden = false;
      waiting.hidden = true;
      setCodecBadge('h264', 'H.264 · WebCodecs');
      const dimText = `${frameToDraw.displayWidth} × ${frameToDraw.displayHeight}`;
      if (lastDimText !== dimText) {
        lastDimText = dimText;
        dimensions.textContent = dimText;
      }
    } finally {
      frameToDraw.close();
    }
  });
}

window.addEventListener('pagehide', () => {
  if (pendingVideoFrame) {
    pendingVideoFrame.close();
    pendingVideoFrame = null;
  }
  void videoWriter?.close().catch(() => {});
  videoTrack?.stop();
  h264Decoder?.close();
});

function setCodecBadge(codec, label) {
  if (!streamCodec || lastCodecText === label) return;
  lastCodecText = label;
  streamCodec.dataset.codec = codec;
  streamCodec.textContent = label;
}

const base64Bytes = Uint8Array;

function parseLVH1(input) {
  let bytes;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else if (typeof input === 'string') {
    if (typeof base64Bytes.fromBase64 === 'function') {
      bytes = base64Bytes.fromBase64(input);
    } else {
      const binary = atob(input);
      bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    }
  } else {
    return null;
  }
  if (bytes.byteLength <= 11 || bytes[0] !== 0x4c || bytes[1] !== 0x56 || bytes[2] !== 0x48 || bytes[3] !== 0x31) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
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

async function drawH264(frameInput, baseInput) {
  const parsed = parseLVH1(frameInput);
  if (!parsed) return;
  const sizeKey = `${parsed.width}x${parsed.height}`;
  if (!h264Decoder || h264Decoder.state === 'closed' || h264DecoderSize !== sizeKey) {
    h264Decoder?.close();
    h264DecoderConfigured = false;
    h264DecoderSize = sizeKey;
    h264Decoder = new VideoDecoder({
      output: (decodedFrame) => {
        showVideoFrame(decodedFrame);
      },
      error: () => {
        h264DecoderConfigured = false;
      },
    });
  }
  if (!h264DecoderConfigured) {
    if (!parsed.keyframe && baseInput) {
      const baseParsed = parseLVH1(baseInput);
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
}

async function drainH264Queue() {
  if (h264Draining) return;
  h264Draining = true;
  try {
    while (h264Queue.length > 0) {
      const item = h264Queue.shift();
      await drawH264(item.frame, item.baseFrame).catch(() => {});
    }
  } finally {
    h264Draining = false;
  }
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
          if (videoFrame) videoFrame.hidden = true;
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
          if (videoFrame) videoFrame.hidden = true;
          regionCanvas.hidden = false;
        }
        waiting.hidden = true;
        setCodecBadge('jpeg', mime === 'image/png' ? 'PNG' : 'JPEG');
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
  if (frame && typeof frame === 'object' && frame.bytes) {
    if (h264Queue.length > 60) {
      h264Queue.length = 0;
      h264DecoderConfigured = false;
    }
    h264Queue.push({
      frame: frame.bytes,
      baseFrame: frame.baseBytes,
    });
    void drainH264Queue();
    return;
  }
  const rawFrame = typeof frame === 'string' ? frame : frame?.frame;
  if (typeof rawFrame === 'string' && rawFrame.startsWith('TFZIM')) {
    if (h264Queue.length > 60) {
      h264Queue.length = 0;
      h264DecoderConfigured = false;
    }
    h264Queue.push({
      frame: rawFrame,
      baseFrame: typeof frame === 'string' ? undefined : frame?.baseFrame,
    });
    void drainH264Queue();
    return;
  }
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
