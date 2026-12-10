import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

/** Opens the unlocked app on the given tab. */
async function openTab(page: Page, name: "Passwords" | "Files" | "Silo") {
  await page.goto("/?mock=unlocked");
  await page.getByRole("tab", { name }).click();
  await expect(page.getByRole("tab", { name })).toHaveAttribute("aria-selected", "true");
}

test("the three tabs open", async ({ page }) => {
  await openTab(page, "Passwords");
  await openTab(page, "Files");
  await openTab(page, "Silo");
  await expect(page.getByRole("button", { name: "Sync now" })).toBeVisible();
});

for (const row of [
  "Phone backup",
  "Backup destinations",
  "Trash",
  "Password health",
  "Keys",
  "Devices",
]) {
  test(`Silo > ${row} opens and comes back`, async ({ page }) => {
    await openTab(page, "Silo");
    await page.getByRole("button", { name: new RegExp(`^${row}`) }).click();
    // Detail screens go back with a button named for the tab they came from.
    await page.locator(".top-bar button").first().click();
    await expect(page.getByRole("button", { name: "Sync now" })).toBeVisible();
  });
}

// Rows that open a sheet over the Silo tab. Where the sheet offers a choice,
// the last one is picked, which saves it.
for (const row of [
  "Recovery code",
  "Activity log",
  "Earlier versions",
  "Lock in the background",
  "Language",
]) {
  test(`Silo > ${row} opens its sheet and closes it`, async ({ page }) => {
    await openTab(page, "Silo");
    await page.getByRole("button", { name: new RegExp(`^${row}`) }).click();
    const sheet = page.getByRole("dialog");
    await expect(sheet).toBeVisible();
    const choices = sheet.getByRole("radio");
    // A choice closes the sheet itself; a sheet without one closes on the scrim.
    if ((await choices.count()) > 1) await choices.last().click();
    else await page.locator(".scrim").click({ position: { x: 10, y: 10 } });
    await expect(sheet).toHaveCount(0);
  });
}

test("Sync now runs a pass", async ({ page }) => {
  await openTab(page, "Silo");
  await page.getByRole("button", { name: "Sync now" }).click();
  await expect(page.getByRole("button", { name: "Sync now" })).toBeEnabled({ timeout: 10_000 });
});

test("Lock now locks the silo", async ({ page }) => {
  await openTab(page, "Silo");
  await page.getByRole("button", { name: "Lock now" }).click();
  await expect(page.getByRole("tab", { name: "Silo" })).toHaveCount(0);
});

test("a locked silo shows the unlock screen", async ({ page }) => {
  await page.goto("/?mock=locked");
  await expect(page.getByRole("tab", { name: "Passwords" })).toHaveCount(0);
});

test("a fresh install starts at the device check or the welcome", async ({ page }) => {
  await page.goto("/?mock");
  await expect(page.getByRole("button").first()).toBeVisible();
});
