import {
  encodeScreenRegion,
  sampleScreen,
  type RegionSample,
} from './screen-region';
import {
  applyTrackContentHint,
  decodeBase64Bytes,
  encodeBytesBase64,
  isLVH1Base64,
  packLVH1,
  parseLVH1,
  probeH264DecoderConfig,
  probeH264EncoderConfig,
  type StreamContentMode,
} from './screen-video';
import { useEffect, useRef, useState, type RefObject } from 'react';
import { MousePointerClick, Settings, Unplug } from 'lucide-react';
import { z } from 'zod';
import { SelectField } from '../../components/ui/select';
import { useNotifications } from '../../components/notifications';
import { pairedDeviceName } from '../../services/paired-names';
import type { PeerRoute } from '../sharing/sharing';
import { InlineNotice } from '../../components/inline-notice';

const format = 'jpeg/1';
const hdFormat = 'jpeg/2';
const uhdFormat = 'jpeg/3';
const frameInterval = 83;
const motionFrameInterval = 1000 / 60;
const liveFrameInterval = 1000 / 30;
const detailFrameInterval = 1000 / 24;
const highDetailFrameInterval = 1000 / 18;
const minimumLiveFrameInterval = 1000 / 12;
const base64Bytes: Uint8ArrayConstructor & {
  fromBase64?: (frame: string) => Uint8Array<ArrayBuffer>;
} = Uint8Array;
const uhdFrameBytes = 640 * 1024;
const legacyProfiles = [
  { width: 1280, quality: 0.68 },
  { width: 960, quality: 0.62 },
  { width: 640, quality: 0.6 },
  { width: 480, quality: 0.54 },
];
const hdProfiles = [
  { width: 1920, quality: 0.88 },
  { width: 1920, quality: 0.72 },
  { width: 1600, quality: 0.85 },
  { width: 1280, quality: 0.82 },
  { width: 1280, quality: 0.64 },
];
const hdOversizeProfiles = [
  { width: 1280, quality: 0.46 },
  { width: 960, quality: 0.56 },
  { width: 960, quality: 0.32 },
];
const uhdProfiles = [
  { width: 3840, quality: 1 },
  { width: 3840, quality: 0.94 },
  { width: 3840, quality: 0.86 },
  { width: 3200, quality: 0.9 },
  { width: 3200, quality: 0.83 },
  { width: 2560, quality: 0.97 },
  { width: 2560, quality: 0.92 },
  { width: 2560, quality: 0.84 },
  { width: 1920, quality: 0.96 },
  { width: 1920, quality: 0.85 },
  { width: 1920, quality: 0.72 },
];
const uhdOversizeProfiles = [
  { width: 1920, quality: 0.56 },
  { width: 1600, quality: 0.72 },
  { width: 1280, quality: 0.48 },
];
const initialUHDLevel = uhdProfiles.findIndex(({ width }) => width === 3200);
const qualityModes = {
  [format]: {
    profiles: legacyProfiles,
    oversizeProfiles: [],
    maxBytes: 42 * 1024,
    maxHeight: 900,
    slowFrame: 130,
  },
  [hdFormat]: {
    profiles: hdProfiles,
    oversizeProfiles: hdOversizeProfiles,
    maxBytes: 160 * 1024,
    maxHeight: 1440,
    slowFrame: 180,
  },
  [uhdFormat]: {
    profiles: uhdProfiles,
    oversizeProfiles: uhdOversizeProfiles,
    maxBytes: uhdFrameBytes,
    maxHeight: 2160,
    slowFrame: 180,
  },
};
type FrameFormat = keyof typeof qualityModes;
const invitation = z.object({
  id: z.string().regex(/^[a-f0-9]{32}$/),
  peer: z.string().regex(/^[a-f0-9]{64}$/),
  offer: z.literal(format),
  hd: z.boolean().optional(),
  uhd: z.boolean().optional(),
});
const regionSchema = z.object({
  base: z.number().int().positive(),
  x: z.number().int().nonnegative().max(3840),
  y: z.number().int().nonnegative().max(2160),
  w: z.number().int().positive().max(3840),
  h: z.number().int().positive().max(2160),
});
type Region = z.infer<typeof regionSchema>;
const view = z.object({
  regions: z.boolean().optional(),
  region: regionSchema.optional(),
  baseFrame: z
    .string()
    .max(4 * Math.ceil(uhdFrameBytes / 3))
    .optional(),
  state: z.string(),
  answer: z.string().optional(),
  frame: z
    .string()
    .max(4 * Math.ceil(uhdFrameBytes / 3))
    .optional(),
  sequence: z.number().int().positive().optional(),
  stream: z.boolean().optional(),
  binary: z.boolean().optional(),
  still: z.boolean().optional(),
  lossless: z.boolean().optional(),
  h264: z.boolean().optional(),
  wait: z.boolean().optional(),
  controlAllowed: z.boolean().optional(),
});
type Invitation = z.infer<typeof invitation>;
type Session =
  | { id: string; direction: 'send'; route: PeerRoute }
  | { id: string; direction: 'view'; peer: string };

function tell(route: PeerRoute, signal: object) {
  return window.lanvory
    .screenSignaling('send', {
      adapter: route.adapter,
      endpoint: route.endpoint,
      fingerprint: route.fingerprint,
      signal,
    })
    .catch(() => null);
}

