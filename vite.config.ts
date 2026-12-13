import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";

const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("./package.json", import.meta.url)), "utf-8"));

// A phone reaches the dev server over the network, not localhost.
const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [react()],
  clearScreen: false,
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1421 } : undefined,
    // A cargo build locks files under these, which stops the watcher.
    watch: { ignored: ["**/src-tauri/**", "**/target/**", "**/test-results*/**"] },
  },
  // Only Tauri's build facts, never TAURI_SIGNING_*: a variable matching the
  // prefix can end up in the bundle.
  envPrefix: ["VITE_", "TAURI_ENV_"],
  test: {
    // The unit tests only; the Playwright specs in e2e/ need their own runner.
    include: ["src/**/*.test.{ts,tsx}"],
  },
  build: {
    target: ["es2021", "chrome100", "safari15"],
    minify: !process.env.TAURI_DEBUG ? "esbuild" : false,
    sourcemap: !!process.env.TAURI_DEBUG,
  },
});
