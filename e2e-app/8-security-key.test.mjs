// A security key, which on the emulator is core's software one (the e2e
// build's): added under Keys on a phone that joined, used to open the silo
// after a lock, then the only thing a fresh phone needs to join.

import { after, before, test } from "node:test";
import { execFileSync } from "node:child_process";

import {
  PKG,
  adb,
  click,
  close,
  fillStorage,
  finger,
  joinWithCode,
  keyPin,
  launch,
  sees,
  storage,
  syncNow,
} from "./app.mjs";

let app;
before(async () => {
  app = await launch();
});
after(async () => {
  await close(app, "8-security-key");
});

test("a security key added on one phone opens the silo and lets another join", async () => {
  let { page } = app;
  await joinWithCode(page);

  await page.getByRole("tab", { name: "Silo" }).click();
  await page.getByRole("button", { name: /^Keys/ }).click();
  await click(page, "Add security key");
  const add = page.getByRole("dialog", { name: "Add a security key" });
  await add.getByLabel("Name this key").fill("Desk key");
  await add.getByRole("button", { name: "Continue" }).click();
  // The key's PIN, which the e2e build's key has, as the phone requires.
  await keyPin("1234");
  await add.waitFor({ state: "detached", timeout: 60_000 });
  await page.getByRole("button", { name: "Options for Desk key" }).waitFor();
  await page.locator(".top-bar button").first().click();
  await syncNow(page);

  // Locked, then opened with the key alone.
  await click(page, "Lock now");
  const password = page.getByRole("dialog", { name: "Unlock password" });
  if (await password.isVisible({ timeout: 5000 }).catch(() => false)) {
    await page.locator(".scrim").click({ position: { x: 10, y: 10 } });
  }
  await click(page, "Use security key");
  await keyPin("1234", { optional: true, tries: 20 });
  await page.getByRole("tab", { name: "Passwords" }).waitFor({ timeout: 60_000 });
  await sees(page, "Codeberg");

  // A fresh phone: nothing but the storage and the key.
  await app.device.close();
  execFileSync(adb, ["shell", "pm", "clear", PKG]);
  ({ page } = app = await launch());
  await click(page, "Set up from backup storage");
  await fillStorage(page, "Continue");
  await page
    .getByRole("button", { name: /security key/i })
    .first()
    .click({ timeout: 60_000 });
  await keyPin("1234", { optional: true, tries: 20 });
  await page.getByRole("button", { name: "Create key", exact: true }).click({ timeout: 120_000 });
  await finger(page);
  await page.getByRole("tab", { name: "Passwords" }).waitFor();
  await sees(page, storage.folder);
  await sees(page, "Codeberg");
});
