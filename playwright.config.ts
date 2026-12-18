import fs from "node:fs";
import { defineConfig } from "@playwright/test";

const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const useMacChrome = process.platform === "darwin" && fs.existsSync(macChrome);

export default defineConfig({
  testDir: "./tests/e2e",
  timeout: 45_000,
  retries: process.env.CI ? 1 : 0,
  use: {
    baseURL: "http://127.0.0.1:3100",
    headless: true,
    ...(useMacChrome ? { launchOptions: { executablePath: macChrome } } : {}),
  },
  webServer: {
    command: "rm -rf .logpulse-e2e-data && npm run start -- --port 3100",
    url: "http://127.0.0.1:3100/api/health",
    reuseExistingServer: false,
    timeout: 60_000,
    env: {
      NODE_ENV: "production",
      LOGPULSE_STORAGE_MODE: "local",
      LOGPULSE_LOCAL_DATA_DIR: ".logpulse-e2e-data",
      LOGPULSE_AUTH_MODE: "enforced",
      LOGPULSE_SECURE_COOKIE: "false",
      LOGPULSE_SESSION_SECRET: "playwright-e2e-secret-9f2a8b4c1d7e6053a9b8c7d6e5f4a3b2",
      LOGPULSE_BOOTSTRAP_ADMIN_EMAIL: "e2e-admin@logpulse.local",
      LOGPULSE_BOOTSTRAP_ADMIN_PASSWORD: "E2e-Admin-Password-2026!",
      LOGPULSE_BOOTSTRAP_ORG_NAME: "E2E Verification Org",
    },
  },
});