function inviteError(route: PeerRoute, state?: string) {
  if (route.adapter !== 'p2p')
    return 'Could not invite this device. Check its LAN connection and Screen Sharing availability.';
  switch (state) {
    case 'p2p-route-expired':
      return 'The Wi-Fi P2P connection expired. In Devices, choose Bluetooth + Wi-Fi P2P and connect again.';
    case 'peer-not-trusted':
      return 'This device is no longer trusted. Check Paired devices on both Macs.';
    case 'peer-identity-mismatch':
      return 'The device identity could not be verified. Reconnect to the correct device from Devices.';
    case 'peer-invitation-unavailable':
      return 'The other Mac could not accept a new invitation. End any existing Screen Sharing session and try again.';
    case 'p2p-timeout':
      return 'The Wi-Fi P2P connection timed out. Keep both Macs awake and close together, then reconnect in Devices.';
    default:
      return 'Could not reach Screen Sharing over Wi-Fi P2P. Keep Lanvory open and Discoverable enabled on the other Mac, check that both Macs have a build with P2P Screen Sharing, then reconnect.';
  }
}

function end(session: Session) {
  return session.direction === 'send'
    ? tell(session.route, { action: 'stop', id: session.id })
    : window.lanvory
        .screenSignaling('stop', { id: session.id })
        .catch(() => null);
}

function encodeFrameBlob(
  blob: Blob,
  mime: 'image/jpeg' | 'image/png' | 'application/octet-stream',
) {
  return new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    const prefix = `data:${mime};base64,`;
    reader.onload = () => {
      const data = reader.result;
      if (typeof data === 'string' && data.startsWith(prefix))
        resolve(data.slice(prefix.length));
      else reject(new Error('Invalid screen frame output'));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

async function encodePNG(canvas: HTMLCanvasElement) {
  const png = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/png'),
  );
  if (png && png.size <= uhdFrameBytes)
    return encodeFrameBlob(png, 'image/png');
}

async function encodeLosslessFrame(
  video: HTMLVideoElement,
  detailCanvas: HTMLCanvasElement,
  motionCanvas: HTMLCanvasElement,
) {
  const { videoWidth, videoHeight } = video;
  if (!videoWidth || !videoHeight) return undefined;
  const context = detailCanvas.getContext('2d', { alpha: false });
  if (!context) return undefined;

  // Try the source resolution first. A stable document often fits in PNG
  // even when the motion profile has already reduced its JPEG resolution.
  for (const maxWidth of [3840, 2560]) {
    const ratio = Math.min(1, maxWidth / videoWidth, 2160 / videoHeight);
    const width = Math.max(1, Math.round(videoWidth * ratio));
    const height = Math.max(1, Math.round(videoHeight * ratio));
    if (width * height <= motionCanvas.width * motionCanvas.height) break;
    if (
      detailCanvas.width === width &&
      detailCanvas.height === height &&
      maxWidth === 2560
    )
      break;
    detailCanvas.width = width;
    detailCanvas.height = height;
    context.imageSmoothingQuality = 'high';
    context.drawImage(video, 0, 0, width, height);
    const frame = await encodePNG(detailCanvas);
    if (frame) return frame;
  }
  return encodePNG(motionCanvas);
}

async function encodeFrame(
  video: HTMLVideoElement,
  canvas: HTMLCanvasElement,
  level: number,
  frameFormat: FrameFormat,
) {
  if (!video.videoWidth || !video.videoHeight) return undefined;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) return undefined;
  const {
    profiles: frameProfiles,
    oversizeProfiles,
    maxBytes: maxFrameBytes,
    maxHeight,
  } = qualityModes[frameFormat];
  let drawnWidth = 0;
  let drawnHeight = 0;
  const profileCount = frameProfiles.length + oversizeProfiles.length;
  for (let index = level; index < profileCount; index++) {
    const { width, quality } =
      frameProfiles[index] ?? oversizeProfiles[index - frameProfiles.length];
    const ratio = Math.min(
      1,
      width / video.videoWidth,
      maxHeight / video.videoHeight,
    );
    const w = Math.max(1, Math.round(video.videoWidth * ratio));
    const h = Math.max(1, Math.round(video.videoHeight * ratio));
    if (drawnWidth !== w || drawnHeight !== h) {
      if (canvas.width !== w) canvas.width = w;
      if (canvas.height !== h) canvas.height = h;
      context.imageSmoothingQuality = 'high';
      context.drawImage(video, 0, 0, w, h);
      drawnWidth = w;
      drawnHeight = h;
    }
    const jpeg = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, 'image/jpeg', quality),
    );
    if (!jpeg || jpeg.size > maxFrameBytes) continue;
    const frame = await encodeFrameBlob(jpeg, 'image/jpeg');
    return {
      frame,
      bytes: jpeg.size,
      level: Math.min(index, frameProfiles.length - 1),
    };
  }
}

