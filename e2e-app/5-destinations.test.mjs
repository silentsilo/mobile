// Backup destinations on a phone that joined: a second S3 folder added and
// filled, the versions kept changed and read back, then the destination
// removed with what it holds left in place.

import { after, before, test } from "node:test";
import { execFileSync } from "node:child_process";

import { click, close, fillStorage, joinWithCode, launch, sees, storage } from "./app.mjs";

let app;
before(async () => {
  app = await launch();
});
after(async () => {
  await close(app, "5-destinations");
});

const second = `${storage.folder}-copy`;

// The records in a folder of the bucket, read from this computer.
function recordsIn(folder) {
  const out = execFileSync(
    "curl.exe",
    [
      "-s",
      "--aws-sigv4",
      "aws:amz:us-east-1:s3",
      "--user",
      `${storage.user}:${storage.secret}`,
      `http://127.0.0.1:9200/${storage.bucket}?list-type=2&prefix=${folder}/ops/`,
    ],
    { encoding: "utf8" },
  );
  return (out.match(/<Key>/g) ?? []).length;
}

const toast = (page, text) => page.locator(".toast", { hasText: text }).first().waitFor();

test("a second destination is added, filled, and removed with its records kept", async () => {
  const { page } = app;
  await joinWithCode(page);

  await page.getByRole("tab", { name: "Silo" }).click();
  await page.getByRole("button", { name: /^Backup destinations/ }).click();
  await page.getByRole("heading", { name: "Backup destinations" }).waitFor();
  await click(page, "Add a backup destination");
  await fillStorage(page, "Add this destination", second);
  await page
    .getByRole("dialog", { name: "Fill the new destination now?" })
    .getByRole("button", { name: "Fill now" })
    .click({ timeout: 60_000 });
  await page.getByText("The destination has everything.").first().waitFor({ timeout: 120_000 });
  const filled = recordsIn(second);
  if (filled === 0) throw new Error(`nothing reached ${second}`);
  if (filled < recordsIn(storage.folder)) {
    throw new Error(`${second} holds ${filled} records, fewer than the first copy`);
  }

  const kept = page.getByLabel("Versions kept per file");
  await kept.selectOption("20");
  await sees(page, "The last 20 versions of each file are kept");
  await page.locator(".top-bar button").first().click();
  await page.getByRole("button", { name: /^Backup destinations/ }).click();
  if ((await page.getByLabel("Versions kept per file").inputValue()) !== "20") {
    throw new Error("the versions kept went back");
  }

  await page.locator(".row", { hasText: second }).getByRole("button", { name: "Remove" }).click();
  await page
    .getByRole("dialog", { name: "Remove this destination?" })
    .getByRole("button", { name: "Remove" })
    .click();
  await toast(page, "Destination removed. Nothing there was deleted.");
  // Neither in the list nor under earlier versions, once the sheet has gone.
  await page.waitForFunction((name) => !document.body.innerText.includes(name), second, {
    timeout: 10_000,
  });
  if (recordsIn(second) !== filled) throw new Error(`records went from ${second}`);
});
