import assert from "node:assert/strict";
import { AsyncLocalStorage } from "node:async_hooks";
import test from "node:test";
import { createLangfuseExtension, type LangfuseExtensionOptions, type WorkflowContext } from "../index.ts";
import { __setRuntimeForTest } from "../src/langfuse.ts";
import { clearAllSessionStates, getSessionRunState, runWithSession, state } from "../src/state.ts";
import { isUnsampled, parseWorkflowContext } from "../src/workflow.ts";
import type { LangfuseObservation, LangfuseRuntime, PendingScore } from "../src/types.ts";

const traceId = "0123456789abcdef0123456789abcdef";
const carrier = (spanId: string, flags = "01") => `00-${traceId}-${spanId}-${flags}`;
const parentA = carrier("1111111111111111");
const parentB = carrier("2222222222222222");

test("Pi parses workflow flags separately from its own session ID and prompt", async () => {
  const { parseArgs } = await import("@earendil-works/pi-coding-agent");
  const parsed = parseArgs(["-p", "--session-id", "pi-transcript",
    "--langfuse-session-id=ticket", "--langfuse-traceparent", parentA, "inspect"]);
  assert.equal(parsed.sessionId, "pi-transcript");
  assert.deepEqual(Object.fromEntries(parsed.unknownFlags), { "langfuse-session-id": "ticket", "langfuse-traceparent": parentA });
  assert.deepEqual(parsed.messages, ["inspect"]);
});

test("validates workflow fields independently without disclosing rejected values", () => {
  clearAllSessionStates();
  const diagnostics: unknown[][] = [];
  const warn = console.warn;
  console.warn = (...args) => diagnostics.push(args);
  try {
    for (const sessionId of ["", " ", "a ", "a\nb", "中", "s".repeat(201), "sk-lf-private-canary"]) {
      const parsed = parseWorkflowContext({ sessionId, traceparent: parentA });
      assert.equal(parsed.sessionId, undefined);
      assert.equal(parsed.parent?.spanId, "1111111111111111");
      assert.equal(parsed.parent?.isRemote, true);
    }
    for (const traceparent of [false, "", "f".repeat(513), carrier("0000000000000000"),
      parentA.replace(traceId, "0".repeat(32)), parentA.replace(/^00/, "ff"), parentA.toUpperCase(), parentA + "\n"]) {
      const parsed = parseWorkflowContext({ sessionId: "s".repeat(200), traceparent });
      assert.equal(parsed.sessionId?.length, 200);
      assert.equal(parsed.parent, undefined);
    }
    assert.equal(isUnsampled(parseWorkflowContext({ traceparent: carrier("1111111111111111", "00") })), true);
    assert.equal(diagnostics.length, 2);
    assert.doesNotMatch(JSON.stringify(diagnostics), /private-canary|1111111111111111/);
  } finally { console.warn = warn; }
});

type Handler = (event: Record<string, unknown>, ctx: unknown) => Promise<void>;
type Root = { name: string; attrs: Record<string, unknown>; parentId?: string; observation: LangfuseObservation };

async function withHost(
  flags: WorkflowContext,
  options: LangfuseExtensionOptions,
  run: (host: {
    emit: (event: string, id: string, payload?: Record<string, unknown>, entries?: unknown[]) => Promise<void>;
    roots: Root[]; scores: PendingScore[]; traceIO: string[];
  }) => Promise<void>,
) {
  const previousConfig = state.config;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => Response.json({ successes: [], errors: [] });
  const handlers = new Map<string, Handler>();
  const flagNames: string[] = [];
  const roots: Root[] = [];
  const attrs = new AsyncLocalStorage<Record<string, unknown>>();
  const traceIO: string[] = [];
  const scores: PendingScore[] = [];
  let nextId = 0;
  const observe = (trace: string): LangfuseObservation => ({
    traceId: trace, id: String(++nextId),
    update() { return this; }, end() {},
    startObservation() { return observe(trace); },
    setTraceIO() { traceIO.push(this.id!); },
  });
  const runtime: LangfuseRuntime = {
    startObservation(name, _body, opts) {
      const observation = observe(opts?.parentSpanContext?.traceId ?? `local-${nextId}`);
      roots.push({ name, attrs: attrs.getStore() ?? {}, parentId: opts?.parentSpanContext?.spanId, observation });
      return observation;
    },
    propagateAttributes: (parameters, fn) => attrs.run(parameters, fn),
    pendingScores: scores, scoreClient: {}, scoreFlushAt: 1000,
  };
  clearAllSessionStates();
  state.config = { publicKey: "pk", secretKey: "sk", host: "https://example.invalid", userId: "pi-user" };
  __setRuntimeForTest(runtime);
  try {
    await createLangfuseExtension(options)({
      registerCommand() {},
      registerFlag(name: string) { flagNames.push(name); },
      getFlag(name: string) { return name === "langfuse-session-id" ? flags.sessionId : flags.traceparent; },
      getActiveTools: () => [],
      on(name: string, handler: Handler) { handlers.set(name, handler); },
    } as any);
    assert.deepEqual(flagNames.sort(), ["langfuse-session-id", "langfuse-traceparent"]);
    const emit = (event: string, id: string, payload: Record<string, unknown> = {}, entries: unknown[] = []) =>
      handlers.get(event)!({ type: event, ...payload }, { sessionManager: { getSessionId: () => id, getEntries: () => entries } });
    await run({ emit, roots, scores, traceIO });
  } finally {
    __setRuntimeForTest(null);
    globalThis.fetch = originalFetch;
    state.config = previousConfig;
    clearAllSessionStates();
  }
}

