import { getStore } from "@/db/provider";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const store = await getStore();
    const health = await store.healthCheck();
    return Response.json(
      {
        ok: health.ok,
        service: "logpulse-ai",
        storageMode: health.mode,
        detail: health.detail,
        timestamp: new Date().toISOString(),
      },
      { status: health.ok ? 200 : 503 },
    );
  } catch (e) {
    return Response.json({ ok: false, error: (e as Error).message }, { status: 500 });
  }
}
