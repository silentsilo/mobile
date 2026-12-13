// Files on a phone that joined: a file picked in Android's own picker, a
// folder made, the file renamed, moved into it, sent to the trash and
// restored; then a restart and the file still opens its page.

import { after, before, test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  click,
  close,
  finger,
  joinWithCode,
  launch,
  pickDownload,
  pushDownload,
  restart,
  sees,
  syncNow,
} from "./app.mjs";

let app;
before(async () => {
  app = await launch();
});
after(async () => {
  await close(app, "4-files");
});

const more = (page, name) => page.getByRole("button", { name: `More for ${name}` }).click();
const action = (page, name, label) =>
  page.getByRole("dialog", { name }).getByRole("button", { name: label }).click();
const row = (page, name) => page.locator("#root").getByRole("button", { name });

test("a picked file is renamed, moved, trashed and restored, and survives a restart", async () => {
  let { page } = app;
  const local = join(mkdtempSync(join(tmpdir(), "silentsilo-e2e-file-")), "lease.txt");
  writeFileSync(local, "lease, first draft\n");
  pushDownload(local, "lease.txt");
  await joinWithCode(page);

  await page.getByRole("tab", { name: "Files" }).click();
  await page.getByRole("button", { name: "Add to this folder" }).first().click();
  await click(page, "Files from this phone");
  await pickDownload("lease.txt");
  await row(page, /^lease\.txt/).waitFor();

  await page.getByRole("button", { name: "Add to this folder" }).first().click();
  await click(page, "New folder");
  await page
    .getByRole("dialog", { name: "New folder" })
    .getByPlaceholder("Folder name")
    .fill("Home");
  await page
    .getByRole("dialog", { name: "New folder" })
    .getByRole("button", { name: "Create" })
    .click();
  await row(page, "Home").first().waitFor();

  await row(page, /^lease\.txt/).click();
  await page.getByRole("heading", { name: "lease.txt" }).waitFor();
  await click(page, "Rename");
  await page.getByRole("dialog", { name: "Rename" }).getByRole("textbox").fill("lease-2026.txt");
  await page.getByRole("dialog", { name: "Rename" }).getByRole("button", { name: "Save" }).click();
  await page.getByRole("heading", { name: "lease-2026.txt" }).waitFor();
  await page.locator(".top-bar button").first().click();

  await more(page, "lease-2026.txt");
  await action(page, "lease-2026.txt", "Move to another folder");
  await page
    .getByRole("dialog", { name: "Move lease-2026.txt" })
    .getByRole("button", { name: "Home" })
    .click();
  await sees(page, "Moved.");
  await row(page, "Home").first().click();
  await row(page, /^lease-2026\.txt/).waitFor();

  await more(page, "lease-2026.txt");
  await action(page, "lease-2026.txt", "Move to trash");
  await sees(page, "Moved to the trash.");
  await page.locator(".toast-message").click();
  await page.getByRole("tab", { name: "Silo" }).click();
  await page.getByRole("button", { name: /^Trash/ }).click();
  await page.getByRole("button", { name: /^lease-2026\.txt/ }).click();
  await page
    .getByRole("dialog", { name: "lease-2026.txt" })
    .getByRole("button", { name: "Restore" })
    .click();
  await sees(page, "Restored.");
  await page.locator(".top-bar button").first().click();
  await syncNow(page);

  ({ page } = app = await restart(app.device));
  await finger(page);
  await page.getByRole("tab", { name: "Files" }).click();
  await row(page, "Home").first().click();
  await row(page, /^lease-2026\.txt/).click();
  await page.getByRole("heading", { name: "lease-2026.txt" }).waitFor();
});
