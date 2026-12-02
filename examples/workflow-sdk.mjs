// Configure Pi's model and Langfuse credentials as usual before creating the host.
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  getAgentDir,
  SessionManager,
} from "@earendil-works/pi-coding-agent";
import { createLangfuseExtension } from "pi-langfuse/sdk";

export async function createWorkflowSession(cwd = process.cwd()) {
  const calls = new AsyncLocalStorage();
  const extension = createLangfuseExtension({
    getRunContext({ piSessionId, messageType }) {
      const call = calls.getStore();
      if (!call?.available || call.piSessionId !== piSessionId || messageType !== "user") return;
      call.available = false;
      return call.context;
    },
  });
  const runtime = await createAgentSessionRuntime(async ({ cwd, agentDir, sessionManager, sessionStartEvent }) => {
    const services = await createAgentSessionServices({
      cwd, agentDir,
      // This example loads just the inline extension, including when also installed on disk.
      resourceLoaderOptions: { noExtensions: true, extensionFactories: [extension] },
    });
    const result = await createAgentSessionFromServices({ services, sessionManager, sessionStartEvent });
    return { ...result, services, diagnostics: services.diagnostics };
  }, { cwd, agentDir: getAgentDir(), sessionManager: SessionManager.inMemory(cwd) });

  try {
    await runtime.session.bindExtensions({});
  } catch (error) {
    await runtime.dispose();
    throw error;
  }

  let submitting = false;
  return {
    async prompt(text, context) {
      const session = runtime.session;
      if (submitting || !session.isIdle) throw new Error("Wait for the current Pi run to settle");
      const call = { piSessionId: session.sessionId, context, available: true };
      submitting = true;
      try {
        await calls.run(call, () => session.prompt(text));
      } finally {
        call.available = false;
        submitting = false;
      }
    },
    // Pi awaits session_shutdown here, including the extension's bounded flush.
    dispose: () => runtime.dispose(),
  };
}
