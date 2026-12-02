# 让外层工作流追踪 Pi 调用

**需求设计与技术规划 · 工作区已实现，待发布 · 2026-12-02**

以 pi-langfuse v1.7.1 为开发基线。Pi 能力基线为 2026-11-27 发布的 v1.7.0，已交叉核对 npm 的 `latest` 和 GitHub 稳定版。下文的启动参数与 SDK 工厂已在工作区实现。[原始需求 #34](https://github.com/gooyoung/pi-langfuse/issues/34) · [Pi v1.7.0](https://github.com/earendil-works/pi/releases/tag/v1.7.0) · [npm 发布记录](https://registry.npmjs.org/@earendil-works%2fpi-coding-agent)

### 实施与验证记录

工作区已实现 CLI 固定绑定、SDK 逐运行绑定、未采样抑制、评分归属与混合批次的补传隔离。使用仓库锁定的依赖完成类型检查，206 项本地测试通过；内存 exporter 验证了真实 OTel span 的父 ID。由 `npm pack` 生成的包已在普通 Node 进程中成功导入 SDK 和宿主示例。[使用说明](../README_CN.md#从外层工作流调用-pi) · [回归用例](../test/workflow.test.ts)

Pi v0.86.0 / v1.7.0 的兼容矩阵及真实 Pi SDK 调用链用例已加入远端 CI 配置，尚未运行。真实 Langfuse 服务端的树形展示与会话用量也尚未验证。本机验证未启动 Pi 会话或执行端到端测试。[兼容性工作流](../.github/workflows/workflow-context.yml)

## 1. 产品决策

**建议接受 #34。把“一次 Pi 运行”作为插件长期维护的观测单元。** 用户直接运行 Pi 时，插件为这次运行创建 trace。编排器调用 Pi 时，插件可以把同样的 `pi-agent` 节点接到调用方指定的 span 下。两种用法共享 attempt、turn、generation、tool、用量和错误的记录逻辑。编排器负责跨步骤的业务输入输出、会话归属和整体评价，插件负责解释 Pi 这一步做了什么。

例如，工单工作流先检索资料，再调用 Pi 修改代码，最后运行检查。运维人员点开“修改代码”，应当看到完整的 Pi 子树，能定位失败的工具调用。回到工作流顶层时，仍应看到用户提交的工单和最终检查结果。同一工单明天再跑一次，可以进入同一个 Langfuse session，同时拥有另一条工作流 trace。[Langfuse 会话模型](https://langfuse.com/docs/observability/features/sessions) · [分布式追踪](https://langfuse.com/docs/observability/features/trace-ids-and-distributed-tracing)

```text
Langfuse session  ticket-482
└─ trace  本次工单处理
   ├─ 检索资料
   ├─ 修改代码                          ← 调用方提供这里的 span context
   │  └─ pi-agent                      ← 插件管理的运行节点
   │     └─ agent-attempt
   │        └─ turn
   │           ├─ llm-generation
   │           └─ tool
   └─ 运行检查
```

首期交付**外部 session 分组**和**显式父 span 接入**，两项可独立使用。优先面向能控制 Pi 启动命令的编排器，覆盖一次性进程，也覆盖整个生命周期都服务同一个父步骤的 RPC 进程。下一阶段面向同进程 SDK 的逐次调用。通用 RPC 的逐 prompt 传播取决于 Pi 的协议能力。这样即使 issue 作者尚未说明调用方式，各阶段也有独立可用的成果。

这也划定了插件与编排器的长期分工。插件只接续调用方显式交付的上下文，无需认识工作流引擎、接管宿主的全局 OTel provider，或猜测两个 Pi 进程之间的因果关系。将来若要从一次 Pi 工具调用继续追踪另一个服务或子 agent，应在实际派发处注入**该工具调用**的 span context；直接转发启动 Pi 时收到的父值会把两个步骤画成兄弟节点。这属于后续的出站传播需求。

## 2. Pi 已经提供了什么

| 能力 | 已核实的行为及其设计含义 |
|---|---|
| CLI 会话 | `--session-id` 打开或创建项目内指定的 Pi 会话，会影响历史记录的选择。如果外层 ID 符合 Pi 的格式，且调用方本来就要复用同一份历史，今天即可据此分组。多个独立 Pi 会话归入同一业务 session，则需要独立的 Langfuse 字段。[CLI 文档](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/cli.md) |
| 扩展参数与生命周期 | `registerFlag/getFlag` 支持字符串启动参数。`session_start.reason` 可区分启动、重载、新建、恢复和 fork。它们在仓库声明的最低 Pi v0.86.0 上也已存在。v1.7.0 的 `before_agent_start` 还区分用户消息和可启动运行的 custom message。实现应兼容早期缺少 `messageType` 的事件。[v0.86.0 类型](https://github.com/earendil-works/pi/blob/v0.86.0/packages/coding-agent/src/core/extensions/types.ts) · [v1.7.0 类型](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/extensions/types.ts) |
| 同进程 SDK | 宿主可通过 `DefaultResourceLoader.extensionFactories` 注入闭包。公开的 `AgentSession.prompt(text, options)` 没有 trace carrier 字段。可利用宿主掌握的调用作用域提供上下文，内部的 `preflightResult` 不适合作为插件的公共契约。[SDK 扩展示例](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/examples/sdk/06-extensions.ts) · [PromptOptions 与运行入口](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/agent-session.ts#L325-L340) |
| RPC | `prompt` 协议包含消息、图片、排队策略和可选命令 ID。命令 ID 关联应答，运行事件通常没有这个 ID。收到成功响应时，输入可能已启动、已排队，或被扩展消费。一次 RPC 写入与一个新 `pi-agent` 节点之间没有稳定的一一对应关系。[RPC 类型](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/modes/rpc/rpc-types.ts#L18-L27) · [RPC 生命周期](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/rpc.md#run-lifecycle) |
| Pi 原生 telemetry | `pi-telemetry` 定义了显式上下文和可选的 carrier 注入、提取契约。`pi-ai` 的 provider 请求可以接收 `telemetry` span。这些能力可服务于下层模型请求；在 v1.7.0 的 Coding Agent prompt、RPC 和扩展启动事件上仍缺少逐次传入整次运行父节点的公共字段。未来若 Pi 打通这条路径，可以用其 carrier 替换输入适配层，保留 Langfuse 的树形映射、隐私和评分逻辑。[Pi telemetry](https://github.com/earendil-works/pi/blob/v1.7.0/packages/telemetry/README.md) · [provider 请求类型](https://github.com/earendil-works/pi/blob/v1.7.0/packages/ai/src/types.ts#L162-L170) |

## 3. 调用契约

首期使用两个显式扩展参数。例中编排器从当前步骤的 OpenTelemetry 上下文注入实际的 `traceparent`，父步骤与插件导出到同一个 Langfuse 项目。下列命令展示工作区版本的用法。

```sh
pi -p \
  --langfuse-session-id ticket-482 \
  --langfuse-traceparent 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01 \
  "根据检查结果修复类型错误"
```

| 有效输入 | Pi 运行节点 | Langfuse 分组与评分 |
|---|---|---|
| 均未提供 | 现有独立 trace | 沿用 Pi session ID 和 trace 级运行评分 |
| 仅外部 session ID | 每次运行建立独立 trace | 上报的 session 使用外部 ID，运行评分仍属本次 trace |
| 仅 `traceparent` | `pi-agent` 进入给定 trace，直接挂在给定 span 下 | Pi 子树省略 `session.id`，避免把本地会话写进外层 trace。需要按 session 汇总子树用量时，调用方应显式传相同的外部 session ID。运行评分挂于 `pi-agent` |
| 两项都提供 | 同上 | 外部 ID 传播至 Pi 子树中的每条 observation；调用方应与外层 session 保持一致。插件无需回查父节点 |

**绑定寿命。** 启动参数在初始 `session_start(reason="startup")` 读取一次，只对这次启动的 Pi 会话实例有效。若该实例产生多次独立运行，每次都成为固定父节点的直接子节点。新建、切换、fork、重载和退出在旧会话实际 shutdown 时清除绑定；用户取消切换时，原会话仍可继续使用它。同 ID 的会话稍后恢复也不会复活旧绑定。调用方可在重新启动时显式绑定新的父节点。Pi 自己的 `parentSessionId/sessionKind` 继续描述 transcript 血缘。只有编排器显式传入父上下文，才生成跨调用的 span 关系。[Pi 会话生命周期](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/src/core/extensions/types.ts#L781-L788) · [插件现有 lineage 语义](../README.md#session-lineage)

**输入来源。** 优先使用 CLI 参数，避免子进程通过环境继承上一次调用的父节点。凭据与 host 继续从现有配置读取，工作流 ID 不写入配置、Pi 会话文件或 prompt。首期只接收 `traceparent`，不会从环境里的 `TRACEPARENT`、OTel baggage、工具参数或任意消息 metadata 自动提取。确有供应商采样需求时，再为 `tracestate` 制定透传契约。调用方可用自己的 OTel propagator 生成 carrier。[W3C Trace Context](https://www.w3.org/TR/trace-context/)

**校验与故障。**

- Session ID 接受 1–200 个可打印 ASCII 字符，拒绝空白串、首尾空白和控制字符。先限长，再用现有脱敏规则检查。若脱敏会改变值，舍弃该字段。有效 ID 原样传递，避免截短、哈希或统一掩码把不同会话合并。200 字符边界按锁定的 Langfuse JS SDK 做单测。[Langfuse session 属性](https://langfuse.com/docs/observability/features/sessions)
- 通过现有 `@opentelemetry/core` 的 `W3CTraceContextPropagator.extract(ROOT_CONTEXT, …)` 解析有长度上限的单个值。v00 的 trace ID 是 32 位小写十六进制，父 span ID 是 16 位，两者均不能全零。保留远端标记和采样位。合法但未采样时，这次运行及其子节点、独立发送的 scores 和 REST 恢复均跳过；下一次运行重新按其输入判定。[W3C traceparent](https://www.w3.org/TR/trace-context/#traceparent-header)
- 两个字段独立校验；非法父值按“仅有效 session”或默认模式处理，非法 session 按“仅有效父值”或默认模式处理。诊断按会话和错误种类限频，只写原因和采用的模式到 stderr。Pi 原本的命令结果、退出码及 RPC stdout 协议不受遥测输入影响。
- 父 span 尚未结束是正常时序，父记录也可能稍后才到 Langfuse。开始 Pi 运行时无需发起网络读取。项目不一致、父 span 最终未导出、调用方给错 session 等情况，插件无法仅凭 ID 核实；在排障说明中提示调用方检查项目与导出结果。

## 4. 运行归属与实现

在内部区分 **Pi session ID**（状态隔离键）、**Langfuse session ID**（导出属性）和**上游 span context**（本次调用的父节点）。启动绑定保存在实际 Pi 会话实例的内存中；创建运行时，把校验后的归属复制进 `AgentState`。一次运行只解析一次，即使之后发生异步回调、自动重试或会话切换，已创建的 observation 都使用这份快照。

| 代码位置 | 计划改动 |
|---|---|
| [入口](../index.ts)、[会话状态](../src/state.ts)、[类型](../src/types.ts) | 注册参数并区分 startup 与 replacement。把启动绑定与运行快照分开，前者可跨同一实例的 `resetRunState()`，后者在 settle/cancel/shutdown 清除。内部 map、`runWithSession` 和 runtime 引用计数继续以 Pi 会话为键。无法识别会话实例时放弃外部绑定并报告原因，避免通过共享默认键认领一个父节点。 |
| [Agent 生命周期](../src/handlers/agent.ts)、[observation 帮助函数](../src/observation.ts) | 集中创建一次 `pi-agent`。在 `before_agent_start` 认领上下文，`agent_start` 仅在前钩子缺失时补建。处理重复钩子和异步初始化中的重复进入。自动重试从已建根创建 attempt，`agent_end` 只结束 attempt，`agent_settled` 关闭运行。若未采样，要保留“此次运行已处理”的状态，防止后续钩子因没有 root 又建一棵树。 |
| [OTel 与导出封装](../src/langfuse.ts)、[SDK 声明](../types/langfuse-runtime-shims.d.ts) | 为本地 runtime 类型和 shim 增加显式 `parentSpanContext`。接入外层时，在 `withRootContext` 内传播允许的属性，再由现有私有 tracer provider 创建 Pi span，把父上下文传给 SDK。子节点继续从 Pi observation 创建，不依赖后续事件的 ambient context。扩展启动、flush 和关闭只管理自身 provider。 |
| [Agent 收尾](../src/handlers/agent.ts)、[工具评分](../src/handlers/tool.ts) | 独立 trace 保留 trace 名称、IO 和五个 trace 级分数。挂入外层时，prompt、输出、模型、Pi 血缘和运行统计放在 Pi observation 上，跳过 `setTraceIO` 及 Pi 的 trace 名称、trace metadata、userId 等覆盖。五项运行分数发送 `traceId + piAgentObservationId`，工具错误仍发送 `traceId + toolObservationId`。缺失 observation ID 时跳过该分数并计诊断，避免降级成整条工作流的评分。 |
| [子节点属性传播](../src/langfuse.ts)、[compaction](../src/handlers/session.ts)、[cache](../src/handlers/cache.ts) | 已有父节点的活动继承其实际导出属性。在“仅父上下文”模式下，去掉子节点包装器回填本地 session ID 的行为。运行之外的 compaction、cache warm/usage 各自建立独立 trace，只使用有效的会话级分组（无覆盖时用 Pi ID）。逐次调用的父节点不会延伸到下一次后台活动。诊断命令 `/langfuse-test` 也单独建 trace。 |

**部分失败与重入。** 在首次异步初始化前为当前 Pi 会话占住这次创建操作，待创建完成再发布根节点。失败时清理对应运行的占位，取消或换会话后才返回的旧结果只能清理其自身 span。同一 trace 下可以有多个 Pi 子树，每棵树按自己的 observation ID 定位，不能按 trace ID 去重。仍按 `toolCallId` 配对并行工具。降级路径若不能显式挂到已知父节点，则跳过该条观测并报告原因，避免凭 ambient context 生成错误父子关系。

**未采样与独立事件。** 抑制状态需覆盖无 root 时仍可执行的 cache、compaction、turn fallback、工具错误分数和关停补传。读取到属于本次未采样运行的 cache usage 条目时，照常标记已处理，避免在下一次已采样运行中补记。发生于运行外的历史 usage、预压缩和关停事件遵循会话级规则。

## 5. REST 补传策略

现有恢复逻辑以 `store.traces` 为索引，轮询整个 trace 的可见性，在确认缺失后连同 `trace-create` 一并补传。外层工作流可能早已导出，而 Pi 子树单独丢失；也可能 Pi 先退出，外层父 span 仍未结束。这两种时序都不能通过一次 trace 存在性检查识别。[当前恢复实现](../src/langfuse.ts) · [Langfuse API 迁移说明](https://langfuse.com/faq/all/deprecated-api-migration)

**首期决定：挂入外层的运行通过 OTel 导出，关闭其旧 REST 补传。** 独立 trace（包括仅覆盖 session 的模式）沿用现有自托管补传。将归属显式传入 wrapper；外部子树保留真实的根 observation ID、父 span ID 和供子节点继承的信息，但不进入可重放的 trace/observation 集合。一次 flush 中混有两种运行时逐棵判定。外部 trace 的名称、IO 和父节点都由调用方维护。对依赖旧 REST 才能看到 trace 的自托管用户，首期可用 session 分组，父 span 接入须以该部署的 OTel 可用为前提。在发布说明和状态诊断中写明这个差异。

若 issue 作者确认其部署依赖补传，再实现按 observation 恢复。先验证目标自托管版本能同时查询具体 observation 和支持只写子 observation。按 `(traceId, observationId)` 确认缺失，复用原 observation ID 和直接父 ID，只补 Pi 数据；“外层 trace 已可见”“网络超时”“无读权限”均不足以触发补写。覆盖父节点晚到、局部缺失和重复重试，再复用现有批次字节上限、总量上限、能力探测与 shutdown deadline。Langfuse Cloud / events-only 路径继续走 OTel。

## 6. 长驻宿主与逐次调用

**SDK 通过扩展工厂接收宿主提供的上下文。** `createLangfuseExtension({ getRunContext })` 与默认扩展复用同一套 handlers。宿主为一个实际 Pi 会话加载一次扩展，在发起顶层 prompt 的异步作用域里提供上下文。示例中的 `session` 是通过该 loader 创建的会话。[完整 Node 宿主示例](../examples/workflow-sdk.mjs)

```ts
type CallBinding = {
  piSessionId: string;
  available: boolean;
  context: { sessionId?: string; traceparent?: string };
};
const calls = new AsyncLocalStorage<CallBinding>();
const extension = createLangfuseExtension({
  getRunContext({ piSessionId, messageType }) {
    const call = calls.getStore();
    if (!call?.available || call.piSessionId !== piSessionId || messageType !== "user") {
      return undefined;
    }
    call.available = false;
    return call.context;
  },
});
// 宿主以该 extension 创建本次 session，在空闲时提交顶层 prompt。
const call = {
  piSessionId: session.sessionId,
  available: true,
  context: { sessionId: "ticket-482", traceparent: carrier.traceparent },
};
try {
  await calls.run(call, () => session.prompt("根据检查结果修复类型错误"));
} finally {
  call.available = false;
}
```

在新顶层运行的创建入口同步读取并复制返回值。显式调用对象整份优先于启动绑定，省略字段就按第 3 节处理，防止拼入旧父 ID；回调返回 `undefined` 时才使用该会话的启动绑定。回调异常只产生一次诊断，本次采用独立 trace。宿主提供的对象在回调后再被修改，不影响已建树。SDK 逐次绑定仅支持由宿主明确发起的空闲会话顶层调用。steer、follow-up、retry 和扩展继续既有运行时沿用已有归属。若输入被命令或 input hook 消费且没有运行，丢弃该调用上下文。没有可靠关联的延迟调用应使用独立 trace，不能领取“下一条 prompt”的全局槽位。

SDK 阶段要通过宿主侧测试证明回调在实际顶层启动中仍处于正确异步作用域，尤其检查 `agent_settled` 回调中延迟执行的 prompt、扩展发起的 custom run 和 session replacement。ALS 的子任务可能活得比 `prompt()` 更久；宿主示例应将绑定限于具体会话实例与一次顶层启动，使用一次后消费，并在调用返回或抛错时关闭。即便后代异步任务仍能访问旧 store，也只能读到已关闭的绑定。若在某种 Pi 调用路径上无法可靠认领这次启动，则将该路径列为不支持逐次绑定。Pi 使用 TypeScript 扩展入口，Node 宿主通过 `pi-langfuse/sdk` 导入打包生成的 ESM 和声明文件。示例仅加载工厂一次。[包清单](../package.json) · [Pi SDK](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/sdk.md)

**RPC 的可用路径。** 一个工作流步骤独占一个 RPC 进程时，在启动命令传入固定父上下文，然后照常提交 JSONL `prompt`。多个步骤共享一个常驻进程且需要不同父节点时，当前版本可为各步骤分配独立进程，或用同进程 SDK 方案。长期优先跟随 Pi 官方支持的逐请求 carrier，要求它能从提交一路关联到真正启动的 run，并定义排队、消费、取消语义。避免以“两次请求，先设 parent 再发 prompt”的方式模拟原子提交，也避免将 trace ID 放进模型可见的消息文本。[Pi RPC 命令契约](https://github.com/earendil-works/pi/blob/v1.7.0/packages/coding-agent/docs/rpc-commands.md#prompt)

## 7. 实施顺序与验收

| 交付 | 工作与完成条件 |
|---|---|
| PR 1 · 分组 | 解析与独立校验参数，绑定到初始 Pi 会话，实现所有运行及独立 cache/compaction 的 session 分组。先证明两个 Pi 会话可共享一个 Langfuse session，且并发状态和 shutdown 引用独立。此项可单独发布。 |
| PR 2 · 父节点接入 | 一起交付显式 OTel 父节点、未采样处理、trace 字段归属、两类评分和按树选择补传。只有第 1–8 项验收通过后才公开父参数，同时更新中英文 README、开发说明与 CLI 示例。维持现有 Pi peer 下限；新增可选能力以兼容验证为依据。 |
| PR 3 · SDK | 交付显式工厂、可导入的包入口、双会话隔离用例与一个最小宿主示例。先覆盖独立顶层调用，再按实测明确排队/延迟输入的支持范围。RPC 的协议改动与 legacy 子树补传分别跟踪。 |

| # | 通过条件 | 建议验证位置 |
|---|---|---|
| 1 | 无参数时，prompt 的 trace 名称、IO、五个运行评分、诊断 trace 和原有补传均与当前行为一致。 | `agent-lifecycle`、`commands`、`fallback-roots` |
| 2 | 两个并行 Pi 会话传相同外部 session，工具调用、分数和 provider 生命周期各自独立。仅分组时，各 prompt 仍有独立 trace；idle cache、compaction 同组。 | `state`、`langfuse`、`fallback-roots` |
| 3 | 两个 Pi 调用共享一个外部 trace、使用不同父 span 时，导出记录的 trace ID 相同，两个 `pi-agent` 的直接父 ID 分别正确，attempt/turn/generation/tool 完整。只给父值时，后代也不带本地 session ID。 | 内存 OTel exporter，逐条断言 ID 和属性 |
| 4 | 外层名称、IO、user 和 metadata 没有 Pi 的覆盖写入。五项运行分数分别指向各自的 Pi 节点，`tool_is_error` 指向出错的工具；父 span 未结束时也能创建和结束 Pi 子树。 | `agent-lifecycle`、捕获 score payload 的单测 |
| 5 | 畸形、全零和合法未采样的父值，超长、含凭据或控制字符的 session ID，以及 200/201 字符边界均有确定结果。未采样时 OTel、分数和 REST 写入均为零。诊断不泄露输入。 | 纯解析测试、假 fetch、内存 exporter |
| 6 | 重复 start、缺失前钩子、用户和 custom 启动、自动重试、abort、settle、初始化失败、fork/reload/new/resume 都不会重复建根或复活旧父。运行后发生的 cache/compaction 归入独立 trace。 | `index`、`pi-086-events`、`pi-1-events`、`agent-lifecycle` |
| 7 | 外层 trace 先可见、父节点晚到以及混合 flush 时，旧 REST 对外部子树零写入；同批缺失的独立 trace 仍按原限额补传。OTel 导出失败可诊断。 | `langfuse`、`fallback-roots`，模拟读写顺序 |
| 8 | Pi v0.86.0 与 v1.7.0 均能注册、读取参数并处理启动原因。v1.7.0 的 RPC stdout 继续是合法 JSONL。CLI 参数的传递用参数解析或假宿主覆盖。 | 版本固定的类型与事件夹具，CI 兼容性检查 |
| 9 | SDK 使用同一进程交错执行 A/B 后，回调结果、异常、被消费输入、延迟和自动续跑均不会把 A 的父节点交给 B。单份 npm 发布产物可以按文档导入。 | SDK 阶段的宿主夹具与发布包检查 |

实施时运行 `npm run typecheck` 和 `npm test`。本机验证使用已有单元测试、内存 exporter 和模拟网络。真实 Langfuse 的父子树显示、按 session 的用量聚合、目标自托管版本的写入行为留给获授权的远端集成环境。上线可逐个编排器启用；撤销启动参数即可恢复后续运行的默认行为，历史数据无需迁移。

**实施前值得向报告人确认的两点**是 Pi 的启动方式与父节点是否随 prompt 改变，以及目标 Langfuse 部署是否依赖旧 REST 补传。前者决定 CLI 交付能否直接解决其场景，后者决定 observation 级恢复的优先级。两者都不阻塞分组和显式父节点的核心设计。
