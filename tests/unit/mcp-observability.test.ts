import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GET as getHealth } from "@/app/api/health/route";
import { POST as postMcp } from "@/app/api/mcp/route";
import { GET as getMetrics } from "@/app/api/metrics/route";
import { GET as getOpenApi } from "@/app/api/openapi.json/route";
import { GET as getReady } from "@/app/api/ready/route";
import { POST as replayFromNodeRoute } from "@/app/api/runs/[runId]/replay-from/[nodeId]/route";
import { POST as executeWorkflowRoute } from "@/app/api/workflows/[id]/execute/route";
import { GET as getWorkflowRoute } from "@/app/api/workflows/[id]/route";
import { POST as createWorkflowRoute } from "@/app/api/workflows/route";
import type { FlowNode } from "@/contracts/workflow";
import { executeWorkflowGraph } from "@/core/graph/executor";
import { executeHttpRequestNode } from "@/core/nodes/http-request";
import { getDb, resetDbConnection, seedDatabase } from "@/db";
import { register } from "@/instrumentation";
import { validateEnv } from "@/lib/env";
import { translations } from "@/lib/i18n";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

let tempDir = "";

function makeNode(id: string, data: FlowNode["data"]): FlowNode {
  return { id, type: "flowNode", position: { x: 0, y: 0 }, data };
}

beforeAll(async () => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "flowforge-test-"));
  process.env.FLOWFORGE_DB_PATH = path.join(tempDir, "test.db");
  resetDbConnection();
  const db = await getDb();
  await seedDatabase(db);
});

