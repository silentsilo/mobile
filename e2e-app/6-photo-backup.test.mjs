// Photo backup on a phone that joined: a photo in the camera folder, photo
// access allowed in Android's own prompt, photos turned on for that folder,
// a run started by hand, and the photo arriving in the silo.

import { after, before, test } from "node:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  adb,
  close,
  joinWithCode,
  launch,
  pushDownload,
  sees,
  syncNow,
  tapSystem,
} from "./app.mjs";

let app;
before(async () => {
  app = await launch();
});
after(async () => {
  await close(app, "6-photo-backup");
});

// A 1x1 PNG, enough for the gallery to list it.
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

test("a photo in the camera folder reaches the silo", async () => {
  const { page } = app;
  const name = `e2e-photo-${Date.now()}.png`;
  const local = join(mkdtempSync(join(tmpdir(), "silentsilo-e2e-photo-")), name);
  writeFileSync(local, PNG);
  // Only this run's photo in the camera folder.
  execFileSync(adb, ["shell", "rm", "-f", "/sdcard/DCIM/Camera/e2e-photo-*"]);
  pushDownload(local, name, "DCIM/Camera");
  await joinWithCode(page);

  await page.getByRole("tab", { name: "Silo" }).click();
  await page.getByRole("button", { name: /^Phone backup/ }).click();
  await page.getByRole("switch", { name: /^Photos/ }).click();
  await page
    .getByRole("dialog", { name: "Back up your photos" })
    .getByRole("button", { name: "Continue" })
    .click();
  await tapSystem("Allow all");
  await page
    .getByRole("dialog", { name: "Photos already on this phone" })
    .getByRole("button", { name: /^All of them/ })
    .click();
  // "Remind me" is on, so Android asks about notifications next; the app
  // waits for that answer before it saves.
  await tapSystem("Allow", { optional: true, tries: 20 });
  await page.waitForFunction(
    () => document.querySelector('[role="switch"][aria-busy="true"]') === null,
    null,
    { timeout: 120_000 },
  );
  await page.getByRole("button", { name: /^Folders/ }).click();
  const folders = page.getByRole("dialog", { name: "Folders to back up" });
  await folders.getByRole("checkbox", { name: /^Camera/ }).click();
  await folders.getByRole("button", { name: "Save" }).click();
  // Turning photos on starts a run by itself; this one may find it going.
  await page.getByRole("button", { name: "Back up now" }).click();
  await sees(page, "Just now");

  // The run puts the photo in the silo's inbox; a pass takes it in.
  await page.locator(".top-bar button").first().click();
  await syncNow(page);
  await page.getByRole("tab", { name: "Files" }).click();
  await page
    .locator("#root")
    .getByRole("button", { name: /^Phone backup/ })
    .click();
  // The phone's own folder, then the kind and the month: the only folder
  // at each level here, down to the photo.
  const photo = page.getByText(name).first();
  for (let depth = 0; !(await photo.isVisible()); depth++) {
    if (depth === 4) throw new Error(`${name} is not under Phone backup`);
    await page.locator("#root .row").first().click();
    await page.waitForTimeout(1000);
  }
});