test("two independent Pi sessions share a workflow group through runs and idle observations", async () => {
  await withHost({ sessionId: "ticket" }, {}, async ({ emit, roots, scores }) => {
    await Promise.all(["a", "b"].map(async id => {
      await emit("session_start", id, { reason: "startup" });
      await emit("before_agent_start", id, { prompt: id });
      await emit("tool_call", id, { toolCallId: "same-id", toolName: "read" });
      await emit("tool_result", id, { toolCallId: "same-id", isError: id === "a" });
      await emit("agent_settled", id);
      await emit("session_compact_failed", id);
      await emit("cache_warming_decision", id);
    }));
    assert.equal(roots.length, 6);
    assert.ok(roots.every(r => r.attrs.sessionId === "ticket"));
    const agentTraces = roots.filter(r => r.name === "pi-agent").map(r => r.observation.traceId);
    assert.equal(new Set(agentTraces).size, 2);
    assert.deepEqual(scores.filter(s => s.name === "total_tool_errors").map(s => s.value).sort(), [0, 1]);
    assert.ok(scores.filter(s => s.name === "turn_count").every(s => !s.observationId));
  });
});

test("a snapshot is claimed once per run, including concurrent start hooks, and scores belong to that subtree", async () => {
  const calls = new AsyncLocalStorage<WorkflowContext>();
  let resolutions = 0;
  await withHost({ sessionId: "startup", traceparent: parentA }, {
    getRunContext({ messageType }) {
      assert.equal(messageType, "user");
      resolutions++;
      return calls.getStore();
    },
  }, async ({ emit, roots, scores, traceIO }) => {
    await Promise.all(["a", "b"].map(async (id, i) => {
      await emit("session_start", id, { reason: "startup" });
      const input = i ? { sessionId: "ticket", traceparent: parentB } : { traceparent: parentA };
      await calls.run(input, () => Promise.all([
        emit("before_agent_start", id, { prompt: id }),
        emit("before_agent_start", id, { prompt: id }),
        emit("agent_start", id),
      ]));
      input.traceparent = carrier("3333333333333333");
      await emit("tool_call", id, { toolCallId: "tool", toolName: "read" });
      await emit("tool_result", id, { toolCallId: "tool", isError: true });
      await emit("agent_end", id);
      await emit("agent_start", id);
      await Promise.all([emit("agent_settled", id), emit("agent_settled", id)]);
    }));
    assert.equal(resolutions, 2);
    assert.equal(roots.length, 2);
    assert.equal(traceIO.length, 0);
    assert.deepEqual(roots.map(r => r.parentId).sort(), ["1111111111111111", "2222222222222222"]);
    for (const root of roots) {
      assert.deepEqual(root.attrs, { sessionId: root.parentId === "1111111111111111" ? undefined : "ticket" });
      assert.equal(scores.filter(s => s.observationId === root.observation.id).length, 5);
    }
    assert.equal(scores.length, 12);
    assert.ok(scores.every(s => s.traceId === traceId && s.observationId));
    assert.ok(scores.filter(s => s.name === "tool_is_error").every(s => roots.every(r => r.observation.id !== s.observationId)));
    await emit("session_compact_failed", "a");
    assert.equal(roots.at(-1)?.attrs.sessionId, "startup");
    assert.equal(roots.at(-1)?.parentId, undefined);
  });
});

