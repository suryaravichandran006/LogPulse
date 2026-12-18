import fs from "node:fs";
import { defineConfig } from "@playwright/test";

const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const port = Number(process.env.LOGPULSE_E2E_PORT ?? 3100);
if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error("Invalid LOGPULSE_E2E_PORT");
const baseURL = `http://127.0.0.1:${port}`;
const testStore = `.logpulse-e2e-data/${port}`;
const useMacChrome = process.platform === "darwin" && fs.existsSync(macChrome);

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 45_000,
  // The local JSON store is shared by spec files; execute writes serially.
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL,
    headless: true,
    ...(useMacChrome ? { launchOptions: { executablePath: macChrome } } : {}),
  },
  webServer: {
    command: `rm -rf ${testStore} && npm run start -- --hostname 127.0.0.1 --port ${port}`,
    url: baseURL + "/api/health",
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      NODE_ENV: "production",
      LOGPULSE_STORAGE_MODE: "local",
      LOGPULSE_LOCAL_DATA_DIR: testStore,
      LOGPULSE_AUTH_MODE: "enforced",
      LOGPULSE_SECURE_COOKIE: "false",
      LOGPULSE_SESSION_SECRET: "playwright-e2e-secret-9f2a8b4c1d7e6053a9b8c7d6e5f4a3b2",
      LOGPULSE_BOOTSTRAP_ADMIN_EMAIL: "e2e-admin@logpulse.local",
      LOGPULSE_BOOTSTRAP_ADMIN_PASSWORD: "E2e-Admin-Password-2026!",
      LOGPULSE_BOOTSTRAP_ORG_NAME: "E2E Verification Org",
    },
  },
});
