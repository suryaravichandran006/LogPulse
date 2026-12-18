import { getStore } from "@/db/provider";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(): Promise<Response> {
  const timeout = AbortSignal.timeout(2_000);
  let ok = false;
  // The timeout bounds the response, not the database driver's operation.
  const pendingCheck = getStore()
    .then((store) => store.healthCheck())
    .then((result) => result.ok, () => false);
  let onTimeout: (() => void) | undefined;
  try {
    const deadline = new Promise<boolean>((resolve) => {
      onTimeout = () => resolve(false);
      timeout.addEventListener("abort", onTimeout, { once: true });
    });
    ok = await Promise.race([pendingCheck, deadline]);
  } finally {
    if (onTimeout) timeout.removeEventListener("abort", onTimeout);
  }
  return Response.json({ ok }, { status: ok ? 200 : 503, headers: { "Cache-Control": "no-store" } });
}
