import type { Page } from "@playwright/test";
import { test, expect } from "./fixtures";

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

/** Opens the unlocked app on the Silo tab; `extra` adds mock flags. */
async function openSilo(page: Page, extra = "") {
  await page.goto(`/?mock=unlocked${extra}`);
  await page.getByRole("tab", { name: "Silo" }).click();
  await expect(page.getByRole("button", { name: "Lock now" })).toBeVisible();
}

/** A row of the Silo tab, by its title. */
const row = (page: Page, title: string) =>
  page.getByRole("button", { name: new RegExp(`^${title}`) });

/** Leaves the Silo tab and comes back, so it reads every setting again. */
async function reopenSilo(page: Page) {
  await page.getByRole("tab", { name: "Files" }).click();
  await page.getByRole("tab", { name: "Silo" }).click();
  await expect(page.getByRole("button", { name: "Lock now" })).toBeVisible();
}

const toast = (page: Page) => page.getByRole("status").filter({ has: page.locator(".toast") });

test.describe("silos on this phone", () => {
  test("switching to the other silo shows its name and its own lock setting", async ({ page }) => {
    await openSilo(page);
    await expect(row(page, "Lock in the background")).toContainText("30 s");
    await page.getByRole("button", { name: "Personal, switch silo" }).click();
    const sheet = page.getByRole("dialog", { name: "Switch silo" });
    await expect(sheet.getByRole("radio", { name: "Personal" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await sheet.getByRole("radio", { name: "Work" }).click();
    await expect(page.getByRole("button", { name: "Work, switch silo" })).toBeVisible();
    await page.getByRole("tab", { name: "Silo" }).click();
    await expect(row(page, "Lock in the background")).toContainText("5 min");
  });

  test("removing a silo from the phone brings the other one to the front", async ({ page }) => {
    await openSilo(page);
    await page.getByRole("button", { name: "Remove this silo from the phone" }).click();
    const sheet = page.getByRole("dialog", { name: "Remove Personal from this phone?" });
    await sheet.getByRole("button", { name: "Remove from this phone" }).click();
    await expect(page.getByRole("button", { name: "Work, switch silo" })).toBeVisible();
    await page.getByRole("button", { name: "Work, switch silo" }).click();
    const switcher = page.getByRole("dialog", { name: "Switch silo" });
    await expect(switcher.getByRole("radio")).toHaveCount(1);
    await expect(switcher.getByRole("radio", { name: "Work" })).toBeVisible();
  });
});

// Left out until it passes: after a rebuild the Silo tab still says "Not syncing" (see the report).
test("a phone that fell behind rebuilds from backup storage and syncs again", async ({ page }) => {
  await openSilo(page, "&sync=behind");
  await page.getByRole("button", { name: "Sync now" }).click();
  const rebuild = page.getByRole("button", { name: "Rebuild from backup storage" });
  await expect(rebuild).toBeVisible({ timeout: 10_000 });
  await expect(page.getByText("Not syncing", { exact: true }).first()).toBeVisible();
  await rebuild.click();
  await expect(page.getByText(/Downloading this silo's changes/)).toBeVisible();
  await expect(toast(page)).toContainText("Rebuilt. This phone syncs again.");
  await expect(rebuild).toHaveCount(0);
  await expect(page.getByText("Not syncing", { exact: true })).toHaveCount(0);
});

test.describe("security settings", () => {
  test("turning the activity log on shows its events", async ({ page }) => {
    await openSilo(page);
    await expect(row(page, "Activity log")).toContainText("Off");
    await row(page, "Activity log").click();
    const sheet = page.getByRole("dialog", { name: "Activity log" });
    const toggle = sheet.getByRole("switch", { name: "Keep an activity log" });
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await sheet.getByRole("button", { name: "See the log" }).click();
    await expect(page.locator(".activity-event").first()).toBeVisible();
    await expect(page.locator(".activity-event")).toHaveCount(7);
    await expect(page.getByText("report.pdf")).toBeVisible();
    await page.getByRole("button", { name: "Silo" }).click();
    await expect(row(page, "Activity log")).toContainText("On");
  });

  test("the screen-off lock can be turned off and stays off", async ({ page }) => {
    await openSilo(page);
    const toggle = page.getByRole("switch", { name: "Lock when the screen turns off" });
    await expect(toggle).toHaveAttribute("aria-checked", "true");
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-checked", "false");
    await reopenSilo(page);
    await expect(
      page.getByRole("switch", { name: "Lock when the screen turns off" }),
    ).toHaveAttribute("aria-checked", "false");
  });

  test("turning autofill on in Android's settings shows it as on", async ({ page }) => {
    await openSilo(page);
    await expect(row(page, "Autofill")).toContainText("Off");
    await row(page, "Autofill").click();
    const sheet = page.getByRole("dialog", { name: "Autofill" });
    await sheet.getByRole("button", { name: "Turn on in Android settings" }).click();
    await expect(sheet).toHaveCount(0);
    await reopenSilo(page);
    await expect(row(page, "Autofill")).toContainText("On");
  });

  test("turning passkeys on in Android's settings shows them as on", async ({ page }) => {
    await openSilo(page);
    await expect(row(page, "Passkeys")).toContainText("Off");
    await row(page, "Passkeys").click();
    const sheet = page.getByRole("dialog", { name: "Passkeys" });
    await sheet.getByRole("button", { name: "Turn on in Android settings" }).click();
    await expect(sheet).toHaveCount(0);
    await reopenSilo(page);
    await expect(row(page, "Passkeys")).toContainText("On");
  });

  test.describe("on an iPhone", () => {
    test.use({ userAgent: IPHONE });

    test("autofill goes through iOS settings and passkeys are not offered", async ({ page }) => {
      await openSilo(page);
      await expect(row(page, "Passkeys")).toHaveCount(0);
      await expect(page.getByRole("switch", { name: "Lock when the iPhone locks" })).toBeVisible();
      await row(page, "Autofill").click();
      const sheet = page.getByRole("dialog", { name: "Autofill" });
      await sheet.getByRole("button", { name: "Turn on in iOS settings" }).click();
      await reopenSilo(page);
      await expect(row(page, "Autofill")).toContainText("On");
    });
  });

  test("a device is given a name that shows in the list", async ({ page }) => {
    await openSilo(page);
    await row(page, "Devices").click();
    await page.getByRole("button", { name: /^Office PC/ }).click();
    const sheet = page.getByRole("dialog", { name: "Name this device" });
    const name = sheet.getByRole("textbox", { name: "Name this device" });
    await expect(name).toHaveValue("Office PC");
    await name.fill("Desk at work");
    await sheet.getByRole("button", { name: "Save" }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByRole("button", { name: /^Desk at work/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Office PC/ })).toHaveCount(0);
  });
});

test.describe("keys and the unlock password", () => {
  test("removing a security key takes it off the list", async ({ page }) => {
    await openSilo(page);
    await expect(row(page, "Keys")).toContainText("3");
    await row(page, "Keys").click();
    await page.getByRole("button", { name: "Options for YubiKey 5 NFC" }).click();
    const sheet = page.getByRole("dialog", { name: "Remove YubiKey 5 NFC?" });
    await sheet.getByRole("button", { name: "Remove key" }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByText("YubiKey 5 NFC")).toHaveCount(0);
    await expect(page.getByText("Office PC")).toBeVisible();
    await page.getByRole("button", { name: "Silo" }).click();
    await expect(row(page, "Keys")).toContainText("2");
  });

  test("a phone without its own key confirms a key removal with the unlock password", async ({
    page,
  }) => {
    await openSilo(page, "&nophonekey&password");
    await row(page, "Keys").click();
    await page.getByRole("button", { name: "Options for YubiKey 5 NFC" }).click();
    await page.getByRole("button", { name: "Remove key" }).click();
    const ask = page.getByRole("dialog", { name: "Confirm with your unlock password" });
    await expect(ask).toContainText("To add or remove a key.");
    const password = ask.getByLabel("Unlock password");
    await password.fill("wrong");
    await ask.getByRole("button", { name: "Confirm" }).click();
    await expect(ask).toContainText("That password is not right. Try again.");
    await password.fill("correct horse");
    await ask.getByRole("button", { name: "Confirm" }).click();
    await expect(ask).toHaveCount(0);
    await expect(page.getByText("YubiKey 5 NFC")).toHaveCount(0);
  });

  test("adding an unlock password measures it and shows the date it was set", async ({ page }) => {
    await openSilo(page);
    await row(page, "Keys").click();
    await page.getByRole("button", { name: /Unlock password.*Add a password/ }).click();
    const first = page.getByLabel("New unlock password", { exact: true });
    const again = page.getByLabel("Type it again", { exact: true });
    const use = page.getByRole("button", { name: "Use this password" });
    await first.fill("short");
    await expect(
      page.getByText("Too easy to guess. Add another word or more characters."),
    ).toBeVisible();
    await first.fill("plum-orbit-candle-river");
    await expect(page.getByText("Hard enough to guess.")).toBeVisible();
    await again.fill("plum-orbit-candle-rive");
    await expect(use).toBeDisabled();
    await again.fill("plum-orbit-candle-river");
    await use.click();
    await expect(page.getByRole("heading", { name: "Keys" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Unlock password.*Set on/ })).toBeVisible();
  });

  test("removing the unlock password offers to add one again", async ({ page }) => {
    await openSilo(page, "&password");
    await row(page, "Keys").click();
    await page.getByRole("button", { name: /Unlock password.*Set on/ }).click();
    await page
      .getByRole("dialog", { name: "Unlock password" })
      .getByRole("button", { name: "Remove password" })
      .click();
    const confirm = page.getByRole("dialog", { name: "Remove the unlock password?" });
    await confirm.getByRole("button", { name: "Remove password" }).click();
    await expect(confirm).toHaveCount(0);
    await expect(
      page.getByRole("button", { name: /Unlock password.*Add a password/ }),
    ).toBeVisible();
  });

  test("deleting several entries, one of them protected, asks once and deletes them all", async ({
    page,
  }) => {
    await page.goto("/?mock=unlocked&protected");
    const entryRow = (name: string) => page.locator(".row-main", { hasText: name });
    const pressLong = async (name: string) => {
      const box = (await entryRow(name).boundingBox())!;
      await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
      await page.mouse.down();
      await page.waitForTimeout(600);
      await page.mouse.up();
    };
    await pressLong("Home router");
    await expect(page.getByText("1 selected")).toBeVisible();
    await entryRow("Namecheap").click();
    await expect(page.getByText("2 selected")).toBeVisible();
    await page.getByRole("button", { name: "Delete the selected entries" }).click();
    await page
      .getByRole("dialog", { name: "Delete 2 entries?" })
      .getByRole("button", { name: "Delete 2 entries" })
      .click();
    await expect(toast(page)).toContainText("2 entries deleted");
    await expect(entryRow("Home router")).toHaveCount(0);
    await expect(entryRow("Namecheap")).toHaveCount(0);
    await expect(entryRow("GitHub")).toBeVisible();
  });
});

test.describe("phone backup", () => {
  test("a folder chosen while photos still turn on is kept", async ({ page }) => {
    await openSilo(page, "&slowBackup");
    await row(page, "Phone backup").click();
    await page.getByRole("switch", { name: /^Photos/ }).click();
    await page
      .getByRole("dialog", { name: "Back up your photos" })
      .getByRole("button", { name: "Continue" })
      .click();
    await page
      .getByRole("dialog", { name: "Photos already on this phone" })
      .getByRole("button", { name: "Only new ones" })
      .click();
    const photos = page.getByRole("switch", { name: /^Photos/ });
    await expect(photos).toHaveAttribute("aria-busy", "true");
    await page.getByRole("button", { name: /^Folders/ }).click();
    const folders = page.getByRole("dialog", { name: "Folders to back up" });
    await folders.getByRole("checkbox", { name: /^Camera/ }).click();
    await folders.getByRole("button", { name: "Save" }).click();
    await expect(photos).not.toHaveAttribute("aria-busy", "true", { timeout: 10_000 });
    // Read back from the backend, not from what the screen last set.
    await page.locator(".top-bar button").first().click();
    await row(page, "Phone backup").click();
    await expect(page.getByRole("switch", { name: /^Photos/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await expect(page.getByRole("button", { name: /^Folders/ })).toContainText("1 chosen");
  });

  test("turning photos on for one folder and backing up now", async ({ page }) => {
    await openSilo(page);
    await expect(row(page, "Phone backup")).toContainText("Off");
    await row(page, "Phone backup").click();
    await page.getByRole("switch", { name: /^Photos/ }).click();
    await page
      .getByRole("dialog", { name: "Back up your photos" })
      .getByRole("button", { name: "Continue" })
      .click();
    const existing = page.getByRole("dialog", { name: "Photos already on this phone" });
    await expect(existing.getByRole("button", { name: /^All of them/ })).toBeVisible();
    await existing.getByRole("button", { name: "Only new ones" }).click();
    const photos = page.getByRole("switch", { name: /^Photos/ });
    await expect(photos).toHaveAttribute("aria-checked", "true");

    await page.getByRole("button", { name: /^Folders/ }).click();
    const folders = page.getByRole("dialog", { name: "Folders to back up" });
    await folders.getByRole("checkbox", { name: /^Camera/ }).click();
    await expect(folders.getByRole("checkbox", { name: /^Camera/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await folders.getByRole("button", { name: "Save" }).click();
    await expect(page.getByRole("button", { name: /^Folders/ })).toContainText("1 chosen");

    await page.getByRole("button", { name: "Back up now" }).click();
    await expect(toast(page)).toContainText("Backup run finished.");
    await expect(page.getByText("Just now")).toBeVisible();
    await page.getByRole("button", { name: "Silo" }).click();
    await expect(row(page, "Phone backup")).toContainText("On");
  });
});

test.describe("backup destinations", () => {
  async function openDestinations(page: Page) {
    await openSilo(page);
    await row(page, "Backup destinations").click();
    await expect(page.getByRole("heading", { name: "Backup destinations" })).toBeVisible();
  }

  async function addWebDav(page: Page) {
    await page.getByRole("button", { name: "Add a backup destination" }).click();
    await page
      .getByRole("group", { name: "Storage type" })
      .getByRole("button", { name: "WebDAV" })
      .click();
    await page.getByLabel("URL").fill("https://dav.example.com/silo");
    await page.getByLabel("Username").fill("sam");
    await page.getByLabel("Password", { exact: true }).fill("dav-password");
    await page.getByRole("button", { name: "Add this destination" }).click();
    await expect(toast(page)).toContainText("Destination added. Syncing now.");
    await expect(page.locator(".row", { hasText: "https://dav.example.com/silo" })).toBeVisible();
  }

  test("adding a destination and filling it now", async ({ page }) => {
    await openDestinations(page);
    await addWebDav(page);
    const fill = page.getByRole("dialog", { name: "Fill the new destination now?" });
    await fill.getByRole("button", { name: "Fill now" }).click();
    await expect(page.getByText("Filling the destination…")).toBeVisible();
    await expect(toast(page)).toContainText("The destination has everything.");
    await expect(page.getByText("Filling the destination…")).toHaveCount(0);
  });

  test("stopping a fill ends it without an error", async ({ page }) => {
    await openDestinations(page);
    await addWebDav(page);
    await page
      .getByRole("dialog", { name: "Fill the new destination now?" })
      .getByRole("button", { name: "Fill now" })
      .click();
    await page.getByRole("button", { name: "Stop" }).click();
    await expect(page.getByText("Filling the destination…")).toHaveCount(0);
    await expect(page.locator(".notice")).toHaveCount(0);
    await page.waitForTimeout(2000);
    await expect(page.getByText("The destination has everything.")).toHaveCount(0);
  });

  test("changing a destination's user name shows in the list", async ({ page }) => {
    await openDestinations(page);
    const sftp = page.locator(".row", { hasText: "alex@nas.example.com" });
    await sftp.getByRole("button", { name: "Change" }).click();
    const user = page.getByLabel("Username");
    await expect(user).toHaveValue("alex");
    await user.fill("sam");
    await page.getByRole("button", { name: "Save", exact: true }).click();
    await page
      .getByRole("dialog", { name: "Check the server's fingerprint" })
      .getByRole("button", { name: "They match, continue" })
      .click();
    await expect(toast(page)).toContainText("Saved. Syncing now.");
    await expect(page.locator(".row", { hasText: "sam@nas.example.com" })).toBeVisible();
    await expect(page.getByText("alex@nas.example.com")).toHaveCount(0);
  });

  test("removing a destination takes it off the list", async ({ page }) => {
    await openDestinations(page);
    const drive = page.locator(".row", { hasText: "sam@gmail.com" });
    await drive.getByRole("button", { name: "Remove" }).click();
    const sheet = page.getByRole("dialog", { name: "Remove this destination?" });
    await expect(sheet).toContainText("Google Drive");
    await sheet.getByRole("button", { name: "Remove" }).click();
    await expect(toast(page)).toContainText("Destination removed. Nothing there was deleted.");
    await expect(page.getByText(/sam@gmail\.com/)).toHaveCount(0);
    await expect(page.locator(".row", { hasText: "alex@nas.example.com" })).toBeVisible();
  });

  test("earlier versions keep the count and the age chosen", async ({ page }) => {
    await openDestinations(page);
    const kept = page.getByLabel("Versions kept per file");
    const age = page.getByLabel("Delete versions older than");
    await expect(kept).toHaveValue("10");
    await kept.selectOption("20");
    await expect(page.getByText(/The last 20 versions of each file are kept/)).toBeVisible();
    await age.selectOption({ label: "90 days" });
    await expect(age).toHaveValue("90");
    await page.getByRole("button", { name: "Silo" }).click();
    await row(page, "Backup destinations").click();
    await expect(page.getByLabel("Versions kept per file")).toHaveValue("20");
    await expect(page.getByLabel("Delete versions older than")).toHaveValue("90");
  });
});

test.describe("appearance and about", () => {
  test("choosing the light theme paints the app light and is kept", async ({ page }) => {
    await openSilo(page);
    const theme = page.getByRole("group", { name: "Theme" });
    await theme.getByRole("button", { name: "Light" }).click();
    await expect(theme.getByRole("button", { name: "Light" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await openSilo(page);
    await expect(
      page.getByRole("group", { name: "Theme" }).getByRole("button", { name: "Light" }),
    ).toHaveAttribute("aria-pressed", "true");
  });

  for (const [title, url] of [
    ["Source code", "https://github.com/silentsilo/mobile"],
    ["Privacy policy", "https://silentsilo.com/privacy/"],
  ]) {
    test(`${title} opens its page in the browser`, async ({ page }) => {
      await page
        .context()
        .route(/^https:\/\/(github\.com|silentsilo\.com)\//, (route) =>
          route.fulfill({ contentType: "text/html", body: "<title>page</title>" }),
        );
      await openSilo(page);
      const opened = page.waitForEvent("popup");
      await row(page, title).click();
      const tab = await opened;
      await tab.waitForLoadState();
      expect(tab.url()).toBe(url);
    });
  }
});
