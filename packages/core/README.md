# banso-dsh-core

Banso DSH 核心插件与 provider 代码包，通过 `package.json` 的 `exports` 子路径分别导出，不包含 `dsh.bundle` 入口声明；由 [banso-dsh-preset](https://github.com/Tindada/banso-dsh/blob/main/packages/preset/README.md)（官方 DSH Web）或 [banso-dsh](https://github.com/Tindada/banso-dsh/blob/main/packages/banso/README.md)（独立 SDK）组合加载。

本包合并取代 `banso-dsh-prompt`、`banso-dsh-materials`、`banso-dsh-web-fetch-jina`、`banso-dsh-web-fetch-fallback` 和 `banso-dsh-web-search-tavily`。

| 子路径导出 | 职责 |
| --- | --- |
| `banso-dsh-core/prompt` | 研究规则、宿主提示词过滤与每轮固定 UTC 参考时间 |
| `banso-dsh-core/materials` | `web_read` 工具、原生搜索包装、禁用原生 `web_fetch`、研究预算与 URL 正文缓存 |
| `banso-dsh-core/admission` | 基于临时 handle 的两区上下文准入与单节点 `tool/result` 原地替换（`admit_materials`） |
| `banso-dsh-core/web-fetch-jina` | Jina Reader 网页抓取 provider（ID: `jina`） |
| `banso-dsh-core/web-fetch-fallback` | DeepSeek Fetch 优先、Jina Reader 回退的组合抓取 provider（ID: `fallback`） |
| `banso-dsh-core/web-search-tavily` | Tavily 搜索 provider（ID: `tavily`） |

---

## `banso-dsh-core/prompt`

为默认 DSH agent loop 提供可配置的研究规则和本轮参考时间，依赖 `systemPrompt`、`agents` 服务。

- `banso:research` section：通过 `researchPrompt` 配置研究规则，默认正文为空；文本按字面使用，不展开 `{{变量}}`。
- `banso:reference-time` context：本轮首次领取输入时的 UTC 服务器时间（需要 `includeRuntimeContext: true`）；同轮内后续 step、重试与补充输入保持该时间，下一轮刷新。不持久化，恢复会话后的新 turn 重新生成。
- `omitSections` / `omitContexts`：按名称移除指定宿主 section 和 runtime-context，默认均为空数组，仅作用于插件所在作用域。

## `banso-dsh-core/materials`

提供网页搜索包装、正文读取与证据提取、按规范化 URL 缓存的会话内正文复用，以及共享研究预算；自动禁用作用域内的原生 `web_fetch`。依赖 `sessionProjections`、`agents`、`tools`、`web`、`llm` 和 `systemPrompt`。

- **`web_read({ url, mode, focus? })`**：
  - `mode: "direct"`：返回格式化正文（默认上限 `maxDirectChars = 100_000` 字符），不调用提取模型；同 URL 再次阅读直接复用已缓存正文。
  - `mode: "extract"`：必须提供非空 `focus`，调用提取模型（默认沿用主模型，可通过 `provider`/`model` 成对指定）提取证据；输入受 `maxInputBytes`（默认 `200_000`）和 `maxOutputTokens`（默认 `4_096`）限制，超时默认 `timeoutMs = 120_000`。
- **共享研究预算（`researchBudget`）**：默认每 turn 15 次（`web_search` 与 `web_read` 共享，失败与取消同样计数，新 turn 重置；设为 `false` 可关闭，设为 `0` 隐藏研究工具）。

## `banso-dsh-core/admission`

基于单一 host-only `SessionProjection` 实现的两区上下文准入插件，在保留 `assistant/message`（含思考过程与工具调用）的前提下对过期 `web_search` / `web_read` 的 `tool/result` 执行单节点原地替换：

- 常驻注册 `admit_materials({ handles })` 工具，其回执原样保留，仅在 `meta` 中记录 `{ admitted, ignored }`。
- 对成功且存在可用条目的 `web_search` / `web_read` 结果包裹 `<temporary_result>` 并分配会话内单调递增的临时 handle（`S1, S2, ...`）；报错结果（`isError: true`）、空搜索或抓页失败（`meta.error`）保持原样，不包裹也不替换。
- 维护容量为 1 的活跃临时槽（`active`）与待折叠出队队列（`outgoing`）：单步内产出的受管研究结果合并进入 `active`，无论后续经过多少轮纯对话均保持可见且不触发折叠；直到调用 `admit_materials` 或后续步骤产出新的有效 `web_search` / `web_read` 结果时，旧 `active` 才出队进入 `outgoing`（同一步内多次 `admit_materials` 先各自与目标可选 handle 取交集，再合并取并集）。在随后的 `agent/pre-step` 中对 `outgoing` 里的每条受管 `tool/result` 通过单节点 `surfaceOp: replace` 批量原子替换：命中准入 handle 的条目替换为 `<retained_materials>`（剥离临时 handle 与旧预算尾注），未命中的替换为 `[Cleared: temporary result was not retained.]`。
- 配置项：`maxDirectChars`（默认 `100_000`），控制 direct 模式准入正文的字符上限。

## Web Providers

### `banso-dsh-core/web-fetch-jina`

向 `ctx.web` 注册 ID 为 `jina` 的 Jina Reader 抓取 provider，未配置 `JINA_API_KEY` 时允许匿名访问。配置项：`apiKey`、`baseURL`（默认 `https://r.jina.ai`）、`timeoutMs`（默认 `30_000`）、`maxBodyChars`（默认 `100_000`）。

### `banso-dsh-core/web-fetch-fallback`

向 `ctx.web` 注册 ID 为 `fallback` 的复合抓取 provider，按顺序依次尝试 `deepseek-fetch-api` 与 `jina`：
- 主通道返回 2xx 时直接返回，不触发 Jina；
- 外部取消（`WEB_ABORTED`）、非法 URL、凭据/认证错误（401/403）直接透传，不降级；
- 主通道非 2xx、单跳超时、网络错误或目标页抓取失败时自动回退至 Jina；两级均失败时抛出精简汇总的 `WebError`。
- 配置项：`deepseek.{apiKey, apiKeyEnv, baseURL, timeoutMs}` 与 `jina.{apiKey, baseURL, timeoutMs, maxBodyChars}`，均可选，默认零配置可用。

### `banso-dsh-core/web-search-tavily`

向 `ctx.web` 注册 ID 为 `tavily` 的 Tavily 搜索 provider。配置项：`apiKey`（默认读 `TAVILY_API_KEY`）、`baseURL`（默认 `https://api.tavily.com`）、`topic`（`general`/`news`/`finance`）、`searchDepth`（`basic`/`advanced`/`fast`/`ultra-fast`）、`maxResults`（默认 `20`）。
