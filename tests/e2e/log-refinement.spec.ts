import { expect, test } from "@playwright/test";

test("investigators can read and filter events without a wide workspace", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/logs");
  const email = page.getByLabel("Email", { exact: true });
  await email.fill(process.env.LOGPULSE_BOOTSTRAP_ADMIN_EMAIL ?? "e2e-admin@logpulse.local");
  await page.getByLabel("Password", { exact: true }).fill(
    process.env.LOGPULSE_BOOTSTRAP_ADMIN_PASSWORD ?? "E2e-Admin-Password-2026!",
  );
  await page.getByRole("button", { name: /^Sign in$/i }).click();

  await expect(page.getByRole("heading", { name: "Log Explorer" })).toBeVisible();
  await expect(page.getByText("No filters applied")).toBeVisible();
  const firstEvent = page.getByRole("button", { name: /^Inspect event / }).first();
  await firstEvent.click();
  const drawer = page.getByRole("dialog", { name: "Log details" });
  await expect(drawer.getByRole("heading", { name: "Redacted event message" })).toBeVisible();
  await expect(drawer.getByRole("button", { name: "Copy event ID" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(drawer).toBeHidden();
  await expect(firstEvent).toBeFocused();

  await page.goto("/logs?q=logpulse-unique-no-match-phase-ii");
  await expect(page.getByRole("textbox", { name: "Query" })).toHaveValue("logpulse-unique-no-match-phase-ii");
  await expect(page.getByText("No matching events")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(firstEvent).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
