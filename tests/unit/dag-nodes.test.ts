import type { FlowEdge, FlowNode } from "@/contracts/workflow";
import {
  computeTopologicalLevels,
  topologicalSortKahn,
  validateDag,
} from "@/core/graph/dag";
import { executeWorkflowGraph, replayFromNode } from "@/core/graph/executor";
import { executeAiSummaryNode } from "@/core/nodes/ai-summary";
import { executeConditionNode } from "@/core/nodes/condition";
import { executeHttpRequestNode } from "@/core/nodes/http-request";
import { executeTransformNode } from "@/core/nodes/transform";
import { isBlockedIpAddress } from "@/lib/ssrf";
import { describe, expect, it } from "vitest";

function makeNode(id: string, data: FlowNode["data"]): FlowNode {
  return { id, type: "flowNode", position: { x: 0, y: 0 }, data };
}

describe("FlowForge — DAG Topology, Parallel Execution, Nodes & Replay", () => {
  it("detects simple and complex cycles accurately", () => {
    const nodes: FlowNode[] = [
      makeNode("n1", { nodeType: "trigger", label: "Start", payload: {} }),
      makeNode("n2", {
        nodeType: "transform",
        label: "Step A",
        template: { ok: true },
      }),
      makeNode("n3", {
        nodeType: "transform",
        label: "Step B",
        template: { ok: true },
      }),
      makeNode("n4", {
        nodeType: "transform",
        label: "Step C",
        template: { ok: true },
      }),
      makeNode("n5", {
        nodeType: "log_notify",
        label: "Downstream",
        channel: "ops",
        messageTemplate: "done",
      }),
    ];
    const edges: FlowEdge[] = [
      { id: "e1", source: "n1", target: "n2" },
      { id: "e2", source: "n2", target: "n3" },
      { id: "e3", source: "n3", target: "n4" },
      { id: "e4", source: "n4", target: "n2" },
      { id: "e5", source: "n4", target: "n5" },
    ];

    const result = validateDag(nodes, edges);
    expect(result.valid).toBe(false);
    expect(result.cycleNodes).toEqual(["n2", "n3", "n4"]);
    expect(result.cycleEdges).toEqual(["e2", "e3", "e4"]);

    const selfLoopNodes: FlowNode[] = [
      makeNode("s1", { nodeType: "transform", label: "Self", template: {} }),
    ];
    const selfLoopEdges: FlowEdge[] = [
      { id: "e-self", source: "s1", target: "s1" },
    ];
    const selfRes = validateDag(selfLoopNodes, selfLoopEdges);
    expect(selfRes.valid).toBe(false);
    expect(selfRes.cycleNodes).toEqual(["s1"]);
    expect(selfRes.cycleEdges).toEqual(["e-self"]);
  });

  it("computes parallel topological levels via Kahn O(V + E) and executes levels concurrently", async () => {
    const nodes: FlowNode[] = [
      makeNode("t", {
        nodeType: "trigger",
        label: "T",
        payload: { user: { name: "Ada" } },
      }),
      makeNode("a", {
        nodeType: "transform",
        label: "A",
        template: { tagA: "A-{{input.user.name}}" },
      }),
      makeNode("b", {
        nodeType: "transform",
        label: "B",
        template: { tagB: "B-{{input.user.name}}" },
      }),
      makeNode("c", {
        nodeType: "log_notify",
        label: "C",
        channel: "x",
        messageTemplate: "{{input.tagA}} + {{input.tagB}}",
      }),
    ];
    const edges: FlowEdge[] = [
      { id: "e1", source: "t", target: "a" },
      { id: "e2", source: "t", target: "b" },
      { id: "e3", source: "a", target: "c" },
      { id: "e4", source: "b", target: "c" },
    ];

    expect(computeTopologicalLevels(nodes, edges)).toEqual([
      ["t"],
      ["a", "b"],
      ["c"],
    ]);
    expect(topologicalSortKahn(nodes, edges)).toEqual(["t", "a", "b", "c"]);

    const exec = await executeWorkflowGraph({ nodes, edges });
    expect(exec.status).toBe("success");
    const cLog = exec.nodeLogs.find((l) => l.nodeId === "c");
    expect(cLog?.outputJson.message).toBe("A-Ada + B-Ada");
  });

  it("propagates ConditionNode branches and rejects prototype pollution without eval()", async () => {
    const input = { order: { total: 250 }, tags: ["vip", "express"] };
    expect(
      executeConditionNode(
        {
          nodeType: "condition",
          label: "gt",
          fieldPath: "input.order.total",
          operator: ">",
          value: "100",
        },
        input,
      ).matched,
    ).toBe(true);

    expect(
      executeConditionNode(
        {
          nodeType: "condition",
          label: "proto",
          fieldPath: "__proto__.toString",
          operator: "!=",
          value: "",
        },
        input,
      ).matched,
    ).toBe(false);

    expect(
      executeConditionNode(
        {
          nodeType: "condition",
          label: "constructor",
          fieldPath: "constructor.prototype",
          operator: "!=",
          value: "",
        },
        input,
      ).matched,
    ).toBe(false);

    const nodes: FlowNode[] = [
      makeNode("trig", {
        nodeType: "trigger",
        label: "Trigger",
        payload: { order: { total: 40 } },
      }),
      makeNode("cond", {
        nodeType: "condition",
        label: "Check Total",
        fieldPath: "input.order.total",
        operator: ">",
        value: "100",
      }),
      makeNode("vip", {
        nodeType: "log_notify",
        label: "VIP",
        channel: "vip",
        messageTemplate: "VIP",
      }),
      makeNode("std", {
        nodeType: "log_notify",
        label: "Standard",
        channel: "std",
        messageTemplate: "STD",
      }),
    ];
    const edges: FlowEdge[] = [
      { id: "e1", source: "trig", target: "cond" },
      { id: "e2", source: "cond", target: "vip", sourceHandle: "true" },
      { id: "e3", source: "cond", target: "std", sourceHandle: "false" },
    ];

    const result = await executeWorkflowGraph({ nodes, edges });
    expect(result.nodeLogs.find((l) => l.nodeId === "vip")?.status).toBe(
      "skipped",
    );
    expect(result.nodeLogs.find((l) => l.nodeId === "std")?.status).toBe(
      "success",
    );
  });

  it("interpolates {{dot.path}} templates cleanly in TransformNode", () => {
    const output = executeTransformNode(
      {
        nodeType: "transform",
        label: "Project Customer",
        template: {
          email: "{{input.customer.email}}",
          greeting: "Hola {{input.customer.name}}",
          amount: "{{input.order.total}}",
        },
      },
      {
        customer: { name: "Ada", email: "ada@flowforge.dev" },
        order: { total: 199 },
      },
    );

    expect(output).toEqual({
      email: "ada@flowforge.dev",
      greeting: "Hola Ada",
      amount: "199",
    });
  });

  it("blocks SSRF private/loopback/metadata IPs and URLs in HttpRequestNode", async () => {
    expect(isBlockedIpAddress("127.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("169.254.169.254")).toBe(true);
    expect(isBlockedIpAddress("10.0.0.1")).toBe(true);
    expect(isBlockedIpAddress("::1")).toBe(true);
    expect(isBlockedIpAddress("8.8.8.8")).toBe(false);

    await expect(
      executeHttpRequestNode(
        {
          nodeType: "http",
          label: "Metadata SSRF",
          method: "GET",
          url: "http://169.254.169.254/latest/meta-data/",
        },
        {},
      ),
    ).rejects.toThrow(/SSRF guard/i);

    await expect(
      executeHttpRequestNode(
        {
          nodeType: "http",
          label: "File protocol",
          method: "GET",
          url: "file:///etc/passwd",
        },
        {},
      ),
    ).rejects.toThrow(/Disallowed URL protocol/i);
  });

  it("runs AiSummaryNode in deterministic Demo AI local mode when keys are absent", async () => {
    const prevOpenAi = process.env.OPENAI_API_KEY;
    const prevGemini = process.env.GEMINI_API_KEY;
    process.env.OPENAI_API_KEY = "";
    process.env.GEMINI_API_KEY = "";

    const output = await executeAiSummaryNode(
      { nodeType: "ai_summary", label: "AI", prompt: "Clasificar orden" },
      {
        order: { total: 420 },
        customer: { tier: "VIP", email: "vip@test.dev" },
      },
    );

    expect(output.mode).toBe("Demo AI local");
    expect(output.classification).toBe("HIGH_PRIORITY_VIP");

    if (prevOpenAi) process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevGemini) process.env.GEMINI_API_KEY = prevGemini;
  });

  it("replays from a failed node reusing upstream checkpoints", async () => {
    const nodes: FlowNode[] = [
      makeNode("t1", {
        nodeType: "trigger",
        label: "Trigger",
        payload: { item: "widget" },
      }),
      makeNode("tr1", {
        nodeType: "transform",
        label: "Transform",
        template: { itemName: "{{input.item}}" },
      }),
      makeNode("l1", {
        nodeType: "log_notify",
        label: "Notify",
        channel: "ops",
        messageTemplate: "Processed {{input.itemName}}",
      }),
    ];
    const edges: FlowEdge[] = [
      { id: "e1", source: "t1", target: "tr1" },
      { id: "e2", source: "tr1", target: "l1" },
    ];

    const prevLogs = [
      {
        nodeId: "t1",
        nodeType: "trigger" as const,
        status: "success" as const,
        inputJson: { item: "widget" },
        outputJson: { item: "checkpointed-widget" },
        errorMessage: null,
        durationMs: 2,
        executedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        nodeId: "tr1",
        nodeType: "transform" as const,
        status: "success" as const,
        inputJson: { item: "checkpointed-widget" },
        outputJson: { itemName: "checkpointed-widget" },
        errorMessage: null,
        durationMs: 3,
        executedAt: "2026-01-01T00:00:00.000Z",
      },
      {
        nodeId: "l1",
        nodeType: "log_notify" as const,
        status: "failed" as const,
        inputJson: { itemName: "checkpointed-widget" },
        outputJson: {},
        errorMessage: "Simulated transient error",
        durationMs: 1,
        executedAt: "2026-01-01T00:00:00.000Z",
      },
    ];

    const replay = await replayFromNode({
      nodes,
      edges,
      targetNodeId: "l1",
      previousLogs: prevLogs,
    });

    expect(replay.status).toBe("success");
    // Upstream nodes keep exact checkpoint timestamps/outputs
    expect(replay.nodeLogs.find((l) => l.nodeId === "t1")?.executedAt).toBe(
      "2026-01-01T00:00:00.000Z",
    );
    expect(
      replay.nodeLogs.find((l) => l.nodeId === "l1")?.outputJson.message,
    ).toBe("Processed checkpointed-widget");
  });
});
