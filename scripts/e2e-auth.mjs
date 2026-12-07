import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { totpAt } from "../dist/auth/totp.js";

// Browser end-to-end test of the accounts UI against the demo server, with a virtual passkey authenticator.
//   pnpm build && NODE_PATH=$(npm root -g) CHROMIUM_PATH=/usr/bin/chromium node scripts/e2e-auth.mjs
// Needs playwright (or playwright-core) and axe-core resolvable from NODE_PATH. Screenshots go to $E2E_SHOTS (default: a temp folder).
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const { chromium } = (() => { try { return require("playwright"); } catch { return require("playwright-core"); } })();
const axeSrc = require.resolve("axe-core");
const PORT = 18766, BASE = `http://localhost:${PORT}`, SHOTS = process.env.E2E_SHOTS ?? join(process.env.TMPDIR ?? "/tmp", "ai-switch-e2e-shots"), PW = "correct horse battery staple";
mkdirSync(SHOTS, { recursive: true });
const results = []; const problems = [];
const rec = (id, ok, note = "") => { results.push({ id, ok }); console.log(ok ? "PASS" : "FAIL", id, note); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const server = spawn(join(root, "node_modules/.bin/tsx"), ["scripts/demo.ts"], { detached: true, cwd: root, env: { ...process.env, DEMO_AUTH: "1", PORT: String(PORT), DEMO_STEPUP_MS: "4000", DEMO_READY_MS: "500" } });
let out = ""; server.stdout.on("data", (d) => { out += d; }); server.stderr.on("data", (d) => { out += d; });
for (let i = 0; i < 100 && !/setup link/.test(out); i++) await sleep(150);
const setupLink = /setup link: (\S+)/.exec(out)?.[1];
if (!setupLink) { console.log(out); process.exit(1); }

const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH, args: ["--no-sandbox"] });
async function newUser(opts = {}) {
  const ctx = await browser.newContext({ viewport: DOCS_DIR ? { width: 960, height: 760 } : { width: 1280, height: 900 }, ...opts });
  await ctx.addInitScript({ path: axeSrc }); // loaded before the page, so the app's CSP is not in the way
  const page = await ctx.newPage();
  page.on("console", (m) => { if (m.type() === "error" && !/status of (40[0-9]|429)/.test(m.text())) problems.push(`console: ${m.text()}`); });
  page.on("pageerror", (e) => problems.push(`pageerror: ${e.message} ${String(e.stack).split("\n").slice(1,3).join(" ")}`));
  page.on("response", (r) => { if (r.status() >= 500) problems.push(`5xx ${r.status()} ${r.url()}`); });
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", { options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  return { ctx, page, cdp, authenticatorId };
}
// With E2E_DOCS_DIR set the run also writes the README screenshots (viewport-sized, so they stay small)
const DOCS_DIR = process.env.E2E_DOCS_DIR;
const DOC_NAMES = { "e3-login": "auth-login", "e2-account": "auth-account", "e5-users": "auth-users", "e4-audit": "auth-audit", "e7-consent": "auth-consent", "e6-stepup": "auth-stepup" };
const shot = async (page, name) => {
  await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
  if (DOCS_DIR && DOC_NAMES[name]) await page.screenshot({ path: `${DOCS_DIR}/${DOC_NAMES[name]}.png` });
};
const axe = async (page, id) => {
  const r = await page.evaluate(async () => (await axe.run(document.body, { runOnly: ["wcag2a", "wcag2aa"] })).violations.filter((v) => ["serious", "critical"].includes(v.impact)).map((v) => `${v.id}:${v.nodes.length}`));
  rec(`A11Y ${id}: no serious/critical axe violations`, r.length === 0, r.join(" "));
};
const codeNow = (secret) => totpAt(secret, Date.now());