test("an upstream unsampled run suppresses all emissions and cannot replay its usage in the next run", async () => {
  let first = true;
  await withHost({}, { getRunContext() {
    if (first) { first = false; return { traceparent: carrier("1111111111111111", "00") }; }
  } }, async ({ emit, roots, scores }) => {
    const usage = [{ type: "usage", kind: "cache_warm", id: "warm" }];
    await emit("session_start", "a", { reason: "startup" });
    const opening = emit("before_agent_start", "a", { prompt: "first" });
    await emit("session_compact_failed", "a");
    await opening;
    await emit("agent_start", "a");
    await emit("cache_warming_decision", "a", {}, usage);
    await emit("session_compact_failed", "a");
    await emit("turn_end", "a", { message: { role: "assistant", content: "response" } });
    await emit("tool_call", "a", { toolCallId: "tool", toolName: "read" });
    await emit("tool_result", "a", { toolCallId: "tool", isError: true });
    await emit("agent_settled", "a", {}, usage);
    assert.equal(roots.length, 0);
    assert.equal(scores.length, 0);
    assert.ok(getSessionRunState("a").seenUsageEntryIds.has("warm"));
    await emit("before_agent_start", "a", { prompt: "second" }, usage);
    assert.deepEqual(roots.map(r => [r.name, r.attrs.sessionId, r.parentId]), [["pi-agent", "a", undefined]]);
  });
});

test("startup flags survive prompts but expire on session replacement, reload and shutdown", async () => {
  await withHost({ sessionId: "ticket", traceparent: parentB }, {}, async ({ emit, roots }) => {
    for (const reason of ["new", "resume", "fork", "reload"]) {
      await emit("session_start", "a", { reason: "startup" });
      await emit("session_before_switch", "a");
      await emit("agent_start", "a"); // fallback when Pi omits before_agent_start
      assert.equal(roots.at(-1)?.parentId, "2222222222222222");
      await emit("agent_settled", "a");
      await emit("session_start", "a", { reason });
      await emit("before_agent_start", "a", { messageType: "custom" });
      assert.equal(roots.at(-1)?.parentId, undefined);
      assert.equal(roots.at(-1)?.attrs.sessionId, "a");
    }
    await emit("session_start", "a", { reason: "startup" });
    await emit("session_shutdown", "a");
    assert.equal(getSessionRunState("a").startupBinding, undefined);
  });
});

test("an SDK callback failure ignores startup bindings, and a cancelled initialization cannot publish a late root", async () => {
  await withHost({ traceparent: parentA }, { getRunContext() { throw new Error("private details"); } },
    async ({ emit, roots }) => {
      await emit("session_start", "a", { reason: "startup" });
      const first = emit("before_agent_start", "a", { prompt: "cancel" });
      await emit("agent_settled", "a");
      await first;
      assert.equal(roots.length, 0);
      await emit("before_agent_start", "a", { prompt: "normal" });
      assert.equal(roots[0].parentId, undefined);
      assert.equal(roots[0].attrs.sessionId, "a");
      assert.ok(runWithSession("a", () => state.agentState?.root));
    });
});

test("missing observation IDs never turn workflow scores into workflow-wide scores", async () => {
  await withHost({ traceparent: parentA }, {}, async ({ emit, scores }) => {
    await emit("session_start", "a", { reason: "startup" });
    await emit("before_agent_start", "a", { prompt: "test" });
    await emit("tool_call", "a", { toolCallId: "missing", toolName: "read" });
    const agent = getSessionRunState("a").agentState!;
    agent.activeTools.get("missing")!.observation.id = undefined;
    agent.root!.id = undefined;
    await emit("tool_result", "a", { toolCallId: "missing", isError: true });
    await emit("agent_settled", "a");
    assert.equal(scores.length, 0);
  });
});

test("an overlapping shutdown cannot clear a replacement session with the same Pi ID", async () => {
  await withHost({ traceparent: parentB }, {}, async ({ emit, roots }) => {
    await emit("session_start", "reused", { reason: "startup" });
    const shutdown = emit("session_shutdown", "reused");
    const replacement = emit("session_start", "reused", { reason: "startup" });
    await Promise.all([shutdown, replacement]);
    await emit("before_agent_start", "reused", { prompt: "replacement" });
    assert.equal(roots.length, 1);
    assert.equal(roots[0].parentId, "2222222222222222");
  });
});
