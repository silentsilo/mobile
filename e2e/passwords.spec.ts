import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

// Every entry in the mock silo has this password.
const SAMPLE_PASSWORD = "k7Tq9mRzLv4ePx2Wn8Hc";

async function openPasswords(page: Page, query = "") {
  await page.goto(`/?mock=unlocked${query}`);
  await page.getByRole("tab", { name: "Passwords" }).click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeVisible();
}

/** Opens an entry from the list by its name. */
async function openEntry(page: Page, name: string) {
  await page.locator(".row-main").filter({ hasText: name }).click();
  await expect(page.getByRole("heading", { name })).toBeVisible();
}

/** The back button of a detail screen. */
async function back(page: Page) {
  await page.locator(".top-bar button").first().click();
}

const toast = (page: Page) => page.getByRole("status").filter({ has: page.locator(".toast") });
const listRow = (page: Page, name: string) => page.locator(".row-main").filter({ hasText: name });
const attachButton = (page: Page) => page.getByRole("button", { name: "Attach a file" });
// A value on the entry screen; the list stays mounted under it.
const fieldValue = (page: Page, value: string) =>
  page
    .locator(".field-value")
    .filter({ hasText: new RegExp(`^${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`) });

test("a new login is saved and shows in the list", async ({ page }) => {
  await openPasswords(page);
  const search = page.getByRole("textbox", { name: "Search passwords" });
  await expect(search).toHaveAttribute("placeholder", "Search 7 entries");
  await page.getByRole("button", { name: "New entry" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Login" }).click();
  await expect(page.getByText("New login")).toBeVisible();
  await page.getByLabel("Name", { exact: true }).fill("Codeberg");
  await page.getByRole("textbox", { name: /^Username/ }).fill("me@example.org");
  await page.getByLabel("Password", { exact: true }).fill("correct-horse-battery");
  await page.getByLabel("Website").fill("https://codeberg.org");
  await page.getByRole("button", { name: "Save" }).click();

  await expect(page.getByRole("heading", { name: "Codeberg" })).toBeVisible();
  await expect(fieldValue(page, "me@example.org")).toBeVisible();
  await expect(page.getByText("codeberg.org", { exact: true })).toBeVisible();
  await back(page);
  await expect(listRow(page, "Codeberg")).toBeVisible();
  await expect(search).toHaveAttribute("placeholder", "Search 8 entries");
});

test("saving an entry without a name asks for one and saves nothing", async ({ page }) => {
  await openPasswords(page);
  await page.getByRole("button", { name: "New entry" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Note" }).click();
  await expect(page.getByText("New note")).toBeVisible();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("alert")).toHaveText("Give the entry a name.");
  await page.getByLabel("Name", { exact: true }).fill("Wi-Fi at home");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(listRow(page, "Wi-Fi at home")).toHaveCount(0);
});

test("editing an entry keeps the old version, which can be restored", async ({ page }) => {
  await openPasswords(page);
  await openEntry(page, "Namecheap");
  await page.getByRole("button", { name: "Edit" }).click();
  await expect(page.getByText("Edit entry")).toBeVisible();
  await page.getByRole("textbox", { name: /^Username/ }).fill("new-handle");
  await page.getByRole("button", { name: "Save" }).click();

  await expect(page.getByRole("heading", { name: "Namecheap" })).toBeVisible();
  await expect(fieldValue(page, "new-handle")).toBeVisible();
  const history = page.getByRole("button", { name: "Earlier versions (1)" });
  await history.click();
  await expect(history).toHaveAttribute("aria-expanded", "true");
  await expect(page.getByText("Next change: Username")).toBeVisible();
  await page.getByRole("button", { name: "Restore" }).click();
  await expect(toast(page)).toContainText("Restored. The version it replaced is in the history.");
  await expect(fieldValue(page, "you-example")).toBeVisible();
  await expect(fieldValue(page, "new-handle")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Earlier versions (2)" })).toBeVisible();
});

test("an edit then cancel leaves the entry as it was", async ({ page }) => {
  await openPasswords(page);
  await openEntry(page, "Nextcloud");
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("textbox", { name: /^Username/ }).fill("someone-else");
  await page.getByRole("button", { name: "Cancel" }).click();
  await expect(page.getByRole("heading", { name: "Nextcloud" })).toBeVisible();
  await expect(page.getByText("someone-else")).toHaveCount(0);
  await expect(fieldValue(page, "you")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Earlier versions/ })).toHaveCount(0);
});

test("an entry deleted from the editor goes to Recently deleted and can be put back", async ({
  page,
}) => {
  await openPasswords(page);
  await openEntry(page, "Nextcloud");
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Delete entry" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: "Delete Nextcloud for good?" })).toBeVisible();
  await sheet.getByRole("button", { name: "Delete for good" }).click();

  await expect(toast(page)).toContainText("Entry deleted for good.");
  await expect(listRow(page, "Nextcloud")).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Search passwords" })).toHaveAttribute(
    "placeholder",
    "Search 6 entries",
  );

  await page.getByRole("button", { name: "Recently deleted" }).click();
  const trash = page.getByRole("dialog");
  await expect(trash.getByText("Nextcloud")).toBeVisible();
  await expect(trash.getByText(/^you · Deleted /)).toBeVisible();
  await trash.getByRole("button", { name: "Put back: Nextcloud" }).click();
  await expect(toast(page)).toContainText("“Nextcloud” is back in Passwords.");
  await expect(trash.getByText("Nothing was deleted in the last 30 days.")).toBeVisible();
  await trash.getByRole("button", { name: "Close" }).click();
  await expect(listRow(page, "Nextcloud")).toBeVisible();
});

test("a long press selects entries and the bar deletes them", async ({ page }) => {
  await openPasswords(page);
  await listRow(page, "Namecheap").hover();
  await page.mouse.down();
  await expect(page.getByText("1 selected")).toBeVisible();
  await page.mouse.up();
  await listRow(page, "Home router").click();
  await expect(page.getByText("2 selected")).toBeVisible();
  await expect(listRow(page, "Home router")).toHaveAttribute("aria-pressed", "true");

  await page.getByRole("button", { name: "Delete the selected entries" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: "Delete 2 entries?" })).toBeVisible();
  await sheet.getByRole("button", { name: "Delete 2 entries" }).click();
  await expect(toast(page)).toContainText("2 entries deleted");
  await expect(listRow(page, "Namecheap")).toHaveCount(0);
  await expect(listRow(page, "Home router")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "New entry" })).toBeVisible();
});

