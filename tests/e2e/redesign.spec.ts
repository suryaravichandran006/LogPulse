import { test, expect, type Page } from "@playwright/test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

const screens = [
  ["00-sign-in", "/"],
  ["01-overview", "/"],
  ["02-incidents", "/incidents"],
  ["03-incident-detail", "detail"],
  ["04-predictive-intelligence", "/predictive"],
  ["05-root-cause", "/root-cause"],
  ["06-service-topology", "/topology"],
  ["07-log-explorer", "/logs"],
  ["08-incident-replay", "/replay"],
  ["09-ai-advisor", "/advisor"],
  ["10-agent-activity", "/agents"],
  ["11-model-evaluation", "/evaluation"],
  ["12-data-sources", "/data"],
  ["13-settings", "/settings"],
];
async function signIn(page: Page) {
  await page.getByLabel("Email", { exact: true }).fill("e2e-admin@logpulse.local");
  await page.getByLabel("Password", { exact: true }).fill("E2e-Admin-Password-2026!");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Service health matrix" })).toBeVisible({ timeout: 20000 });
}
async function capture(page: Page, folder: string, name: string, fullPage = false) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const dir = join("screenshots", "redesign", folder);
  mkdirSync(dir, { recursive: true });
  const mask = [page.locator("main time, .agent .duration, .fold > summary code")];
  const options = { mask, animations: "disabled" as const, caret: "hide" as const, fullPage };
  await page.screenshot({ ...options, mask: [], path: join(dir, name + ".png") });
  expect
    .soft(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), name)
    .toBeLessThanOrEqual(1);
  if (process.env.LOGPULSE_COMPARE === "1")
    await expect(page).toHaveScreenshot(folder + "-" + name + ".png", { ...options, maxDiffPixelRatio: 0.002 });
}
test.describe.configure({ mode: "serial" });
test.use({ reducedMotion: "reduce", timezoneId: "UTC" });
for (const [folder, width, height] of [
  ["dark", 1440, 960],
  ["light", 1440, 960],
  ["responsive", 390, 844],
] as const) {
  test("workspace screens " + folder, async ({ page }) => {
    test.setTimeout(180000);
    await page.setViewportSize({ width, height });
    await page.emulateMedia({ colorScheme: folder === "light" ? "light" : "dark" });
    let detail = "";
    for (const [name, href] of screens) {
      if (name === "00-sign-in") await page.goto("/");
      else if (name !== "01-overview") {
        if (href === "detail")
          await page
            .locator('main a[href="' + detail + '"]')
            .first()
            .click();
        else {
          if (width < 1024) await page.getByLabel("Open navigation").click();
          await page.locator('nav a[href="' + href + '"]').click();
        }
        await page.waitForURL(href === "detail" ? detail : href);
      }
      if (name === "00-sign-in") await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
      else if (name === "01-overview") await signIn(page);
      else await expect(page.locator("main h1")).toBeVisible({ timeout: 20000 });
      if (href === "/incidents") {
        const link = page.locator('main a[href^="/incidents/INC-"]').first();
        await expect(link).toBeVisible();
        detail = (await link.getAttribute("href"))!;
      }
      if (href === "/evaluation") {
        await page.getByRole("button", { name: /^(Re-run|Run) evaluation$/i }).click();
        await expect(page.getByText(/Replaying 8/)).toHaveCount(0, { timeout: 30000 });
        await expect(page.getByRole("button", { name: "LogHub", exact: true })).toBeVisible({ timeout: 30000 });
      }
      await capture(page, folder, name);
      if (name === "01-overview" && folder === "dark") await capture(page, folder, name + "-full", true);
      if (folder === "responsive" && name === "01-overview") {
        await page.getByLabel("Open navigation").click();
        await capture(page, "interactions", "navigation");
        await page.keyboard.press("Escape");
      }
      if (folder !== "dark") continue;
      if (href === "detail") {
        await page.getByRole("button", { name: "Root cause", exact: true }).click();
        await capture(page, "interactions", "hypotheses");
        await page.locator('[title^="Open evidence"]').first().click();
        await expect(page.getByRole("dialog", { name: "Evidence details" })).toBeVisible();
        await capture(page, "interactions", "evidence");
        await page.keyboard.press("Escape");
      }
      if (href === "/logs") {
        await Promise.all([
          page.waitForResponse((r) => r.url().includes("/logs?") && r.url().includes("severity=error")),
          page.getByLabel("Severity", { exact: true }).selectOption("error"),
        ]);
        await expect(page.locator(".event-row").first()).toBeVisible();
        await page.locator(".event-row").first().click();
        await capture(page, "interactions", "log-inspector");
        await page.getByLabel("Query", { exact: true }).fill("unmatched-logpulse-test-value");
        await expect(page.getByText("No matching events")).toBeVisible();
        await capture(page, "interactions", "empty-results");
      }
      if (href === "/topology" || href === "/root-cause") {
        await page.locator(".canvas g[role=button]").first().press("Enter");
        await capture(page, "interactions", name + "-selection");
      }
      if (href === "/advisor") {
        await page.getByLabel("Ask the advisor").fill("Which incident is most urgent?");
        await page.getByRole("button", { name: "Ask", exact: true }).click();
        await expect(page.getByText("Finding:", { exact: true })).toBeVisible();
        await capture(page, "interactions", "answer");
      }
      if (href === "/agents") {
        await page.locator(".agent summary").first().click();
        await capture(page, "interactions", "agent-trace");
      }
    }
    await page.getByLabel("Account", { exact: true }).click();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
  });
}
test("keyboard search, theme, tablet and failure recovery", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1024 });
  await page.goto("/");
  await signIn(page);
  await page.keyboard.press("Control+k");
  await page.getByLabel("Search", { exact: true }).fill("Incident Center");
  await capture(page, "interactions", "palette");
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/incidents$/);
  const previous = await page.locator("html").getAttribute("data-theme");
  await page.getByLabel("Toggle light/dark theme").click();
  await page.reload();
  await expect(page.locator("main h1")).toBeVisible();
  await expect(page.locator("html")).not.toHaveAttribute("data-theme", previous!);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/v1/analysis?*", async (route) => {
    await gate;
    await route.fulfill({ status: 503, json: { error: { message: "Analysis temporarily unavailable" } } });
  });
  await page.reload();
  try {
    await expect(page.getByText(/Loading dataset and running/)).toBeVisible();
    await page.screenshot({ path: "screenshots/redesign/interactions/loading.png", animations: "disabled" });
  } finally {
    release();
  }
  await expect(page.getByRole("alert")).toBeVisible();
  await capture(page, "interactions", "error");
  await page.unrouteAll();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator("main h1")).toBeVisible();
});
