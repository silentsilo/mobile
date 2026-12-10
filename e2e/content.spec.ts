import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

async function openTab(page: Page, name: "Passwords" | "Files") {
  await page.goto("/?mock=unlocked");
  await page.getByRole("tab", { name }).click();
}

test("a password entry opens and comes back", async ({ page }) => {
  await openTab(page, "Passwords");
  await page
    .getByRole("button", { name: /GitHub/ })
    .first()
    .click();
  await expect(page.getByRole("button", { name: "Edit" })).toBeVisible();
  await page.getByRole("button", { name: "Show Password" }).click();
  await page.locator(".top-bar button").first().click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeVisible();
});

test("copying a password from the list keeps the list", async ({ page }) => {
  await openTab(page, "Passwords");
  await page.getByRole("button", { name: "Copy the GitHub password" }).click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeVisible();
});

test("New entry opens the editor", async ({ page }) => {
  await openTab(page, "Passwords");
  await page.getByRole("button", { name: "New entry" }).click();
  await expect(page.getByRole("textbox").first()).toBeVisible();
});

test("Recently deleted opens and closes", async ({ page }) => {
  await openTab(page, "Passwords");
  await page.getByRole("button", { name: "Recently deleted" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
  await page.locator(".scrim").click({ position: { x: 10, y: 10 } });
  await expect(page.getByRole("dialog")).toHaveCount(0);
});

test("a folder opens and comes back", async ({ page }) => {
  await openTab(page, "Files");
  await page.getByRole("button", { name: "Documents", exact: true }).click();
  await page.locator(".top-bar button").first().click();
  await expect(page.getByRole("button", { name: "Add to this folder" })).toBeVisible();
});

test("a file opens its details", async ({ page }) => {
  await openTab(page, "Files");
  await page.getByRole("button", { name: /^lease-agreement\.pdf/ }).click();
  await expect(page.getByRole("button", { name: "Preview" })).toBeVisible();
  await expect(page.getByText("Earlier versions")).toBeVisible();
});

test("a file's menu opens", async ({ page }) => {
  await openTab(page, "Files");
  await page.getByRole("button", { name: "More for passport-scan.pdf" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});

test("sorting and favourites switch", async ({ page }) => {
  await openTab(page, "Files");
  await page.getByRole("button", { name: /^Sorted by name/ }).click();
  await page.getByRole("button", { name: "Show favourites only" }).click();
  await expect(page.getByRole("button", { name: "Add to this folder" })).toBeVisible();
});

test("Add to this folder offers its choices", async ({ page }) => {
  await openTab(page, "Files");
  await page.getByRole("button", { name: "Add to this folder" }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
});
