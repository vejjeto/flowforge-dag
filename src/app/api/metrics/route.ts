import { getDb } from "@/db";
import { workflowRuns, workflows } from "@/db/schema";
import { getRequestId } from "@/lib/problem-details";
import { count } from "drizzle-orm";

export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const requestId = getRequestId(request);
  const start = performance.now();
  let dbReady = 0;
  let workflowsTotal = 0;
  let runsTotal = 0;

  try {
    const db = await getDb();
    const [wfRow] = await db.select({ total: count() }).from(workflows);
    const [runRow] = await db.select({ total: count() }).from(workflowRuns);
    dbReady = 1;
    workflowsTotal = Number(wfRow?.total ?? 0);
    runsTotal = Number(runRow?.total ?? 0);
  } catch {
    dbReady = 0;
  }

  const dbPingMs = Number((performance.now() - start).toFixed(2));
  const mem = process.memoryUsage();
  const lines = [
    "# HELP flowforge_db_ready SQLite readiness status (1 = ready, 0 = down)",
    "# TYPE flowforge_db_ready gauge",
    `flowforge_db_ready ${dbReady}`,
    "# HELP flowforge_db_ping_ms SQLite probe latency in milliseconds",
    "# TYPE flowforge_db_ping_ms gauge",
    `flowforge_db_ping_ms ${dbPingMs}`,
    "# HELP flowforge_workflows_total Total persisted DAG workflows",
    "# TYPE flowforge_workflows_total gauge",
    `flowforge_workflows_total ${workflowsTotal}`,
    "# HELP flowforge_runs_total Total recorded DAG execution runs",
    "# TYPE flowforge_runs_total gauge",
    `flowforge_runs_total ${runsTotal}`,
    "# HELP process_uptime_seconds Process uptime in seconds",
    "# TYPE process_uptime_seconds gauge",
    `process_uptime_seconds ${Math.round(process.uptime())}`,
    "# HELP process_resident_memory_bytes Resident set size in bytes",
    "# TYPE process_resident_memory_bytes gauge",
    `process_resident_memory_bytes ${mem.rss}`,
    "",
  ];

  return new Response(lines.join("\n"), {
    status: 200,
    headers: {
      "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
      "Cache-Control": "no-store",
      "x-request-id": requestId,
    },
  });
}
