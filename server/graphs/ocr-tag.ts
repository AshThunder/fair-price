import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parsePriceFromText, type PriceHint } from "../../shared/ocr.js";

const CHROME = process.env.CHROME_PATH ?? "/usr/bin/google-chrome-stable";

/**
 * Browser-side reader. Kept as a string so the dev runner does not rewrite it
 * before Chrome evaluates it. Same greyscale and contrast pass as the in-app photo reader.
 */
const READ_IN_PAGE = `return (async () => {
  const Tesseract = globalThis.Tesseract;
  const bytes = Uint8Array.from(atob(image), (c) => c.charCodeAt(0));
  const blob = new Blob([bytes], { type: "image/png" });
  const bitmap = await createImageBitmap(blob);
  const scale = 1600 / Math.max(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return "";
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const px = img.data;
  const hist = new Uint32Array(256);
  for (let i = 0; i < px.length; i += 4) {
    const g = Math.round(0.299 * px[i] + 0.587 * px[i + 1] + 0.114 * px[i + 2]);
    px[i] = g;
    hist[g]++;
  }
  const total = canvas.width * canvas.height;
  let lo = 0;
  let hi = 255;
  for (let acc = 0; lo < 255 && (acc += hist[lo]) < total * 0.02; lo++);
  for (let acc = 0; hi > 0 && (acc += hist[hi]) < total * 0.02; hi--);
  const span = Math.max(1, hi - lo);
  for (let i = 0; i < px.length; i += 4) {
    const v = Math.max(0, Math.min(255, ((px[i] - lo) * 255) / span));
    px[i] = px[i + 1] = px[i + 2] = v;
  }
  ctx.putImageData(img, 0, 0);
  const worker = await Tesseract.createWorker("eng", 1);
  const bits = [];
  try {
    for (const psm of ["11", "3"]) {
      await worker.setParameters({ tessedit_pageseg_mode: psm });
      const recognized = await worker.recognize(canvas);
      bits.push(recognized.data.text || "");
    }
  } finally {
    await worker.terminate();
  }
  return bits.join("\\n");
})()`;

export async function readPriceTag(args: { photoPath?: string | null; photoText?: string | null; currency: string }): Promise<PriceHint | null> {
  const text = args.photoText?.trim() ? args.photoText : args.photoPath ? await recognizeFile(args.photoPath) : "";
  if (!text.trim()) return null;
  return parsePriceFromText(text, args.currency);
}

async function recognizeFile(path: string): Promise<string> {
  const puppeteer = await import("puppeteer-core");
  const image = readFileSync(path).toString("base64");
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: true,
    protocolTimeout: 120_000,
    args: ["--no-sandbox", "--disable-dev-shm-usage"],
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(45_000);
    await page.goto("about:blank");
    await page.addScriptTag({ path: resolve("node_modules/tesseract.js/dist/tesseract.min.js") });
    const text = await page.evaluate(new Function("image", READ_IN_PAGE) as (image: string) => Promise<string>, image);
    return text ?? "";
  } finally {
    await browser.close();
  }
}
