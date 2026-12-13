import type { Locator, Page } from "@playwright/test";
import { test, expect } from "./fixtures";

const CODE = ["ABCD", "EFGH", "JKMN", "PQRS", "TVWX", "YZ01", "2345", "6789"];
const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

async function typeCode(scope: Page | Locator) {
  for (const [i, group] of CODE.entries()) {
    await scope.getByRole("textbox", { name: `Group ${i + 1} of 8` }).fill(group);
  }
}

/** From a fresh install to the storage form of "Set up from backup storage". */
async function startJoin(page: Page, url = "/?mock") {
  await page.goto(url);
  await page.getByRole("button", { name: "Set up from backup storage" }).click();
  await expect(page.getByRole("heading", { name: "Where is the backup?" })).toBeVisible();
}

async function fillS3(page: Page, bucket: string) {
  await page.getByLabel("Endpoint").fill("https://s3.example.com");
  await page.getByLabel("Bucket", { exact: true }).fill(bucket);
  await page.getByLabel("Access key ID").fill("AKEXAMPLE");
  await page.getByLabel("Secret access key").fill("test-secret");
}

/** The silo is open: its name sits at the top of the Passwords tab. */
async function expectOpen(page: Page, name: string) {
  await expect(page.getByRole("button", { name: `${name}, switch silo` })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByRole("tab", { name: "Passwords" })).toHaveAttribute(
    "aria-selected",
    "true",
  );
}

async function openKeys(page: Page, url: string) {
  await page.goto(url);
  await page.getByRole("tab", { name: "Silo" }).click();
  await page.getByRole("button", { name: /^Keys/ }).click();
  await expect(page.getByRole("heading", { name: "Keys" })).toBeVisible();
}

test("making a new silo goes through key, recovery code and storage, then opens it", async ({
  page,
}) => {
  await page.goto("/?mock");
  await expect(page.getByRole("heading", { name: "Open your silo on this phone" })).toBeVisible();
  await page.getByRole("button", { name: "Make a new silo" }).click();

  await expect(page.getByText("Step 1 of 4")).toBeVisible();
  await page.getByLabel("Name", { exact: true }).fill("Family");
  await page.getByRole("button", { name: "Continue" }).click();

  await expect(page.getByRole("heading", { name: "Let this phone unlock the silo" })).toBeVisible();
  await expect(page.getByText("Step 2 of 4")).toBeVisible();
  // The key is named after the phone.
  await expect(page.getByLabel("Name this key")).toHaveValue("Pixel 10 Pro");
  await page.getByRole("button", { name: "Create key" }).click();

  await expect(page.getByRole("heading", { name: "Your recovery code" })).toBeVisible();
  await page.getByRole("button", { name: "Make the recovery code" }).click();
  await expect(page.getByText("K7M2", { exact: true })).toBeVisible();
  await expect(page.getByText("9QXA", { exact: true })).toBeVisible();
  const next = page.getByRole("button", { name: "Continue" });
  await expect(next).toBeDisabled();
  await page.getByLabel("I wrote the code down and keep it apart from this phone").check();
  await next.click();

  await expect(page.getByRole("heading", { name: "Where should it back up?" })).toBeVisible();
  await fillS3(page, "family-silo");
  await page.getByRole("button", { name: "Save and back up" }).click();
  await expectOpen(page, "Family");
});

test("making a silo with an unlock password refuses an easy one and asks to accept a weak one", async ({
  page,
}) => {
  await page.goto("/?mock");
  await page.getByRole("button", { name: "Make a new silo" }).click();
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Use a password instead" }).click();

  await expect(page.getByRole("heading", { name: "Choose an unlock password" })).toBeVisible();
  const save = page.getByRole("button", { name: "Use this password" });
  await page.getByLabel("New unlock password", { exact: true }).fill("abc");
  await expect(page.getByText("Too easy to guess.", { exact: false })).toBeVisible();
  await expect(save).toBeDisabled();

  await page.getByLabel("New unlock password", { exact: true }).fill("tiger-lamp");
  await page.getByLabel("Type it again", { exact: true }).fill("tiger-lamp");
  await expect(page.getByText("Accepted with a warning.", { exact: false })).toBeVisible();
  await expect(save).toBeDisabled();
  await page.getByLabel("I understand. Use this password.").check();
  await save.click();

  await expect(page.getByRole("heading", { name: "Your recovery code" })).toBeVisible();
});

