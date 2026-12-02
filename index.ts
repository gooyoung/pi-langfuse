/**
 * Langfuse Observability Extension for Pi Coding Agent
 *
 * Records each Pi run in its own trace or under an explicit workflow parent:
 * - root agent observation for the user prompt and final assistant response
 * - one generation observation per provider request
 * - one tool observation per tool call, keyed by toolCallId
 */

import { basename } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { parseWorkflowContext, isUnsampled, warnWorkflow, type LangfuseExtensionOptions } from "./src/workflow.js";
export type { LangfuseExtensionOptions, WorkflowContext } from "./src/workflow.js";
import { state, getSessionRunState, resetRunState, runWithSession, setCurrentSession } from "./src/state.js";
import { bindSessionLineage } from "./src/session-lineage.js";
import { ensureConfig, promptForConfig, loadConfig } from "./src/config.js";
import { shutdownRuntime } from "./src/langfuse.js";
import { handleLangfusePrivacyCommand, handleLangfuseStatusCommand, handleLangfuseTestCommand } from "./src/commands.js";
import { getMessageFromEvent, extractAssistantOutput } from "./src/utils.js";
import {
  startAgentRun,
  finishAgentRun,
  finishAgentAttempt,
  cancelAgentRun,
  recordSystemPrompt,
  startAgentAttempt,
} from "./src/handlers/agent.js";
import { startTurnObservation, finishTurnObservation } from "./src/handlers/turn.js";
import { initializeSystemStateTracking, recordSystemState } from "./src/handlers/system-state.js";
import {
  initializeUsageTracking,
  recordCacheWarmingDecision,
  recordNewUsageEntries,
} from "./src/handlers/cache.js";
import { recordSessionCompaction, recordSessionCompactionFailure } from "./src/handlers/session.js";
import {
  startGeneration,
  updateGenerationMetadata,
  finishGenerationFromMessage,
  createFallbackGenerationFromTurn,
  recordTTFT,
  recordGenerationIdentity,
} from "./src/handlers/generation.js";
import {
  startToolObservation,
  finishToolObservation,
} from "./src/handlers/tool.js";

// ============================================
// Extension
// ============================================

export function createLangfuseExtension(options: LangfuseExtensionOptions = {}) {
  return (pi: ExtensionAPI) => registerExtension(pi, options);
}

export default createLangfuseExtension();

