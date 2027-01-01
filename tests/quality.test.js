import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { analyzePhoto, QUALITY } from "../src/quality.js";

function rgba(width, height, paint) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const [r, g, b] = paint(x, y);
      const i = (y * width + x) * 4;
      data[i] = r;
      data[i + 1] = g;
      data[i + 2] = b;
      data[i + 3] = 255;
    }
  }
  return { width, height, data };
}

function receiptLike(width, height, { ink = 28, paper = 236 } = {}) {
  return rgba(width, height, (x, y) => {
    const band = y % 18;
    const text = band >= 6 && band <= 9 && x > 12 && x < width - 12 && (x + y) % 7 !== 0;
    const v = text ? ink : paper;
    return [v, v, v];
  });
}

function boxBlur(image, radius = 3) {
  const { width, height, data } = image;
  const out = new Uint8ClampedArray(data.length);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0, g = 0, b = 0, n = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const xx = Math.min(width - 1, Math.max(0, x + dx));
          const yy = Math.min(height - 1, Math.max(0, y + dy));
          const i = (yy * width + xx) * 4;
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
          n++;
        }
      }
      const o = (y * width + x) * 4;
      out[o] = r / n;
      out[o + 1] = g / n;
      out[o + 2] = b / n;
      out[o + 3] = 255;
    }
  }
  return { width, height, data: out };
}

function scaleTone(image, fn) {
  const data = new Uint8ClampedArray(image.data.length);
  for (let i = 0; i < image.data.length; i += 4) {
    data[i] = fn(image.data[i]);
    data[i + 1] = fn(image.data[i + 1]);
    data[i + 2] = fn(image.data[i + 2]);
    data[i + 3] = 255;
  }
  return { width: image.width, height: image.height, data };
}

describe("analyzePhoto", () => {
  const sharp = receiptLike(240, 320);

  it("accepts a sharp, well-lit receipt sample", () => {
    const result = analyzePhoto({ image: sharp, sourceWidth: 1200, sourceHeight: 1600 });
    assert.equal(result.ok, true, JSON.stringify(result.metrics));
    assert.deepEqual(result.issues, []);
  });

  it("does not treat ordinary white receipt paper as overexposed", () => {
    const paper = receiptLike(240, 320, { ink: 20, paper: 252 });
    const result = analyzePhoto({ image: paper, sourceWidth: 1200, sourceHeight: 1600 });
    assert.equal(result.issues.includes("bright"), false, JSON.stringify(result.metrics));
  });

  it("flags a blurred copy of the same receipt", () => {
    const result = analyzePhoto({
      image: boxBlur(sharp, 6),
      sourceWidth: 1200,
      sourceHeight: 1600,
    });
    assert.ok(result.issues.includes("blur"), JSON.stringify(result.metrics));
    assert.match(result.message, /blurry/i);
    assert.equal(result.message.includes("washed out"), false);
    assert.ok(result.metrics.blur < QUALITY.blurVariance);
  });

  it("flags a dark photo", () => {
    const result = analyzePhoto({
      image: scaleTone(sharp, (v) => Math.round(v * 0.16)),
      sourceWidth: 1200,
      sourceHeight: 1600,
    });
    assert.ok(result.issues.includes("dark"), JSON.stringify(result.metrics));
    assert.match(result.message, /dark/i);
  });

  it("flags an overexposed photo", () => {
    const result = analyzePhoto({
      image: scaleTone(sharp, (v) => Math.min(255, Math.round(v * 0.12 + 224))),
      sourceWidth: 1200,
      sourceHeight: 1600,
    });
    assert.ok(result.issues.includes("bright"), JSON.stringify(result.metrics));
    assert.match(result.message, /washed out/i);
  });

  it("flags low contrast", () => {
    const flat = receiptLike(240, 320, { ink: 132, paper: 140 });
    const result = analyzePhoto({ image: flat, sourceWidth: 1200, sourceHeight: 1600 });
    assert.ok(result.issues.includes("contrast"), JSON.stringify(result.metrics));
  });

  it("flags a photo that is too small for receipt text", () => {
    const result = analyzePhoto({ image: sharp, sourceWidth: 320, sourceHeight: 420 });
    assert.ok(result.issues.includes("resolution"), JSON.stringify(result.metrics));
    assert.match(result.message, /small/i);
  });

  it("flags a very long bill that will be downscaled too much", () => {
    const result = analyzePhoto({ image: sharp, sourceWidth: 900, sourceHeight: 3600 });
    assert.ok(result.issues.includes("long"), JSON.stringify(result.metrics));
    assert.match(result.message, /long/i);
  });
});
