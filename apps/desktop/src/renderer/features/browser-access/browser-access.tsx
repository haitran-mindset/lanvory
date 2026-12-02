import { useEffect, useRef, useState } from 'react';
import {
  ArrowRight,
  Check,
  Clock3,
  Copy,
  Download,
  Eye,
  FileUp,
  Globe,
  MonitorUp,
  ScanLine,
  ShieldOff,
  Square,
  Wifi,
  WifiOff,
  X,
} from 'lucide-react';
import { toCanvas } from 'qrcode';
import type { BrowserSession, ScreenSource } from '../../../shared/desktop-api';
import { useNotifications } from '../../components/notifications';
import { SelectField } from '../../components/ui/select';
import { InlineNotice } from '../../components/inline-notice';
import { ScreenSourcePicker } from '../screen-sharing/screen-source-picker';
import './browser-access.css';

const streamPresets = {
  auto: {
    width: 2560,
    height: 1600,
    interval: 33,
    bitrate: 6_000_000,
    jpegWidth: 1920,
    jpegHeight: 1200,
    jpegQuality: 0.86,
    jpegInterval: 38,
  },
  text: {
    width: 3840,
    height: 2560,
    interval: 50,
    bitrate: 8_000_000,
    jpegWidth: 2560,
    jpegHeight: 1600,
    jpegQuality: 0.92,
    jpegInterval: 60,
  },
  motion: {
    width: 1920,
    height: 1200,
    interval: 18,
    bitrate: 8_000_000,
    jpegWidth: 1600,
    jpegHeight: 1000,
    jpegQuality: 0.78,
    jpegInterval: 22,
  },
};
type StreamMode = keyof typeof streamPresets;
const browserFrameLimit = 3 * 1024 * 1024;

function packLVH1(
  keyframe: boolean,
  width: number,
  height: number,
  description: Uint8Array | undefined,
  data: Uint8Array,
): Uint8Array {
  const descLen = description?.byteLength ?? 0;
  const out = new Uint8Array(11 + descLen + data.byteLength);
  const view = new DataView(out.buffer);
  out[0] = 0x4c;
  out[1] = 0x56;
  out[2] = 0x48;
  out[3] = 0x31;
  out[4] = keyframe ? 0x01 : 0x00;
  view.setUint16(5, width, false);
  view.setUint16(7, height, false);
  view.setUint16(9, descLen, false);
  if (description && descLen > 0) out.set(description, 11);
  out.set(data, 11 + descLen);
  return out;
}

async function probeH264EncoderConfig(
  width: number,
  height: number,
  bitrate: number,
  framerate: number,
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder !== 'function') return null;
  for (const codec of ['avc1.42002a', 'avc1.42001f']) {
    for (const hardwareAcceleration of ['prefer-hardware', 'no-preference'] as const) {
      const config: VideoEncoderConfig = {
        codec,
        width,
        height,
        bitrate,
        framerate,
        latencyMode: 'realtime',
        hardwareAcceleration,
        avc: { format: 'avc' },
      };
      const support = await VideoEncoder.isConfigSupported(config).catch(() => null);
      if (support?.supported) return config;
    }
  }
  return null;
}