try {
  // ---- E1: first admin with a passkey
  const A = await newUser();
  const { page } = A;
  await page.goto(setupLink);
  await page.waitForSelector("#enroll-passkey");
  await shot(page, "e1-enroll");
  await axe(page, "enroll");
  await page.fill("input[autocomplete=username]", "robin");
  await page.click("#enroll-passkey");
  await page.waitForSelector("text=Your passkey is saved");
  await page.click("text=Continue");
  await page.waitForSelector("#who");
  rec("E1 first admin enrolls with a passkey and lands signed in", (await page.textContent("#who")).includes("robin"), await page.textContent("#who"));
  rec("E1 URL back at /", new URL(page.url()).pathname === "/");
  await page.waitForSelector("#modes button");
  await shot(page, "e1-dashboard");

  // an old shared token left in the browser must not override the cookie session (it would be sent as a bearer and refused)
  await page.evaluate(() => localStorage.setItem("ai-switch-token", "stale-shared-token-0123456789"));
  await page.reload();
  await page.waitForSelector("#who:not([hidden])");
  await page.waitForSelector("#modes button");
  rec("E1 a stale shared token in localStorage does not break the session", (await page.textContent("#who")).includes("robin") && (await page.evaluate(() => localStorage.getItem("ai-switch-token"))) === null);

  // ---- E2: add password sign-in from the account page
  await page.click("#tab-account");
  await page.waitForSelector("#add-password-form");
  await shot(page, "e2-account");
  await axe(page, "account");
  await page.fill("#add-password-form input", PW);
  await page.click("#add-password-form button");
  await page.waitForSelector(".secret");
  const secret = (await page.textContent(".secret")).trim();
  const qr = await page.$eval(".qr-box svg", (n) => ({ w: n.getBoundingClientRect().width, path: n.querySelector("path")?.getAttribute("d")?.length ?? 0 })).catch(() => null);
  rec("authenticator setup shows a QR code", !!qr && qr.w > 100 && qr.path > 200, JSON.stringify(qr));
  await page.fill("input[autocomplete=one-time-code]", codeNow(secret));
  await page.click("text=Finish");
  await page.waitForSelector("#codes-ack");
  const recovery = (await page.textContent(".secret")).trim().split("\n");
  rec("E2 recovery codes are shown (10)", recovery.length >= 8, `${recovery.length}`);
  const cont = page.locator("#account button:has-text('Continue')");
  rec("E2 continue is disabled until the codes are acknowledged", await cont.isDisabled());
  await page.check("#codes-ack");
  await cont.click();
  await page.waitForSelector("#password-form");
  rec("E2 account now shows password sign-in", true);

  // ---- E3: sign out, sign in again (passkey, then recovery code)
  await page.click("#logout");
  await page.waitForSelector("#login-passkey");
  await shot(page, "e3-login");
  await axe(page, "login");
  await page.click("#login-passkey");
  await page.waitForSelector("#who:not([hidden])");
  rec("E3 passkey sign-in works", (await page.textContent("#who")).includes("robin"));
  await page.click("#logout");
  await page.waitForSelector("#login-form");
  await page.fill("#login-form input[autocomplete=username]", "robin");
  await page.fill("#login-form input[type=password]", PW);
  await page.click("text=Use a recovery code instead");
  await page.fill("#login-form input[type=text]:not([autocomplete=username])", recovery[0]);
  await page.click("#login-form button[type=submit]");
  await page.waitForSelector("#who:not([hidden])");
  rec("E3 password + recovery code sign-in works", true);
  await page.click("#logout");
  await page.waitForSelector("#login-form");
  await page.fill("#login-form input[autocomplete=username]", "robin");
  await page.fill("#login-form input[type=password]", "wrong wrong wrong 123");
  await page.fill("#login-form input[type=text]:not([autocomplete=username])", "123456");
  await page.click("#login-form button[type=submit]");
  await page.waitForSelector(".error:not(:empty)");
  rec("E3 wrong password shows one generic error", /invalid username, password or code/.test(await page.textContent(".error")), await page.textContent(".error"));
  await page.click("#login-passkey");
  await page.waitForSelector("#who:not([hidden])");

  // ---- E4: audit tab
  await page.click("#tab-audit");
  await page.waitForSelector("#audit-table tbody tr");
  const rows = await page.locator("#audit-table tbody tr").count();
  rec("E4 audit lists events", rows >= 5, `${rows} rows`);
  await page.click("#audit-verify");
  await page.waitForSelector("#audit-verify-result");
  rec("E4 verify shows an intact chain", /intact/.test(await page.textContent("#audit-verify-result")));
  await page.selectOption("#audit-filter select", "denied");
  await page.click("#audit-filter button[type=submit]");
  await page.waitForTimeout(400);
  const denied = await page.locator("#audit-table tbody tr").count();
  rec("E4 outcome filter narrows the list", denied < rows, `${denied} of ${rows}`);
  await page.selectOption("#audit-filter select", "");
  await page.click("#audit-filter button[type=submit]");
  await page.waitForSelector("#audit-table tbody tr");
  await shot(page, "e4-audit");
  await axe(page, "audit");

  // ---- E5: invite a viewer, enroll in another browser with password + code
  await page.click("#tab-users");
  await page.waitForSelector("#invite-form");
  await page.fill("#invite-form input", "anna");
  await page.selectOption("#invite-form select", "viewer");
  await page.click("#invite-form button");
  await page.waitForSelector(".secret");
  const inviteLink = (await page.textContent(".secret")).trim();
  rec("E5 invite link is shown", /\/invite\//.test(inviteLink));
  await shot(page, "e5-users");
  await axe(page, "users");

  // E5b: the backup download (step-up if the sign-in is not fresh) gives a tar.gz with the database and the key
  await sleep(4500); // let the demo's 4 second step-up window lapse so the dialog is exercised
  const downloading = page.waitForEvent("download", { timeout: 15000 }).catch(() => null);
  await page.click("#backup-download");
  const asked = await page.waitForSelector("dialog[open] #stepup-passkey", { timeout: 5000 }).then(() => true, () => false);
  rec("E5b backup asks for a fresh sign-in first", asked);
  if (asked) await page.click("#stepup-passkey");
  else await page.screenshot({ path: join(SHOTS, "e5b-nodialog.png") });
  const dl = await downloading;
  rec("E5b backup downloads as a tar.gz", !!dl && /^ai-switch-backup-\d{8}T\d{6}Z\.tar\.gz$/.test(dl.suggestedFilename()), dl?.suggestedFilename());
  if (dl) {
    const tmp = join(SHOTS, "backup.tar.gz");
    await dl.saveAs(tmp);
    const { execFileSync } = await import("node:child_process");
    const names = execFileSync("tar", ["-tzf", tmp]).toString().split("\n").filter(Boolean);
    rec("E5b archive holds auth.db, secret.key and MANIFEST.json", ["auth.db", "secret.key", "MANIFEST.json"].every((n) => names.includes(n)), names.join(","));
  }

  const B = await newUser();
  await B.page.goto(inviteLink);
  await B.page.waitForSelector("#enroll-password-form");
  await shot(B.page, "e5-enroll-viewer");
  const pw = B.page.locator("#enroll-password-form input");
  await pw.nth(0).fill(PW); await pw.nth(1).fill(PW + "x");
  await B.page.click("#enroll-password-form button");
  rec("E5 mismatching passwords are refused before the server is asked", /differ/.test(await B.page.textContent(".error")));
  await pw.nth(1).fill(PW);
  await B.page.click("#enroll-password-form button");
  await B.page.waitForSelector(".secret");
  const annaSecret = (await B.page.textContent(".secret")).trim();
  await B.page.fill("input[autocomplete=one-time-code]", codeNow(annaSecret));
  await B.page.click("text=Finish");
  await B.page.waitForSelector("#codes-ack");
  await B.page.check("#codes-ack"); await B.page.click("button:has-text('Continue')");
  await B.page.waitForSelector("#who:not([hidden])");
  rec("E5 viewer enrolled and signed in", (await B.page.textContent("#who")).includes("anna"));
  const tabs = await B.page.locator("#tabs button").allTextContents();
  rec("E5 viewer sees no Users or Audit tab", !tabs.includes("Users") && !tabs.includes("Audit"), tabs.join(","));
  await B.page.waitForSelector("#modes button");
  const enabled = await B.page.locator("#modes button:not([disabled])").count();
  rec("E5 viewer's service controls are disabled", enabled === 0, `${enabled} enabled`);
  await shot(B.page, "e5-viewer-dashboard");
  const direct = await B.page.evaluate(() => fetch("/api/users").then((r) => r.status));
  rec("E5 viewer is refused the users API", direct === 403, String(direct));
  const bk = await B.page.evaluate(() => fetch("/api/backup").then((r) => r.status));
  rec("E5b viewer is refused the backup", bk === 403, String(bk));

  // ---- E6: step-up dialog before a sensitive action, API token created in the UI
  await page.click("#tab-account");
  await page.waitForSelector("#token-form");
  await sleep(4500); // the demo's step-up window is 4 seconds
  await page.fill("#token-form input[type=text]", "e2e");
  await page.click("#token-form button[type=submit]");
  await page.waitForSelector("dialog[open] #stepup-passkey");
  await shot(page, "e6-stepup");
  await axe(page, "stepup-dialog");
  await page.click("#stepup-passkey");
  await page.waitForSelector(".secret");
  const apiToken = (await page.textContent(".secret")).trim();
  rec("E6 step-up with a passkey, then the token is shown once", /^aisw_\d+_/.test(apiToken));
  const viaToken = await fetch(`${BASE}/api/status`, { headers: { authorization: `Bearer ${apiToken}` } }).then((r) => r.status);
  rec("E6 the new token works on the API", viaToken === 200, String(viaToken));
  await page.click("text=I copied it");
  await page.waitForTimeout(300);
  rec("E6 token no longer shown after dismissing", (await page.locator("#account .secret").count()) === 0);
  // disable and enable from the list
  const tokRow = page.locator(".list-row", { hasText: "e2e" });
  await tokRow.getByRole("button", { name: "Disable" }).click();
  await tokRow.getByRole("button", { name: "Enable" }).waitFor();
  const whileOff = await fetch(`${BASE}/api/status`, { headers: { authorization: `Bearer ${apiToken}` } }).then((r) => r.status);
  rec("E6 a disabled token is refused and the row says so", whileOff === 401 && (await tokRow.textContent()).includes("(disabled)"), String(whileOff));
  await shot(page, "e6-token-disabled");
  await tokRow.getByRole("button", { name: "Enable" }).click();
  await tokRow.getByRole("button", { name: "Disable" }).waitFor();
  const backOn = await fetch(`${BASE}/api/status`, { headers: { authorization: `Bearer ${apiToken}` } }).then((r) => r.status);
  rec("E6 enabling it again restores access", backOn === 200, String(backOn));
  // cancelling the dialog does nothing
  await sleep(4500);
  await page.fill("#token-form input[type=text]", "nope");
  await page.click("#token-form button[type=submit]");
  await page.waitForSelector("dialog[open]");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(300);
  rec("E6 cancelling the dialog creates nothing", (await page.locator("dialog[open]").count()) === 0 && (await page.locator(".list-row", { hasText: "nope" }).count()) === 0);

  // ---- E7: OAuth consent in the browser
  const reg = await fetch(`${BASE}/oauth/register`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ client_name: "Claude Code", redirect_uris: ["http://localhost:33333/callback"] }) }).then((r) => r.json());
  const { createHash } = await import("node:crypto");
  const verifier = "e".repeat(60); const challenge = createHash("sha256").update(verifier).digest("base64url");
  const q = new URLSearchParams({ client_id: reg.client_id, redirect_uri: "http://localhost:33333/callback", response_type: "code", code_challenge: challenge, code_challenge_method: "S256", state: "s1" });
  let landed = null;
  await A.ctx.route("http://localhost:33333/**", (route) => { landed = route.request().url(); route.fulfill({ status: 200, contentType: "text/plain", body: "callback reached" }); });
  await sleep(4500);
  await page.goto(`${BASE}/oauth/authorize?${q}`);
  await page.waitForSelector("#consent-approve");
  await shot(page, "e7-consent");
  await axe(page, "consent");
  rec("E7 consent names the app and the redirect host", /Claude Code/.test(await page.textContent("#consent")) && /localhost:33333/.test(await page.textContent("#consent")));
  await page.click("#consent-approve");
  await page.waitForSelector("dialog[open] #stepup-passkey");
  await page.click("#stepup-passkey");
  await page.waitForURL("http://localhost:33333/**");
  const back = new URL(landed);
  rec("E7 approve redirects with code, state and iss", back.searchParams.get("code") && back.searchParams.get("state") === "s1" && back.searchParams.get("iss") === BASE, landed?.slice(0, 80));
  const tok = await fetch(`${BASE}/oauth/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "authorization_code", client_id: reg.client_id, code: back.searchParams.get("code"), redirect_uri: "http://localhost:33333/callback", code_verifier: verifier }) }).then((r) => r.json());
  const mcp = await fetch(`${BASE}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok.access_token}`, "content-type": "application/json", accept: "application/json, text/event-stream" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  rec("E7 the issued token lists MCP tools", mcp.status === 200 && (await mcp.text()).includes("switch_mode"));
  // deny
  landed = null;
  await page.goto(`${BASE}/oauth/authorize?${q}`);
  await page.waitForSelector("#consent-deny");
  await page.click("#consent-deny");
  await page.waitForURL("http://localhost:33333/**");
  rec("E7 deny redirects with access_denied and state", landed.includes("error=access_denied") && landed.includes("state=s1"), landed?.slice(0, 90));
  // bad redirect stays on an error page
  const bad = await page.goto(`${BASE}/oauth/authorize?${new URLSearchParams({ client_id: reg.client_id, redirect_uri: "https://evil.example/cb", response_type: "code", code_challenge: challenge, code_challenge_method: "S256" })}`);
  rec("E7 unregistered redirect_uri is an error page, no redirect", bad.status() === 400 && new URL(page.url()).host === `localhost:${PORT}`);
  // connected apps list
  await page.goto(BASE + "/#account");
  await page.waitForSelector("text=Connected apps");
  rec("E7 connected app is listed on the account page", (await page.locator(".list-row", { hasText: "Claude Code" }).count()) >= 1);
  await shot(page, "e7-account-apps");

  // ---- E8: not signed in at /oauth/authorize shows login first; narrow + light
  const C = await newUser({ viewport: { width: 390, height: 800 }, colorScheme: "light" });
  await C.page.goto(`${BASE}/oauth/authorize?${q}`);
  await C.page.waitForSelector("#login-form");
  await shot(C.page, "e8-login-narrow-light");
  await axe(C.page, "login-light");
  const overflow = await C.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  rec("E8 no horizontal scroll at 390px", !overflow);

  // keyboard: tab to the sign-in button and see a focus ring
  await C.page.keyboard.press("Tab"); await C.page.keyboard.press("Tab");
  rec("E8 keyboard focus reaches a control", await C.page.evaluate(() => document.activeElement && document.activeElement !== document.body));

  // ---- E9: invalid invite link
  const D = await newUser();
  await D.page.goto(`${BASE}/invite/${"x".repeat(43)}`);
  await D.page.waitForSelector("text=invalid or has expired");
  rec("E9 a bad invite link says so", true);

  // ---- E10: a server without an auth block still works with the shared token (nothing about accounts shows)
  const plain = spawn(join(root, "node_modules/.bin/tsx"), ["scripts/demo.ts"], { detached: true, cwd: root, env: { ...process.env, PORT: String(PORT + 1), AI_SWITCH_TOKEN: "demo-token-0123456789", DEMO_READY_MS: "500" } });
  try {
    await sleep(3500);
    const E = await newUser();
    await E.page.goto(`http://127.0.0.1:${PORT + 1}/`);
    await E.page.waitForSelector("#login-form");
    rec("E10 no accounts: only the token form is offered", (await E.page.locator("#login-passkey").count()) === 0 && (await E.page.locator("#token").count()) === 1);
    await E.page.fill("#token", "wrong-token-0123456789");
    await E.page.click("#login-form button");
    await E.page.waitForSelector("text=token rejected");
    await E.page.fill("#token", "demo-token-0123456789");
    await E.page.click("#login-form button");
    await E.page.waitForSelector("#containers .card");
    rec("E10 no accounts: token sign-in reaches the dashboard, without account tabs", !(await E.page.locator("#tabs button").allTextContents()).some((t) => ["Account", "Users", "Audit"].includes(t)));
  } finally {
    process.kill(-plain.pid, "SIGKILL"); // the whole group: tsx starts node as a child
  }
} catch (e) {
  console.log("SCRIPT ERROR", e.message.split("\n")[0]);
  results.push({ id: "SCRIPT", ok: false });
} finally {
  console.log("PROBLEMS", JSON.stringify([...new Set(problems)]));
  const failed = results.filter((r) => !r.ok).map((r) => r.id);
  console.log(JSON.stringify({ pass: results.length - failed.length, fail: failed }));
  process.exitCode = failed.length || problems.length ? 1 : 0;
  await browser.close();
  process.kill(-server.pid, "SIGKILL");
}
