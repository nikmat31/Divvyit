// On-device photo checks before a bill is uploaded. Everything here is local
// and cheap: downscale, greyscale, then a few pixel stats. No network calls.

import { decodeImageFile, isPdf } from "./image.js";

// Tuned on receipt-like samples: sharp printed text, a box-blurred copy, a
// darkened copy, a washed-out copy, a tiny thumbnail, and a very long strip.
export const QUALITY = {
  analyzeLong: 360,
  blurVariance: 90,
  darkMean: 68,
  // Receipts are mostly white paper, so mean brightness alone is not enough.
  // Overexposure is a bright photo whose ink has also washed out.
  brightMean: 238,
  brightContrast: 19,
  lowContrast: 20,
  minShortSide: 640,
  minLongSide: 900,
  longAspect: 3.4,
};

const MESSAGES = {
  blur: "This looks blurry — a clearer photo will read better.",
  dark: "This photo looks too dark — more light will read better.",
  bright: "This photo looks washed out — a less bright shot will read better.",
  contrast: "This photo has low contrast — the amounts may be hard to read.",
  resolution: "This photo is quite small — a closer shot will read better.",
  long: "This bill is very long — a closer photo, or a second photo of the rest, will read better.",
};

function grayFromImageData(image) {
  const { width, height, data } = image;
  const gray = new Uint8Array(width * height);
  for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
    gray[i] = (data[p] * 0.299 + data[p + 1] * 0.587 + data[p + 2] * 0.114) | 0;
  }
  return gray;
}

function laplacianVariance(gray, width, height) {
  let sum = 0;
  let sumSq = 0;
  let n = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const v =
        gray[i - width] + gray[i + width] + gray[i - 1] + gray[i + 1] - 4 * gray[i];
      sum += v;
      sumSq += v * v;
      n++;
    }
  }
  if (!n) return 0;
  const mean = sum / n;
  return sumSq / n - mean * mean;
}

function luminanceStats(gray) {
  let sum = 0;
  let sumSq = 0;
  let bright = 0;
  for (let i = 0; i < gray.length; i++) {
    const v = gray[i];
    sum += v;
    sumSq += v * v;
    if (v >= 245) bright++;
  }
  const n = gray.length || 1;
  const mean = sum / n;
  const variance = Math.max(0, sumSq / n - mean * mean);
  return { mean, std: Math.sqrt(variance), brightFrac: bright / n };
}

/**
 * Score a decoded photo. `sourceWidth`/`sourceHeight` are the original pixel
 * size; `image` is a small greyscale-ready RGBA sample used for blur, light,
 * and contrast. Pure so Node tests can feed synthetic buffers.
 */
export function analyzePhoto({ image, sourceWidth, sourceHeight }) {
  const gray = grayFromImageData(image);
  const blur = laplacianVariance(gray, image.width, image.height);
  const light = luminanceStats(gray);
  const shortSide = Math.min(sourceWidth, sourceHeight);
  const longSide = Math.max(sourceWidth, sourceHeight);
  const aspect = shortSide ? longSide / shortSide : 1;

  const issues = [];
  if (light.mean < QUALITY.darkMean) issues.push("dark");
  if (blur < QUALITY.blurVariance) issues.push("blur");
  if (aspect >= QUALITY.longAspect) issues.push("long");
  if (light.mean > QUALITY.brightMean && light.std < QUALITY.brightContrast) {
    issues.push("bright");
  }
  if (light.std < QUALITY.lowContrast) issues.push("contrast");
  if (shortSide < QUALITY.minShortSide || longSide < QUALITY.minLongSide) {
    issues.push("resolution");
  }

  const unique = [...new Set(issues)];
  // One gentle note is enough. Extra flags stay in `issues` for tests.
  const primary = unique[0];
  return {
    ok: unique.length === 0,
    issues: unique,
    message: primary ? MESSAGES[primary] : "",
    metrics: {
      blur,
      mean: light.mean,
      std: light.std,
      brightFrac: light.brightFrac,
      shortSide,
      longSide,
      aspect,
    },
  };
}

function sampleCanvas(source, sourceWidth, sourceHeight) {
  const long = Math.max(sourceWidth, sourceHeight) || 1;
  const scale = Math.min(1, QUALITY.analyzeLong / long);
  const w = Math.max(8, Math.round(sourceWidth * scale));
  const h = Math.max(8, Math.round(sourceHeight * scale));
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  ctx.drawImage(source, 0, 0, w, h);
  return ctx.getImageData(0, 0, w, h);
}

/** Decode a photo and return quality issues. PDFs skip this check. */
export async function inspectPhotoQuality(file) {
  if (!file || isPdf(file)) return { ok: true, issues: [], message: "", metrics: null };
  const decoded = await decodeImageFile(file);
  try {
    const image = sampleCanvas(decoded.canvas, decoded.width, decoded.height);
    return analyzePhoto({
      image,
      sourceWidth: decoded.width,
      sourceHeight: decoded.height,
    });
  } finally {
    decoded.cleanup?.();
  }
}
