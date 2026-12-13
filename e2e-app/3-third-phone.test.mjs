// The third phone: joins with the unlock password the second phone set, no
// recovery code and no key of its own, sees both phones' logins, then locks
// and opens again with the password.

import { after, before, test } from "node:test";

import { UNLOCK_PASSWORD, click, close, fill, fillStorage, launch, sees, storage } from "./app.mjs";

let app;
before(async () => {
  app = await launch();
});
after(async () => {
  await close(app, "3-third-phone");
});

test("a third phone joins with the unlock password and opens with it after a lock", async () => {
  const { page } = app;
  await click(page, "Set up from backup storage");
  await fillStorage(page, "Continue");
  await fill(page, "Unlock password", "not-the-password");
  await click(page, "Continue");
  // Argon2 at 256 MiB on translated arm64: tens of seconds on a busy machine.
  await page
    .getByText("That password does not open this silo.")
    .first()
    .waitFor({ timeout: 120_000 });
  await fill(page, "Unlock password", UNLOCK_PASSWORD);
  await click(page, "Continue");
  await page.getByRole("button", { name: "Not now", exact: true }).click({ timeout: 120_000 });
  await page.getByRole("tab", { name: "Passwords" }).waitFor();
  await sees(page, storage.folder);
  await sees(page, "Codeberg");
  await sees(page, "Forgejo");

  await page.getByRole("tab", { name: "Silo" }).click();
  await click(page, "Lock now");
  await fill(page, "Unlock password", UNLOCK_PASSWORD);
  await page.keyboard.press("Enter");
  await page.getByRole("tab", { name: "Passwords" }).waitFor({ timeout: 120_000 });
  await sees(page, "Forgejo");
});
