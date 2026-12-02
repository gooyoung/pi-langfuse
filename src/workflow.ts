import { defaultTextMapGetter, ROOT_CONTEXT, trace, TraceFlags, type SpanContext } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import { redactString } from "./redaction.js";
import { getSessionRunState, state } from "./state.js";
import { truncate } from "./utils.js";

export interface WorkflowContext {
  sessionId?: string;
  traceparent?: string;
}

export interface LangfuseExtensionOptions {
  getRunContext?(run: { piSessionId: string; messageType: "user" | "custom" | "unknown" }): WorkflowContext | undefined;
}

export interface WorkflowBinding {
  sessionId?: string;
  parent?: SpanContext;
}

const propagator = new W3CTraceContextPropagator();

export function warnWorkflow(reason: string) {
  const session = getSessionRunState();
  const warnings = session.workflowWarnings ??= new Set<string>();
  if (warnings.has(reason)) return;
  warnings.add(reason);
  console.warn(`📊 Langfuse: ${reason}`);
}

export function parseWorkflowContext(input: { sessionId?: unknown; traceparent?: unknown }): WorkflowBinding {
  const binding: WorkflowBinding = {};
  const { sessionId, traceparent } = input;
  if (sessionId !== undefined) {
    if (typeof sessionId === "string" && sessionId.length > 0 && sessionId.length <= 200
      && !/[^\x20-\x7e]/.test(sessionId) && sessionId.trim() === sessionId && redactString(sessionId) === sessionId) {
      binding.sessionId = sessionId;
    } else {
      warnWorkflow("Ignoring invalid workflow session ID; using the default grouping for this trace.");
    }
  }
  if (traceparent !== undefined) {
    if (typeof traceparent === "string" && traceparent.length <= 512 && !/[^\x21-\x7e]/.test(traceparent)) {
      const context = propagator.extract(ROOT_CONTEXT, { traceparent }, defaultTextMapGetter);
      binding.parent = trace.getSpanContext(context);
    }
    if (!binding.parent) warnWorkflow("Ignoring invalid traceparent; creating an independent trace.");
  }
  return binding;
}

export function resolveRunBinding(event: Record<string, unknown>, getRunContext?: LangfuseExtensionOptions["getRunContext"]): WorkflowBinding {
  const session = getSessionRunState();
  if (getRunContext && state.currentSessionId) {
    try {
      const messageType = event.messageType === "custom" ? "custom"
        : typeof event.prompt === "string" || event.messageType === "user" ? "user" : "unknown";
      const input = getRunContext({ piSessionId: state.currentSessionId, messageType });
      if (input !== undefined) return parseWorkflowContext(input);
    } catch {
      warnWorkflow("Workflow context callback failed; using an independent trace.");
      return {};
    }
  }
  return session.startupBinding ?? {};
}

export function sessionGroupId() {
  return getSessionRunState().startupBinding?.sessionId ?? localSessionGroupId();
}

export function localSessionGroupId() {
  return state.currentSessionId ? truncate(state.currentSessionId, 200) : undefined;
}

export function isUnsampled(binding?: WorkflowBinding) {
  return !!binding?.parent && (binding.parent.traceFlags & TraceFlags.SAMPLED) === 0;
}