test("starring an entry adds it to Favourites", async ({ page }) => {
  await openPasswords(page);
  const favourites = page.getByRole("tab", { name: /Favourites/ });
  await expect(favourites).toContainText("2");
  await openEntry(page, "Hetzner Cloud");
  const star = page.getByRole("button", { name: "Add to favourites" });
  await expect(star).toHaveAttribute("aria-pressed", "false");
  await star.click();
  const unstar = page.getByRole("button", { name: "Remove from favourites" });
  await expect(unstar).toHaveAttribute("aria-pressed", "true");
  // A star is not an edit: no earlier version is kept for it.
  await expect(page.getByRole("button", { name: /^Earlier versions/ })).toHaveCount(0);
  await back(page);

  await expect(favourites).toContainText("3");
  await favourites.click();
  await expect(page.locator(".row-main")).toHaveCount(3);
  await expect(listRow(page, "Hetzner Cloud")).toBeVisible();
  await expect(listRow(page, "Namecheap")).toHaveCount(0);
});

test("unstarring the last favourites leaves the full list showing", async ({ page }) => {
  await openPasswords(page);
  for (const name of ["GitHub", "Revolut"]) {
    await openEntry(page, name);
    await page.getByRole("button", { name: "Remove from favourites" }).click();
    await expect(page.getByRole("button", { name: "Add to favourites" })).toBeVisible();
    await back(page);
  }
  await expect(page.getByRole("tab", { name: /Favourites/ })).toHaveCount(0);
  await expect(page.locator(".row-main")).toHaveCount(7);
});

