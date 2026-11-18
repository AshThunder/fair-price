// Loads each page at 390 px and 1440 px, records console errors, and saves screenshots.
// Run: BASE_URL=https://fairprice-global.vercel.app TAG=pre npx tsx scripts/page-sweep.ts
import { mkdirSync } from "node:fs";
import puppeteer from "puppeteer-core";

const base = process.env.BASE_URL ?? "https://fairprice-global.vercel.app";
const tag = process.env.TAG ?? "sweep";
const paths = (process.env.PATHS ?? "/,/board,/how,/metrics").split(",");
mkdirSync("shots/sweep", { recursive: true });
const browser = await puppeteer.launch({ executablePath: "/usr/bin/google-chrome-stable", headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage", "--hide-scrollbars"] });
const results: Array<Record<string, unknown>> = [];
for (const width of [390, 1440]) {
  for (const p of paths) {
    const page = await browser.newPage();
    const errors: string[] = [];
    page.on("pageerror", (e) => errors.push(String(e)));
    page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
    page.on("response", (r) => r.status() >= 400 && errors.push(`HTTP ${r.status()} ${r.url()}`));
    await page.setViewport({ width, height: width < 600 ? 844 : 1000, deviceScaleFactor: width < 600 ? 2 : 1, isMobile: width < 600, hasTouch: width < 600 });
    await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
    const res = await page.goto(`${base}${p}`, { waitUntil: "networkidle0", timeout: 45_000 });
    await new Promise((r) => setTimeout(r, 900));
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    const h1 = await page.$eval("h1", (e) => e.textContent?.trim()).catch(() => null);
    const name = `${tag}-${width}-${p === "/" ? "home" : p.replace(/\//g, "")}`;
    await page.screenshot({ path: `shots/sweep/${name}.png`, fullPage: true });
    results.push({ width, path: p, status: res?.status(), h1, overflow, errors });
    await page.close();
  }
}
await browser.close();
console.log(JSON.stringify(results, null, 1));
