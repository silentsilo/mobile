// Runs the end-to-end tests against the real app on an Android emulator: the
// e2e build (debug, every command answered written to calls.txt), driven
// through its WebView by Playwright.
//
//   npx tauri android build --debug --apk --target aarch64 --features e2e
//   npm run test:app            (or: npm run test:app -- 1 4, only those files)
//
// Needs an emulator running, or SILENTSILO_E2E_AVD naming one to start; it
// must have a screen lock and a fingerprint enrolled (emulator snapshot
// `e2e-ready` when it exists). The silo backs up to S3 on this computer:
// a MinIO on 127.0.0.1:9200 with the bucket `e2e` and the test keys
// silentsilo / silentsilo123, which the emulator reaches as 10.0.2.2.
//
// Each test file is one phone: the app's data is wiped before it, in
// file-name order. What they share is SILENTSILO_E2E_SHARED: the recovery
// code, so a later file can join the silo an earlier one made.

import { execFileSync, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const apk =
  process.env.SILENTSILO_E2E_APK ??
  resolve(root, "src-tauri/gen/android/app/build/outputs/apk/universal/debug/app-universal-debug.apk");
const sdk = process.env.ANDROID_HOME;
const adb = sdk && resolve(sdk, "platform-tools", process.platform === "win32" ? "adb.exe" : "adb");
for (const [what, path] of [
  ["the e2e build", apk],
  ["adb (ANDROID_HOME)", adb],
]) {
  if (!path || !existsSync(path)) {
    console.error(`${what} is not at ${path}`);
    process.exit(2);
  }
}
const PKG = "com.silentsilo.mobile";
const shell = (...args) => execFileSync(adb, args, { encoding: "utf8" }).trim();

function devices() {
  return shell("devices")
    .split("\n")
    .slice(1)
    .filter((line) => line.trim().endsWith("device"));
}

if (devices().length === 0) {
  const avd = process.env.SILENTSILO_E2E_AVD;
  if (!avd) {
    console.error("no emulator is running; start one or set SILENTSILO_E2E_AVD");
    process.exit(2);
  }
  const emulator = resolve(sdk, "emulator", process.platform === "win32" ? "emulator.exe" : "emulator");
  spawn(emulator, ["-avd", avd, "-snapshot", "e2e-ready", "-no-snapshot-save", "-no-window", "-no-audio"], {
    detached: true,
    stdio: "ignore",
  }).unref();
  shell("wait-for-device");
}
for (let i = 0; shell("shell", "getprop", "sys.boot_completed") !== "1"; i++) {
  if (i > 120) throw new Error("the emulator did not finish booting");
  await new Promise((done) => setTimeout(done, 1000));
}

console.log("installing the e2e build");
shell("install", "-r", apk);

// SILENTSILO_E2E_RUNS keeps the run where CI can upload it on a failure.
const runs = process.env.SILENTSILO_E2E_RUNS ?? tmpdir();
mkdirSync(runs, { recursive: true });
const run = mkdtempSync(join(runs, "silentsilo-e2e-"));
const shared = join(run, "shared");
mkdirSync(shared);
console.log(`files under ${run}`);

const only = process.argv.slice(2);
const files = readdirSync(join(root, "e2e-app"))
  .filter((f) => f.endsWith(".test.mjs"))
  .filter((f) => only.length === 0 || only.some((n) => f.startsWith(`${n}-`)))
  .sort();
let failed = 0;
for (const file of files) {
  console.log(`\n${file}`);
  shell("shell", "pm", "clear", PKG);
  const result = spawnSync(process.execPath, ["--test", join(root, "e2e-app", file)], {
    stdio: "inherit",
    cwd: root,
    env: {
      ...process.env,
      SILENTSILO_E2E_ADB: adb,
      SILENTSILO_E2E_SHARED: shared,
      // Each run its own folder in the bucket, so runs never meet.
      SILENTSILO_E2E_PREFIX: run.split(/[\\/]/).at(-1),
    },
  });
  if (result.status !== 0) failed++;
  // What the app answered, for scripts/coverage-map.mjs.
  const calls = join(run, file.replace(/\.test\.mjs$/, ""));
  mkdirSync(calls);
  const answered = spawnSync(adb, ["exec-out", "run-as", PKG, "cat", "calls.txt"], { encoding: "utf8" });
  writeFileSync(join(calls, "calls.txt"), answered.status === 0 ? answered.stdout : "");
}

console.log(`\n${files.length - failed} of ${files.length} files passed; calls under ${run}`);
process.exit(failed ? 1 : 0);