test("search narrows the list and says when nothing matches", async ({ page }) => {
  await openPasswords(page);
  const search = page.getByRole("textbox", { name: "Search passwords" });
  await search.fill("proton");
  await expect(page.locator(".row-main")).toHaveCount(1);
  await expect(listRow(page, "Proton Mail")).toBeVisible();
  // The username is searched too.
  await search.fill("admin");
  await expect(page.locator(".row-main")).toHaveCount(1);
  await expect(listRow(page, "Home router")).toBeVisible();
  await search.fill("no such site");
  await expect(page.getByText("Nothing matches")).toBeVisible();
  await expect(page.getByRole("button", { name: "Recently deleted" })).toHaveCount(0);
  await search.fill("");
  await expect(page.locator(".row-main")).toHaveCount(7);
});

test("a category chip shows only that category", async ({ page }) => {
  await openPasswords(page);
  await page.getByRole("tab", { name: /Development/ }).click();
  await expect(page.locator(".row-main")).toHaveCount(2);
  await expect(listRow(page, "GitHub")).toBeVisible();
  await expect(listRow(page, "Hetzner Cloud")).toBeVisible();
  await page.getByRole("tab", { name: /^All/ }).click();
  await expect(page.locator(".row-main")).toHaveCount(7);
});

test("a new entry made from a category starts in that category", async ({ page }) => {
  await openPasswords(page);
  await page.getByRole("tab", { name: /Banking/ }).click();
  await page.getByRole("button", { name: "New entry" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Card" }).click();
  await expect(page.getByText("New card")).toBeVisible();
  await expect(page.getByLabel("Category")).toHaveValue("Banking");
  await page.getByLabel("Name", { exact: true }).fill("Visa");
  await page.getByLabel("Cardholder").fill("Sam Example");
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: "Visa" })).toBeVisible();
  await expect(fieldValue(page, "Sam Example")).toBeVisible();
  await back(page);
  await expect(page.getByRole("tab", { name: /Banking/ })).toContainText("2");
});

test("the generator fills the password, and the saved entry shows it", async ({ page }) => {
  await openPasswords(page);
  await page.getByRole("button", { name: "New entry" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Login" }).click();
  await page.getByLabel("Name", { exact: true }).fill("Mastodon");
  await page.getByRole("button", { name: "Generate a password" }).click();

  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: "Generate a password" })).toBeVisible();
  const value = sheet.locator(".mono");
  const first = await value.textContent();
  await sheet.getByRole("button", { name: "Generate another" }).click();
  await expect(value).not.toHaveText(first ?? "");
  await sheet.getByRole("tab", { name: "Words" }).click();
  await expect(value).toHaveText(/^\S+(-\S+){4,}$/);
  const chosen = (await value.textContent()) ?? "";
  await sheet.getByRole("button", { name: "Use this password" }).click();
  await expect(sheet).toHaveCount(0);

  const field = page.getByLabel("Password", { exact: true });
  await expect(field).toHaveValue(chosen);
  // The generated password is shown, so it can be read before saving.
  await expect(field).toHaveAttribute("type", "text");
  await page.getByRole("button", { name: "Save" }).click();

  await expect(page.getByRole("heading", { name: "Mastodon" })).toBeVisible();
  await expect(page.getByText(chosen)).toHaveCount(0);
  await page.getByRole("button", { name: "Show Password" }).click();
  await expect(page.getByText(chosen)).toBeVisible();
  await page.getByRole("button", { name: "Hide Password" }).click();
  await expect(page.getByText(chosen)).toHaveCount(0);
});

