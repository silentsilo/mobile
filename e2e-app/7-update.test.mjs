// Updating over the release in the store: a silo made on that release, then
// this build installed over it. The old build is the store release's commit
// built in debug (SILENTSILO_E2E_OLD_APK): Play signs the store copy with
// its own key, which no debug build can match, and Android refuses an
// update under another signature. The silo must open with the same
// fingerprint key, keep what it held and go on syncing.

import { after, before, test } from "node:test";
import { execFileSync } from "node:child_process";

import {
  PKG,
  adb,
  click,
  close,
  fill,
  fillStorage,
  finger,
  launch,
  restart,
  sees,
  storage,
  syncNow,
} from "./app.mjs";

const old = process.env.SILENTSILO_E2E_OLD_APK;
const current = process.env.SILENTSILO_E2E_APK;
const folder = `${storage.folder}-update`;

let app;
before(async () => {
  if (!old) return;
  try {
    execFileSync(adb, ["uninstall", PKG], { stdio: "pipe" });
  } catch {}
  execFileSync(adb, ["install", old]);
  app = await launch();
});
after(async () => {
  await close(app, "7-update");
});

async function newLogin(page, name) {
  await page.getByRole("tab", { name: "Passwords" }).click();
  await page.getByRole("button", { name: "New entry" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Login" }).click();
  await fill(page, "Name", name);
  await page.getByRole("textbox", { name: /^Username/ }).fill("me@example.org");
  await fill(page, "Password", "update-test-password");
  await click(page, "Save");
  await page.getByRole("heading", { name }).waitFor();
  await page.locator(".top-bar button").first().click();
}

test(
  "a silo made on the store release opens and syncs after the update",
  { skip: !old && "SILENTSILO_E2E_OLD_APK is not set" },
  async () => {
    let { page } = app;
    await click(page, "Make a new silo");
    await fill(page, "Name", "Update silo");
    await click(page, "Continue");
    await click(page, "Create key");
    await finger(page);
    await click(page, "Make the recovery code");
    await sees(page, "There is no copy button");
    await page.getByRole("checkbox", { name: /^I wrote the code down/ }).check();
    await click(page, "Continue");
    await fillStorage(page, "Save and back up", folder);
    await sees(page, "No passwords yet");
    await newLogin(page, "Before the update");
    await syncNow(page);
    await app.device.close();

    // Installed over it, as the store does: data, keys and settings kept.
    execFileSync(adb, ["install", "-r", current]);
    ({ page } = app = await launch());
    await finger(page);
    await page.getByRole("tab", { name: "Passwords" }).waitFor();
    await sees(page, "Before the update");
    await newLogin(page, "After the update");
    await syncNow(page);

    ({ page } = app = await restart(app.device));
    await finger(page);
    await page.getByRole("tab", { name: "Passwords" }).waitFor();
    await sees(page, "Before the update");
    await sees(page, "After the update");
  },
);