afterAll(() => {
  resetDbConnection();
  if (tempDir && fs.existsSync(tempDir)) {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
});

describe("FlowForge — API, MCP, SSRF Redirects & Observability", () => {
  it("validates env.ts fail-fast and SKIP_ENV_VALIDATION=true", () => {
    expect(() =>
      validateEnv({ NEXT_PUBLIC_APP_URL: "not-a-valid-url" }),
    ).toThrow(/Invalid environment configuration/);

    const skipped = validateEnv({
      NEXT_PUBLIC_APP_URL: "not-a-valid-url",
      SKIP_ENV_VALIDATION: "true",
    });
    expect(skipped.SKIP_ENV_VALIDATION).toBe("true");
  });

  it("serves /api/health, /api/openapi.json, RFC 7807 + x-request-id, and replay route", async () => {
    const healthRes = await getHealth(
      new Request("http://localhost:3006/api/health"),
    );
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("x-request-id")).toBeTruthy();
    const healthBody = (await healthRes.json()) as {
      status: string;
      service: string;
    };
    expect(healthBody.status).toBe("ok");
    expect(healthBody.service).toBe("flowforge-dag");

    const specRes = await getOpenApi(
      new Request("http://localhost:3006/api/openapi.json"),
    );
    expect(specRes.status).toBe(200);
    const spec = (await specRes.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.paths["/api/mcp"]).toBeDefined();

    // RFC 7807 on missing workflow
    const notFoundRes = await getWorkflowRoute(
      new Request("http://localhost:3006/api/workflows/missing-id", {
        headers: { "x-request-id": "req-rfc-404" },
      }),
      { params: Promise.resolve({ id: "missing-id" }) },
    );
    expect(notFoundRes.status).toBe(404);
    expect(notFoundRes.headers.get("content-type")).toContain(
      "application/problem+json",
    );
    expect(notFoundRes.headers.get("x-request-id")).toBe("req-rfc-404");

    // Create + Execute + Replay via API routes
    const createRes = await createWorkflowRoute(
      new Request("http://localhost:3006/api/workflows", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          name: "Test Persistence Flow",
          description: "Vitest integration flow",
          nodes: [
            makeNode("t-1", {
              nodeType: "trigger",
              label: "Trigger",
              payload: { customer: { email: "test@flowforge.dev" } },
            }),
            makeNode("l-1", {
              nodeType: "log_notify",
              label: "Notify",
              channel: "ci",
              messageTemplate: "Email {{input.customer.email}}",
            }),
          ],
          edges: [{ id: "e-tl", source: "t-1", target: "l-1" }],
        }),
      }),
    );
    expect(createRes.status).toBe(201);
    const { workflow } = (await createRes.json()) as {
      workflow: { id: string };
    };

    const execRes = await executeWorkflowRoute(
      new Request(
        `http://localhost:3006/api/workflows/${workflow.id}/execute`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({}),
        },
      ),
      { params: Promise.resolve({ id: workflow.id }) },
    );
    expect(execRes.status).toBe(200);
    const execData = (await execRes.json()) as {
      run: { id: string; status: string };
      nodeLogs: Array<{ nodeId: string }>;
    };
    expect(execData.run.status).toBe("success");
    expect(execData.nodeLogs).toHaveLength(2);

    const replayRes = await replayFromNodeRoute(
      new Request(
        `http://localhost:3006/api/runs/${execData.run.id}/replay-from/l-1`,
        {
          method: "POST",
        },
      ),
      { params: Promise.resolve({ runId: execData.run.id, nodeId: "l-1" }) },
    );
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as {
      replayedFromNodeId: string;
    };
    expect(replayBody.replayedFromNodeId).toBe("l-1");
  });

  it("exposes MCP tools list_workflows, validate_dag, and run_workflow via POST /api/mcp", async () => {
    const listRes = await postMcp(
      new Request("http://localhost:3006/api/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "list_workflows", arguments: {} },
        }),
      }),
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: { structuredContent: { workflows: Array<{ id: string }> } };
    };
    expect(
      listJson.result.structuredContent.workflows.length,
    ).toBeGreaterThanOrEqual(2);

    const valRes = await postMcp(
      new Request("http://localhost:3006/api/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "validate_dag",
            arguments: { workflowId: "wf-ecommerce-order-alert" },
          },
        }),
      }),
    );
    const valJson = (await valRes.json()) as {
      result: { structuredContent: { valid: boolean; levels: string[][] } };
    };
    expect(valJson.result.structuredContent.valid).toBe(true);
    expect(
      valJson.result.structuredContent.levels.length,
    ).toBeGreaterThanOrEqual(2);

    const runRes = await postMcp(
      new Request("http://localhost:3006/api/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "run_workflow",
            arguments: {
              workflowId: "wf-ecommerce-order-alert",
              triggerPayload: { order: { id: "ORD-MCP", total: 350 } },
            },
          },
        }),
      }),
    );
    const runJson = (await runRes.json()) as {
      result: { structuredContent: { run: { status: string } } };
    };
    expect(runJson.result.structuredContent.run.status).toBe("success");
  });

  it("maintains full i18n es/en dictionary parity with non-empty strings", () => {
    const esKeys = Object.keys(translations.es).sort();
    const enKeys = Object.keys(translations.en).sort();
    expect(esKeys).toEqual(enKeys);
    expect(esKeys.length).toBeGreaterThan(0);

    for (const key of esKeys) {
      const k = key as keyof typeof translations.es;
      expect(translations.es[k].trim().length).toBeGreaterThan(0);
      expect(translations.en[k].trim().length).toBeGreaterThan(0);
    }
  });

  it("blocks SSRF redirects in HttpRequestNode and enforces global execution timeout", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 302,
        headers: { location: "http://169.254.169.254/latest/meta-data/" },
      })) as typeof fetch;

    try {
      await expect(
        executeHttpRequestNode(
          {
            nodeType: "http",
            label: "Redirect SSRF",
            method: "GET",
            url: "https://93.184.216.34/redirect",
          },
          {},
        ),
      ).rejects.toThrow(/SSRF|private|link-local|blocked/i);
    } finally {
      globalThis.fetch = originalFetch;
    }

    const slowFetch = (async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;
    globalThis.fetch = slowFetch;
    try {
      const timedOut = await executeWorkflowGraph({
        nodes: [
          makeNode("t-slow", {
            nodeType: "trigger",
            label: "Trigger",
            payload: {},
          }),
          makeNode("h-slow", {
            nodeType: "http",
            label: "Slow HTTP",
            method: "GET",
            url: "https://93.184.216.34/slow",
          }),
        ],
        edges: [{ id: "e-slow", source: "t-slow", target: "h-slow" }],
        globalTimeoutMs: 30,
      });
      expect(timedOut.status).toBe("failed");
      expect(
        timedOut.nodeLogs.find((l) => l.nodeId === "h-slow")?.errorMessage,
      ).toContain("global timeout");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("serves GET /api/ready, GET /api/metrics (Prometheus), and instrumentation hook", async () => {
    const readyRes = await getReady(
      new Request("http://localhost:3006/api/ready", {
        headers: { "x-request-id": "req-ff-ready" },
      }),
    );
    expect(readyRes.status).toBe(200);
    expect(readyRes.headers.get("x-request-id")).toBe("req-ff-ready");
    const readyJson = (await readyRes.json()) as {
      ready: boolean;
      service: string;
    };
    expect(readyJson.ready).toBe(true);
    expect(readyJson.service).toBe("flowforge-dag");

    const metricsRes = await getMetrics(
      new Request("http://localhost:3006/api/metrics"),
    );
    expect(metricsRes.status).toBe(200);
    expect(metricsRes.headers.get("content-type")).toContain(
      "text/plain; version=0.0.4",
    );
    const text = await metricsRes.text();
    expect(text).toContain("flowforge_db_ready 1");
    expect(text).toContain("flowforge_workflows_total");

    const prev = process.env.NEXT_RUNTIME;
    process.env.NEXT_RUNTIME = "nodejs";
    await expect(register()).resolves.toBeUndefined();
    process.env.NEXT_RUNTIME = prev ?? "";
  });
});
