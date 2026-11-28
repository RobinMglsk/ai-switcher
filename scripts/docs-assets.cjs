// Regenerates docs/banner.png, docs/social-preview.png and docs/screenshots/*.png from the demo server.
// Needs Playwright + Chromium: NODE_PATH=$(npm root -g) CHROMIUM_PATH=/usr/bin/chromium node scripts/docs-assets.cjs
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { chromium } = require("playwright");

const root = path.join(__dirname, "..");
const out = (...p) => path.join(root, "docs", ...p);
const PORT = 8799;
const BASE = `http://127.0.0.1:${PORT}/`;
const TOKEN = "demo-token-0123456789";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const logo = (size) => fs.readFileSync(out("logo.svg"), "utf8").replace('width="256" height="256"', `width="${size}" height="${size}"`);

const brand = (w, h, extra = "") => `<style>
  @font-face{font-family:Archivo;src:url(/fonts/Archivo-normal.woff2) format("woff2");font-weight:100 900;font-stretch:62% 125%}
  @font-face{font-family:"Instrument Serif";src:url(/fonts/InstrumentSerif-italic.woff2) format("woff2");font-style:italic}
  @font-face{font-family:"JetBrains Mono";src:url(/fonts/JetBrainsMono-normal.woff2) format("woff2");font-weight:100 800}
  html,body{margin:0}
  body{width:${w}px;height:${h}px;background:#050807;color:#e2efe7;display:flex;align-items:center;justify-content:center;gap:56px;
    background-image:linear-gradient(#0c1511 1px,transparent 1px),linear-gradient(90deg,#0c1511 1px,transparent 1px);background-size:40px 40px}
  .eyebrow{font:500 22px "JetBrains Mono",monospace;color:#2bff88;text-transform:uppercase;letter-spacing:.06em}
  .eyebrow::before{content:"// "}
  h1{margin:10px 0 14px;font:800 ${h > 400 ? 150 : 124}px/.92 Archivo,sans-serif;font-stretch:72%;text-transform:uppercase;letter-spacing:-.025em}
  .tag{font:400 ${h > 400 ? 40 : 34}px/1.2 Archivo,sans-serif;color:#7d8f85}
  .tag i{font:italic 400 1.18em "Instrument Serif",serif;color:#2bff88}
  .chips{margin-top:30px;font:500 22px "JetBrains Mono",monospace;color:#2bff88;text-transform:uppercase;letter-spacing:.06em}
</style>
${logo(h > 400 ? 240 : 190)}
<div><div class="eyebrow">gpu switchboard</div><h1>AI Switch</h1>
<div class="tag">Switch ComfyUI and llama.cpp on one <i>GPU</i>.</div>${extra}</div>`;

async function waitForServer() {
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + "healthz")).ok) return; } catch { /* not up yet */ }
    await sleep(250);
  }
  throw new Error("demo server did not start");
}

