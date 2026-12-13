import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

/** Opens the unlocked app on the Files tab; `extra` adds mock flags. */
async function openFiles(page: Page, extra = "") {
  await page.goto(`/?mock=unlocked${extra}`);
  await page.getByRole("tab", { name: "Files" }).click();
  await expect(page.getByRole("button", { name: "Add to this folder" })).toBeVisible();
}

/** A row of the screen, not of a sheet still sliding away: a folder by its
 * exact name, a file by its name first. */
function row(page: Page, name: string | RegExp) {
  const screen = page.locator("#root");
  return typeof name === "string"
    ? screen.getByRole("button", { name, exact: true })
    : screen.getByRole("button", { name });
}

const toast = (page: Page) => page.locator(".toast-message");

/** Reads the toast, then taps it away: it sits over the bottom sheets. */
async function readToast(page: Page, text: string) {
  await expect(toast(page)).toContainText(text);
  await toast(page).click();
  await expect(toast(page)).toHaveCount(0);
}

/** The ⋮ menu of a row, then one of its actions. */
async function fromMenu(page: Page, name: string, action: string) {
  await page.getByRole("button", { name: `More for ${name}` }).click();
  await page.getByRole("dialog", { name }).getByRole("button", { name: action }).click();
}

async function openSiloTrash(page: Page) {
  await page.getByRole("tab", { name: "Silo" }).click();
  await page.getByRole("button", { name: /^Trash/ }).click();
  await expect(page.getByRole("heading", { name: "Trash" })).toBeVisible();
}

test("adding files from the phone puts them in the folder", async ({ page }) => {
  await openFiles(page);
  await page.getByRole("button", { name: "Add to this folder" }).click();
  await page.getByRole("button", { name: "Files from this phone" }).click();
  await expect(toast(page)).toContainText("1 file added.");
  await expect(row(page, /^Scan\.pdf/)).toBeVisible();
});

test("taking a photo adds it to the folder", async ({ page }) => {
  await openFiles(page);
  await page.getByRole("button", { name: "Add to this folder" }).click();
  await page.getByRole("button", { name: /^Take a photo/ }).click();
  await expect(toast(page)).toContainText("Photo added.");
  await expect(row(page, /^Photo \d{4}-\d\d-\d\d .*\.jpg/)).toBeVisible();
});

test("a new folder appears in the list and opens empty", async ({ page }) => {
  await openFiles(page);
  await page.getByRole("button", { name: "Add to this folder" }).click();
  await page.getByRole("button", { name: "New folder" }).click();
  const sheet = page.getByRole("dialog", { name: "New folder" });
  await sheet.getByPlaceholder("Folder name").fill("Receipts");
  await sheet.getByRole("button", { name: "Create" }).click();
  await row(page, "Receipts").click();
  await expect(page.getByText("This folder is empty")).toBeVisible();
});

test("renaming a folder from its menu shows the new name", async ({ page }) => {
  await openFiles(page);
  await fromMenu(page, "Documents", "Rename");
  const sheet = page.getByRole("dialog", { name: "Rename" });
  await sheet.getByRole("textbox").fill("Papers");
  await sheet.getByRole("button", { name: "Save" }).click();
  await expect(row(page, "Papers")).toBeVisible();
  await expect(row(page, "Documents")).toHaveCount(0);
});

test("renaming a file on its page shows the new name there and in the list", async ({ page }) => {
  await openFiles(page);
  await row(page, /^passport-scan\.pdf/).click();
  await expect(page.getByRole("heading", { name: "passport-scan.pdf" })).toBeVisible();
  await page.getByRole("button", { name: "Rename" }).click();
  const sheet = page.getByRole("dialog", { name: "Rename" });
  await sheet.getByRole("textbox").fill("passport-2026.pdf");
  await sheet.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: "passport-2026.pdf" })).toBeVisible();
  await page.locator(".top-bar button").first().click();
  await expect(row(page, /^passport-2026\.pdf/)).toBeVisible();
  await expect(row(page, /^passport-scan\.pdf/)).toHaveCount(0);
});

test("moving a file from its menu takes it out of this folder and into the other", async ({
  page,
}) => {
  await openFiles(page);
  await fromMenu(page, "passport-scan.pdf", "Move to another folder");
  await page
    .getByRole("dialog", { name: "Move passport-scan.pdf" })
    .getByRole("button", { name: "Documents" })
    .click();
  await expect(toast(page)).toContainText("Moved.");
  await expect(row(page, /^passport-scan\.pdf/)).toHaveCount(0);
  await row(page, "Documents").click();
  await expect(row(page, /^passport-scan\.pdf/)).toBeVisible();
});

