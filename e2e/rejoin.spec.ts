import { test, expect } from "./fixtures";

test("a key replaced elsewhere is set up again here with the code, keeping what was not sent", async ({
  page,
}) => {
  await page.goto("/?mock=unlocked&sync=rejoin");
  await page.getByRole("tab", { name: "Silo" }).click();
  await page.getByRole("button", { name: "Sync now" }).click();
  const again = page.getByRole("button", { name: "Set up again here" });
  await expect(again).toBeVisible({ timeout: 10_000 });
  await again.click();
  const sheet = page.getByRole("dialog");
  await expect(sheet).toBeVisible();
  const confirm = sheet.getByRole("button", { name: "Set up again" });
  await expect(confirm).toBeDisabled();
  const groups = ["ABCD", "EFGH", "JKMN", "PQRS", "TVWX", "YZ01", "2345", "6789"];
  const boxes = sheet.getByRole("textbox");
  for (const [i, group] of groups.entries()) await boxes.nth(i).fill(group);
  await expect(confirm).toBeEnabled();
  await confirm.click();
  await expect(page.getByText("2 changes made here were kept")).toBeVisible();
});