test("a silo left before its first key opens again at the key step and can skip storage", async ({
  page,
}) => {
  await page.goto("/?mock=locked&nophonekey&keyless");
  await expect(page.getByRole("heading", { name: "Let this phone unlock the silo" })).toBeVisible();
  await expect(page.getByText("Step 2 of 4")).toBeVisible();
  await page.getByRole("button", { name: "Create key" }).click();

  await page.getByRole("button", { name: "Make the recovery code" }).click();
  await page.getByLabel("I wrote the code down and keep it apart from this phone").check();
  await page.getByRole("button", { name: "Continue" }).click();

  await page.getByRole("button", { name: "Set up later" }).click();
  const sheet = page.getByRole("dialog", { name: "No backup yet?" });
  await expect(sheet).toBeVisible();
  await sheet.getByRole("button", { name: "Continue without a backup" }).click();
  await expectOpen(page, "Personal");
});

test("joining over SFTP shows the server fingerprint, then the recovery code opens the silo", async ({
  page,
}) => {
  await startJoin(page);
  await page.getByRole("button", { name: "SFTP", exact: true }).click();
  await page.getByLabel("Host").fill("nas.example.com");
  await page.getByLabel("Username").fill("alex");
  await page.getByLabel("Folder on the server").fill("/backups/silo");
  await page.getByLabel("Password", { exact: true }).fill("test-password");
  await page.getByRole("button", { name: "Continue" }).click();

  const fingerprint = page.getByRole("dialog", { name: "Check the server's fingerprint" });
  await expect(
    fingerprint.getByText("SHA256:k3Hq9vR2mX0pLw7tYc4NfBz8dJ1eUa6sGo5iVh2KqTc"),
  ).toBeVisible();
  await fingerprint.getByRole("button", { name: "They match, continue" }).click();

  await expect(page.getByRole("heading", { name: "Enter your recovery code" })).toBeVisible();
  await expect(
    page.getByText("Keys that already open this silo: YubiKey 5 NFC, Office PC."),
  ).toBeVisible();
  // The silo is named after its folder until the user types another name.
  const name = page.getByLabel("Name for this silo on the phone");
  await expect(name).toHaveValue("silo");
  await name.fill("Home");
  const join = page.getByRole("button", { name: "Continue" });
  await expect(join).toBeDisabled();
  await typeCode(page);
  await join.click();

  await expect(page.getByRole("heading", { name: "Let this phone unlock the silo" })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByText("Step 3 of 3")).toBeVisible();
  await expect(page.getByRole("button", { name: "Not now" })).toHaveCount(0);
  await page.getByRole("button", { name: "Create key" }).click();
  await expectOpen(page, "Home");
});

