// The second phone: joins the first phone's silo from its storage with the
// recovery code, gets its own key, sees the first phone's login and adds
// one of its own, and sets an unlock password; both backed up for the
// third phone.

import { after, before, test } from "node:test";

import { UNLOCK_PASSWORD, click, fill, joinWithCode, launch, sees, syncNow } from "./app.mjs";

let app;
before(async () => {
  app = await launch();
});
after(async () => {
  await app?.device.close();
});

test("a second phone joins with the recovery code and sees the first phone's login", async () => {
  const { page } = app;
  await joinWithCode(page);
  await sees(page, "Codeberg");

  await page.getByRole("button", { name: "New entry" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Login" }).click();
  await fill(page, "Name", "Forgejo");
  await page.getByRole("textbox", { name: /^Username/ }).fill("second@example.org");
  await fill(page, "Password", "staple-battery-horse");
  await click(page, "Save");
  await page.getByRole("heading", { name: "Forgejo" }).waitFor();
  await page.locator(".top-bar button").first().click();

  await page.getByRole("tab", { name: "Silo" }).click();
  await page.getByRole("button", { name: /^Keys/ }).click();
  await page.getByRole("button", { name: /Unlock password.*Add a password/ }).click();
  await fill(page, "New unlock password", UNLOCK_PASSWORD);
  await sees(page, "Hard enough to guess.");
  await fill(page, "Type it again", UNLOCK_PASSWORD);
  await click(page, "Use this password");
  await page.getByRole("button", { name: /Unlock password.*Set on/ }).waitFor();
  await page.locator(".top-bar button").first().click();
  await syncNow(page);
});
