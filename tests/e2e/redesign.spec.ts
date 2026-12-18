import { test, expect, type Page } from "@playwright/test";
import { appendFileSync, mkdirSync } from "node:fs";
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
async function authAction(page: Page, operation: "login" | "logout", name: string) {
  const button = page.getByRole("button", { name, exact: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    const [response] = await Promise.all([
      page.waitForResponse((r) => new URL(r.url()).pathname === "/api/v1/auth/" + operation && r.request().method() === "POST"),
      button.click(),
    ]);
    if (response.status() !== 429) {
      expect(response.ok()).toBe(true);
      return;
    }
    const seconds = Math.min(60, Math.max(1, Number(response.headers()["retry-after"]) || 1));
    await new Promise((resolve) => setTimeout(resolve, (seconds + 1) * 1000));
  }
  throw new Error("Authentication remained throttled after its Retry-After interval.");
}
async function signIn(page: Page) {
  await page.getByLabel("Email", { exact: true }).fill("e2e-admin@logpulse.local");
  await page.getByLabel("Password", { exact: true }).fill("E2e-Admin-Password-2026!");
  await authAction(page, "login", "Sign in");
  await expect(page.getByRole("heading", { name: "Service health matrix" })).toBeVisible({ timeout: 20000 });
}
async function capture(page: Page, folder: string, name: string, fullPage = false) {
  await page.waitForLoadState("networkidle");
  await page.evaluate(() => document.fonts.ready.then(() => true));
  const root = join("screenshots", "refinement-v2");
  const dir = join(root, folder);
  mkdirSync(dir, { recursive: true });
  const mask = [page.locator("main time, .agent .duration, .fold > summary code")];
  const options = { mask, animations: "disabled" as const, caret: "hide" as const, fullPage };
  await page.screenshot({ ...options, mask: [], path: join(dir, name + ".png") });
  const meta = await page.evaluate(() => ({
    route: location.pathname,
    theme: document.documentElement.dataset.theme ?? "default",
    dataset: document.querySelector(".dataset-picker summary")?.getAttribute("title"),
    analysisContext: document.querySelector(".source .popover p")?.textContent,
  }));
  appendFileSync(join(root, "captures.jsonl"), JSON.stringify({ folder, name, viewport: page.viewportSize(), ...meta }) + "\n");
  expect
    .soft(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), name)
    .toBeLessThanOrEqual(1);
  if (process.env.LOGPULSE_COMPARE === "1")
    await expect(page).toHaveScreenshot(folder + "-" + name + ".png", { ...options, maxDiffPixelRatio: 0.002 });
}

test.use({ reducedMotion: "reduce", timezoneId: "UTC" });
for (const [folder, width, height] of [
  ["desktop-dark", 1440, 960],
  ["desktop-light", 1440, 960],
  ["tablet", 768, 1024],
  ["mobile", 390, 844],
] as const) {
  test("workspace screens " + folder, async ({ page }) => {
    test.setTimeout(180000);
    await page.setViewportSize({ width, height });
    const theme = folder === "desktop-light" ? "light" : "dark";
    await page.emulateMedia({ colorScheme: theme });
    await page.addInitScript((mode) => localStorage.setItem("lp-theme", mode), theme);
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
      if (name === "01-overview" && folder === "desktop-dark") {
        await capture(page, folder, name + "-full", true);
        await page.getByLabel(/^Dataset selector/).click();
        const search = page.getByRole("textbox", { name: "Search datasets" });
        await expect(search).toBeFocused();
        await search.fill("memory");
        await expect(page.getByRole("button", { name: /memory/i }).first()).toBeVisible();
        await capture(page, "interactions", "dataset-picker");
        await page.keyboard.press("Escape");
        await expect(page.getByLabel(/^Dataset selector/)).toBeFocused();
      }
      if (name !== "00-sign-in") await expect(page.locator("nav [aria-current=page]")).toHaveCount(1);
      if (folder === "mobile" && name === "01-overview") {
        await page.getByLabel("Open navigation").click();
        await capture(page, "interactions", "navigation");
        await page.keyboard.press("Escape");
      }
      if (folder !== "desktop-dark") continue;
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
        await expect(page.getByRole("button", { name: /^Inspect event/ }).first()).toBeVisible();
        await page.getByRole("button", { name: /^Inspect event/ }).first().click();
        await capture(page, "interactions", "log-inspector");
        await page.keyboard.press("Escape");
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
        await expect(page.getByText("Finding", { exact: true })).toBeVisible();
        await capture(page, "interactions", "answer");
      }
      if (href === "/agents") {
        await page.getByRole("button", { name: /Inspect stage/i }).first().click();
        await capture(page, "interactions", "agent-trace");
        await page.keyboard.press("Escape");
      }
    }
    await page.getByLabel("Account", { exact: true }).click();
    await authAction(page, "logout", "Sign out");
    await expect(page.getByLabel("Email", { exact: true })).toBeVisible();
  });
}
test("keyboard search, theme, tablet and failure recovery", async ({ page }) => {
  test.setTimeout(180000);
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
    await page.screenshot({ path: "screenshots/refinement-v2/interactions/loading.png", animations: "disabled" });
  } finally {
    release();
  }
  await expect(page.getByRole("alert")).toBeVisible();
  await capture(page, "interactions", "error");
  await page.unrouteAll();
  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.locator("main h1")).toBeVisible();
});
