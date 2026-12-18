import { expect, test } from "@playwright/test";

test("incident inbox supports filtering and keyboard inspection", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/incidents");
  await page.getByLabel("Email").fill(process.env.LOGPULSE_BOOTSTRAP_ADMIN_EMAIL ?? "e2e-admin@logpulse.local");
  await page.getByLabel("Password", { exact: true }).fill(process.env.LOGPULSE_BOOTSTRAP_ADMIN_PASSWORD ?? "E2e-Admin-Password-2026!");
  await page.getByRole("button", { name: /^Sign in$/i }).click();
  const inbox = page.getByRole("region", { name: "Incident inbox" });
  const preview = inbox.getByRole("button", { name: /^Preview INC-/ }).first();
  await expect(preview).toBeVisible();
  await inbox.getByLabel("Find incident").fill("no-incident-matches-this");
  await expect(inbox.getByText("No matches")).toBeVisible();
  await inbox.getByRole("button", { name: "Clear 1 filter" }).click();
  await preview.focus();
  await page.keyboard.press("Enter");
  const drawer = page.getByRole("dialog", { name: /^INC-/ });
  await expect(drawer.getByRole("link", { name: "Investigate incident" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await preview.focus();
  await page.keyboard.press("Enter");
  await drawer.getByRole("link", { name: "Investigate incident" }).click();
  await expect(page.getByRole("region", { name: "Incident actions" })).toBeVisible();
  await expect(page.getByText("Incident timeline", { exact: true })).toBeVisible();
  const fitsViewport = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(fitsViewport).toBe(true);
});
