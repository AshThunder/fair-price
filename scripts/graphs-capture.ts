// Dev-only recording of a price check and the graph-run log.
// Builds nothing itself. If the app is not already running it starts `node dist/server/index.js`
// on port 3011, so run `npm run build` first. Needs Chrome and ffmpeg. No SERV or Reppo calls.
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import puppeteer, { type Page } from "puppeteer-core";

const ffmpeg = "ffmpeg";
const chrome = process.env.CHROME_PATH ?? "/usr/bin/google-chrome-stable";
const port = 3011;
const base = process.env.BASE_URL ?? `http://127.0.0.1:${port}`;
const outDir = process.env.GRAPH_CAPTURE_DIR ?? "/opt/cursor/artifacts";
mkdirSync(outDir, { recursive: true });

async function health(): Promise<boolean> {
  try {
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function startServer(): Promise<ChildProcess | null> {
  if (await health()) return null;
  const child = spawn("node", ["dist/server/index.js"], {
    env: {
      ...process.env,
      PORT: String(port),
      FAIRPRICE_STORE: "memory",
      DATABASE_URL: "",
      POSTGRES_URL: "",
      OPENSERV_API_KEY: "",
      SERV_API_KEY: "",
      REPPO_API_KEY: "",
    },
    stdio: "inherit",
  });
  for (let i = 0; i < 40; i++) {
    if (await health()) return child;
    await new Promise((r) => setTimeout(r, 250));
  }
  child.kill();
  throw new Error("The app did not start. Run npm run build first.");
}

const server = process.env.BASE_URL ? null : await startServer();

const browser = await puppeteer.launch({
  executablePath: chrome,
  headless: true,
  args: ["--no-sandbox", "--disable-dev-shm-usage"],
});

async function shot(page: Page, width: number, file: string) {
  await page.setViewport({ width, height: width < 700 ? 1600 : 900, deviceScaleFactor: 1, isMobile: width < 700 });
  await page.goto(`${base}/metrics?demo=1`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#graph-runs");
  await page.evaluate(() => document.querySelector("#graph-runs")?.scrollIntoView({ block: "start" }));
  await new Promise((r) => setTimeout(r, 400));
  const el = await page.$("#graph-runs");
  if (!el) throw new Error("graph run log is not on the page");
  await el.screenshot({ path: file });
  console.log("wrote", file);
}

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800, deviceScaleFactor: 1 });
  await page.emulateMediaFeatures([{ name: "prefers-reduced-motion", value: "reduce" }]);
  const client = await page.createCDPSession();
  const frames = "/tmp/graph-frames";
  rmSync(frames, { recursive: true, force: true });
  mkdirSync(frames, { recursive: true });
  let frame = 0;
  client.on("Page.screencastFrame", async (event) => {
    const name = `${frames}/frame-${String(frame).padStart(4, "0")}.jpg`;
    frame += 1;
    writeFileSync(name, Buffer.from(event.data, "base64"));
    await client.send("Page.screencastFrameAck", { sessionId: event.sessionId }).catch(() => undefined);
  });
  await client.send("Page.startScreencast", { format: "jpeg", quality: 70, maxWidth: 1280, maxHeight: 800, everyNthFrame: 1 });

  await page.goto(`${base}/?demo=1&country=NG`, { waitUntil: "networkidle0" });
  await page.waitForSelector("form.check-form");
  await new Promise((r) => setTimeout(r, 600));
  const [itemInput] = await page.$$("form.check-form input[list]");
  await itemInput.click({ clickCount: 3 });
  await itemInput.type("rice", { delay: 40 });
  const price = await page.$("form.check-form .money-input input");
  if (!price) throw new Error("price field missing");
  await price.click({ clickCount: 3 });
  await price.type("1905", { delay: 40 });
  await page.click("form button[type=submit]");
  await page.waitForSelector("article.verdict:not(.verdict-loading)", { timeout: 30_000 });
  await new Promise((r) => setTimeout(r, 1200));
  await page.goto(`${base}/metrics?demo=1`, { waitUntil: "networkidle0" });
  await page.waitForSelector("#graph-runs");
  await page.evaluate(() => document.querySelector("#graph-runs")?.scrollIntoView({ block: "start" }));
  await new Promise((r) => setTimeout(r, 1800));
  await client.send("Page.stopScreencast");
  await new Promise((r) => setTimeout(r, 300));

  const video = `${outDir}/graph-check.mp4`;
  await new Promise<void>((resolvePromise, reject) => {
    const child = spawn(
      ffmpeg,
      ["-y", "-framerate", "8", "-i", `${frames}/frame-%04d.jpg`, "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-movflags", "+faststart", video],
      { stdio: "inherit" },
    );
    child.on("exit", (code) => (code === 0 ? resolvePromise() : reject(new Error(`ffmpeg exited ${code}`))));
  });
  console.log("wrote", video, "frames", frame);

  await shot(page, 375, `${outDir}/graph-runs-375.png`);
  await shot(page, 1440, `${outDir}/graph-runs-1440.png`);
} finally {
  await browser.close();
  if (server) server.kill();
}
