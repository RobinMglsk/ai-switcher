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
const FONT = "'JetBrains Mono', ui-monospace, 'DejaVu Sans Mono', Menlo, Consolas, monospace";

const brand = (w, h, extra = "") => `<body style="margin:0;width:${w}px;height:${h}px;background:#07090a;color:#cfe8d8;font-family:${FONT};
  display:flex;align-items:center;justify-content:center;gap:56px;background-image:linear-gradient(#0f1a14 1px,transparent 1px),linear-gradient(90deg,#0f1a14 1px,transparent 1px);background-size:40px 40px">
  ${logo(h > 400 ? 240 : 200)}
  <div><div style="font-size:${h > 400 ? 104 : 92}px;font-weight:800;letter-spacing:.16em">AI SWITCH</div>
  <div style="font-size:30px;color:#6f8a7a;margin-top:14px">Switch ComfyUI and llama.cpp on one GPU.</div>${extra}</div></body>`;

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
      ["social-preview.png", 1280, 640, `<div style="margin-top:34px;font-size:24px;color:#39ff88">Web UI &nbsp;&middot;&nbsp; REST API &nbsp;&middot;&nbsp; MCP server &nbsp;&middot;&nbsp; Docker</div>`],
    ]) {
      const page = await browser.newPage({ viewport: { width: w, height: h } });
      await page.setContent(brand(w, h, extra));
      await page.screenshot({ path: out(file) });
      await page.close();
    }

    const shoot = async (ctx, name, opts = {}) => {
      await ctx.mouse.move(1, 1); // no stray hover state
      await ctx.screenshot({ path: out("screenshots", name), ...opts });
    };
    const login = async (page) => {
      await page.goto(BASE);
      await page.fill("#token", TOKEN);
      await page.click("#login-form button");
      await page.waitForSelector("#containers .card");
    };

    const desktop = await browser.newContext({ viewport: { width: 960, height: 720 }, deviceScaleFactor: 2 });
    const page = await desktop.newPage();

    await page.goto(BASE);
    await page.waitForSelector("#login:not([hidden])");
    await shoot(page, "login.png", { clip: { x: 0, y: 0, width: 960, height: 330 } });

    await login(page);
    await page.waitForSelector("#containers .card:nth-child(1) .pill.ready");
    await shoot(page, "dashboard.png", { fullPage: true });

    // mid-switch: the second poll shows llama.cpp starting while ComfyUI is already down
    await page.click("#modes button:has-text('Switch to llama.cpp')");
    await page.waitForSelector("#containers .card:nth-child(2) .pill.starting", { timeout: 20000 });
    await shoot(page, "switching.png", { fullPage: true });

    await page.waitForSelector("#modes button.active:has-text('llama.cpp')", { timeout: 60000 });
    await page.waitForSelector("#containers .card:nth-child(2) .pill.ready", { timeout: 30000 });
    await page.click("#containers .card:nth-child(2) button:has-text('Logs')");
    await page.waitForFunction(() => document.querySelector("#containers .card:nth-child(2) pre.logs:not([hidden])")?.textContent.length > 20);
    await shoot(page, "logs.png", { fullPage: true });
    await desktop.close();

    const phone = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true });
    const mobile = await phone.newPage();
    await login(mobile);
    await mobile.waitForSelector("#containers .card:nth-child(2) .pill.ready");
    await shoot(mobile, "mobile.png", { fullPage: true });
    await phone.close();
    console.log("docs assets written to docs/");
  } finally {
    await browser.close();
    demo.kill();
  }
})().catch((e) => { console.error("FAILED", e); process.exit(1); });