async function registerExtension(pi: ExtensionAPI, options: LangfuseExtensionOptions) {
  const asRecord = (value: object): Record<string, unknown> => value as unknown as Record<string, unknown>;
  if (!state.config) {
    state.config = loadConfig();
  }

  if (state.config) {
    console.error("📊 Langfuse: Tracing enabled →", state.config.host);
  } else {
    console.error("📊 Langfuse: Waiting for first-run setup");
  }

  pi.registerFlag("langfuse-session-id", { type: "string", description: "Group observations under this Langfuse workflow session" });
  pi.registerFlag("langfuse-traceparent", { type: "string", description: "Attach runs to this W3C traceparent for the initial Pi session" });

  pi.registerCommand("langfuse-setup", {
    description: "Configure Langfuse API keys for this extension",
    handler: async (_args, ctx) => {
      await promptForConfig(ctx);
    },
  });

  pi.registerCommand("langfuse-test", {
    description: "Send a test trace to Langfuse to verify configuration",
    handler: async (args, ctx) => {
      await handleLangfuseTestCommand(String(args ?? ""), ctx);
    },
  });

  pi.registerCommand("langfuse-status", {
    description: "Show Langfuse configuration and runtime status",
    handler: async (args, ctx) => {
      await withSession(ctx, () => handleLangfuseStatusCommand(String(args ?? ""), ctx));
    },
  });

  pi.registerCommand("langfuse-privacy", {
    description: "View or set Langfuse telemetry privacy preset",
    handler: async (args, ctx) => {
      await handleLangfusePrivacyCommand(String(args ?? ""), ctx);
    },
  });

  const getSessionId = (ctx?: unknown): string | undefined => {
    try {
      const sessionManager = (ctx as ExtensionContext | undefined)?.sessionManager;
      const sessionId = sessionManager?.getSessionId?.();
      if (typeof sessionId === "string" && sessionId) {
        return sessionId;
      }

      const sessionFile = sessionManager?.getSessionFile?.();
      return typeof sessionFile === "string" && sessionFile
        ? basename(sessionFile, ".jsonl")
        : undefined;
    } catch {
      return undefined;
    }
  };

  const withSession = <T>(ctx: any, fn: () => T): T => runWithSession(getSessionId(ctx), fn);

  pi.on("session_start", async (event, ctx) => withSession(ctx, async () => {
    resetRunState();
    const session = getSessionRunState();
    session.instance = Symbol("Pi session");
    session.startupBinding = undefined;
    session.workflowWarnings = undefined;
    if (event.reason === "startup") {
      const sessionId = pi.getFlag("langfuse-session-id");
      const traceparent = pi.getFlag("langfuse-traceparent");
      if (state.currentSessionId) session.startupBinding = parseWorkflowContext({ sessionId, traceparent });
      else if (sessionId !== undefined || traceparent !== undefined) warnWorkflow("Ignoring workflow flags without a Pi session identity.");
    }
    state.setupAttemptedThisSession = false;
    await ensureConfig(ctx);
    if (getSessionRunState() !== session) return;
    bindSessionLineage(ctx?.sessionManager);
    initializeSystemStateTracking(ctx);
    initializeUsageTracking(ctx);
  }));

  pi.on("model_select", async (event, ctx) => withSession(ctx, async () => {
    state.currentModel = event.model?.id || "";
    state.currentProvider = event.model?.provider || "";
  }));

  pi.on("before_agent_start", async (event, ctx) => withSession(ctx, async () => {
    await startAgentRun(asRecord(event), ctx, options.getRunContext);
  }));

  pi.on("agent_start", async (event, ctx) => withSession(ctx, async () => {
    const session = getSessionRunState();
    if (!session.agentState?.root) {
      await startAgentRun(asRecord(event), ctx);
      if (getSessionRunState() !== session) return;
    }
    if (session.tracingDisabled) return;
    await startAgentAttempt();
    // The system prompt is only final here: before_agent_start handlers that
    // run after this extension may still rewrite it.
    await recordSystemPrompt(ctx);
    await recordSystemState(ctx, pi.getActiveTools());
  }));

  pi.on("cache_warming_decision", async (event, ctx) => withSession(ctx, async () => {
    await recordNewUsageEntries(ctx);
    await recordCacheWarmingDecision(asRecord(event), ctx);
  }));

  pi.on("turn_start", async (event, ctx) => withSession(ctx, async () => {
    await startTurnObservation(asRecord(event));
  }));

  pi.on("before_provider_request", async (event, ctx) => withSession(ctx, async () => {
    await recordSystemState(ctx, pi.getActiveTools(), false);
    await startGeneration(asRecord(event), ctx.model);
  }));

  pi.on("after_provider_response", async (event, ctx) => withSession(ctx, async () => {
    updateGenerationMetadata(asRecord(event));
  }));

  pi.on("provider_stream_event", (event, ctx) => withSession(ctx, () => {
    recordGenerationIdentity(asRecord(event));
  }));

  pi.on("message_update", async (event, ctx) => withSession(ctx, async () => {
    recordTTFT(asRecord(event));
    const message = getMessageFromEvent(asRecord(event));
    if (message?.role === "assistant" && state.agentState) {
      state.agentState.latestAssistantOutput = extractAssistantOutput(message);
    }
  }));

  pi.on("message_end", async (event, ctx) => withSession(ctx, async () => {
    await finishGenerationFromMessage(asRecord(event));
  }));

  pi.on("tool_execution_start", async (event, ctx) => withSession(ctx, async () => {
    await startToolObservation(asRecord(event));
  }));

  pi.on("tool_call", async (event, ctx) => withSession(ctx, async () => {
    await startToolObservation(asRecord(event));
  }));

  pi.on("tool_result", async (event, ctx) => withSession(ctx, async () => {
    await finishToolObservation(asRecord(event));
  }));

  pi.on("tool_execution_end", async (event, ctx) => withSession(ctx, async () => {
    await finishToolObservation(asRecord(event));
  }));

  pi.on("turn_end", async (event, ctx) => withSession(ctx, async () => {
    state.turnCount++;
    const record = asRecord(event);
    const message = getMessageFromEvent(record);
    if (message?.role === "assistant") {
      await createFallbackGenerationFromTurn(record, message);
      await finishGenerationFromMessage(record);
    }
    finishTurnObservation(record);
  }));

  pi.on("agent_end", async (event, ctx) => withSession(ctx, async () => {
    finishAgentAttempt(asRecord(event));
  }));

  pi.on("agent_settled", async (_event, ctx) => withSession(ctx, async () => {
    if (isUnsampled(getSessionRunState().runBinding)) initializeUsageTracking(ctx);
    await finishAgentRun();
  }));

  const handleSessionInterruption = (reason: string) => {
    cancelAgentRun(reason);
  };

  pi.on("session_before_switch", async (_event, ctx) => {
    const sessionId = getSessionId(ctx);
    if (sessionId) {
      setCurrentSession(sessionId);
    }
  });

  pi.on("session_before_fork", async (_event, ctx) => {
    const sessionId = getSessionId(ctx);
    if (sessionId) {
      setCurrentSession(sessionId);
    }
  });

  pi.on("session_compact", async (event, ctx) => withSession(ctx, async () => {
    await recordSessionCompaction(asRecord(event));
  }));

  pi.on("session_compact_failed", async (event, ctx) => withSession(ctx, async () => {
    await recordSessionCompactionFailure(asRecord(event));
  }));

  pi.on("session_shutdown", async (_event, ctx) => withSession(ctx, async () => {
    const instance = getSessionRunState().instance;
    await recordNewUsageEntries(ctx);
    if (getSessionRunState().instance !== instance) return;
    handleSessionInterruption("Session shutdown before agent completed");
    getSessionRunState().startupBinding = undefined;
    await shutdownRuntime();
  }));
}