test("storage with no silo in it says so and stays on the form", async ({ page }) => {
  await startJoin(page);
  await fillS3(page, "empty-bucket");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(
    page.getByText("No silo was found in this backup storage.", { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Where is the backup?" })).toBeVisible();
});

test("joining with a security key waits for the key, then asks for this phone's key", async ({
  page,
}) => {
  await startJoin(page);
  await fillS3(page, "family-silo");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Use a security key instead" }).click();

  const sheet = page.getByRole("dialog", { name: "Open the silo with a security key" });
  await expect(
    sheet.getByText("Hold the key flat against the back of the phone", { exact: false }),
  ).toBeVisible();
  await expect(page.getByRole("heading", { name: "Let this phone unlock the silo" })).toBeVisible({
    timeout: 10_000,
  });
  await expect(sheet).toHaveCount(0);
});

test("cancelling the security key while joining goes back to the code, without an error", async ({
  page,
}) => {
  await startJoin(page);
  await fillS3(page, "family-silo");
  await page.getByRole("button", { name: "Continue" }).click();
  await page.getByRole("button", { name: "Use a security key instead" }).click();

  const sheet = page.getByRole("dialog", { name: "Open the silo with a security key" });
  await sheet.getByRole("button", { name: "Cancel" }).click();
  await expect(sheet).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Enter your recovery code" })).toBeVisible();
  await expect(page.getByRole("alert")).toHaveCount(0);
});

test("a silo with an unlock password joins with it, and this phone's key can wait", async ({
  page,
}) => {
  await startJoin(page, "/?mock&password");
  await page.getByRole("button", { name: "WebDAV", exact: true }).click();
  await page.getByLabel("URL").fill("https://dav.example.com/Family");
  await page.getByLabel("Username").fill("alex");
  await page.getByLabel("Password", { exact: true }).fill("test-password");
  await page.getByRole("button", { name: "Continue" }).click();

  // The password is the way in offered first.
  const password = page.getByLabel("Unlock password", { exact: true });
  await expect(password).toBeVisible();
  await password.fill("wrong");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByText("That password does not open this silo.")).toBeVisible();

  await password.fill("correct horse battery");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Let this phone unlock the silo" })).toBeVisible({
    timeout: 10_000,
  });
  await expect(page.getByText("This phone's key is optional", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Not now" }).click();
  await expectOpen(page, "Family");
});

test("joining from Google Drive signs in and lists the silo folders found there", async ({
  page,
}) => {
  await startJoin(page);
  await page.getByRole("button", { name: "Google Drive", exact: true }).click();
  await page.getByRole("button", { name: "Connect Google Drive" }).click();

  await expect(page.getByText("Connected as sam@gmail.com", { exact: false })).toBeVisible();
  await expect(page.getByLabel("Silo folder")).toHaveValue("Silo");
  await page.getByRole("button", { name: "Continue" }).click();
  await expect(page.getByRole("heading", { name: "Enter your recovery code" })).toBeVisible();
  await expect(page.getByLabel("Name for this silo on the phone")).toHaveValue("Silo");
});

test("cancelling a cloud sign-in says it was stopped and offers to connect again", async ({
  page,
}) => {
  await startJoin(page);
  await page.getByRole("button", { name: "Google Drive", exact: true }).click();
  await page.getByRole("button", { name: "Connect Google Drive" }).click();
  await expect(
    page.getByText("Finish signing in to Google Drive in your browser", { exact: false }),
  ).toBeVisible();
  await page.getByRole("button", { name: "Cancel" }).click();

  await expect(page.getByText("The sign-in was stopped.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect Google Drive" })).toBeVisible();
});

test("leaving the form after a cloud sign-in goes back to the welcome", async ({ page }) => {
  await startJoin(page);
  await page.getByRole("button", { name: "Google Drive", exact: true }).click();
  await page.getByRole("button", { name: "Connect Google Drive" }).click();
  await expect(page.getByText("Connected as sam@gmail.com", { exact: false })).toBeVisible();

  await page.getByRole("button", { name: "Back" }).click();
  await expect(page.getByRole("heading", { name: "Open your silo on this phone" })).toBeVisible();
});

test.describe("on an iPhone", () => {
  test.use({ userAgent: IPHONE_UA });

  test("joining from iCloud Drive offers the silo folder found there", async ({ page }) => {
    await startJoin(page);
    await page.getByRole("button", { name: "iCloud Drive", exact: true }).click();
    await expect(page.getByLabel("Silo folder")).toHaveValue("Silo");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByRole("heading", { name: "Enter your recovery code" })).toBeVisible();
  });
});

test("a locked silo asks for the fingerprint by itself and opens", async ({ page }) => {
  await page.goto("/?mock=locked");
  await expect(page.getByRole("heading", { name: "Locked" })).toBeVisible();
  await expectOpen(page, "Personal");
});

test("a phone whose fingerprints changed opens with the recovery code and makes a new key", async ({
  page,
}) => {
  await page.goto("/?mock=locked&invalidated");
  await expect(page.getByText("This phone's key stopped working")).toBeVisible({ timeout: 10_000 });
  await page.getByRole("button", { name: "Use recovery code" }).click();

  const sheet = page.getByRole("dialog", { name: "Unlock with your recovery code" });
  await typeCode(sheet);
  await sheet.getByRole("button", { name: "Unlock" }).click();

  await expect(page.getByRole("heading", { name: "Set this phone up again" })).toBeVisible({
    timeout: 10_000,
  });
  await page.getByRole("button", { name: "Create new key" }).click();
  await expectOpen(page, "Personal");
});

test("a silo opened only by its password refuses a wrong one and opens with the right one", async ({
  page,
}) => {
  await page.goto("/?mock=locked&nophonekey&password");
  const sheet = page.getByRole("dialog", { name: "Unlock password" });
  const field = sheet.getByLabel("Unlock password", { exact: true });
  await field.fill("wrong");
  await sheet.getByRole("button", { name: "Unlock" }).click();
  await expect(sheet.getByText("That password does not open this silo.")).toBeVisible();
  // The wrong password is not left in the field.
  await expect(field).toHaveValue("");

  await field.fill("correct horse battery");
  await sheet.getByRole("button", { name: "Unlock" }).click();
  await expectOpen(page, "Personal");
});

