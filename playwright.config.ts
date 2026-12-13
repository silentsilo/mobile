import { defineConfig } from "@playwright/test";

// PW_PORT lets two runs share the machine.
const port = Number(process.env.PW_PORT ?? 1425);

/**
 * Flow tests over the browser build of the frontend, against the mock
 * backend (`?mock=…`). No Tauri, no phone, no real silo: what these prove is
 * the wiring between screens. Each spec imports `test` from e2e/fixtures.ts,
 * which records the commands it reaches for scripts/coverage-map.mjs.
 */
export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  fullyParallel: true,
  // A flow that only passes on retry is a flaky flow; surface it instead.
  retries: 0,
  reporter: [["list"]],
  use: {
    baseURL: `http://localhost:${port}`,
    // A common Android phone; the app switches to the wide layout from 840 px.
    viewport: { width: 412, height: 915 },
    hasTouch: true,
    isMobile: true,
    colorScheme: "dark",
    locale: "en-US",
    timezoneId: "UTC",
  },
  // Its own port: desktop's dev server also sits on 1420, and reusing it
  // would run these flows against the wrong app.
  webServer: {
    command: `npm run dev -- --port ${port} --strictPort`,
    port,
    reuseExistingServer: false,
  },
});