test("the username generator fills the username", async ({ page }) => {
  await openPasswords(page);
  await page.getByRole("button", { name: "New entry" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Login" }).click();
  const username = page.getByRole("textbox", { name: /^Username/ });
  await expect(username).toHaveValue("");
  await page.getByRole("button", { name: "Generate a username" }).click();
  await expect(username).not.toHaveValue("");
});

test("copying from the list and from an entry says what was copied", async ({ page }) => {
  await openPasswords(page);
  await page.getByRole("button", { name: "Copy the Proton Mail password" }).click();
  await expect(toast(page)).toContainText("Password copied.");

  await openEntry(page, "GitHub");
  await page.getByRole("button", { name: "Copy Username" }).click();
  await expect(toast(page)).toContainText("Username copied.");
  await page.getByRole("button", { name: "Copy Password" }).click();
  await expect(toast(page)).toContainText("Password copied.");
  await expect(page.getByText(/^\d{3} \d{3}$/)).toBeVisible();
  await page.getByRole("button", { name: "Copy one-time code" }).click();
  await expect(toast(page)).toContainText("One-time code copied.");
});

test("an entry set to ask first hides its secrets until confirmed", async ({ page }) => {
  await openPasswords(page);
  await openEntry(page, "GitHub");
  await page.getByRole("button", { name: "Edit" }).click();
  const ask = page.getByRole("checkbox", { name: /Ask for my fingerprint or face/ });
  await ask.check();
  await page.getByRole("button", { name: "Save" }).click();

  await expect(page.getByRole("heading", { name: "GitHub" })).toBeVisible();
  await expect(page.getByText("••• •••")).toBeVisible();
  await expect(page.getByText(SAMPLE_PASSWORD)).toHaveCount(0);
  await page.getByRole("button", { name: "Show Password" }).click();
  await expect(page.getByText(SAMPLE_PASSWORD)).toBeVisible();
  await expect(page.getByText(/^\d{3} \d{3}$/)).toBeVisible();
});

test("a file attached in the editor is listed on the saved entry", async ({ page }) => {
  await openPasswords(page);
  await openEntry(page, "Proton Mail");
  await expect(page.getByText("Attached files")).toHaveCount(0);
  await page.getByRole("button", { name: "Edit" }).click();
  await attachButton(page).click();
  await expect(page.getByRole("button", { name: "Remove Scan.pdf" })).toBeVisible();
  await page.getByRole("button", { name: "Save" }).click();

  await expect(page.getByRole("heading", { name: "Proton Mail" })).toBeVisible();
  await expect(page.getByText("Attached files")).toBeVisible();
  await expect(page.getByRole("button", { name: /^Scan\.pdf/ })).toBeVisible();
  await back(page);
  await expect(listRow(page, "Proton Mail").getByLabel("Has attached files")).toBeVisible();
});

test("a file attached and removed before saving is not kept", async ({ page }) => {
  await openPasswords(page);
  await openEntry(page, "Proton Mail");
  await page.getByRole("button", { name: "Edit" }).click();
  await attachButton(page).click();
  await page.getByRole("button", { name: "Remove Scan.pdf" }).click();
  await expect(page.getByText("Scan.pdf")).toHaveCount(0);
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: "Proton Mail" })).toBeVisible();
  await expect(page.getByText("Attached files")).toHaveCount(0);
});