test("a locked silo opens with a security key", async ({ page }) => {
  await page.goto("/?mock=locked&nophonekey&password");
  // The password sheet comes up first; closing it shows the other ways in.
  await expect(page.getByRole("dialog", { name: "Unlock password" })).toBeVisible();
  await page.locator(".scrim").click({ position: { x: 10, y: 10 } });
  await page.getByRole("button", { name: "Use security key" }).click();

  const sheet = page.getByRole("dialog", { name: "Unlock with your security key" });
  await expect(
    sheet.getByText("Hold the key flat against the back of the phone", { exact: false }),
  ).toBeVisible();
  await expectOpen(page, "Personal");
});

test("a phone without a screen lock is stopped at the device check", async ({ page }) => {
  await page.goto("/?mock&nolock");
  await expect(page.getByRole("heading", { name: "This phone is not ready yet" })).toBeVisible();
  await expect(
    page.getByText("Set a PIN, pattern or password in the phone's security settings first."),
  ).toBeVisible();
  // No silo on the phone yet, so nothing to open with a code.
  await expect(page.getByRole("button", { name: "Open with the recovery code" })).toHaveCount(0);
  await page.getByRole("button", { name: "Check again" }).click();
  await expect(page.getByRole("heading", { name: "This phone is not ready yet" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Check again" })).toBeEnabled();
});

test("a phone that lost its fingerprint still opens its silo with the recovery code", async ({
  page,
}) => {
  await page.goto("/?mock=locked&nobio");
  await expect(page.getByRole("heading", { name: "This phone is not ready yet" })).toBeVisible();
  await page.getByRole("button", { name: "Open with the recovery code" }).click();

  // No fingerprint prompt of its own here.
  await expect(page.getByText("Unlock with your fingerprint or face")).toBeVisible();
  await page.getByRole("button", { name: "Use recovery code" }).click();
  const sheet = page.getByRole("dialog", { name: "Unlock with your recovery code" });
  await typeCode(sheet);
  await sheet.getByRole("button", { name: "Unlock" }).click();
  await expectOpen(page, "Personal");
});

test("Keys adds a security key after two touches", async ({ page }) => {
  await openKeys(page, "/?mock=unlocked");
  await page.getByRole("button", { name: "Add security key" }).click();
  const sheet = page.getByRole("dialog", { name: "Add a security key" });
  await expect(sheet.getByLabel("Name this key")).toHaveValue("Security key");
  await sheet.getByRole("button", { name: "Continue" }).click();
  await expect(sheet.getByText("Adding a key takes this twice.", { exact: false })).toBeVisible();

  await expect(sheet).toHaveCount(0, { timeout: 10_000 });
  await expect(page.getByRole("button", { name: "Options for Security key" })).toBeVisible();
});

test("Keys replaces this phone's Face ID key from before the quantum protection", async ({
  page,
}) => {
  await openKeys(page, "/?mock=unlocked&oldfaceid");
  await expect(page.getByText("older protection")).toBeVisible();
  await page.getByRole("button", { name: "Replace Face ID key" }).click();
  await expect(page.getByRole("button", { name: "Replace Face ID key" })).toHaveCount(0);
  await expect(page.getByText("older protection")).toHaveCount(0);
});

test("a two-factor QR code read from a picture fills the setup key and shows the code", async ({
  page,
}) => {
  await page.goto("/?mock=unlocked");
  await page.getByRole("button", { name: "New entry" }).click();
  await page
    .getByRole("dialog", { name: "New entry" })
    .getByRole("button", { name: "Login" })
    .click();
  await page.getByRole("button", { name: "Scan QR code" }).click();
  const scanner = page.getByRole("dialog", { name: "Scan the two-factor QR code" });
  await expect(scanner).toBeVisible();

  // Any picture will do: the mock reads every one as a two-factor QR code.
  const picture = await page.screenshot();
  const chooser = page.waitForEvent("filechooser");
  await scanner.getByRole("button", { name: "Choose a picture" }).click();
  await (await chooser).setFiles({ name: "qr.png", mimeType: "image/png", buffer: picture });

  await expect(scanner).toHaveCount(0);
  await expect(page.getByLabel("One-time code setup key")).toHaveValue(/^otpauth:\/\/totp\//);
  await expect(page.getByText(/^Code now: \d{3} \d{3}\./)).toBeVisible();
});
