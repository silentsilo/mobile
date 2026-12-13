// What a test file uses to drive the e2e build on the emulator: its WebView
// over Playwright, and the emulator's fingerprint sensor over adb.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { _android } from "@playwright/test";

export const adb = process.env.SILENTSILO_E2E_ADB;
export const PKG = "com.silentsilo.mobile";

/** S3 storage on this computer, as the emulator reaches it. */
export const storage = {
  endpoint: process.env.SILENTSILO_E2E_S3 ?? "http://10.0.2.2:9200",
  region: "us-east-1",
  bucket: "e2e",
  folder: process.env.SILENTSILO_E2E_PREFIX ?? "run",
  user: "silentsilo",
  secret: "silentsilo123",
};

/** The unlock password the second phone sets, a test value. */
export const UNLOCK_PASSWORD = "plum-orbit-candle-river";

/** The app, started fresh, and its page. */
export async function launch() {
  execFileSync(adb, ["shell", "am", "start", "-W", "-n", `${PKG}/.MainActivity`]);
  const pid = execFileSync(adb, ["shell", "pidof", PKG], { encoding: "utf8" }).trim();
  const [device] = await _android.devices();
  // The WebView of this process: one left from before the data was wiped
  // can still be listed, and never answers.
  let webview;
  for (let i = 0; !webview; i++) {
    if (i > 120) throw new Error(`no WebView for ${PKG} (pid ${pid})`);
    webview = device.webViews().find((w) => w.pkg() === PKG && String(w.pid()) === pid);
    if (!webview) await new Promise((done) => setTimeout(done, 500));
  }
  const page = await webview.page();
  page.setDefaultTimeout(30_000);
  return { device, page };
}

/** Closes the app, keeping its last screen and text beside the run's calls:
 * on a failure, what the phone showed then. */
export async function close(app, name) {
  if (!app) return;
  const run = dirname(process.env.SILENTSILO_E2E_SHARED ?? ".");
  try {
    writeFileSync(
      join(run, `${name}-last.txt`),
      await app.page.locator("body").innerText({ timeout: 5000 }),
    );
  } catch {}
  try {
    writeFileSync(
      join(run, `${name}-last.png`),
      execFileSync(adb, ["exec-out", "screencap", "-p"]),
    );
  } catch {}
  await app.device.close();
}

/** Starts the app again, the way a phone does after it was swiped away. */
export async function restart(device) {
  await device.close();
  execFileSync(adb, ["shell", "am", "force-stop", PKG]);
  return launch();
}

/** A finger on the emulator's sensor, once Android's prompt is up: under
 * load the prompt can come seconds late, and a touch before it is lost. */
export async function finger(page) {
  const prompt = () => systemNodes().some((n) => n.id.endsWith(":id/biometric_icon"));
  for (let i = 0; !prompt(); i++) {
    if (i > 60) throw new Error("no fingerprint prompt");
    await page.waitForTimeout(500);
  }
  for (let touch = 0; touch < 3; touch++) {
    execFileSync(adb, ["emu", "finger", "touch", "1"]);
    await page.waitForTimeout(500);
    execFileSync(adb, ["emu", "finger", "remove", "1"]);
    for (let i = 0; i < 10; i++) {
      await page.waitForTimeout(500);
      if (!prompt()) return;
    }
  }
  throw new Error("the fingerprint prompt stayed up");
}

export const click = (page, name) =>
  page.getByRole("button", { name, exact: true }).first().click();

/** The input labelled `label` (a sheet can carry the same name). */
export const fill = (page, label, value) =>
  page
    .locator("input, textarea")
    .and(page.getByLabel(label, { exact: true }))
    .fill(value);

export const sees = (page, text) =>
  page.getByText(text, { exact: false }).first().waitFor({ state: "visible" });

/** The S3 form, filled for the storage above, then saved. */
export async function fillStorage(page, save, folder = storage.folder) {
  await click(page, "S3 bucket");
  await fill(page, "Endpoint", storage.endpoint);
  await fill(page, "Region", storage.region);
  await fill(page, "Bucket", storage.bucket);
  await fill(page, "Folder in the bucket (optional)", folder);
  await fill(page, "Access key ID", storage.user);
  await fill(page, "Secret access key", storage.secret);
  await page
    .getByRole("checkbox", { name: "Path-style addresses (MinIO and most self-hosted servers)" })
    .check();
  await click(page, save);
}