test("moving a folder from its menu puts it inside the other folder", async ({ page }) => {
  await openFiles(page);
  await fromMenu(page, "Taxes 2025", "Move to another folder");
  const sheet = page.getByRole("dialog", { name: "Move Taxes 2025" });
  // A folder cannot go into itself.
  await expect(sheet.getByRole("button", { name: "Taxes 2025" })).toHaveCount(0);
  await sheet.getByRole("button", { name: "Documents" }).click();
  await expect(toast(page)).toContainText("Moved.");
  await expect(row(page, "Taxes 2025")).toHaveCount(0);
  await row(page, "Documents").click();
  await expect(row(page, "Taxes 2025")).toBeVisible();
});

test("several files selected together move in one go", async ({ page }) => {
  await openFiles(page);
  await fromMenu(page, "car-insurance.jpg", "Select several");
  await expect(page.getByText("1 selected")).toBeVisible();
  await row(page, /^lease-agreement\.pdf/).click();
  await expect(page.getByText("2 selected")).toBeVisible();
  await page.getByRole("button", { name: "Move the selection", exact: true }).click();
  await page
    .getByRole("dialog", { name: "Move 2 items" })
    .getByRole("button", { name: "Photos" })
    .click();
  await expect(toast(page)).toContainText("Moved 2 items.");
  await expect(row(page, /^car-insurance\.jpg/)).toHaveCount(0);
  await expect(row(page, /^lease-agreement\.pdf/)).toHaveCount(0);
  await row(page, "Photos").click();
  await expect(row(page, /^car-insurance\.jpg/)).toBeVisible();
  await expect(row(page, /^lease-agreement\.pdf/)).toBeVisible();
});

test("a file moved to the trash leaves the list and comes back from Trash", async ({ page }) => {
  await openFiles(page);
  await fromMenu(page, "lease-agreement.pdf", "Move to trash");
  await readToast(page, "Moved to the trash.");
  await expect(row(page, /^lease-agreement\.pdf/)).toHaveCount(0);
  await openSiloTrash(page);
  await page.getByRole("button", { name: /^lease-agreement\.pdf/ }).click();
  await page
    .getByRole("dialog", { name: "lease-agreement.pdf" })
    .getByRole("button", { name: "Restore" })
    .click();
  await expect(toast(page)).toContainText("Restored.");
  await expect(page.getByText("The trash is empty")).toBeVisible();
  await page.locator(".top-bar button").first().click();
  await page.getByRole("tab", { name: "Files" }).click();
  await expect(row(page, /^lease-agreement\.pdf/)).toBeVisible();
});

test("a folder moved to the trash comes back with Undo", async ({ page }) => {
  await openFiles(page);
  await fromMenu(page, "Photos", "Move to trash");
  await expect(toast(page)).toContainText("Moved to the trash.");
  await expect(row(page, "Photos")).toHaveCount(0);
  await page.locator(".toast").getByRole("button", { name: "Undo" }).click();
  await expect(toast(page)).toContainText("Restored.");
  await expect(row(page, "Photos")).toBeVisible();
});

test("Delete for good and Empty trash leave nothing in the trash", async ({ page }) => {
  await openFiles(page);
  await fromMenu(page, "car-insurance.jpg", "Move to trash");
  await readToast(page, "Moved to the trash.");
  await expect(row(page, /^car-insurance\.jpg/)).toHaveCount(0);
  await fromMenu(page, "passport-scan.pdf", "Move to trash");
  await readToast(page, "Moved to the trash.");
  await expect(row(page, /^passport-scan\.pdf/)).toHaveCount(0);
  await openSiloTrash(page);
  await page.getByRole("button", { name: /^car-insurance\.jpg/ }).click();
  await page
    .getByRole("dialog", { name: "car-insurance.jpg" })
    .getByRole("button", { name: "Delete for good" })
    .click();
  await readToast(page, "Deleted for good.");
  await expect(page.getByRole("button", { name: /^car-insurance\.jpg/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /^passport-scan\.pdf/ })).toBeVisible();
  await page.getByRole("button", { name: "Empty trash" }).click();
  await page
    .getByRole("dialog", { name: "Empty trash?" })
    .getByRole("button", { name: "Empty trash" })
    .click();
  await expect(toast(page)).toContainText("Trash emptied.");
  await expect(page.getByText("The trash is empty")).toBeVisible();
});

test("a photo left from an interrupted import is added from the notice", async ({ page }) => {
  await openFiles(page, "&leftphotos");
  await expect(page.getByText("A photo taken earlier was not added.")).toBeVisible();
  await page.getByRole("button", { name: "Add here" }).click();
  await expect(toast(page)).toContainText("Photo added.");
  await expect(page.getByText("A photo taken earlier was not added.")).toHaveCount(0);
  await expect(row(page, /^Photo \d{4}-\d\d-\d\d .*\.jpg/)).toBeVisible();
});

