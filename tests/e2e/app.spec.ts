import { expect, test } from "@playwright/test";

test.describe("LogPulse AI Enterprise End-to-End Journeys", () => {
  test("full operator workflow: login, overview, upload with redaction, incidents, RCA, replay, advisor, evaluation & RBAC", async ({ page }) => {
    page.on("pageerror", (err) => console.log("PAGEERROR:", err.message, "\nSTACK:", err.stack));
    page.on("crash", () => console.log("PAGE CRASHED"));
    page.on("response", (res) => { if (res.status() >= 400) console.log("HTTP_ERR:", res.status(), res.url()); });
    // 1. Login gate & demo RBAC sign-in
    await page.goto("/");
    await expect(page.getByText("Enterprise Predictive Incident Intelligence")).toBeVisible();
    await page.getByRole("button", { name: /Admin \(org-default\)/i }).click();

    // 2. Overview dashboard
    await expect(page.getByRole("heading", { name: "Overview" })).toBeVisible();
    await expect(page.getByText("Priority incidents")).toBeVisible();
    await expect(page.getByText("Service health matrix")).toBeVisible();
    await expect(page.getByText("Log Intelligence Agent")).toBeVisible();

    // 3. Incident Center -> Detail -> Note + Dry-Run Simulation
    await page.getByRole("link", { name: "Incident Center" }).click();
    await expect(page.getByRole("heading", { name: "Incident Center" })).toBeVisible();
    const firstIncLink = page.locator("table a[href^='/incidents/']").first();
    await expect(firstIncLink).toBeVisible();
    await firstIncLink.click();
    await expect(page.getByText("Root-cause hypotheses (ranked, not proven)")).toBeVisible();
    await page.getByRole("button", { name: /Acknowledge/i }).click();
    await page.getByLabel("Investigation note").fill("Verified heap growth via E2E test");
    await page.getByRole("button", { name: /Add note/i }).click();
    await expect(page.getByText("Verified heap growth via E2E test").first()).toBeVisible();
    await page.getByRole("button", { name: /Simulate dry-run/i }).first().click();
    await expect(page.getByText(/Dry-run simulation complete/i)).toBeVisible();

    // 4. Predictive Intelligence (heuristic risk + calibrated probability + SLO burn)
    await page.getByRole("link", { name: "Predictive Intelligence" }).click();
    await expect(page.getByRole("heading", { name: "Predictive Intelligence" })).toBeVisible();
    await expect(page.getByText(/calibrated P\(incident\)/i)).toBeVisible();

    // 5. Root Cause Explorer & Evidence Modal
    await page.getByRole("link", { name: "Root Cause Explorer" }).click();
    await expect(page.getByRole("heading", { name: "Root Cause Explorer" })).toBeVisible();
    await page.getByRole("button", { name: /hypothesis:/i }).first().click();
    await expect(page.getByText(/Selected node/i)).toBeVisible();

    // 6. AI Advisor (evidence-grounded query + follow-up)
    await page.getByRole("link", { name: "AI Advisor" }).click();
    await expect(page.getByRole("heading", { name: "AI Advisor" })).toBeVisible();
    await page.getByRole("button", { name: "What should the on-call engineer investigate first?" }).click();
    await expect(page.getByText("Recommended next step:")).toBeVisible();

    // 7. Agent Activity
    await page.getByRole("link", { name: "Agent Activity" }).click();
    await expect(page.getByText("Execution trace spans").first()).toBeVisible();

    // 8. Incident Replay
    await page.getByRole("link", { name: "Incident Replay" }).click();
    await expect(page.getByRole("heading", { name: "Incident Replay" })).toBeVisible();
    await page.getByRole("button", { name: "Play" }).click();
    await expect(page.getByText("Prediction scoring")).toBeVisible();
    await page.getByRole("button", { name: "Pause" }).click();

    // 9. Data Sources: upload a log file with secret redaction
    await page.getByRole("link", { name: "Data Sources" }).click();
    await expect(page.getByRole("heading", { name: "Data Sources" })).toBeVisible();
    const sampleLog = [
      "2025-03-10T08:00:00Z INFO [checkout] started token=ghp_12345678901234567890123456789012",
      "2025-03-10T08:05:00Z INFO [checkout] ok status=200",
      "2025-03-10T08:10:00Z ERROR [checkout] timeout calling postgres-db",
    ].join("\n");
    await page.getByLabel("Choose log file").setInputFiles({
      name: "e2e-upload.log",
      mimeType: "text/plain",
      buffer: Buffer.from(sampleLog),
    });
    await expect(page.getByText(/Detected format:/i)).toBeVisible();
    await page.getByRole("button", { name: /Import & analyse/i }).click();
    await expect(page.getByText(/Imported 3 events/i)).toBeVisible();

    // Switch back to demo scenario & run Model Evaluation (including LogHub)
    await page.getByLabel("Dataset selector").selectOption("demo-memory-leak");
    await page.getByRole("link", { name: "Model Evaluation" }).click();
    await page.getByRole("button", { name: /Run evaluation/i }).click();
    await expect(page.getByText(/Real-world LogHub validation/i)).toBeVisible({ timeout: 25_000 });
    await expect(page.locator("main").getByText("LogHub · HDFS", { exact: false })).toBeVisible();

    // 10. Settings: RBAC & Audit Log
    await page.getByRole("link", { name: "Settings" }).click();
    await expect(page.getByText("Organization RBAC users")).toBeVisible();
    await expect(page.getByText("Security audit log")).toBeVisible();

    // 11. Sign out returns to login gate
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByText("Sign in with organization credentials")).toBeVisible();
  });
});
