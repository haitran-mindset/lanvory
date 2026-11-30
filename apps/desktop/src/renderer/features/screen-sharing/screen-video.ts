export type StreamContentMode = 'auto' | 'text' | 'motion';

export const LVH1_HEADER_SIZE = 11;
const H264_CODECS = ['avc1.42002a', 'avc1.42001f'] as const;

export function applyTrackContentHint(
  video: HTMLVideoElement | null,
  mode: StreamContentMode,
) {
  const stream = video?.srcObject;
  if (!(stream instanceof MediaStream)) return;
  const hint = mode === 'text' ? 'text' : mode === 'motion' ? 'motion' : '';
  for (const track of stream.getVideoTracks()) {
    if ('contentHint' in track) {
      track.contentHint = hint;
    }
  }
}

export async function probeH264EncoderConfig(
  width: number,
  height: number,
  bitrate: number,
  framerate: number,
): Promise<VideoEncoderConfig | null> {
  if (typeof VideoEncoder !== 'function') return null;
  const evenW = Math.max(2, width & ~1);
  const evenH = Math.max(2, height & ~1);
  for (const codec of H264_CODECS) {
    for (const hardwareAcceleration of [
      'prefer-hardware',
      'no-preference',
    ] as const) {
      const config: VideoEncoderConfig = {
        codec,
        width: evenW,
        height: evenH,
        bitrate,
        framerate,
        latencyMode: 'realtime',
        hardwareAcceleration,
      };
      const support = await VideoEncoder.isConfigSupported(config).catch(
        () => null,
      );
      if (support?.supported) return config;
    }
  }
  return null;
}

export async function probeH264DecoderConfig(
  codec: string,
  description?: Uint8Array,
): Promise<VideoDecoderConfig | null> {
  if (typeof VideoDecoder !== 'function') return null;
  const config: VideoDecoderConfig = {
    codec,
    optimizeForLatency: true,
    hardwareAcceleration: 'prefer-hardware',
    ...(description && description.length > 0 ? { description } : {}),
  };
  const support = await VideoDecoder.isConfigSupported(config).catch(
    () => null,
  );
  if (support?.supported) return config;
  const fallback: VideoDecoderConfig = {
    codec,
    optimizeForLatency: true,
    ...(description && description.length > 0 ? { description } : {}),
  };
  const fallbackSupport = await VideoDecoder.isConfigSupported(fallback).catch(
    () => null,
  );
  return fallbackSupport?.supported ? fallback : null;
}

export function packLVH1(
  keyframe: boolean,
  width: number,
  height: number,
  description: Uint8Array | undefined,
  data: Uint8Array,
): Uint8Array {
  const descLen = description?.byteLength ?? 0;
  const out = new Uint8Array(LVH1_HEADER_SIZE + descLen + data.byteLength);
  out[0] = 0x4c; // 'L'
  out[1] = 0x56; // 'V'
  out[2] = 0x48; // 'H'
  out[3] = 0x31; // '1'
  out[4] = keyframe ? 0x01 : 0x00;
  const view = new DataView(out.buffer);
  view.setUint16(5, width, false);
  view.setUint16(7, height, false);
  view.setUint16(9, descLen, false);
  if (description && descLen > 0) {
    out.set(description, LVH1_HEADER_SIZE);
  }
  out.set(data, LVH1_HEADER_SIZE + descLen);
  return out;
}

export function parseLVH1(bytes: Uint8Array) {
  if (
    bytes.byteLength <= LVH1_HEADER_SIZE ||
    bytes[0] !== 0x4c ||
    bytes[1] !== 0x56 ||
    bytes[2] !== 0x48 ||
    bytes[3] !== 0x31
  ) {
    return null;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const keyframe = (bytes[4] & 0x01) !== 0;
  const width = view.getUint16(5, false);
  const height = view.getUint16(7, false);
  const descLen = view.getUint16(9, false);
  if (
    width === 0 ||
    height === 0 ||
    LVH1_HEADER_SIZE + descLen >= bytes.byteLength
  ) {
    return null;
  }
  const description =
    descLen > 0
      ? bytes.subarray(LVH1_HEADER_SIZE, LVH1_HEADER_SIZE + descLen)
      : undefined;
  const data = bytes.subarray(LVH1_HEADER_SIZE + descLen);
  return { keyframe, width, height, description, data };
}

export function isLVH1Base64(data: string): boolean {
  return data.startsWith('TFZIM');
}

export function decodeBase64Bytes(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
