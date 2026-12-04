import { checkDbHealth, getDb } from "@/db";
import {
  getRequestId,
  jsonWithRequestId,
  problemDetailsResponse,
} from "@/lib/problem-details";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const requestId = getRequestId(request);
  const start = performance.now();
  try {
    await getDb();
    checkDbHealth();
    return jsonWithRequestId(
      {
        ready: true,
        service: "flowforge-dag",
        dbLatencyMs: Number((performance.now() - start).toFixed(2)),
        timestamp: new Date().toISOString(),
      },
      { status: 200, requestId },
    );
  } catch {
    return problemDetailsResponse({
      status: 503,
      title: "Not Ready",
      detail: "SQLite readiness probe failed",
      requestId,
    });
  }
}
