import { defineConfig } from "@playwright/test";
import { pairingOrigin } from "./tests/e2e/origin.ts";

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  workers: 2,
  reporter: [
    ["list"],
    ["html", { open: "never" }],
    ["json", { outputFile: "artifacts/browser-matrix/results.json" }],
  ],
  use: { serviceWorkers: "block", baseURL: "http://127.0.0.1:4173", trace: "retain-on-failure" },
  projects: [
    { name: "chromium", use: { browserName: "chromium", viewport: { width: 1280, height: 800 } } },
    {
      name: "firefox",
      testMatch:
        /(?:beta|entries|pairing|privacy|session-security|decoder-worker|render-lifecycle|world|modes|storage)\.spec\.ts$/,
      use: {
        browserName: "firefox",
        viewport: { width: 1280, height: 800 },
        // Linux CI has no GPU: exercise real WebGL through Mesa under Xvfb.
        launchOptions: {
          headless: !(process.env.CI && process.platform === "linux"),
          firefoxUserPrefs: { "webgl.force-enabled": true, "webgl.forbid-software": false },
        },
      },
    },
    {
      name: "webkit",
      testMatch:
        /(?:beta|entries|pairing|privacy|session-security|decoder-worker|render-lifecycle|world|modes|storage)\.spec\.ts$/,
      use: { browserName: "webkit", viewport: { width: 1280, height: 800 } },
    },
  ],
  webServer: {
    command: "pnpm dev:local",
    url: "http://127.0.0.1:4173/health",
    env: {
      QRACER_PORT: "4173",
      QRACER_HOST: "0.0.0.0",
      QRACER_ALLOWED_ORIGINS: `http://127.0.0.1:4173,http://localhost:4173,${pairingOrigin}`,
    },
    reuseExistingServer: false,
    timeout: 30000,
  },
});