test("removing an attached file and saving takes it off the entry", async ({ page }) => {
  await openPasswords(page);
  await openEntry(page, "Revolut");
  await expect(page.getByRole("button", { name: /^card\.pdf/ })).toBeVisible();
  await page.getByRole("button", { name: "Edit" }).click();
  await page.getByRole("button", { name: "Remove card.pdf" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await expect(page.getByRole("heading", { name: "Revolut" })).toBeVisible();
  await expect(page.getByText("card.pdf")).toHaveCount(0);
  await back(page);
  await expect(listRow(page, "Revolut").getByLabel("Has attached files")).toHaveCount(0);
});

test("an attached file is saved to the phone from the entry", async ({ page }) => {
  await openPasswords(page);
  await openEntry(page, "Revolut");
  await page.getByRole("button", { name: /^card\.pdf/ }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByRole("heading", { name: "card.pdf" })).toBeVisible();
  await sheet.getByRole("button", { name: "Save to phone" }).click();
  await expect(page.getByText("Getting it ready…")).toBeVisible();
  await expect(toast(page)).toContainText("Saved on this phone.");
  await expect(page.getByText("Getting it ready…")).toHaveCount(0);
});

/** Opens Password health from the Silo tab. */
async function openHealth(page: Page, query = "") {
  await page.goto(`/?mock=unlocked${query}`);
  await page.getByRole("tab", { name: "Silo" }).click();
  await page.getByRole("button", { name: /^Password health/ }).click();
  await expect(page.getByRole("heading", { name: "Password health" })).toBeVisible();
}

test("Password health lists the reused password and opens an entry it names", async ({ page }) => {
  await openHealth(page);
  const reused = page.getByRole("button", { name: /1 password is used more than once/ });
  await expect(reused).toBeVisible();
  await expect(page.getByRole("button", { name: /could have a two-factor code/ })).toBeVisible();
  await reused.click();
  // High findings cannot be set aside.
  await expect(page.getByRole("button", { name: "Ignore" })).toHaveCount(0);
  await page.getByRole("button", { name: /^Home router/ }).click();
  await expect(page.getByRole("heading", { name: "Home router" })).toBeVisible();
});

test("Password health sets a finding aside and shows it again", async ({ page }) => {
  await openHealth(page);
  const twoFactor = page.getByRole("button", { name: /could have a two-factor code/ });
  await twoFactor.click();
  await page.getByRole("button", { name: "Ignore" }).click();
  await expect(twoFactor).toHaveCount(0);
  const ignored = page.getByRole("button", { name: "Ignored (1)" });
  await ignored.click();
  // It comes back still open, with its button to show it again.
  await expect(twoFactor).toBeVisible();
  await page.getByRole("button", { name: "Show again" }).click();
  await expect(page.getByRole("button", { name: /^Ignored/ })).toHaveCount(0);
  await expect(twoFactor).toBeVisible();
});

test("the breach check reports a clean result", async ({ page }) => {
  await openHealth(page);
  await page.getByRole("button", { name: "Check now" }).click();
  await expect(
    page.getByText("None of the 1 distinct password checked appears in known breaches."),
  ).toBeVisible();
});

test("the breach check flags a leaked password as a finding", async ({ page }) => {
  await openHealth(page, "&pwned");
  await page.getByRole("button", { name: "Check now" }).click();
  await expect(
    page.getByText(
      "1 password appears in breached data. Change each on the site first, then here.",
    ),
  ).toBeVisible();
  const finding = page.getByRole("button", { name: /^1 password appears in breached data/ });
  await finding.click();
  await expect(page.getByRole("button", { name: /^GitHub.*seen 3,861 times/ })).toBeVisible();
});

test("files search finds a file across the silo", async ({ page }) => {
  await page.goto("/?mock=unlocked");
  await page.getByRole("tab", { name: "Files" }).click();
  await page.getByRole("textbox", { name: "Search the silo" }).fill("lease");
  const hit = page.getByRole("button", { name: /^lease-agreement\.pdf/ });
  await expect(hit).toContainText("/Documents");
  await expect(page.getByRole("button", { name: /^car-insurance\.jpg/ })).toHaveCount(0);
  await page.getByRole("textbox", { name: "Search the silo" }).fill("nothing like it");
  await expect(page.getByText("Nothing in the silo matches")).toBeVisible();
});

test("starring a file puts it under favourites", async ({ page }) => {
  await page.goto("/?mock=unlocked");
  await page.getByRole("tab", { name: "Files" }).click();
  await page.getByRole("button", { name: "More for passport-scan.pdf" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Add to favourites" }).click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await page.getByRole("button", { name: "Show favourites only" }).click();
  await expect(page.getByRole("button", { name: /^passport-scan\.pdf/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /^lease-agreement\.pdf/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Show favourites only" }).click();
  await page.getByRole("button", { name: "More for passport-scan.pdf" }).click();
  await expect(
    page.getByRole("dialog").getByRole("button", { name: "Remove from favourites" }),
  ).toBeVisible();
});