(async () => {
  const demo = spawn(path.join(root, "node_modules/.bin/tsx"), ["scripts/demo.ts"], {
    cwd: root,
    env: { ...process.env, PORT: String(PORT), AI_SWITCH_TOKEN: TOKEN, DEMO_READY_MS: "6000" },
    stdio: "ignore",
  });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || "/usr/bin/chromium", args: ["--no-sandbox"] });
  try {
    await waitForServer();

    // banner + social preview
    for (const [file, w, h, extra] of [
      ["banner.png", 1280, 320, ""],
      ["social-preview.png", 1280, 640, `<div class="chips">Web UI &nbsp;&middot;&nbsp; REST API &nbsp;&middot;&nbsp; MCP server &nbsp;&middot;&nbsp; Docker</div>`],
    ]) {
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      await page.goto(BASE + "healthz"); // same origin as the fonts
      await page.evaluate((html) => { document.open(); document.write(html); document.close(); }, brand(w, h, extra));
      await page.evaluate(() => document.fonts.ready);
      await page.screenshot({ path: out(file) });
      await page.close();
    }

    const shoot = async (ctx, name, opts = {}) => {
      await ctx.mouse.move(1, 1); // no stray hover state
      if (opts.fullPage) {
        // the grain layer is position:fixed, so grow the viewport to the page to show it everywhere
        const { width } = ctx.viewportSize();
        const height = await ctx.evaluate(() => document.documentElement.scrollHeight);
        await ctx.setViewportSize({ width, height });
        await ctx.screenshot({ path: out("screenshots", name) });
        await ctx.setViewportSize({ width, height: 720 });
        return;
      }
      await ctx.screenshot({ path: out("screenshots", name), ...opts });
    };
    const login = async (page) => {
      await page.goto(BASE);
      await page.fill("#token", TOKEN);
      await page.click("#login-form button");
      await page.waitForSelector("#containers .card");
    };

    const desktop = await browser.newContext({ viewport: { width: 960, height: 720 }, deviceScaleFactor: 1 });
    const page = await desktop.newPage();

    await page.goto(BASE);
    await page.waitForSelector("#login:not([hidden])");
    await shoot(page, "login.png", { clip: { x: 0, y: 0, width: 960, height: 330 } });

    await login(page);
    await page.waitForSelector("#containers .card:nth-child(1) .badge.ready");
    await shoot(page, "dashboard.png", { fullPage: true });

    // mid-switch: the second poll shows llama.cpp starting while ComfyUI is already down
    await page.click("#modes button:has-text('Switch to llama.cpp')");
    await page.waitForSelector("#containers .card:nth-child(2) .badge.starting", { timeout: 20000 });
    await shoot(page, "switching.png", { fullPage: true });

    await page.waitForSelector("#modes button.active:has-text('llama.cpp')", { timeout: 60000 });
    await page.waitForSelector("#containers .card:nth-child(2) .badge.ready", { timeout: 30000 });
    await page.click("#containers .card:nth-child(2) button:has-text('Logs')");
    await page.waitForFunction(() => document.querySelector("#containers .card:nth-child(2) pre.logs:not([hidden])")?.textContent.length > 20);
    await shoot(page, "logs.png", { fullPage: true });
    await desktop.close();

    // ---- Models tab: a download in progress, installed models, presets (one has a missing model file)
    const mctx = await browser.newContext({ viewport: { width: 960, height: 720 }, deviceScaleFactor: 1 });
    const mp = await mctx.newPage();
    await login(mp);
    await mp.click("#tab-models");
    await mp.waitForSelector("#installed table");
    await mp.waitForSelector("#presets article");
    await mp.fill("#dl-repo", "unsloth/Qwen-Image-Edit-2511-GGUF");
    await mp.fill("#dl-file", "qwen-image-edit-2511-Q6_K.gguf");
    await mp.click("#dl-form button[type=submit]");
    await mp.waitForFunction(() => Number(document.querySelector("#downloads [role=progressbar]")?.getAttribute("aria-valuenow")) >= 8, null, { timeout: 30000 });
    await mp.mouse.move(1, 1);
    const pageHeight = await mp.evaluate(() => document.documentElement.scrollHeight);
    await mp.setViewportSize({ width: 960, height: pageHeight });
    const region = async (name, fromSel, toSel) => {
      const box = await mp.evaluate(([f, t]) => {
        const a = document.querySelector(f).getBoundingClientRect();
        const b = document.querySelector(t).getBoundingClientRect();
        return { x: 0, y: Math.max(0, a.top + scrollY - 12), width: 960, height: b.bottom + scrollY - (a.top + scrollY) + 28 };
      }, [fromSel, toSel]);
      await mp.screenshot({ path: out("screenshots", name), clip: box });
    };
    await region("models-download.png", "#storage-head", "#downloads .card:last-child");
    await region("models-installed.png", "#installed-head", "#installed .store:last-child");
    await region("models-presets.png", "#presets article:nth-of-type(2)", "#presets article:nth-of-type(4)");
    await mp.click("#downloads button:has-text('Cancel and discard')");
    await mctx.close();

    const lightCtx = await browser.newContext({ viewport: { width: 960, height: 720 }, deviceScaleFactor: 1 });
    await lightCtx.addInitScript(() => localStorage.setItem("mglsk-theme", "light"));
    const lightPage = await lightCtx.newPage();
    await login(lightPage);
    await lightPage.waitForSelector("#containers .card:nth-child(2) .badge.ready, #containers .card:nth-child(2) .badge.ready");
    await shoot(lightPage, "light.png", { fullPage: true });
    await lightCtx.close();

    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, isMobile: true });
    const mobile = await phone.newPage();
    await login(mobile);
    await mobile.waitForSelector("#containers .card:nth-child(2) .badge.ready");
    await shoot(mobile, "mobile.png", { fullPage: true });
    await phone.close();
    console.log("docs assets written to docs/");
  } finally {
    await browser.close();
    demo.kill();
  }
})().catch((e) => { console.error("FAILED", e); process.exit(1); });
