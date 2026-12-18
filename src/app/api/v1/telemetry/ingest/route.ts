import { acceptLogs } from "@/lib/server/accept-logs";

export const runtime = "nodejs";
export const POST = (req: Request) => acceptLogs(req, "structured");
