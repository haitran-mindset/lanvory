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
const fullscreen = document.querySelector('#fullscreen');
const controlToggle = document.querySelector('#control-toggle');
const controlKeys = document.querySelector('#control-keys');
const viewport = document.querySelector('#viewport');
let isFullscreen = false;
let controlAllowed = false;
let controlActive = false;
let lastMoveSent = 0;
let lastMovePt = null;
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

function setControlActive(active) {
  const next = Boolean(active && controlAllowed);
  if (controlActive === next) return;
  controlActive = next;
  if (controlToggle) {
    controlToggle.setAttribute('aria-pressed', String(next));
    controlToggle.textContent = next ? 'Controlling' : 'Control';
  }
  if (viewport) viewport.dataset.controlling = String(next);
  if (next) {
    viewport?.focus();
  } else {
    lastMovePt = null;
    void window.screenViewer.sendInput({ type: 'release_all' }).catch(() => {});
  }
}

window.screenViewer.onControlState((allowed) => {
  controlAllowed = Boolean(allowed);
  if (controlToggle) controlToggle.hidden = !controlAllowed;
  if (controlKeys) controlKeys.hidden = !controlAllowed;
  if (!controlAllowed && controlActive) setControlActive(false);
});

controlToggle?.addEventListener('click', () => {
  setControlActive(!controlActive);
});

controlKeys?.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-send-key]');
  if (!btn || !controlAllowed) return;
  if (!controlActive) setControlActive(true);
  const code = btn.getAttribute('data-send-key');
  const meta = btn.getAttribute('data-send-meta') === 'true';
  void window.screenViewer.sendInput({ type: 'keydown', code, meta }).catch(() => {});
  void window.screenViewer.sendInput({ type: 'keyup', code, meta }).catch(() => {});
  viewport?.focus();
});

function activeMediaElement() {
  if (videoFrame && !videoFrame.hidden && videoFrame.videoWidth > 0) {
    return { el: videoFrame, w: videoFrame.videoWidth, h: videoFrame.videoHeight };
  }
  if (regionCanvas && !regionCanvas.hidden && regionCanvas.width > 0) {
    return { el: regionCanvas, w: regionCanvas.width, h: regionCanvas.height };
  }
  if (image && !image.hidden && image.naturalWidth > 0) {
    return { el: image, w: image.naturalWidth, h: image.naturalHeight };
  }
  return null;
}

function normalizedPoint(event) {
  const media = activeMediaElement();
  if (!media) return null;
  const rect = media.el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return null;
  const mediaRatio = media.w / media.h;
  const boxRatio = rect.width / rect.height;
  let drawW = rect.width;
  let drawH = rect.height;
  let offsetX = 0;
  let offsetY = 0;
  if (boxRatio > mediaRatio) {
    drawW = rect.height * mediaRatio;
    offsetX = (rect.width - drawW) / 2;
  } else {
    drawH = rect.width / mediaRatio;
    offsetY = (rect.height - drawH) / 2;
  }
  const x = Math.max(0, Math.min(1, (event.clientX - rect.left - offsetX) / drawW));
  const y = Math.max(0, Math.min(1, (event.clientY - rect.top - offsetY) / drawH));
  return { x, y };
}

function buttonName(btn) {
  if (btn === 2) return 'right';
  if (btn === 1) return 'middle';
  return 'left';
}

function modifierState(event) {
  return {
    shift: event.shiftKey,
    ctrl: event.ctrlKey,
    alt: event.altKey,
    meta: event.metaKey,
  };
}

viewport?.addEventListener('pointermove', (event) => {
  if (!controlActive) return;
  const now = performance.now();
  if (now - lastMoveSent < 16) return;
  const pt = normalizedPoint(event);
  if (!pt) return;
  if (
    lastMovePt &&
    Math.abs(pt.x - lastMovePt.x) < 0.0002 &&
    Math.abs(pt.y - lastMovePt.y) < 0.0002
  ) {
    return;
  }
  lastMoveSent = now;
  lastMovePt = pt;
  void window.screenViewer.sendInput({ type: 'move', x: pt.x, y: pt.y });
});

viewport?.addEventListener('pointerdown', (event) => {
  if (!controlActive) return;
  event.preventDefault();
  viewport.focus();
  try {
    viewport.setPointerCapture?.(event.pointerId);
  } catch {}
  const pt = normalizedPoint(event);
  if (!pt) return;
  void window.screenViewer.sendInput({
    type: 'down',
    button: buttonName(event.button),
    x: pt.x,
    y: pt.y,
    ...modifierState(event),
  });
});

viewport?.addEventListener('pointerup', (event) => {
  if (!controlActive) return;
  event.preventDefault();
  try {
    viewport.releasePointerCapture?.(event.pointerId);
  } catch {}
  const pt = normalizedPoint(event);
  if (!pt) return;
  void window.screenViewer.sendInput({
    type: 'up',
    button: buttonName(event.button),
    x: pt.x,
    y: pt.y,
    ...modifierState(event),
  });
});

viewport?.addEventListener('pointercancel', () => {
  if (!controlActive) return;
  void window.screenViewer.sendInput({ type: 'release_all' }).catch(() => {});
});

viewport?.addEventListener('contextmenu', (event) => {
  if (controlActive) event.preventDefault();
});

viewport?.addEventListener(
  'wheel',
  (event) => {
    if (!controlActive) return;
    event.preventDefault();
    const scale = event.deltaMode === 1 ? 24 : event.deltaMode === 2 ? 240 : 1;
    const clamp = (v) => Math.max(-120, Math.min(120, v));
    void window.screenViewer.sendInput({
      type: 'scroll',
      dx: clamp(-event.deltaX * scale),
      dy: clamp(-event.deltaY * scale),
    });
  },
  { passive: false },
);

window.addEventListener('keydown', (event) => {
  if (controlActive) {
    if (event.key === 'Escape' && event.ctrlKey && event.shiftKey) {
      event.preventDefault();
      setControlActive(false);
      return;
    }
    event.preventDefault();
    if (
      event.repeat &&
      ['ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight'].includes(event.code)
    ) {
      return;
    }
    void window.screenViewer.sendInput({
      type: 'keydown',
      code: event.code,
      ...modifierState(event),
    });
    return;
  }
  if (event.key === 'Escape' && isFullscreen)
    void window.screenViewer.fullscreen(false);
});

window.addEventListener('keyup', (event) => {
  if (!controlActive) return;
  event.preventDefault();
  void window.screenViewer.sendInput({
    type: 'keyup',
    code: event.code,
    ...modifierState(event),
  });
});

window.addEventListener('blur', () => {
  if (controlActive) {
    void window.screenViewer.sendInput({ type: 'release_all' }).catch(() => {});
  }
});

fullscreen.addEventListener(
  'click',
  () => void window.screenViewer.fullscreen(!isFullscreen),
);
document
  .getElementById('close')
  .addEventListener('click', () => void window.screenViewer.close());
