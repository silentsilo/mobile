// The first phone: a silo made with this phone's key and the fingerprint, a
// recovery code written down, S3 storage, a login saved and backed up, then
// a restart and an unlock with the fingerprint, the login still there.
// Leaves the code for the second phone.

import { after, before, test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { click, close, fill, fillStorage, finger, launch, restart, sees, syncNow } from "./app.mjs";

const shared = process.env.SILENTSILO_E2E_SHARED;
let app;
before(async () => {
  app = await launch();
});
after(async () => {
  await close(app, "1-first-phone");
});

test("a new silo is backed up, survives a restart and opens with the fingerprint", async () => {
  let { page } = app;
  await click(page, "Make a new silo");
  await fill(page, "Name", "Phone silo");
  await click(page, "Continue");
  await click(page, "Create key");
  await finger(page);

  await click(page, "Make the recovery code");
  await sees(page, "There is no copy button");
  const text = await page.locator("body").innerText();
  const shown = text.slice(text.indexOf("Your recovery code"), text.indexOf("There is no copy"));
  const groups = shown.match(/\b[0-9A-Z]{4}\b/g);
  if (groups?.length !== 8) throw new Error(`expected 8 code groups, saw ${groups}`);
  writeFileSync(join(shared, "code.txt"), groups.join("-"));
  await page.getByRole("checkbox", { name: /^I wrote the code down/ }).check();
  await click(page, "Continue");

  await fillStorage(page, "Save and back up");
  await sees(page, "No passwords yet");

  await page.getByRole("button", { name: "New entry" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Login" }).click();
  await fill(page, "Name", "Codeberg");
  await page.getByRole("textbox", { name: /^Username/ }).fill("me@example.org");
  await fill(page, "Password", "correct-horse-battery");
  await click(page, "Save");
  await page.getByRole("heading", { name: "Codeberg" }).waitFor();
  await page.locator(".top-bar button").first().click();

  await syncNow(page);

  ({ page } = app = await restart(app.device));
  await finger(page);
  await page.getByRole("tab", { name: "Passwords" }).waitFor();
  await sees(page, "Codeberg");
});