test("a photo left from an interrupted import, deleted, is not offered again", async ({ page }) => {
  await openFiles(page, "&leftphotos");
  await expect(page.getByText("A photo taken earlier was not added.")).toBeVisible();
  await page.getByRole("button", { name: "Delete", exact: true }).click();
  await expect(page.getByText("A photo taken earlier was not added.")).toHaveCount(0);
  // The Files tab asks again when it opens.
  await page.getByRole("tab", { name: "Silo" }).click();
  await page.getByRole("tab", { name: "Files" }).click();
  await expect(row(page, /^car-insurance\.jpg/)).toBeVisible();
  await expect(page.getByText("A photo taken earlier was not added.")).toHaveCount(0);
  await expect(row(page, /^Photo \d{4}/)).toHaveCount(0);
});

test("a file shared from another app is saved in the chosen folder", async ({ page }) => {
  await page.goto("/?mock=unlocked&shared");
  await expect(page.getByRole("heading", { name: "Save to the silo" })).toBeVisible();
  await expect(page.getByText(/^boarding-pass\.pdf/)).toBeVisible();
  await page.getByRole("button", { name: "Documents" }).click();
  await page.getByRole("button", { name: "Save in Documents" }).click();
  await expect(toast(page)).toContainText("1 file added.");
  await page.getByRole("tab", { name: "Files" }).click();
  await row(page, "Documents").click();
  await expect(row(page, /^boarding-pass\.pdf/)).toBeVisible();
});

test("declining a shared file opens the silo and does not offer it again", async ({ page }) => {
  await page.goto("/?mock=unlocked&shared");
  await expect(page.getByRole("heading", { name: "Save to the silo" })).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("tab", { name: "Files" })).toBeVisible();
  // Coming back to the app asks for shared files again.
  const asked = page.waitForEvent("console", (m) => m.text() === "[mock-call] files_take_shared");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await asked;
  await page.getByRole("tab", { name: "Files" }).click();
  await expect(page.getByRole("button", { name: "Add to this folder" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Save to the silo" })).toHaveCount(0);
});

test("a shared file goes to Phone backup without unlocking", async ({ page }) => {
  await page.goto("/?mock=locked&nophonekey&password&sender&shared");
  const notice = page.getByText(/^Unlock to choose where the shared file goes/);
  await expect(notice).toBeVisible();
  // The password sheet opens by itself; closed, the other ways show.
  await expect(page.getByRole("dialog", { name: "Unlock password" })).toBeVisible();
  await page.locator(".scrim").click({ position: { x: 10, y: 10 } });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Send without unlocking" }).click();
  await expect(notice).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Send without unlocking" })).toHaveCount(0);
  // Still locked.
  await expect(page.getByRole("button", { name: "Unlock" })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Files" })).toHaveCount(0);
});

test("a file's page saves it to the phone", async ({ page }) => {
  await openFiles(page);
  await row(page, /^car-insurance\.jpg/).click();
  await page.getByRole("button", { name: "Save to phone" }).click();
  await expect(
    page.getByRole("status").getByText(/^Getting car-insurance\.jpg ready/),
  ).toBeVisible();
  await expect(toast(page)).toContainText("Saved on this phone.", { timeout: 10_000 });
});

test("Preview shows the picture and hands it to another app", async ({ page }) => {
  await openFiles(page);
  await row(page, /^car-insurance\.jpg/).click();
  await page.locator(".file-actions").getByRole("button", { name: "Preview" }).click();
  await expect(page.getByRole("img", { name: "car-insurance.jpg" })).toBeVisible();
  await page.getByRole("button", { name: "Open with another app" }).click();
  await page
    .getByRole("dialog", { name: "car-insurance.jpg" })
    .getByRole("button", { name: "Open with another app" })
    .click();
  const getting = page.getByRole("status").getByText(/^Getting car-insurance\.jpg ready/);
  await expect(getting).toBeVisible();
  await expect(getting).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByRole("img", { name: "car-insurance.jpg" })).toBeVisible();
});

test("an earlier version is saved to the phone and then restored", async ({ page }) => {
  await openFiles(page);
  await row(page, /^lease-agreement\.pdf/).click();
  await page.getByRole("button", { name: /Desk/ }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText(/^Desk/)).toBeVisible();
  await sheet.getByRole("button", { name: "Save to phone" }).click();
  await readToast(page, "Saved on this phone.");
  await sheet.getByRole("button", { name: "Restore this version" }).click();
  await sheet.getByRole("button", { name: "Restore", exact: true }).click();
  await expect(toast(page)).toContainText("Version restored.");
  await expect(sheet).toHaveCount(0);
});
