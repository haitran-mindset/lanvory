const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  encodeScreenRegion,
} = require('../src/renderer/features/screen-sharing/screen-region.ts');

test('encodes a small changed rectangle and skips oversized changes', async () => {
  const width = 1280;
  const height = 768;
  const pixels = new Uint8ClampedArray(64 * 64 * 4);
  const base = { width, height, pixels };
  const current = { width, height, pixels: pixels.slice() };
  let draw;
  const crop = {
    getContext: () => ({
      drawImage: (...args) => {
        draw = args;
      },
    }),
    toBlob: (callback) =>
      callback(
        new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xd9])], {
          type: 'image/jpeg',
        }),
      ),
  };
  current.pixels[(5 * 64 + 10) * 4] = 200;
  const region = await encodeScreenRegion({}, crop, base, current, 19);
  const header = new DataView(await region.arrayBuffer());
  assert.equal(header.getUint32(0), 0x4c565231);
  assert.equal(header.getBigUint64(4), 19n);
  assert.deepEqual(
    [12, 14, 16, 18].map((offset) => header.getUint16(offset)),
    [180, 48, 60, 36],
  );
  assert.deepEqual(draw.slice(1), [180, 48, 60, 36, 0, 0, 60, 36]);
  current.pixels[(63 * 64 + 63) * 4] = 200;
  assert.equal(
    await encodeScreenRegion({}, crop, base, current, 19),
    undefined,
  );
});
