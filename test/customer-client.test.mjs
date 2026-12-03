import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildStoredZip,
  computeAlphaBounds,
  crc32,
  removeBorderBackground,
  validateLinePngBytes,
} from "../public/customer.mjs";

function makeFakePng(width, height, totalBytes = 64) {
  const bytes = new Uint8Array(totalBytes);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82], 0);
  const view = new DataView(bytes.buffer);
  view.setUint32(16, width);
  view.setUint32(20, height);
  return bytes;
}

test("removeBorderBackground clears solid border color and preserves inner subject", () => {
  const w = 6, h = 6;
  const rgba = new Uint8ClampedArray(w * h * 4);
  for (let i = 0; i < w * h; i++) {
    rgba[i * 4] = 255;
    rgba[i * 4 + 1] = 255;
    rgba[i * 4 + 2] = 255;
    rgba[i * 4 + 3] = 255;
  }
  for (let y = 2; y <= 3; y++) {
    for (let x = 2; x <= 3; x++) {
      const p = (y * w + x) * 4;
      rgba[p] = 20;
      rgba[p + 1] = 80;
      rgba[p + 2] = 200;
    }
  }
  const cleaned = removeBorderBackground(rgba, w, h, 20);
  assert.equal(cleaned[3], 0);
  assert.equal(cleaned[(2 * w + 2) * 4 + 3], 255);
  const bounds = computeAlphaBounds(cleaned, w, h);
  assert.deepEqual(bounds, { x: 2, y: 2, width: 2, height: 2 });
});

test("validateLinePngBytes enforces LINE sticker dimensions and <1MB limit", () => {
  assert.equal(validateLinePngBytes("01.png", makeFakePng(370, 320)), null);
  assert.equal(validateLinePngBytes("main.png", makeFakePng(240, 240)), null);
  assert.equal(validateLinePngBytes("tab.png", makeFakePng(96, 74)), null);
  assert.match(validateLinePngBytes("01.png", makeFakePng(371, 320)), /เลขคู่/);
  assert.match(validateLinePngBytes("main.png", makeFakePng(370, 320)), /240×240/);
  assert.match(validateLinePngBytes("01.png", makeFakePng(370, 320, 1_000_000)), /เกิน 1 MB/);
});

test("buildStoredZip writes valid 18-entry stored ZIP with matching CRC-32", () => {
  const entries = Array.from({ length: 16 }, (_, i) => ({
    name: String(i + 1).padStart(2, "0") + ".png",
    data: makeFakePng(370, 320),
  }));
  entries.push({ name: "main.png", data: makeFakePng(240, 240) });
  entries.push({ name: "tab.png", data: makeFakePng(96, 74) });

  const zip = buildStoredZip(entries);
  const view = new DataView(zip.buffer);
  assert.equal(view.getUint32(0, true), 0x04034b50);
  assert.equal(view.getUint32(zip.length - 22, true), 0x06054b50);
  assert.equal(view.getUint16(zip.length - 12, true), 18);
  assert.equal(view.getUint32(14, true), crc32(entries[0].data));
});
