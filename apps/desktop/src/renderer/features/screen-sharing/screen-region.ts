const gridSize = 64;

export type RegionSample = {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
};

export function sampleScreen(
  canvas: HTMLCanvasElement,
  context: CanvasRenderingContext2D,
): RegionSample {
  context.drawImage(canvas, 0, 0, gridSize, gridSize);
  return {
    width: canvas.width,
    height: canvas.height,
    pixels: context.getImageData(0, 0, gridSize, gridSize).data,
  };
}

export async function encodeScreenRegion(
  canvas: HTMLCanvasElement,
  crop: HTMLCanvasElement,
  base: RegionSample,
  current: RegionSample,
  baseSequence: number,
) {
  if (base.width !== current.width || base.height !== current.height) return;
  let left = gridSize;
  let top = gridSize;
  let right = -1;
  let bottom = -1;

  for (let i = 0; i < current.pixels.length; i += 4) {
    if (
      base.pixels[i] === current.pixels[i] &&
      base.pixels[i + 1] === current.pixels[i + 1] &&
      base.pixels[i + 2] === current.pixels[i + 2]
    )
      continue;
    const x = (i / 4) % gridSize;
    const y = Math.floor(i / 4 / gridSize);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  if (right < 0) return;

  const x = Math.floor((Math.max(0, left - 1) * current.width) / gridSize);
  const y = Math.floor((Math.max(0, top - 1) * current.height) / gridSize);
  const w =
    Math.ceil((Math.min(gridSize, right + 2) * current.width) / gridSize) - x;
  const h =
    Math.ceil((Math.min(gridSize, bottom + 2) * current.height) / gridSize) - y;
  if (w * h > (current.width * current.height) / 4) return;

  crop.width = w;
  crop.height = h;
  const context = crop.getContext('2d', { alpha: false });
  if (!context) return;
  context.drawImage(canvas, x, y, w, h, 0, 0, w, h);
  const jpeg = await new Promise<Blob | null>((resolve) =>
    crop.toBlob(resolve, 'image/jpeg', 0.94),
  );
  if (!jpeg) return;
  const header = new Uint8Array(20);
  header.set([76, 86, 82, 49]);
  const data = new DataView(header.buffer);
  data.setBigUint64(4, BigInt(baseSequence));
  data.setUint16(12, x);
  data.setUint16(14, y);
  data.setUint16(16, w);
  data.setUint16(18, h);
  return new Blob([header, jpeg], { type: 'application/octet-stream' });
}