/** Sync now on the Silo tab, until the pass it started has ended. */
export async function syncNow(page) {
  await page.getByRole("tab", { name: "Silo" }).click();
  const sync = page.getByRole("button", { name: "Sync now", exact: true });
  await sync.click();
  await page.waitForFunction(
    () => {
      const button = [...document.querySelectorAll("button")].find(
        (b) => b.innerText.trim() === "Sync now",
      );
      return button && !button.disabled;
    },
    null,
    { timeout: 120_000 },
  );
  await sees(page, "Synced");
}

/** Joins the silo in the shared storage with the code the first phone wrote. */
export async function joinWithCode(page) {
  await click(page, "Set up from backup storage");
  await fillStorage(page, "Continue");
  // A silo with an unlock password offers it first.
  const code = page.getByText("Enter your recovery code");
  const instead = page.getByRole("button", { name: /Use your recovery code/ });
  await code.or(instead).first().waitFor({ timeout: 60_000 });
  if (await instead.isVisible()) await instead.click();
  await code.waitFor();
  const written = readFileSync(join(process.env.SILENTSILO_E2E_SHARED, "code.txt"), "utf8");
  for (const [i, group] of written.trim().split("-").entries()) {
    await fill(page, `Group ${i + 1} of 8`, group);
  }
  await click(page, "Continue");
  await page.getByRole("button", { name: "Create key", exact: true }).click({ timeout: 120_000 });
  await finger(page);
  await page.getByRole("tab", { name: "Passwords" }).waitFor();
  // The silo is named for its folder in the bucket.
  await sees(page, storage.folder);
}

/** Android's own screens (the file picker), read and tapped over adb. */
function systemNodes() {
  // A dump fails now and then while the screen is still moving: nothing seen.
  let xml;
  try {
    execFileSync(adb, ["shell", "uiautomator", "dump", "/sdcard/e2e-ui.xml"], { stdio: "pipe" });
    xml = execFileSync(adb, ["exec-out", "cat", "/sdcard/e2e-ui.xml"], { encoding: "utf8" });
  } catch {
    return [];
  }
  return [...xml.matchAll(/<node [^>]*>/g)].map(([node]) => {
    const attr = (name) => node.match(new RegExp(`${name}="([^"]*)"`))?.[1] ?? "";
    const [x1, y1, x2, y2] = attr("bounds").match(/\d+/g).map(Number);
    return {
      text: attr("text"),
      label: attr("content-desc"),
      id: attr("resource-id"),
      x: (x1 + x2) >> 1,
      y: (y1 + y2) >> 1,
    };
  });
}

/** Taps the system node whose text or description is `name`, once it shows;
 * with `optional`, gives up quietly after `tries` looks. */
export async function tapSystem(name, { optional = false, tries = 30 } = {}) {
  for (let i = 0; i < tries; i++) {
    const node = systemNodes().find((n) => n.text === name || n.label === name);
    if (node) {
      execFileSync(adb, ["shell", "input", "tap", String(node.x), String(node.y)]);
      return;
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  if (!optional) throw new Error(`no "${name}" on the system screen`);
}

/** Types the security key's PIN in Android's own dialog once it asks; with
 * `optional`, gives up quietly after `tries` looks. */
export async function keyPin(pin, { optional = false, tries = 60 } = {}) {
  const tap = (node) =>
    execFileSync(adb, ["shell", "input", "tap", String(node.x), String(node.y)]);
  for (let i = 0; i < tries; i++) {
    const nodes = systemNodes();
    if (nodes.some((n) => n.text === "Security key PIN")) {
      const settle = () => new Promise((done) => setTimeout(done, 700));
      tap(nodes.find((n) => n.text === "PIN"));
      await settle();
      execFileSync(adb, ["shell", "input", "text", pin]);
      await settle();
      // The keyboard moved the dialog up: its button is read again.
      tap(systemNodes().find((n) => n.id === "android:id/button1"));
      return true;
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  if (!optional) throw new Error("the security key PIN was not asked");
  return false;
}

/** Puts a file in the phone's Downloads, for the system picker to offer. */
export function pushDownload(local, name, folder = "Download") {
  execFileSync(adb, ["push", local, `/sdcard/${folder}/${name}`]);
  // The picker lists what the media index holds, which a push does not update.
  execFileSync(adb, [
    "shell",
    "content",
    "call",
    "--method",
    "scan_volume",
    "--uri",
    "content://media",
    "--arg",
    "external_primary",
  ]);
}

/** In the system picker: Downloads, then the file. */
export async function pickDownload(name) {
  const settle = () => new Promise((done) => setTimeout(done, 1500));
  await tapSystem("Show roots");
  await settle();
  await tapSystem("Downloads");
  await settle();
  await tapSystem(name);
}
