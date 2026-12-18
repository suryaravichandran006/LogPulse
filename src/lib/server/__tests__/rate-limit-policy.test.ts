import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getStore } from "@/db/provider";
import type { PersistenceStore } from "@/db/store";
import { checkRateLimit, resetRateLimitsForTests } from "../rate-limit";

vi.mock("@/db/provider", () => ({ getStore: vi.fn() }));
const loadStore = vi.mocked(getStore);
const consume = vi.fn();
function store(mode: PersistenceStore["mode"]) {
  loadStore.mockResolvedValue({ mode, consumeRateLimit: consume } as unknown as PersistenceStore);
}

describe("rate limit policy", () => {
  beforeEach(() => {
    resetRateLimitsForTests();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("LOGPULSE_STORAGE_MODE", "postgres");
    vi.stubEnv("LOGPULSE_RATE_LIMIT_MAX_REQUESTS", "120");
    vi.stubEnv("LOGPULSE_RATE_LIMIT_WINDOW_MS", "60000");
    vi.stubEnv("DATABASE_URL", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.useRealTimers();
    vi.resetAllMocks();
  });

  it("uses the distributed decision without altering it", async () => {
    store("postgres");
    const decision = { allowed: false, limit: 30, remaining: 0, retryAfterSec: 17 };
    consume.mockResolvedValue(decision);
    expect(await checkRateLimit("auth", 30)).toEqual(decision);
    expect(consume).toHaveBeenCalledWith("auth", 30, 60000);
  });

  it("does not admit traffic when the distributed limiter rejects with an error", async () => {
    store("postgres");
    consume.mockRejectedValue(new Error("test-only backend outage"));
    expect(await checkRateLimit("api")).toMatchObject({ allowed: false, unavailable: true });
  });

  it("rejects store initialization failure and unexpected local fallback", async () => {
    loadStore.mockRejectedValue(new Error("test-only startup failure"));
    expect(await checkRateLimit("api")).toMatchObject({ allowed: false, unavailable: true });
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("LOGPULSE_STORAGE_MODE", "auto");
    vi.stubEnv("DATABASE_URL", "configured");
    store("local");
    expect(await checkRateLimit("api")).toMatchObject({ allowed: false, unavailable: true });
  });

  it("rejects misconfigured defaults even when route overrides are present", async () => {
    vi.stubEnv("LOGPULSE_RATE_LIMIT_MAX_REQUESTS", "not-a-number");
    expect(await checkRateLimit("auth", 30)).toMatchObject({ allowed: false, unavailable: true });
    expect(loadStore).not.toHaveBeenCalled();
  });

  it("keeps local counters bounded without discarding current budgets", async () => {
    vi.useFakeTimers();
    vi.stubEnv("LOGPULSE_STORAGE_MODE", "local");
    store("local");
    for (let index = 0; index < 10000; index++) {
      const result = await checkRateLimit(`fixture-${index}`, 1, 1000);
      if (!result.allowed) throw new Error("Local limit reached prematurely");
    }
    expect(await checkRateLimit("new", 1, 1000)).toMatchObject({ allowed: false, unavailable: true });
    expect(await checkRateLimit("fixture-0", 1, 1000)).toMatchObject({ allowed: false, remaining: 0 });
    vi.advanceTimersByTime(1000);
    expect(await checkRateLimit("new", 1, 1000)).toMatchObject({ allowed: true, remaining: 0 });
    expect(consume).not.toHaveBeenCalled();
  });
});