export function ScreenSession({
  video,
  sourceId,
  captureActive,
  stopCapture,
  routes,
  names,
  windowVisible,
  onSessionActive,
  error,
  setError,
}: {
  video: RefObject<HTMLVideoElement | null>;
  sourceId?: string;
  captureActive: boolean;
  stopCapture(): void;
  routes: Record<string, PeerRoute>;
  names: Record<string, string>;
  windowVisible: boolean;
  onSessionActive(active: boolean): void;
  error: string;
  setError(message: string): void;
}) {
  const { notify } = useNotifications();
  const [target, setTarget] = useState('');
  const [contentMode, setContentMode] = useState<StreamContentMode>('auto');
  const [controlAllowed, setControlAllowed] = useState(false);
  const [controlBusy, setControlBusy] = useState(false);
  const contentModeRef = useRef<StreamContentMode>('auto');
  contentModeRef.current = contentMode;
  const sourceIdRef = useRef(sourceId);
  sourceIdRef.current = sourceId;
  const [incoming, setIncoming] = useState<Invitation>();
  const [session, setSession] = useState<Session>();
  const [phase, setPhase] = useState('');
  const [image, setImage] = useState<{
    url: string;
    width: number;
    height: number;
    codec?: 'JPEG' | 'PNG';
    patch?: { url: string; region: Region };
  }>();
  const [videoDims, setVideoDims] = useState<{
    width: number;
    height: number;
  }>();
  const [controlNeedsPermission, setControlNeedsPermission] = useState(false);
  const videoCanvas = useRef<HTMLCanvasElement | null>(null);
  const hasSession = session !== undefined;
  useEffect(() => {
    onSessionActive(hasSession);
    return () => onSessionActive(false);
  }, [hasSession, onSessionActive]);
  useEffect(() => {
    if (captureActive) {
      applyTrackContentHint(video.current, contentMode);
    }
  }, [captureActive, contentMode, video]);
  const [busy, setBusy] = useState(false);
  const current = useRef<Session | undefined>(undefined);
  const frameURL = useRef('');
  const patchURL = useRef('');
  const epoch = useRef(0);
  const stopCaptureRef = useRef(stopCapture);
  stopCaptureRef.current = stopCapture;
  const choices = Object.values(routes);

  function clearFrame() {
    if (frameURL.current) URL.revokeObjectURL(frameURL.current);
    frameURL.current = '';
    if (patchURL.current) URL.revokeObjectURL(patchURL.current);
    patchURL.current = '';
  }

  function finish(message: string, toast = false) {
    const old = current.current;
    current.current = undefined;
    epoch.current++;
    if (old) {
      void end(old);
      if (old.direction === 'send') stopCaptureRef.current();
    }
    clearFrame();
    setImage(undefined);
    setVideoDims(undefined);
    setSession(undefined);
    setControlAllowed(false);
    setControlBusy(false);
    setControlNeedsPermission(false);
    setBusy(false);
    setPhase('');
    setError(toast ? '' : message);
    if (toast)
      notify({
        channel: 'toast',
        category: 'sharing',
        tone: 'info',
        title: message,
      });
  }

  useEffect(
    () => () => {
      epoch.current++;
      if (current.current) void end(current.current);
      current.current = undefined;
      clearFrame();
    },
    [],
  );

  useEffect(
    () =>
      window.lanvory.onScreenWindowClosing(() => {
        if (current.current)
          finish(
            'Screen sharing stopped because the Lanvory window was closed.',
            true,
          );
      }),
    [],
  );

  useEffect(
    () =>
      window.lanvory.onStopScreenSharing(() => {
        if (current.current) finish('Screen sharing stopped.', true);
      }),
    [],
  );

  useEffect(() => {
    if (!captureActive && current.current?.direction === 'send')
      finish('Screen capture ended.');
  }, [captureActive]);

  useEffect(() => {
    if (!windowVisible || session || busy) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const result = await window.lanvory
        .screenSignaling('pending')
        .catch(() => null);
      if (disposed) return;
      const parsed = z.array(invitation).safeParse(result);
      setIncoming(parsed.success ? parsed.data[0] : undefined);
      timer = setTimeout(poll, 1000);
    }
    void poll();
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [windowVisible, session, busy]);

  useEffect(() => {
    if (!incoming || !windowVisible) return;
    notify({
      category: 'sharing',
      tone: 'info',
      title: 'Screen sharing invitation',
      body: `${pairedDeviceName(incoming.peer, names)} wants to share their screen.`,
      targetPage: 'Screen Sharing',
      actionLabel: 'Review invitation',
      dedupeKey: `screen-sharing:${incoming.id}`,
      channel: 'notification',
    });
  }, [incoming, names, notify, windowVisible]);

  useEffect(() => {
    if (!session) return;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    let captureTimer: ReturnType<typeof setTimeout>;
    let prefetched:
      { started: number; frame: ReturnType<typeof captureFrame> } | undefined;
    let pendingFrame:
      { frame: string; baseFrame?: string; region?: Region } | undefined;
    let decoding = false;
    let decodedBase: HTMLImageElement | undefined;
    let decodedBaseSequence: number | undefined;
    let sequence = 0;
    let accepted = false;
    let nativeStreamActive = false;
    let nativeStatusAt = 0;
    let streaming = false;
    let binaryMedia = false;
    let regionsSupported = false;
    let lastFrameWasRegion = false;
    let regionBase:
      | {
          sample: RegionSample;
          sequence: number;
          bytes: number;
          sentAt: number;
        }
      | undefined;
    let canHoldStillFrame = false;
    let lastConfirmedFrame: string | undefined;
    let lastStillSignal = 0;
    let losslessSupported = false;
    let losslessAttempted = false;
    let lastLosslessFrame: string | undefined;
    let nextLosslessRefresh = 0;
    let lastChangeAt = 0;
    let waitForFrame = false;
    let missedFrames = 0;
    let frameFormat: FrameFormat = format;
    let slowFrames = 0;
    let level = 0;
    let fastFrames = 0;
    let liveInterval = liveFrameInterval;
    let lastFrame = Date.now();
    let h264Supported = false;
    let h264Failed = false;
    let h264Encoder: VideoEncoder | undefined;
    let h264EncoderSize = '';
    let h264FrameIndex = 0;
    let h264PendingResolve: ((packed: Uint8Array | undefined) => void) | undefined;
    let h264Decoder: VideoDecoder | undefined;
    let h264DecoderConfigured = false;
    let h264DecoderSize = '';
    const canvas = document.createElement('canvas');
    const regionSample = document.createElement('canvas');
    regionSample.width = regionSample.height = 64;
    const sampleContext = regionSample.getContext('2d', {
      willReadFrequently: true,
    });
    const regionCrop = document.createElement('canvas');
    const detailCanvas = document.createElement('canvas');

    async function encodeH264Frame(source: HTMLVideoElement): Promise<string | undefined> {
      if (h264Failed || source.readyState < 2 || !source.videoWidth || !source.videoHeight) {
        return undefined;
      }
      const mode = contentModeRef.current;
      const maxWidth = mode === 'motion' ? 1920 : 2560;
      const ratio = Math.min(1, maxWidth / source.videoWidth);
      const w = Math.max(2, Math.round(source.videoWidth * ratio) & ~1);
      const h = Math.max(2, Math.round(source.videoHeight * ratio) & ~1);
      const sizeKey = `${w}x${h}x${mode}`;
      if (!h264Encoder || h264Encoder.state === 'closed' || h264EncoderSize !== sizeKey) {
        h264Encoder?.close();
        h264Encoder = undefined;
        const bitrate = mode === 'motion' ? 5_000_000 : 3_500_000;
        const framerate = mode === 'motion' ? 60 : 30;
        const config = await probeH264EncoderConfig(w, h, bitrate, framerate);
        if (!config || disposed || current.current !== session) {
          if (!config) h264Failed = true;
          return undefined;
        }
        h264Encoder = new VideoEncoder({
          output: (chunk, metadata) => {
            const buf = new Uint8Array(chunk.byteLength);
            chunk.copyTo(buf);
            const rawDesc = metadata?.decoderConfig?.description;
            const desc = rawDesc instanceof ArrayBuffer
              ? new Uint8Array(rawDesc)
              : ArrayBuffer.isView(rawDesc)
                ? new Uint8Array(rawDesc.buffer, rawDesc.byteOffset, rawDesc.byteLength)
                : undefined;
            const packed = packLVH1(chunk.type === 'key', w, h, desc, buf);
            const resolve = h264PendingResolve;
            h264PendingResolve = undefined;
            resolve?.(packed.byteLength <= uhdFrameBytes ? packed : undefined);
          },
          error: () => {
            h264Failed = true;
            const resolve = h264PendingResolve;
            h264PendingResolve = undefined;
            resolve?.(undefined);
          },
        });
        h264Encoder.configure(config);
        h264EncoderSize = sizeKey;
        h264FrameIndex = 0;
      }
      try {
        const chunkPromise = new Promise<Uint8Array | undefined>((resolve) => {
          const timeout = setTimeout(() => {
            if (h264PendingResolve === wrappedResolve) {
              h264PendingResolve = undefined;
              resolve(undefined);
            }
          }, 120);
          const wrappedResolve = (packed: Uint8Array | undefined) => {
            clearTimeout(timeout);
            resolve(packed);
          };
          h264PendingResolve = wrappedResolve;
        });
        const vf = new VideoFrame(source, { timestamp: Math.round(performance.now() * 1000) });
        try {
          h264Encoder.encode(vf, { keyFrame: h264FrameIndex % 60 === 0 });
        } finally {
          vf.close();
        }
        h264FrameIndex++;
        const packed = await chunkPromise;
        return packed ? encodeBytesBase64(packed) : undefined;
      } catch {
        h264Failed = true;
        return undefined;
      }
    }

    async function decodeH264Frame(frameB64: string, baseB64?: string) {
      const parsed = parseLVH1(decodeBase64Bytes(frameB64));
      if (!parsed) return false;
      const sizeKey = `${parsed.width}x${parsed.height}`;
      if (!h264Decoder || h264Decoder.state === 'closed' || h264DecoderSize !== sizeKey) {
        h264Decoder?.close();
        h264DecoderConfigured = false;
        h264DecoderSize = sizeKey;
        h264Decoder = new VideoDecoder({
          output: (decodedFrame) => {
            try {
              const targetCanvas = videoCanvas.current;
              if (!targetCanvas || disposed || current.current !== session) return;
              if (targetCanvas.width !== decodedFrame.displayWidth) {
                targetCanvas.width = decodedFrame.displayWidth;
              }
              if (targetCanvas.height !== decodedFrame.displayHeight) {
                targetCanvas.height = decodedFrame.displayHeight;
              }
              const ctx = targetCanvas.getContext('2d');
              ctx?.drawImage(decodedFrame, 0, 0);
              setVideoDims({
                width: decodedFrame.displayWidth,
                height: decodedFrame.displayHeight,
              });
              setImage(undefined);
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
        if (!parsed.keyframe && baseB64 && isLVH1Base64(baseB64)) {
          const baseParsed = parseLVH1(decodeBase64Bytes(baseB64));
          if (baseParsed && baseParsed.keyframe) {
            const cfg = await probeH264DecoderConfig('avc1.42002a', baseParsed.description);
            if (!cfg) return false;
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
          if (!parsed.keyframe) return true;
          const cfg = await probeH264DecoderConfig('avc1.42002a', parsed.description);
          if (!cfg) return false;
          h264Decoder.configure(cfg);
          h264DecoderConfigured = true;
        }
      }
      h264Decoder.decode(new EncodedVideoChunk({
        type: parsed.keyframe ? 'key' : 'delta',
        timestamp: Math.round(performance.now() * 1000),
        data: parsed.data,
      }));
      return true;
    }

    function captureFrame() {
      const source = video.current;
      return source && source.readyState >= 2
        ? encodeFrame(source, canvas, level, frameFormat).catch(() => undefined)
        : Promise.resolve(undefined);
    }

    async function displayLatestFrame() {
      if (decoding) return;
      decoding = true;
      try {
        while (pendingFrame && !disposed && current.current === session) {
          const { frame, baseFrame, region } = pendingFrame;
          pendingFrame = undefined;
          if (isLVH1Base64(frame)) {
            const ok = await decodeH264Frame(frame, baseFrame).catch(() => false);
            if (ok) continue;
          }
          const toURL = (data: string) =>
            URL.createObjectURL(
              new Blob(
                [
                  base64Bytes.fromBase64?.(data) ??
                    Uint8Array.from(atob(data), (byte) => byte.charCodeAt(0)),
                ],
                {
                  type: data.startsWith('iVBORw0KGgo')
                    ? 'image/png'
                    : 'image/jpeg',
                },
              ),
            );
          const reuseBase =
            region &&
            baseFrame &&
            decodedBase &&
            decodedBaseSequence === region.base &&
            frameURL.current === decodedBase.src;
          const url = reuseBase
            ? frameURL.current
            : toURL(region && baseFrame ? baseFrame : frame);
          const patch =
            region && baseFrame ? { url: toURL(frame), region } : undefined;
          const nextImage =
            reuseBase && decodedBase ? decodedBase : new Image();
          if (!reuseBase) nextImage.src = url;
          try {
            const patchImage = patch ? new Image() : undefined;
            if (patchImage && patch) patchImage.src = patch.url;
            await Promise.all([
              reuseBase ? undefined : nextImage.decode(),
              patchImage?.decode(),
            ]);
            if (disposed || current.current !== session) return;
            if (!reuseBase) clearFrame();
            else if (patchURL.current) URL.revokeObjectURL(patchURL.current);
            frameURL.current = url;
            patchURL.current = patch?.url ?? '';
            decodedBase = patch ? nextImage : undefined;
            decodedBaseSequence = patch?.region.base;
            setVideoDims(undefined);
            setImage({
              url,
              width: nextImage.naturalWidth,
              height: nextImage.naturalHeight,
              codec: frame.startsWith('iVBORw0KGgo') ? 'PNG' : 'JPEG',
              patch,
            });
          } finally {
            if (frameURL.current !== url) URL.revokeObjectURL(url);
            if (patch && patchURL.current !== patch.url)
              URL.revokeObjectURL(patch.url);
          }
        }
      } catch {
        if (!disposed && current.current === session)
          finish('Could not display the received screen.');
      } finally {
        decoding = false;
      }
    }

    async function tick() {
      if (!session || disposed || current.current !== session) return;
      const start = performance.now();
      let viewerWindowActive = false;
      if (session.direction === 'send') {
        if (!video.current) return;
        let signal: object = { id: session.id, action: 'status' };
        let sendingFrame = false;
        let sentLosslessFrame: string | undefined;
        let sentFrame: string | undefined;
        let sentBase: typeof regionBase;
        let sentRegion = false;
        if (accepted && nativeStreamActive) {
          if (start - nativeStatusAt < 1500) {
            timer = setTimeout(tick, 500);
            return;
          }
          nativeStatusAt = start;
          signal = { id: session.id, action: 'status' };
        } else if (accepted) {
          const useH264 =
            h264Supported && !h264Failed && contentModeRef.current !== 'text';
          let encoded: Awaited<ReturnType<typeof captureFrame>> | undefined;
          let sampleSignature = '';
          if (useH264 && video.current.readyState >= 2) {
            if (contentModeRef.current === 'auto' && sampleContext) {
              sampleContext.drawImage(video.current, 0, 0, 64, 64);
              const pixels = sampleContext.getImageData(0, 0, 64, 64).data;
              let hash = 2166136261;
              for (let i = 0; i < pixels.length; i += 4) {
                hash = Math.imul(hash ^ pixels[i], 16777619);
              }
              sampleSignature = `${video.current.videoWidth}x${video.current.videoHeight}:${hash >>> 0}`;
            }
          } else {
            const next = prefetched;
            prefetched = undefined;
            encoded = await next?.frame;
            if (disposed || current.current !== session) return;
            if (!encoded || (next && start - next.started > liveInterval * 2))
              encoded = await captureFrame();
            if (disposed || current.current !== session) return;
          }
          if (useH264 || encoded) {
            if (encoded) level = Math.max(level, encoded.level);
            const currentSig = useH264 ? sampleSignature : encoded!.frame;
            const unchanged =
              canHoldStillFrame &&
              currentSig !== '' &&
              currentSig === lastConfirmedFrame &&
              !(
                lastFrameWasRegion &&
                regionBase &&
                start - regionBase.sentAt >= 600
              );
            let losslessFrame: string | undefined;
            const stillDelay = contentModeRef.current === 'text' ? 350 : 750;
            if (
              unchanged &&
              losslessSupported &&
              (!losslessAttempted ||
                (lastLosslessFrame && start >= nextLosslessRefresh)) &&
              start - lastChangeAt >= stillDelay
            ) {
              losslessAttempted = true;
              nextLosslessRefresh = start + 5000;
              losslessFrame = await encodeLosslessFrame(
                video.current,
                detailCanvas,
                canvas,
              ).catch(() => undefined);
              if (disposed || current.current !== session) return;
              if (losslessFrame === lastLosslessFrame)
                losslessFrame = undefined;
            }
            if (unchanged && !losslessFrame) {
              slowFrames = 0;
              if (
                level > 0 &&
                performance.now() - start < liveInterval * 0.85
              ) {
                if (++fastFrames >= 36) {
                  level--;
                  fastFrames = 0;
                }
              } else {
                fastFrames = 0;
              }
              if (start - lastStillSignal < 500) {
                timer = setTimeout(
                  tick,
                  Math.max(0, liveInterval - (performance.now() - start)),
                );
                return;
              }
              signal = { id: session.id, action: 'status', still: true };
              lastStillSignal = start;
            } else {
              sentFrame = currentSig;
              sendingFrame = true;
              sentLosslessFrame = losslessFrame;
              const nextSequence = ++sequence;
              let payload = losslessFrame ?? encoded?.frame ?? '';
              let sentH264 = false;
              if (!losslessFrame && useH264) {
                const h264Payload = await encodeH264Frame(video.current);
                if (disposed || current.current !== session) return;
                if (h264Payload) {
                  payload = h264Payload;
                  sentH264 = true;
                } else if (!encoded) {
                  encoded = await captureFrame();
                  if (disposed || current.current !== session) return;
                  if (encoded) payload = encoded.frame;
                }
              }
              if (!payload) {
                timer = setTimeout(tick, liveInterval);
                return;
              }
              if (!sentH264 && encoded && regionsSupported && sampleContext && !losslessFrame) {
                try {
                  const sample = sampleScreen(canvas, sampleContext);
                  if (regionBase && start - regionBase.sentAt < 600) {
                    const delta = await encodeScreenRegion(
                      canvas,
                      regionCrop,
                      regionBase.sample,
                      sample,
                      regionBase.sequence,
                    );
                    if (disposed || current.current !== session) return;
                    if (
                      delta &&
                      delta.size < encoded.bytes * 0.7 &&
                      delta.size + regionBase.bytes <= uhdFrameBytes
                    ) {
                      payload = await encodeFrameBlob(
                        delta,
                        'application/octet-stream',
                      );
                      if (disposed || current.current !== session) return;
                      sentRegion = true;
                    }
                  }
                  if (!sentRegion)
                    sentBase = {
                      sample,
                      sequence: nextSequence,
                      bytes: encoded.bytes,
                      sentAt: start,
                    };
                } catch {
                  // A full frame also reestablishes the receiver's base.
                }
              }
              signal = {
                id: session.id,
                action: 'frame',
                frame: payload,
                sequence: nextSequence,
                ...(streaming ? { stream: true } : {}),
                ...(binaryMedia ? { binary: true } : {}),
              };
            }
          }
        }
        if (streaming && sendingFrame && (!h264Supported || h264Failed || contentModeRef.current === 'text')) {
          captureTimer = setTimeout(
            () => {
              if (disposed || current.current !== session) return;
              prefetched = {
                started: performance.now(),
                frame: captureFrame(),
              };
            },
            Math.max(0, liveInterval - (performance.now() - start)),
          );
        }
        const reply = view.safeParse(await tell(session.route, signal));
        clearTimeout(captureTimer);
        if (disposed) return;
        if (!reply.success && streaming && ++missedFrames < 3) {
          if (sentLosslessFrame) losslessAttempted = false;
          regionBase = undefined;
          timer = setTimeout(tick, liveInterval);
          return;
        }
        missedFrames = 0;
        if (
          !reply.success ||
          !['pending', 'accepted'].includes(reply.data.state)
        ) {
          finish(
            reply.success && reply.data.state === 'declined'
              ? 'Invitation declined.'
              : 'The screen-sharing session ended.',
            reply.success && reply.data.state === 'declined',
          );
          return;
        }
        if (!accepted && reply.data.state === 'accepted') {
          if (
            reply.data.answer !== format &&
            reply.data.answer !== hdFormat &&
            reply.data.answer !== uhdFormat
          ) {
            finish('This device does not support the screen-sharing format.');
            return;
          }
          frameFormat = reply.data.answer;
          streaming = reply.data.stream === true;
          binaryMedia = streaming && reply.data.binary === true;
          regionsSupported = binaryMedia && reply.data.regions === true;
          canHoldStillFrame = streaming && reply.data.still === true;
          losslessSupported =
            canHoldStillFrame &&
            reply.data.lossless === true &&
            frameFormat === uhdFormat;
          h264Supported =
            binaryMedia &&
            reply.data.h264 === true &&
            frameFormat === uhdFormat;
          if (h264Supported && contentModeRef.current === 'motion') {
            liveInterval = motionFrameInterval;
          }
          if (streaming && frameFormat === uhdFormat) level = initialUHDLevel;
          if (h264Supported && sourceIdRef.current) {
            const nativeReply = (await window.lanvory
              .screenSignaling('native-start', {
                adapter: session.route.adapter,
                endpoint: session.route.endpoint,
                fingerprint: session.route.fingerprint,
                id: session.id,
                sourceId: sourceIdRef.current,
                contentMode: contentModeRef.current,
              })
              .catch(() => null)) as { started?: boolean } | null;
            if (disposed || current.current !== session) {
              if (nativeReply?.started) {
                void window.lanvory
                  .screenSignaling('native-stop', { id: session.id })
                  .catch(() => {});
              }
              return;
            }
            if (nativeReply?.started) {
              nativeStreamActive = true;
              nativeStatusAt = performance.now();
            }
          }
          accepted = true;
          setPhase('');
          notify({
            channel: 'toast',
            category: 'sharing',
            tone: 'success',
            title: 'Sharing your screen',
          });
          if (nativeStreamActive) {
            timer = setTimeout(tick, 500);
            return;
          }
        }
        if (sendingFrame && !sentRegion) regionBase = sentBase;
        if (sendingFrame) lastFrameWasRegion = sentRegion;
        if (sendingFrame && canHoldStillFrame) {
          if (sentFrame !== lastConfirmedFrame) {
            lastChangeAt = start;
            losslessAttempted = false;
            lastLosslessFrame = undefined;
          }

          lastConfirmedFrame = sentFrame;
          if (sentLosslessFrame) lastLosslessFrame = sentLosslessFrame;
          lastStillSignal = 0;
        }
        if (sendingFrame && !sentLosslessFrame) {
          const elapsed = performance.now() - start;
          const mode = qualityModes[frameFormat];
          const budget = streaming ? liveInterval : frameInterval;
          if (elapsed > (streaming ? budget * 1.25 : mode.slowFrame)) {
            fastFrames = 0;
            if (++slowFrames >= 3) {
              const nextInterval =
                liveInterval <= motionFrameInterval
                  ? liveFrameInterval
                  : liveInterval === liveFrameInterval
                    ? detailFrameInterval
                    : liveInterval === detailFrameInterval
                      ? highDetailFrameInterval
                      : minimumLiveFrameInterval;
              if (streaming && nextInterval > liveInterval) {
                liveInterval = nextInterval;
              } else {
                level = Math.min(level + 1, mode.profiles.length - 1);
              }
              slowFrames = 0;
            }
          } else {
            slowFrames = 0;
            const maxTargetInterval =
              h264Supported && contentModeRef.current === 'motion'
                ? motionFrameInterval
                : liveFrameInterval;
            const fasterInterval =
              liveInterval === minimumLiveFrameInterval
                ? highDetailFrameInterval
                : liveInterval === highDetailFrameInterval
                  ? detailFrameInterval
                  : liveInterval === detailFrameInterval
                    ? liveFrameInterval
                    : maxTargetInterval;
            const canRestoreMotion =
              fasterInterval < liveInterval && elapsed < fasterInterval * 0.8;
            if (canRestoreMotion || (level > 0 && elapsed < budget * 0.85)) {
              if (++fastFrames >= (streaming ? 36 : 24)) {
                if (level > 0 && elapsed < budget * 0.85) level--;
                else if (canRestoreMotion) liveInterval = fasterInterval;
                fastFrames = 0;
              }
            } else {
              fastFrames = 0;
            }
          }
        }
      } else {
        const raw = await window.lanvory
          .screenSignaling('view', {
            id: session.id,
            after: sequence,
            ...(waitForFrame ? { wait: true } : {}),
          })
          .catch(() => null);
        if (disposed) return;
        const reply = view.safeParse(raw);
        if (
          !reply.success ||
          reply.data.state !== 'accepted' ||
          (!reply.data.frame &&
            !reply.data.still &&
            Date.now() - lastFrame > 8000)
        ) {
          finish(
            'The screen-sharing session ended or the connection was lost.',
          );
          return;
        }
        const { frame, sequence: next } = reply.data;
        setControlAllowed(reply.data.controlAllowed === true);
        waitForFrame = reply.data.wait === true;
        if (reply.data.still) {
          lastFrame = Date.now();
          if (!frame) viewerWindowActive = true;
        }
        if (!frame && Date.now() - lastFrame > 3000 && frameURL.current) {
          clearFrame();
          setImage(undefined);
        }
        if (next && next > sequence) {
          sequence = next;
          lastFrame = Date.now();
          if (frame) {
            pendingFrame = {
              frame,
              baseFrame: reply.data.baseFrame,
              region: reply.data.region,
            };
            void displayLatestFrame();
          }
        }
        if (waitForFrame) {
          void tick();
          return;
        }
      }
      const interval =
        session.direction === 'view'
          ? viewerWindowActive
            ? 400
            : frameInterval
          : accepted
            ? streaming
              ? liveInterval
              : frameInterval
            : 500;
      timer = setTimeout(
        tick,
        Math.max(0, interval - (performance.now() - start)),
      );
    }

    void tick();
    return () => {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(captureTimer);
      pendingFrame = undefined;
      if (nativeStreamActive && session.direction === 'send') {
        void window.lanvory
          .screenSignaling('native-stop', { id: session.id })
          .catch(() => {});
      }
      h264Encoder?.close();
      h264Decoder?.close();
    };
  }, [session, video]);

  async function invite() {
    const route = routes[target];
    if (!captureActive || !route || current.current) return;
    const id = crypto.randomUUID().replaceAll('-', '');
    const next: Session = { id, direction: 'send', route };
    current.current = next;
    const generation = ++epoch.current;
    setError('');
    setBusy(true);
    const reply = view.safeParse(
      await tell(route, {
        action: 'offer',
        hd: true,
        uhd: true,
        id,
        offer: format,
        createdAt: new Date().toISOString(),
      }),
    );
    if (epoch.current !== generation) {
      void end(next);
      return;
    }
    if (!reply.success || reply.data.state !== 'pending') {
      finish(inviteError(route, reply.data?.state));
      return;
    }
    setBusy(false);
    setSession(next);
    setPhase(
      `Waiting for ${pairedDeviceName(route.fingerprint, names)} to accept…`,
    );
  }

  async function decide(accept: boolean) {
    if (!incoming || current.current) return;
    const { id, peer } = incoming;
    const next: Session = { id, direction: 'view', peer };
    const generation = ++epoch.current;
    if (accept) current.current = next;
    setError('');
    setBusy(true);
    const result = await window.lanvory
      .screenSignaling('decide', {
        id,
        accept,
        answer: accept
          ? incoming.uhd
            ? uhdFormat
            : incoming.hd
              ? hdFormat
              : format
          : '',
      })
      .catch(() => null);
    if (epoch.current !== generation) {
      if (accept && result === true) void end(next);
      return;
    }
    setBusy(false);
    setIncoming(undefined);
    if (result !== true) {
      current.current = undefined;
      setError('That invitation is no longer available.');
      return;
    }
    if (accept) {
      setSession(next);
      setPhase(`Viewing ${pairedDeviceName(peer, names)}`);
    } else {
      setPhase('');
      notify({
        channel: 'toast',
        category: 'sharing',
        tone: 'info',
        title: 'Invitation declined.',
      });
    }
  }

  async function toggleRemoteControl() {
    if (!session || session.direction !== 'send' || controlBusy) return;
    const next = !controlAllowed;
    setControlBusy(true);
    try {
      if (next) {
        const perm = (await window.lanvory
          .screenSignaling('control-check', { prompt: true })
          .catch(() => null)) as { accessibility?: boolean } | null;
        if (!perm?.accessibility) {
          setControlNeedsPermission(true);
          setError(
            'Grant Accessibility permission to Lanvory in System Settings → Privacy & Security → Accessibility to allow remote control.',
          );
          return;
        }
      }
      setControlNeedsPermission(false);
      const res = (await window.lanvory
        .screenSignaling('control-allow', {
          id: session.id,
          adapter: session.route.adapter,
          endpoint: session.route.endpoint,
          fingerprint: session.route.fingerprint,
          sourceId: sourceIdRef.current ?? '',
          allow: next,
        })
        .catch(() => null)) as { allowed?: boolean } | null;
      setControlAllowed(Boolean(res?.allowed));
      setError('');
    } finally {
      setControlBusy(false);
    }
  }

  return (
    <div className="trust-form screen-session">
      {incoming && !session && (
        <div className="screen-invitation">
          <strong>
            {pairedDeviceName(incoming.peer, names)} wants to share their screen
          </strong>
          <div className="pairing-actions">
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void decide(true)}
            >
              Accept
            </button>
            <button
              type="button"
              className="refresh"
              disabled={busy}
              onClick={() => void decide(false)}
            >
              Decline
            </button>
          </div>
        </div>
      )}
      {captureActive && !session && !incoming && (
        <>
          <SelectField
            label="Share with"
            name="screenPeer"
            value={target}
            placeholder="Select a paired device"
            disabled={busy}
            onValueChange={setTarget}
            options={choices.map(({ fingerprint }) => ({
              value: fingerprint,
              label: pairedDeviceName(fingerprint, names),
            }))}
          />
          <SelectField
            label="Stream mode"
            name="screenContentMode"
            value={contentMode}
            disabled={busy}
            onValueChange={(value) => {
              if (value === 'auto' || value === 'text' || value === 'motion') {
                setContentMode(value);
              }
            }}
            options={[
              { value: 'auto', label: 'Auto (H.264 + sharp text)' },
              { value: 'text', label: 'Code & Text (Sharpness priority)' },
              { value: 'motion', label: 'Motion & Video (60 FPS H.264)' },
            ]}
          />
          {!choices.length && (
            <p>
              Connect to a paired device over LAN or Bluetooth + Wi-Fi P2P
              before sending an invitation.
            </p>
          )}
          <button
            type="button"
            className="primary"
            disabled={busy || !routes[target]}
            onClick={() => void invite()}
          >
            Invite to view
          </button>
        </>
      )}
      {(error || phase) && (
        <div className="screen-control-permission">
          <InlineNotice
            message={error || phase}
            tone={error ? 'error' : 'info'}
          />
          {controlNeedsPermission && (
            <button
              type="button"
              className="screen-stop-action screen-control-action"
              onClick={() =>
                void window.lanvory
                  .screenSignaling('control-check', {
                    prompt: true,
                    openSettings: true,
                  })
                  .catch(() => {})
              }
            >
              <Settings size={16} aria-hidden="true" />
              Open Accessibility Settings
            </button>
          )}
        </div>
      )}
      {session && (
        <div className="screen-session-actions">
          {session.direction === 'send' && (
            <button
              type="button"
              className="screen-stop-action screen-control-action"
              disabled={controlBusy}
              aria-pressed={controlAllowed}
              onClick={() => void toggleRemoteControl()}
            >
              <MousePointerClick size={17} aria-hidden="true" />
              {controlAllowed ? 'Remote control: On' : 'Allow remote control'}
            </button>
          )}
          <button
            type="button"
            className="screen-stop-action screen-end-session"
            onClick={() => finish('Screen sharing stopped.', true)}
          >
            <Unplug size={17} aria-hidden="true" />
            End session
          </button>
        </div>
      )}
      {(image || videoDims) && (
        <div className="screen-viewer">
          <div className="screen-viewer-toolbar">
            <div className="screen-viewer-meta">
              <span>
                {(videoDims ?? image)?.width} × {(videoDims ?? image)?.height}
              </span>
              <span
                className="screen-codec-pill"
                data-codec={videoDims ? 'h264' : 'jpeg'}
              >
                {videoDims ? 'H.264 · WebCodecs' : (image?.codec ?? 'JPEG')}
              </span>
              {session?.direction === 'view' && controlAllowed && (
                <span className="screen-codec-pill" data-codec="control">
                  Remote control ready
                </span>
              )}
            </div>
            {session?.direction === 'view' && (
              <button
                type="button"
                className="screen-viewer-open"
                onClick={() => {
                  const route = routes[session.peer];
                  void window.lanvory
                    .openScreenViewer(
                      session.id,
                      route
                        ? {
                            adapter: route.adapter,
                            endpoint: route.endpoint,
                            fingerprint: route.fingerprint,
                          }
                        : undefined,
                    )
                    .then((opened) => {
                      if (!opened)
                        notify({
                          channel: 'toast',
                          category: 'sharing',
                          tone: 'error',
                          title: 'Could not open the screen viewer.',
                        });
                    })
                    .catch(() =>
                      notify({
                        channel: 'toast',
                        category: 'sharing',
                        tone: 'error',
                        title: 'Could not open the screen viewer.',
                      }),
                    );
                }}
              >
                {controlAllowed ? 'Open viewer to control' : 'Open viewer'}
              </button>
            )}
          </div>
          {session?.direction === 'view' && controlAllowed && (
            <div className="screen-control-hint" role="status">
              <MousePointerClick size={14} aria-hidden="true" />
              <span>
                Remote control is enabled by the host. Click{' '}
                <strong>Open viewer to control</strong>, then press{' '}
                <strong>Control</strong> in the viewer window.
              </span>
            </div>
          )}
          <div
            className="screen-viewer-image"
            role="region"
            aria-label="Shared screen viewport"
          >
            <canvas
              ref={videoCanvas}
              hidden={!videoDims}
              aria-label="Shared video stream from paired device"
              style={{ width: '100%', height: 'auto', display: videoDims ? 'block' : 'none' }}
            />
            {!videoDims && image && (image.patch ? (
              <svg
                viewBox={`0 0 ${image.width} ${image.height}`}
                role="img"
                aria-label="Shared screen from paired device"
              >
                <image
                  href={image.url}
                  width={image.width}
                  height={image.height}
                />
                <image
                  href={image.patch.url}
                  x={image.patch.region.x}
                  y={image.patch.region.y}
                  width={image.patch.region.w}
                  height={image.patch.region.h}
                />
              </svg>
            ) : (
              <img
                src={image.url}
                width={image.width}
                height={image.height}
                alt="Shared screen from paired device"
              />
            ))}
          </div>
        </div>
      )}
      {!image && !videoDims && session?.direction === 'view' && (
        <canvas ref={videoCanvas} hidden style={{ display: 'none' }} />
      )}
    </div>
  );
}