export function BrowserAccess({
  lanActive,
  screenAvailable,
  screenBusy,
  onCaptureChange,
  onOpenNetwork,
  onOpenServices,
  visible,
}: {
  lanActive: boolean;
  screenAvailable: boolean;
  screenBusy: boolean;
  onCaptureChange(active: boolean): void;
  onOpenNetwork(): void;
  onOpenServices(): void;
  visible: boolean;
}) {
  const { notify } = useNotifications();
  const [kind, setKind] = useState<BrowserSession['kind']>('file');
  const [session, setSession] = useState<BrowserSession | null>(null);
  const [sources, setSources] = useState<ScreenSource[]>([]);
  const [source, setSource] = useState('');
  const [services, setServices] = useState<{ id: string; target: string }[]>();
  const [serviceId, setServiceId] = useState('');
  const [durationMinutes, setDurationMinutes] = useState(10);
  const [streamMode, setStreamMode] = useState<StreamMode>('auto');
  const qr = useRef<HTMLCanvasElement>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [message, setMessage] = useState('');
  const [now, setNow] = useState(Date.now);
  const capture = useRef<MediaStream | null>(null);
  const video = useRef<HTMLVideoElement>(null);
  const sessionId = session?.id;
  const url = session?.url;
  const hasViewer = session?.viewers.some(
    (viewer) => viewer.state === 'approved',
  );
  const needsWebRtcRef = useRef(false);
  needsWebRtcRef.current = Boolean(session?.needsWebRtc);
  const needsH264Ref = useRef(false);
  needsH264Ref.current = Boolean(session?.needsH264);
  const needsJpegRef = useRef(false);
  needsJpegRef.current = Boolean(session?.needsJpeg);
  const rtcSendersRef = useRef<Set<RTCRtpSender>>(new Set());
  const streamModeRef = useRef<StreamMode>(streamMode);
  streamModeRef.current = streamMode;

  function applyRtcPreset(sender: RTCRtpSender, mode: StreamMode) {
    const params = sender.getParameters();
    params.degradationPreference =
      mode === 'motion'
        ? 'maintain-framerate'
        : mode === 'text'
          ? 'maintain-resolution'
          : 'balanced';
    if (params.encodings?.length) {
      params.encodings[0].maxBitrate = streamPresets[mode].bitrate;
    }
    void sender.setParameters(params).catch(() => {});
  }

  function releaseCapture() {
    if (!capture.current) return;
    capture.current.getTracks().forEach((track) => track.stop());
    capture.current = null;
    if (video.current) video.current.srcObject = null;
    void window.lanvory.releaseScreenPreview().catch(() => {});
    onCaptureChange(false);
  }

  async function stop() {
    releaseCapture();
    await window.lanvory.browserStop().catch(() => {});
    setSession(null);
  }

  useEffect(
    () =>
      window.lanvory.onStopScreenSharing(() => {
        if (capture.current) void stop();
      }),
    [],
  );

  useEffect(() => {
    if (!sessionId) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      const status = await window.lanvory.browserStatus().catch(() => null);
      if (!current) return;
      setNow(Date.now());
      setSession(status);
      for (const viewer of status?.viewers ?? []) {
        if (viewer.state !== 'pending') continue;
        notify({
          channel: 'notification',
          category: 'sharing',
          tone: 'info',
          title: 'Browser viewer requested access',
          body: `${viewer.name} is waiting for approval.`,
          targetPage: 'Browser Access',
          actionLabel: 'Review request',
          dedupeKey: `browser-viewer-${status?.id}-${viewer.id}`,
        });
      }
      if (status) timer = setTimeout(poll, 750);
      else releaseCapture();
    }
    timer = setTimeout(poll, 750);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [sessionId]);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  useEffect(() => {
    if (url && qr.current)
      void toCanvas(qr.current, url, { margin: 4, width: 256 }).catch(() => {});
  }, [url]);

  useEffect(() => {
    const track = capture.current?.getVideoTracks()[0];
    if (track && 'contentHint' in track) {
      track.contentHint =
        streamMode === 'text' ? 'text' : streamMode === 'motion' ? 'motion' : 'detail';
    }
    for (const sender of rtcSendersRef.current) {
      applyRtcPreset(sender, streamMode);
    }
    if (sessionId) {
      void window.lanvory
        .browserSignal(sessionId, '*', { type: 'mode', mode: streamMode })
        .catch(() => {});
    }
  }, [streamMode, sessionId]);

  useEffect(() => {
    if (!sessionId) return;
    const peers = new Map<
      string,
      { pc: RTCPeerConnection; sender: RTCRtpSender; pendingIce: RTCIceCandidateInit[] }
    >();

    const closePeer = (clientId: string) => {
      const entry = peers.get(clientId);
      if (!entry) return;
      peers.delete(clientId);
      rtcSendersRef.current.delete(entry.sender);
      entry.pc.close();
    };

    const unsub = window.lanvory.onBrowserSignal((msg) => {
      if (msg.sessionId !== sessionId) return;
      if (msg.type === 'rtc-leave') {
        closePeer(msg.clientId);
        return;
      }
      if (msg.type === 'rtc-join') {
        closePeer(msg.clientId);
        const stream = capture.current;
        const track = stream?.getVideoTracks()[0];
        if (!stream || !track) return;
        const mode = streamModeRef.current;
        if ('contentHint' in track) {
          track.contentHint =
            mode === 'text' ? 'text' : mode === 'motion' ? 'motion' : 'detail';
        }
        const pc = new RTCPeerConnection({ iceServers: [] });
        const sender = pc.addTrack(track, stream);
        rtcSendersRef.current.add(sender);
        applyRtcPreset(sender, mode);
        const entry = { pc, sender, pendingIce: [] as RTCIceCandidateInit[] };
        peers.set(msg.clientId, entry);
        pc.onicecandidate = (event) => {
          if (event.candidate) {
            void window.lanvory
              .browserSignal(sessionId, msg.clientId, {
                type: 'ice',
                candidate: event.candidate.toJSON(),
              })
              .catch(() => {});
          }
        };
        pc.onconnectionstatechange = () => {
          if (
            pc.connectionState === 'failed' ||
            pc.connectionState === 'closed'
          ) {
            closePeer(msg.clientId);
          }
        };
        void pc
          .createOffer()
          .then((offer) => pc.setLocalDescription(offer))
          .then(() => {
            if (peers.get(msg.clientId)?.pc === pc && pc.localDescription) {
              return window.lanvory.browserSignal(sessionId, msg.clientId, {
                type: 'offer',
                sdp: {
                  type: pc.localDescription.type,
                  sdp: pc.localDescription.sdp,
                },
              });
            }
          })
          .catch(() => closePeer(msg.clientId));
        return;
      }
      if (msg.type === 'rtc-signal') {
        const entry = peers.get(msg.clientId);
        if (!entry) return;
        const { pc, pendingIce } = entry;
        if (msg.payload.type === 'answer' && msg.payload.sdp) {
          void pc
            .setRemoteDescription(msg.payload.sdp)
            .then(async () => {
              for (const cand of pendingIce) {
                await pc.addIceCandidate(cand).catch(() => {});
              }
              pendingIce.length = 0;
            })
            .catch(() => closePeer(msg.clientId));
        } else if (msg.payload.type === 'ice' && msg.payload.candidate) {
          if (pc.remoteDescription) {
            void pc.addIceCandidate(msg.payload.candidate).catch(() => {});
          } else {
            pendingIce.push(msg.payload.candidate);
          }
        }
      }
    });

    return () => {
      unsub();
      for (const clientId of [...peers.keys()]) closePeer(clientId);
    };
  }, [sessionId]);

  useEffect(() => {
    if (!sessionId || !hasViewer || !video.current) return;
    const id = sessionId;
    const input = video.current;
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d', { alpha: false });
    if (!context) {
      setMessage(
        'Screen sharing stopped because the frame renderer is unavailable.',
      );
      void stop();
      return;
    }
    const drawing = context;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    let failures = 0;
    const preset = streamPresets[streamMode];
    let h264Encoder: VideoEncoder | undefined;
    let h264Size = '';
    let h264Failed = false;
    let h264FrameCount = 0;
    let latestDescription: Uint8Array | undefined;

    async function ensureH264Encoder(width: number, height: number) {
      if (h264Failed) return false;
      const sizeKey = `${width}x${height}`;
      if (h264Encoder && h264Encoder.state === 'configured' && h264Size === sizeKey) {
        return true;
      }
      h264Encoder?.close();
      h264Encoder = undefined;
      h264Size = sizeKey;
      h264FrameCount = 0;
      latestDescription = undefined;
      const fps = Math.max(10, Math.round(1000 / preset.interval));
      const config = await probeH264EncoderConfig(width, height, preset.bitrate, fps);
      if (!current) return false;
      if (!config) {
        h264Failed = true;
        return false;
      }
      h264Encoder = new VideoEncoder({
        output: (chunk, metadata) => {
          if (!current) return;
          if (metadata?.decoderConfig?.description) {
            const rawDesc = metadata.decoderConfig.description;
            latestDescription = ArrayBuffer.isView(rawDesc)
              ? new Uint8Array(rawDesc.buffer, rawDesc.byteOffset, rawDesc.byteLength)
              : new Uint8Array(rawDesc);
          }
          const data = new Uint8Array(chunk.byteLength);
          chunk.copyTo(data);
          const isKey = chunk.type === 'key';
          const packet = packLVH1(
            isKey,
            width,
            height,
            isKey ? latestDescription : undefined,
            data,
          );
          if (packet.byteLength <= browserFrameLimit) {
            void window.lanvory.browserFrame(id, packet).catch(() => {});
          }
        },
        error: () => {
          h264Failed = true;
        },
      });
      h264Encoder.configure(config);
      return true;
    }

    async function tick() {
      const started = performance.now();
      const wantWebRtc = needsWebRtcRef.current;
      const wantH264 = needsH264Ref.current;
      const wantJpeg = needsJpegRef.current || (!wantH264 && !wantWebRtc);
      try {
        if (input.videoWidth && input.videoHeight) {
          let h264Ready = false;
          if (wantH264) {
            const scale = Math.min(
              1,
              preset.width / input.videoWidth,
              preset.height / input.videoHeight,
            );
            const targetW = Math.max(2, Math.round(input.videoWidth * scale) & ~1);
            const targetH = Math.max(2, Math.round(input.videoHeight * scale) & ~1);
            h264Ready = await ensureH264Encoder(targetW, targetH);
            if (!current) return;
            if (h264Ready && h264Encoder && h264Encoder.state === 'configured') {
              if (h264Encoder.encodeQueueSize < 4) {
                const vf = new VideoFrame(input, {
                  timestamp: Math.round(performance.now() * 1000),
                });
                try {
                  h264Encoder.encode(vf, { keyFrame: h264FrameCount % 60 === 0 });
                  h264FrameCount++;
                } finally {
                  vf.close();
                }
              }
              failures = 0;
            }
          }
          if (wantJpeg || (wantH264 && !h264Ready)) {
            const jpegScale = Math.min(
              1,
              preset.jpegWidth / input.videoWidth,
              preset.jpegHeight / input.videoHeight,
            );
            function draw(factor: number) {
              const width = Math.max(1, Math.round(input.videoWidth * factor));
              const height = Math.max(1, Math.round(input.videoHeight * factor));
              if (canvas.width !== width || canvas.height !== height) {
                canvas.width = width;
                canvas.height = height;
              }
              drawing.drawImage(input, 0, 0, width, height);
            }
            const encode = (type: string, quality?: number) =>
              new Promise<Blob | null>((resolve) =>
                canvas.toBlob(resolve, type, quality),
              );
            draw(jpegScale);
            let frame = await encode('image/jpeg', preset.jpegQuality);
            if (current && frame && frame.size > browserFrameLimit) {
              draw(jpegScale * 0.75);
              frame = await encode('image/jpeg', preset.jpegQuality);
            }
            if (!current) return;
            if (!frame || frame.size > browserFrameLimit)
              throw new Error('Could not encode frame');
            const bytes = new Uint8Array(await frame.arrayBuffer());
            if (!current) return;
            if (!(await window.lanvory.browserFrame(id, bytes)))
              throw new Error('Could not send frame');
            failures = 0;
          }
        }
      } catch {
        if (!current) return;
        failures++;
        if (failures >= 3) {
          setMessage(
            'Screen sharing stopped because Lanvory could not send the captured frames.',
          );
          void stop();
          return;
        }
      }
      if (current) {
        const nextInterval =
          wantWebRtc && !wantH264 && !wantJpeg
            ? 250
            : wantH264 && !wantJpeg
              ? preset.interval
              : preset.jpegInterval;
        timer = setTimeout(
          () => void tick(),
          Math.max(0, nextInterval - (performance.now() - started)),
        );
      }
    }
    void tick();
    return () => {
      current = false;
      clearTimeout(timer);
      h264Encoder?.close();
    };
  }, [hasViewer, sessionId, streamMode]);

  async function findSources() {
    setBusy(true);
    setMessage('');
    try {
      const result = await window.lanvory.screenPreviewSources();
      if (result.status === 'ready' && result.sources.length) {
        setSources(result.sources);
        setSource((selected) =>
          result.sources.some(({ id }) => id === selected) ? selected : '',
        );
      } else {
        setSources([]);
        setSource('');
        if (result.status === 'denied' || result.status === 'not-determined') {
          await window.lanvory.openScreenRecordingSettings().catch(() => false);
          setMessage(
            'Allow Screen Recording in System Settings, then find windows and displays again.',
          );
        } else {
          setMessage('No windows or displays are available to share.');
        }
      }
    } catch {
      setSources([]);
      setSource('');
      setMessage('Could not find windows and displays.');
    } finally {
      setBusy(false);
    }
  }

  async function start() {
    setBusy(true);
    setMessage('');
    setCopied(false);
    try {
      if (kind === 'screen') {
        if (!(await window.lanvory.selectScreenPreviewSource(source)))
          throw new Error('Refresh the list and choose a screen source.');
        const videoConstraints = {
          width: { ideal: 3840 },
          height: { ideal: 2560 },
          resizeMode: 'none',
          frameRate: { ideal: 60, max: 60 },
        };
        const stream = await navigator.mediaDevices.getDisplayMedia({
          video: videoConstraints,
          audio: false,
        });
        capture.current = stream;
        if (!video.current)
          throw new Error('Could not show the selected source.');
        video.current.srcObject = stream;
        onCaptureChange(true);
        stream
          .getVideoTracks()[0]
          ?.addEventListener('ended', () => void stop(), { once: true });
      }
      const result = await window.lanvory.browserStart(
        kind,
        kind === 'service' ? serviceId : undefined,
        durationMinutes,
      );
      if (
        !result ||
        'error' in result ||
        (kind === 'screen' && !capture.current)
      ) {
        if (result && 'error' in result) setMessage(result.error);
        if (result && !('error' in result)) await stop();
        releaseCapture();
        return;
      }
      setNow(Date.now());
      setSession(result);
    } catch (error) {
      if (kind === 'screen' && !capture.current)
        void window.lanvory.releaseScreenPreview().catch(() => {});
      releaseCapture();
      setMessage(
        error instanceof Error
          ? error.message
          : 'Could not create the session.',
      );
    } finally {
      setBusy(false);
    }
  }

  async function decide(id: number, approve: boolean) {
    if (!sessionId) return;
    const status = await window.lanvory
      .browserViewer(sessionId, id, approve)
      .catch(() => null);
    if (status) setSession(status);
  }

  const streamModeField = (
    <SelectField
      label="Stream mode"
      value={streamMode}
      disabled={busy}
      onValueChange={(value) => {
        if (value === 'auto' || value === 'text' || value === 'motion')
          setStreamMode(value);
      }}
      options={[
        { value: 'auto', label: 'Auto (balanced)' },
        { value: 'text', label: 'Code & Text (sharpness priority)' },
        { value: 'motion', label: 'Motion & Video (smoothness priority)' },
      ]}
    />
  );
  useEffect(() => {
    if (!visible || kind !== 'service' || sessionId) return;
    let current = true;
    void window.lanvory
      .serviceSnapshot()
      .then((snapshot) => {
        if (!current) return;
        const rows = (snapshot as { services?: unknown } | null)?.services;
        if (!Array.isArray(rows)) {
          setServices([]);
          setMessage(
            'Could not read registered services. Check the Services page.',
          );
          return;
        }
        const valid = rows.filter(
          (service): service is { id: string; target: string } =>
            typeof service?.id === 'string' &&
            typeof service?.target === 'string',
        );
        setServices(valid);
        setServiceId((value) =>
          valid.some(({ id }) => id === value) ? value : '',
        );
      })
      .catch(() => {
        if (current) {
          setServices([]);
          setMessage('Could not read registered services.');
        }
      });
    return () => {
      current = false;
    };
  }, [kind, sessionId, visible]);

  const remaining = session
    ? Math.max(0, Math.ceil((session.expiresAt - now) / 1000))
    : 0;
  return (
    <section
      className="network-panel operation-card browser-access"
      data-session={session?.kind}
    >
      <video ref={video} autoPlay muted playsInline hidden />
      {!session ? (
        <>
          <div className="browser-setup-heading">
            <h3>Share with a browser</h3>
            <p>
              Send a file, share your screen, or open a local web service to a
              guest.
            </p>
          </div>
          <div
            className="browser-setup-options"
            role="group"
            aria-label="What to share"
          >
            <button
              type="button"
              aria-pressed={kind === 'file'}
              disabled={busy}
              onClick={() => {
                setKind('file');
                setMessage('');
              }}
            >
              <span className="browser-setup-icon">
                <FileUp size={20} aria-hidden="true" />
              </span>
              <span>
                <strong>Send a file</strong>
                <small>Let someone download a file from their browser.</small>
              </span>
              <span className="browser-setup-selection" aria-hidden="true">
                {kind === 'file' && <Check size={13} />}
              </span>
            </button>
            <button
              type="button"
              aria-pressed={kind === 'screen'}
              disabled={busy || !screenAvailable || screenBusy}
              onClick={() => {
                setKind('screen');
                setMessage('');
              }}
            >
              <span className="browser-setup-icon">
                <MonitorUp size={20} aria-hidden="true" />
              </span>
              <span>
                <strong>Share screen</strong>
                <small>Approve who can view a window or display.</small>
              </span>
              <span className="browser-setup-selection" aria-hidden="true">
                {kind === 'screen' && <Check size={13} />}
              </span>
            </button>
            <button
              type="button"
              aria-pressed={kind === 'service'}
              disabled={busy}
              onClick={() => {
                if (kind !== 'service') {
                  setKind('service');
                  setServices(undefined);
                  setMessage('');
                }
              }}
            >
              <span className="browser-setup-icon">
                <Globe size={20} aria-hidden="true" />
              </span>
              <span>
                <strong>Share service</strong>
                <small>
                  Give an approved guest temporary access to a local web app.
                </small>
              </span>
              <span className="browser-setup-selection" aria-hidden="true">
                {kind === 'service' && <Check size={13} />}
              </span>
            </button>
          </div>
          {kind === 'screen' &&
            (sources.length ? (
              <ScreenSourcePicker
                sources={sources}
                selection={source}
                disabled={busy || screenBusy}
                refreshing={busy && !source}
                onSelect={setSource}
                onRefresh={() => void findSources()}
              />
            ) : (
              <button
                type="button"
                className="primary screen-source-find"
                disabled={busy || screenBusy}
                onClick={() => void findSources()}
              >
                <ScanLine size={17} aria-hidden="true" />
                {busy ? 'Finding sources…' : 'Find windows and displays'}
              </button>
            ))}
          {kind === 'screen' && !!source && (
            <div className="browser-stream-mode">{streamModeField}</div>
          )}
          {kind === 'service' && (
            <>
              <div className="browser-service-select">
                <SelectField
                  label="Local HTTP service"
                  placeholder="Choose a registered service"
                  value={serviceId}
                  disabled={busy || !services?.length}
                  onValueChange={setServiceId}
                  options={
                    services?.map(({ id, target }) => ({
                      value: id,
                      label: `${id} · ${target}`,
                    })) ?? []
                  }
                />
              </div>
              <aside
                className="browser-service-guide"
                aria-label="How to register a local service"
              >
                <Globe size={17} aria-hidden="true" />
                <div>
                  <strong>Register a local HTTP service</strong>
                  <p>
                    Open <strong>Services → Share from this device</strong>. For
                    an app running at <code>http://127.0.0.1:3000</code>, enter
                    a name like <code>my-app</code>, address{' '}
                    <code>127.0.0.1</code>, and port <code>3000</code>. Select{' '}
                    <strong>Share service</strong>.
                  </p>
                  <p>
                    Then return here, choose the service, and create a temporary
                    link for your guest.
                  </p>
                  <button
                    type="button"
                    className="refresh"
                    onClick={onOpenServices}
                  >
                    Open Services <ArrowRight size={15} aria-hidden="true" />
                  </button>
                </div>
              </aside>
            </>
          )}
          <SelectField
            label="Link expires in"
            name="browserDuration"
            value={String(durationMinutes)}
            disabled={busy}
            onValueChange={(value) => setDurationMinutes(Number(value) || 10)}
            options={[
              { value: '5', label: '5 minutes' },
              { value: '10', label: '10 minutes' },
              { value: '30', label: '30 minutes' },
              { value: '60', label: '1 hour' },
              { value: '120', label: '2 hours' },
            ]}
          />
          <div className="browser-setup-footer">
            <div className="browser-setup-network" data-online={lanActive}>
              {lanActive ? (
                <Wifi size={19} aria-hidden="true" />
              ) : (
                <WifiOff size={19} aria-hidden="true" />
              )}
              <div>
                <strong>
                  {lanActive ? 'Local Network is on' : 'Local Network is off'}
                </strong>
                <p>
                  {lanActive
                    ? 'Links use unencrypted HTTP. Share only on a network you trust.'
                    : 'Turn on LAN on an approved adapter to create a session.'}
                </p>
              </div>
            </div>
            {lanActive ? (
              <button
                type="button"
                className="primary"
                onClick={() => void start()}
                disabled={
                  busy ||
                  (kind === 'screen' && (!source || screenBusy)) ||
                  (kind === 'service' && !serviceId)
                }
              >
                {busy
                  ? 'Preparing…'
                  : kind === 'file'
                    ? 'Choose file & create link'
                    : kind === 'service'
                      ? 'Create service link'
                      : 'Start screen session'}
                <ArrowRight size={16} aria-hidden="true" />
              </button>
            ) : (
              <button type="button" className="refresh" onClick={onOpenNetwork}>
                Open Network <ArrowRight size={16} aria-hidden="true" />
              </button>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="browser-access-session">
            <div className="browser-access-session-details">
              <div className="browser-access-session-type">
                {session.kind === 'file' ? (
                  <FileUp size={16} aria-hidden="true" />
                ) : session.kind === 'service' ? (
                  <Globe size={16} aria-hidden="true" />
                ) : (
                  <MonitorUp size={16} aria-hidden="true" />
                )}
                {session.kind === 'file'
                  ? 'File download'
                  : session.kind === 'service'
                    ? 'Service access'
                    : 'Screen session'}
              </div>
              <h3>
                {session.kind === 'screen' ? 'Share your screen' : session.name}
              </h3>
              <p>
                Recipients can scan the QR code or open the link on the same
                local network.
              </p>
              <div className="browser-access-session-meta">
                <span
                  className="browser-access-timer"
                  data-urgent={remaining <= 120}
                >
                  <Clock3 size={15} aria-hidden="true" /> Expires in{' '}
                  <strong>
                    {remaining >= 3600
                      ? `${Math.floor(remaining / 3600)}:${String(Math.floor((remaining % 3600) / 60)).padStart(2, '0')}:${String(remaining % 60).padStart(2, '0')}`
                      : `${Math.floor(remaining / 60)}:${String(remaining % 60).padStart(2, '0')}`}
                  </strong>
                </span>
                <button
                  type="button"
                  className="browser-access-extend"
                  disabled={busy || remaining >= 2 * 3600 - 30}
                  onClick={() => {
                    void window.lanvory
                      .browserExtend(10)
                      .then((updated) => {
                        if (updated) setSession(updated);
                      })
                      .catch(() => {});
                  }}
                >
                  +10 min
                </button>
                {session.kind === 'file' && (
                  <span role="status">
                    <Download size={15} aria-hidden="true" />{' '}
                    <strong>{session.completed}</strong>{' '}
                    {session.completed === 1 ? 'download' : 'downloads'}
                  </span>
                )}
              </div>
              <div className="browser-access-modes">
                <button
                  type="button"
                  className="primary"
                  onClick={() => {
                    void window.lanvory
                      .browserCopy()
                      .then(setCopied)
                      .catch(() => setCopied(false));
                  }}
                >
                  {copied ? (
                    <Check size={16} aria-hidden="true" />
                  ) : (
                    <Copy size={16} aria-hidden="true" />
                  )}{' '}
                  {copied ? 'Copied' : 'Copy link'}
                </button>
                <button
                  type="button"
                  className="refresh browser-access-end"
                  onClick={() => void stop()}
                >
                  <Square size={15} aria-hidden="true" /> End session
                </button>
              </div>
            </div>
            <figure className="browser-access-code">
              <canvas
                ref={qr}
                className="browser-access-qr"
                role="img"
                aria-label="QR code for the current browser session"
              />
              <figcaption>
                <ScanLine size={15} aria-hidden="true" /> Scan to open
              </figcaption>
            </figure>
          </div>
          {session.kind !== 'file' && (
            <section className="browser-access-people" aria-label="Viewers">
              <div className="browser-viewers-heading">
                <h4>Viewers</h4>
                {session.kind === 'screen' && (
                  <div className="browser-stream-mode">{streamModeField}</div>
                )}
              </div>
              {session.viewers.length ? (
                <ul className="browser-access-viewers">
                  {session.viewers.map(({ id, name, state }) => (
                    <li key={id} data-state={state}>
                      <span className="browser-viewer-icon">
                        <Eye size={16} aria-hidden="true" />
                      </span>
                      <div className="browser-viewer-info">
                        <strong>{name}</strong>
                        <span className="browser-viewer-status">
                          {state === 'approved'
                            ? session.kind === 'service'
                              ? 'Access granted'
                              : 'Viewing'
                            : state === 'pending'
                              ? 'Awaiting approval'
                              : 'Access ended'}
                        </span>
                      </div>
                      {state !== 'denied' && (
                        <div className="browser-viewer-actions">
                          {state === 'pending' && (
                            <button
                              type="button"
                              className="primary"
                              aria-label={`Approve ${name}`}
                              onClick={() => void decide(id, true)}
                            >
                              <Check size={15} aria-hidden="true" /> Approve
                            </button>
                          )}
                          <button
                            type="button"
                            className="refresh browser-viewer-negative"
                            aria-label={
                              state === 'pending'
                                ? `Decline ${name}`
                                : `Revoke access for ${name}`
                            }
                            onClick={() => void decide(id, false)}
                          >
                            {state === 'pending' ? (
                              <X size={15} aria-hidden="true" />
                            ) : (
                              <ShieldOff size={15} aria-hidden="true" />
                            )}
                            {state === 'pending' ? 'Decline' : 'Revoke'}
                          </button>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              ) : (
                <p>Waiting for someone to request access.</p>
              )}
            </section>
          )}
        </>
      )}
      {message && <InlineNotice tone="error" message={message} />}
    </section>
  );
}
