import { test, expect, type Page } from "@playwright/test";

const ADMIN_EMAIL = process.env.LOGPULSE_BOOTSTRAP_ADMIN_EMAIL ?? "e2e-admin@logpulse.local";
const ADMIN_PASSWORD = process.env.LOGPULSE_BOOTSTRAP_ADMIN_PASSWORD ?? "E2e-Admin-Password-2026!";

async function signInIfPrompted(page: Page) {
  await page.waitForLoadState("networkidle");
  const emailInput = page.getByLabel("Email");
  if ((await emailInput.count()) > 0) {
    await emailInput.fill(ADMIN_EMAIL);
    await page.getByLabel("Password", { exact: true }).fill(ADMIN_PASSWORD);
    await page.getByRole("button", { name: /^Sign in$/i }).click();
    await page.getByLabel("Account", { exact: true }).waitFor();
  }
}

test("full operator workflow executes cleanly across all views", async ({ page }) => {
  const pageErrors: string[] = [];
  const serverErrors: string[] = [];
  page.on("pageerror", (e) => pageErrors.push(e.message));
  page.on("response", (r) => {
    if (r.status() >= 500) serverErrors.push(`${r.status()} ${r.url()}`);
  });

  // Verify health endpoint is accessible unauthenticated
  const healthRes = await page.request.get("/api/health");
  expect(healthRes.ok()).toBe(true);
  const healthJson = await healthRes.json();
  expect(healthJson.ok).toBe(true);

  // Unauthenticated API access must fail closed (401)
  const unauthRes = await page.request.get("/api/v1/datasets");
  expect(unauthRes.status()).toBe(401);

  await page.goto("/");
  await signInIfPrompted(page);

  await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
  await expect(page.getByRole("heading", { name: /Service health matrix/i })).toBeVisible();

  const routes: [string, RegExp][] = [
    ["/incidents", /^Incident Center$/],
    ["/predictive", /^Predictive Intelligence$/],
    ["/root-cause", /^Root Cause Explorer$/],
    ["/topology", /^Service Topology$/],
    ["/logs", /^Log Explorer$/],
    ["/replay", /^Incident Replay$/],
    ["/advisor", /^AI Advisor$/],
    ["/agents", /^Agent Activity$/],
    ["/evaluation", /^Model Evaluation$/],
    ["/data", /^Data Sources$/],
    ["/settings", /^Settings & Security Governance$/],
  ];

  for (const [route, heading] of routes) {
    await page.locator('nav a[href="' + route + '"]').click();
    await page.waitForURL(route);
    await page.waitForLoadState("networkidle");
    await expect(page.getByRole("heading", { name: heading }).first()).toBeVisible();
  }

  // Test CSRF-protected mutation flow on an incident
  await page.goto("/incidents");
  await page.waitForLoadState("networkidle");
  const firstIncidentLink = page.locator('a[href^="/incidents/INC-"]').first();
  if ((await firstIncidentLink.count()) > 0) {
    await firstIncidentLink.click();
    await page.waitForLoadState("networkidle");
    await page.getByRole("button", { name: "Notes", exact: true }).click();
    await expect(page.getByText(/Investigation notes \(persisted\)/i)).toBeVisible();
    await page.getByLabel("Investigation note").fill("E2E verified causal evidence check");
    await page.getByRole("button", { name: /^Add note$/i }).click();
    await expect(page.getByText("E2E verified causal evidence check")).toBeVisible();
  }

  // Run evaluation and verify real-world LogHub metrics render
  await page.goto("/evaluation");
  await page.waitForLoadState("networkidle");
  const runBtn = page.getByRole("button", { name: /^(Re-run|Run) evaluation$/i });
  await expect(runBtn).toBeVisible();
  await runBtn.click();
  await page.getByRole("button", { name: "LogHub", exact: true }).click({ timeout: 20000 });
  await page.getByRole("button", { name: "LogHub", exact: true }).click({ timeout: 30_000 });
  await expect(page.getByText(/Real-world LogHub validation/i)).toBeVisible({ timeout: 20_000 });
  const fallbackOnly = process.env.LOGPULSE_E2E_DATASET_PROVENANCE === "synthetic-fallback";
  if (fallbackOnly) {
    await expect(page.getByText("Synthetic Fallback", { exact: true })).toHaveCount(3);
    await expect(page.getByText("Authentic LogHub", { exact: true })).toHaveCount(0);
  } else {
    await expect(page.getByText("Authentic LogHub", { exact: true })).toHaveCount(3);
  }

  expect(pageErrors).toEqual([]);
  expect(serverErrors).toEqual([]);
});
