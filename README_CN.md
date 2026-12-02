# pi-langfuse

[![npm version](https://img.shields.io/npm/v/pi-langfuse)](https://www.npmjs.com/package/pi-langfuse)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)

[**English**](./README.md) | [**简体中文**](./README_CN.md)

[Pi Coding Agent](https://github.com/earendil-works/pi-coding-agent) 的 Langfuse 可观测性扩展。它会将完整的 Pi 运行发送到 [Langfuse](https://langfuse.com)，在一个 trace 中展示提示词、代理工作流、LLM 生成、工具调用、最终回复、用量、成本和健康分数。

## 这个插件提供什么

- 默认每个用户提示词对应一个 Langfuse trace，按 Pi 会话分组。外层工作流也可以指定 session 和父 span。
- 为根代理创建 `agent` 观察节点，为每次模型请求创建 `generation`，为每次工具调用创建 `tool`。
- 记录最终助手输出、工具错误状态和追踪级别分数。
- 提供输入、输出、工具 I/O、system prompt 和 cwd 的隐私采集开关。
- 上传前脱敏常见密钥，并对本地绝对路径做 hash。
- 对仍提供旧版 trace API 的自托管 Langfuse 启用能力检测后的 REST 兜底，覆盖 OTel span 已到达但 trace 未可见的场景；Langfuse v4 `events_only` 部署仅使用 OTel，不执行旧版 REST 兜底写入。

## 前提条件

- **Node.js** >= 22
- **Pi Coding Agent** 已安装并完成基础配置
- **Langfuse** 账户，支持 [云服务](https://cloud.langfuse.com) 和自托管

## 快速开始

1. 安装扩展：

   ```bash
   pi install npm:pi-langfuse
   ```

2. 首次运行 Pi 时，如果尚未配置凭据，Pi 会提示输入：
   - Langfuse 公钥，以 `pk-lf-...` 开头
   - Langfuse 密钥，以 `sk-lf-...` 开头
   - Langfuse 主机地址，默认 `https://cloud.langfuse.com`
   - 可选的 Langfuse 用户 ID，用于按用户汇总用量和成本

3. 正常运行 Pi：

   ```bash
   pi "解释 Redis 的架构"
   ```

4. 打开 Langfuse，查看新生成的 trace。

## 从外层工作流调用 Pi

启动 Pi 时可传入外层调用的 W3C `traceparent` 和 Langfuse session ID。调用方与 Pi 需导出到同一个 Langfuse 项目。下面使用示例 ID，实际接入时请从启动 Pi 的那个 span 生成 carrier。

```sh
pi -p --langfuse-session-id ticket-482 \
  --langfuse-traceparent 00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01 \
  "评审这次改动"
```

- 只传 `--langfuse-session-id` 时，多个独立 trace 归入同一业务会话，各自保留 Pi 对话历史。Pi 自身的 `--session-id` 用于选择或恢复对话。
- 传入 `--langfuse-traceparent` 时，每个 `pi-agent` 成为指定 span 的直接子节点。Pi 的输入输出和五项运行评分归属本次节点，工具错误评分归属具体工具。需要按外层 session 统计用量时，同时传入一致的 session ID。上游未采样时，整次 Pi 运行及其分数均跳过。
- 参数绑定到启动时打开的 Pi 会话，新建、切换、fork、重载和退出都会解除绑定。运行外的 cache 与 compaction 使用独立 trace，沿用会话级分组。专属 RPC 进程可以固定一个父节点；Pi RPC 目前没有逐 prompt 的 carrier 字段。
- Session ID 接受 1–200 个可打印 ASCII 字符，首尾不能有空白。两个字段独立校验，非法输入会在 stderr 给出原因。挂入外层的子树通过 OTel 导出。依赖旧 REST 补传的自托管环境可使用独立 trace 加 session 分组。使用 `/langfuse-status` 查看当前模式。

**Node SDK** 可从 `pi-langfuse/sdk` 导入 `createLangfuseExtension`，通过 Pi 的 `extensionFactories` 加载一次。同步回调 `getRunContext({ piSessionId, messageType })` 返回的 `{ sessionId, traceparent }` 整体覆盖启动绑定；返回 `undefined` 时沿用启动绑定，抛错时建立独立 trace。在空闲会话提交顶层 prompt 时提供逐次上下文，重试、steer 和队列续跑沿用当前运行。示例包含一次性认领、清理调用上下文，以及等待关闭时导出遥测的写法。[完整 SDK 宿主示例](./examples/workflow-sdk.mjs)

## 配置

Langfuse API 密钥可在 **Langfuse Cloud** -> **Settings** -> **API Keys** 中获取。

### 方式 1：交互式设置

加载扩展后运行任意 `pi` 命令。首次运行且未配置时，Pi 会在 CLI 或 TUI 中提示输入，并将结果保存到 `~/.pi/agent/pi-langfuse/config.json`。

如需重新执行设置：

```text
/langfuse-setup
```

如需查看当前配置状态且不泄漏密钥：

```text
/langfuse-status
```

状态命令会显示配置来源、主机地址、脱敏后的公钥、是否已配置用户 ID、采集策略、是否有活跃运行、配置文件路径，以及最近一次运行时错误，但不会输出用户 ID 本身。

### 方式 2：环境变量

在启动 Pi 前设置：

```bash
export LANGFUSE_PUBLIC_KEY="pk-lf-xxxx"
export LANGFUSE_SECRET_KEY="sk-lf-xxxx"
export LANGFUSE_BASE_URL="https://cloud.langfuse.com"  # 可选；也支持 LANGFUSE_HOST
export LANGFUSE_USER_ID="user-123"                     # 可选；最长 200 个字符
```

保存的配置优先级更高。只有当 `~/.pi/agent/pi-langfuse/config.json` 缺失或不完整时，扩展才会使用环境变量。
如果已保存凭据但没有 `userId`，仍会读取 `LANGFUSE_USER_ID`；显式保存的 `userId` 优先级更高。

对于短生命周期的 SDK 宿主，可设置关闭时最终分数发送尝试的上限：

```bash
export PI_LANGFUSE_SCORE_SHUTDOWN_TIMEOUT=2  # 单位为秒；默认 2 秒
```

扩展会在其他关闭遥测工作之前尝试发送已排队的 trace 级分数。该值不会延长总关闭超时。

隐私采集策略也可以通过环境变量设置：

```bash
export LANGFUSE_PRIVACY_PRESET="full-debug"
```

可用预设：

| 预设 | 采集内容 |
|------|----------|
| `metadata-only` | 仅采集元数据；不采集输入、输出、工具 I/O、system prompt 和 cwd |
| `prompts-only` | 采集提示词或提供商输入，以及元数据 |
| `conversations` | 采集输入和助手输出，但不采集工具 I/O、system prompt 和 cwd |
| `full-debug` | 完整追踪细节；默认值 |

细粒度开关会覆盖预设：

```bash
export LANGFUSE_CAPTURE_INPUTS=true
export LANGFUSE_CAPTURE_OUTPUTS=true
export LANGFUSE_CAPTURE_TOOL_IO=false
export LANGFUSE_CAPTURE_SYSTEM_PROMPT=false
export LANGFUSE_CAPTURE_CWD=false
export LANGFUSE_CAPTURE_SOURCE_METADATA=false
export LANGFUSE_CAPTURE_PATHS=false
```

所有隐私预设默认都关闭源码元数据；只有显式设置 `LANGFUSE_CAPTURE_SOURCE_METADATA=true` 才会启用。
绝对路径与 `LANGFUSE_CAPTURE_PATHS` 同理。

所有被采集的负载在上传前仍会脱敏。扩展会隐藏常见 API key、Bearer token、密码、Cookie、私钥、Langfuse key、GitHub/npm/AWS 风格 token，并对本地绝对路径做 hash。

### 绝对路径

默认情况下，本地绝对路径（`/Users/...`、`/home/...`、`/tmp/...`、`C:\Users\...`）会在所有位置被替换为
稳定的 `[PATH_HASH:<12 位十六进制>]` 摘要，因此用户名和仓库名不会进入 Langfuse。该规则作用于输入、输出、
工具 I/O、工具错误信息以及 `cwd` 元数据字段。若希望在 trace 中看到真实路径，需要显式开启：

```bash
export LANGFUSE_CAPTURE_PATHS=true
```

也可以持久化到 `config.json`：

```json
{ "capture": { "LANGFUSE_CAPTURE_PATHS": "true" } }
```

与 `LANGFUSE_CAPTURE_SOURCE_METADATA` 一样，它在所有隐私预设中默认关闭，且只影响路径；密钥脱敏（token、key、
Cookie、密码）始终生效。注意 `LANGFUSE_CAPTURE_CWD=false` 是另一个控制项——它会直接丢弃 `cwd` 元数据字段，
而不是改变路径的呈现方式。

`/langfuse-status` 会在 `Capture: absolute paths` 下显示当前设置。

### 负载上限

上传前会对负载做整形：字符串会被截断，过深或过宽的结构会被裁剪。这些上限让 trace 保持精简，同时保护
Langfuse 摄取管线。任何一项都可以覆盖（无需重新构建）：

```bash
export PI_LANGFUSE_MAX_STRING_LENGTH=12000       # 单字符串字符数（system prompt、输入）
export PI_LANGFUSE_MAX_TOOL_PAYLOAD_LENGTH=24000 # 工具输入/输出字符数
export PI_LANGFUSE_MAX_DEPTH=6                    # 最大嵌套深度
export PI_LANGFUSE_MAX_ARRAY_ITEMS=50            # 数组保留的最大元素数
export PI_LANGFUSE_MAX_OBJECT_KEYS=80            # 对象保留的最大键数
export PI_LANGFUSE_MAX_PAYLOAD_NODES=2000        # 单个负载的最大总节点数
```

任意上限设置为 `0`、`off`、`none` 或 `unlimited` 即表示关闭该限制（采集完整值）；未设置或非法值回退到上方默认值。
若想完整采集很大的 system prompt 或工具负载，可以调高或关闭相关限制（例如 `PI_LANGFUSE_MAX_STRING_LENGTH=off`）。

若错误文本中的 JSON 因前后附加的诊断信息而无法解析，状态和采集的工具错误输出会使用
`[unparseable error payload]`，避免原始敏感字段泄露。
后续模型请求中重放的错误文本也会检查敏感 JSON 字段；不含这些字段的普通文本保持不变。
纯字符串采集路径（包括助手回复、压缩摘要和自定义 ID）会将含有未脱敏 JSON 敏感字段的文本
替换为 `[REDACTED_SECRET]`。已脱敏字段和普通文本保持不变，输出仍为字符串。
该检查还会在现有深度和节点数量限制内解码嵌套 JSON 字符串。转义内容无法安全解析或检查预算耗尽时，
会隐藏整个字符串，避免暴露未经检查的内容。
凭据赋值无论是否带引号都会脱敏，包括转义或未闭合的引号。序列化文本中的转义引号会保护整个值，包括空格。
如果单引号的转义层级不明确，后续诊断文本也可能被隐藏。
已知格式的令牌会在字符串截断前
脱敏，避免跨越采集长度上限的令牌因变成短片段而绕过检测。

REST 回退摄取会按字节切分，保证每个请求体都远低于 Langfuse 网关的负载限制（约 4.5MB）。以下变量控制切分预算
与整个回退负载的硬上限：

```bash
export PI_LANGFUSE_MAX_INGESTION_BATCH_BYTES=4194304  # 单次请求体预算，默认 4MB

export PI_LANGFUSE_MAX_FALLBACK_TOTAL_BYTES=33554432  # 整体负载上限，默认 32MB
```

当累积的回退负载超过 32MB 上限时，会跳过摄取并给出告警，而不是尝试一次注定失败的超大上传。
单个事件超过单次请求体预算时，会跳过该事件并输出仅包含大小信息的告警；其余事件仍会发送。
调高采集上限时，也需要注意这个单事件限制。

### 推理（reasoning）token

Pi 会为 Anthropic、OpenAI Codex、OpenRouter、opencode-go 和 Qwen 上报推理（thinking）token。提供商将其计入
`output`，扩展默认也原样上报整个 `output`，因此在 Langfuse 中看不到推理部分的占比。可显式开启，将其作为独立用量桶上报：

```bash
export PI_LANGFUSE_SPLIT_REASONING_TOKENS=true
```

也可以持久化到 `config.json`：

```json
{ "capture": { "PI_LANGFUSE_SPLIT_REASONING_TOKENS": "true" } }
```

开启后，一次消耗 37 个输出 token（其中 10 个为推理）的生成会上报为 `output: 27` 加
`output_reasoning_tokens: 10`。两个键都包含 `output`，所以 Langfuse 的 Output 行仍显示 37，只是其下的明细多出推理占比。
推理数会被限制在上报的 `output` 范围内，因此各桶之和始终等于总量。

> **开启前请先检查模型价格。** Langfuse 按键名精确匹配用量与价格，且你在项目中自定义的模型定义优先于 Langfuse 维护的
> 默认值。若自定义模型只定义了 `input` 和 `output` 价格，`output_reasoning_tokens` 会按零计价，推理密集的生成会显得比实际便宜。
> 请先在 **Settings → Models** 中为每个自定义推理模型补上 `output_reasoning_tokens` 的价格，再开启拆分。Langfuse 内置的
> 推理模型价格已包含该键。自行上报成本的提供商不受影响：Langfuse 会直接使用上报的成本，不会再根据用量重新计算。

该拆分默认关闭，升级后在你显式开启之前不会有任何变化。取消设置 `PI_LANGFUSE_SPLIT_REASONING_TOKENS`（或设为 `false`）即可回退；
已摄取的 trace 保留其原有用量桶。

### 方式 3：持久化 `config.json`

创建或更新 `~/.pi/agent/pi-langfuse/config.json`：

```json
{
  "publicKey": "pk-lf-xxxx",
  "secretKey": "sk-lf-xxxx",
  "host": "https://cloud.langfuse.com",
  "userId": "user-123",
  "privacyPreset": "conversations"
}
```

`userId` 是可选的显式配置，最长 200 个字符。扩展不会从本机操作系统账户推断该值。配置后，它会传播到 trace 中的每个 observation，以支持 Langfuse 按用户筛选并汇总成本。

也可以持久化细粒度采集开关：

```json
{
  "publicKey": "pk-lf-xxxx",
  "secretKey": "sk-lf-xxxx",
  "host": "https://cloud.langfuse.com",
  "capture": {
    "LANGFUSE_PRIVACY_PRESET": "metadata-only",
    "LANGFUSE_CAPTURE_INPUTS": "true"
  }
}
```

> **安全提醒**：`~/.pi/agent/pi-langfuse/config.json` 包含敏感信息，不应提交到版本控制。
> 扩展自行写入该文件时，会在支持 POSIX 权限的文件系统上使用 `0700` 创建配置目录，并使用 `0600` 写入配置文件。

## 验证扩展是否已加载

执行：

```bash
pi list
```

已安装包列表中应出现 `pi-langfuse`。

如需在 Pi 内验证 Langfuse 主机地址和 API key：

```text
/langfuse-test
```

该命令会先发起一次带超时的认证请求；认证通过后，再发送一条小的测试 trace。返回结果还会说明
读取接口是否可用：先检查 `v2/observations`，仅当它返回 404 或 405 时回退到旧版 observations API，以兼容旧服务器。
读取失败会显示警告，但不会阻止发送测试 trace。该检查只验证接口可用性，不保证新 trace 已可查询。
Langfuse v4 的 `events_only` 模式移除了旧版读取接口；compaction 和错误文本修复本身不要求 v4。

## 在 Langfuse 中会看到什么

- 默认使用 Pi 会话 ID 分组，每个提示词生成一条独立 trace。
- trace 中会包含 Pi 实际显示的最终助手回复。
- 工具执行会以工具观察节点展示参数、结果和错误状态。
  Pi 1.0 的嵌套调用（含 codemode 内部工具）按 `parentToolCallId` 建立父子关系。
  工具自身的模型用量和费用记录在子级 `tool-usage` generation 中，不会重复上报 transcript 中包含
  后代工具的合计用量。Pi 的工具 usage 未标识每个内部模型，因此这些聚合节点不推断模型名称或价格。
- 模型请求会以生成观察节点展示；如果提供商暴露相关信息，还会包含用量和成本。
  开启 `PI_LANGFUSE_SPLIT_REASONING_TOKENS` 后，推理 token 会作为独立用量桶上报。
  虚拟模型路由分别记录 `selectedModel`/`selectedProvider` 和 `actualModel`/`actualProvider`；
  获得实际模型身份后，generation 的 model 和 `provider` 元数据使用实际值。
- Pi 0.86 的 transcript-aware system/tool 状态会作为 `system-state` 事件上报；generation 会引用有效的
  prompt/tool 状态指纹、活动工具数、更新传输方式和缓存命中率。
  每次 provider 请求前都会刷新状态，覆盖工具延迟加载；同一 attempt 内的未变化状态不会重复生成事件。
- 自动重试会归入 `agent-attempt` span，trace 会持续到 `agent_settled` 才结束。
- cache warming 决策及持久化的 `cache_warm` 用量会被记录；若 warming 发生时没有活动的用户请求 trace，
  会创建按相同 session 分组的独立 trace。
- compaction 会记录为 `session-compaction`；若存在摘要用量，则包含 `compaction-summary` generation。
  即使没有活动的 agent run（恢复性 compaction 常发生在 run 结束之后）也会记录 compaction 事件；
  此时它们会在同一 session 下形成名为 `pi-session` 的独立 trace。发出 `session_compact_failed` 的 Pi 版本
  会将失败的 compaction 记为 `session-compaction-failed`：失败为 `ERROR`，取消为 `WARNING`。
- 运行评分包括工具调用次数、工具成功率和错误情况。独立运行把分数挂在 trace 上，接入外层时挂在本次 Pi agent 节点上。

此包还包含一个内置 Langfuse 技能，可直接在 Pi 中查询 Langfuse 数据：

```text
/pi-langfuse-langfuse <查询内容>
```

## 源码元数据

仓库源码采集独立于隐私预设，默认关闭。只有在确认提交标识适合写入当前 Langfuse 项目后才启用：

```bash
export LANGFUSE_CAPTURE_SOURCE_METADATA=true
```

对于 Git 工作树，扩展只记录修订状态：

```json
{
  "source_type": "git-repo",
  "vcs.ref.head.revision": "0123456789abcdef...",
  "git_detached": "false",
  "git_dirty": "false",
  "metadata_source": "git-detection"
}
```

修订值为完整的 `HEAD` 提交。dirty 状态包含已跟踪变更和未跟踪文件，但绝不包含路径或内容。detached 状态不会附带分支名或标签名。此采集器不会检查或上传 Git remote、URL、凭据、用户名、分支、绝对路径或仓库名。

关闭采集时，扩展不会调用 Git，并报告 `source_type: "disabled"`。非 Git 目录报告 `non-git`；Git 不可用或仓库状态不完整时报告 `unavailable`。

部署标识和显式覆盖应使用 Langfuse 与 OpenTelemetry 原生配置，而不是仓库文件：

```bash
export LANGFUSE_RELEASE="1.2.3"
export LANGFUSE_TRACING_ENVIRONMENT="production"
export OTEL_SERVICE_NAME="pi-agent"
export OTEL_RESOURCE_ATTRIBUTES="service.version=1.2.3,vcs.repository.name=public-repo"
```

`LANGFUSE_RELEASE` 与 `LANGFUSE_TRACING_ENVIRONMENT` 保持 Langfuse 原生语义。`OTEL_SERVICE_NAME` 和 `OTEL_RESOURCE_ATTRIBUTES` 会作为进程级 OpenTelemetry resource attributes 加载；`vcs.repository.name` 等值会应用到共享同一 runtime 的所有会话，可能暴露私有源码身份，而且修改后需要重启 runtime。

### 兼容与回滚

旧版本默认发送 `git_commit`、分支、remote、owner、仓库名及 `.pi-langfuse.metadata.json` 中的值。新 trace 改用 `vcs.ref.head.revision`，并停止读取该文件。启用源码采集前应更新 dashboard；历史 trace 不受影响。

取消设置 `LANGFUSE_CAPTURE_SOURCE_METADATA` 可立即停止采集。迁移期间只有在必须保留旧 schema 时才固定到 `pi-langfuse@1.5.12`；这样也会恢复旧版本更宽泛的默认源码披露。

## 会话血缘

Pi 会把派生会话的来源文件写入会话头，扩展通过 `sessionManager.getHeader()` 读取它。这类派生会话的所有 observation 都会携带：

```json
{
  "parentSessionId": "01a1639b-58c5-729a-8315-f17b045ccd28",
  "sessionKind": "fork"
}
```

当进程在 `pi-subagents` 下运行时（`PI_SUBAGENT_CHILD=1`）`sessionKind` 为 `subagent`，否则为 `fork`。该环境变量是 `pi-subagents` 的实现细节，不是本包持有的契约：子进程丢失该变量时只会标成 `fork`，即只有标签会降级——父链接本身取自会话头，始终是精确的。

Langfuse 中没有会话与会话的关联关系，因此会话仍然彼此独立，只能通过 metadata 关联。解析出子会话 id 后例如：

```bash
curl -s -u "$LANGFUSE_PUBLIC_KEY:$LANGFUSE_SECRET_KEY" \
  "$LANGFUSE_HOST/api/public/v2/observations?sessionId=<child-session-id>&fields=core,metadata"
```

根会话不携带这两个键。扩展只读取父会话 id，除指明该 id 的首行外不会打开父会话转录。

## 故障排除

### 没有看到 trace

- 先检查 API 密钥是否正确，必要时重新执行 `/langfuse-setup`。
- 执行 `/langfuse-status`，确认当前加载的主机、配置来源、隐私模式和最近一次运行时错误。
- 确认 Langfuse 项目处于可写状态。
- 确认密钥具备写权限。
- 在 Pi 输出中查找 `📊 Langfuse:` 日志。

### 扩展未加载

```bash
pi list
pi install npm:pi-langfuse
```

### 启动时显示 `Missing config`

- 执行 `/langfuse-setup`。
- 或在启动 Pi 前设置 `LANGFUSE_PUBLIC_KEY` 和 `LANGFUSE_SECRET_KEY`。

### 模型或成本未显示

- 并非所有提供商都会返回成本信息。
- 可在 Langfuse trace 中查看原始观察数据。
- `model` 字段可能来自提供商事件、已定型的助手消息、`model_select` 或 `ctx.model`。

### API 密钥错误

- 公钥以 `pk-lf-` 开头。
- 密钥以 `sk-lf-` 开头。
- 使用自托管时，还需要确认主机地址是否正确。

## 开发文档

源码安装、开发流程、运行时架构、追踪模型、字段明细和验证步骤已迁移到 [DEVELOPMENT.md](./DEVELOPMENT.md) 与 [DEVELOPMENT_CN.md](./DEVELOPMENT_CN.md)。

## 许可证

MIT
