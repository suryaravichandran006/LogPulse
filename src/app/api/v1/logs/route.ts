import { acceptLogs } from "@/lib/server/accept-logs";
import type { NextRequest } from "next/server";
import { route } from "@/lib/server/router";

export const runtime = "nodejs";
export const POST = (req: Request) => acceptLogs(req, "logs");

// Preserve the authenticated Log Explorer read path.
export function GET(req: NextRequest) {
  return route(req, { params: Promise.resolve({ path: ["logs"] }) });
}
