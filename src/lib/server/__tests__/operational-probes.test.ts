import { afterEach, describe, expect, it, vi } from "vitest";
import { GET as live } from "@/app/api/live/route";
import { GET as ready } from "@/app/api/ready/route";
import { getStore } from "@/db/provider";

vi.mock("@/db/provider", () => ({ getStore: vi.fn() }));

afterEach(() => vi.resetAllMocks());

describe("operational probes", () => {
  it("reports liveness without consulting storage", async () => {
    expect(live().status).toBe(200);
    expect(getStore).not.toHaveBeenCalled();
  });

  it("requires healthy storage for readiness and omits backend details", async () => {
    vi.mocked(getStore).mockResolvedValue({
      healthCheck: async () => ({ ok: true, mode: "postgres", detail: "not for public output" }),
    } as Awaited<ReturnType<typeof getStore>>);
    const result = await ready();
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("no-store");
    expect(await result.json()).toEqual({ ok: true });
  });

  it("returns sanitized 503 when storage errors", async () => {
    vi.mocked(getStore).mockRejectedValue(new Error("not for public output"));
    const result = await ready();
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ ok: false });
  });
});
