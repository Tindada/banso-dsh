# Banso preset

`banso-dsh-preset` 向现有官方 DSH Web profile 增加 `banso` preset，声明 DSH 兼容范围 `>=0.2.2-rc.5 <0.3.0-0`，开发与实际验证基线为 `0.2.2-rc.5`，其他版本尚未验证。它只组合已有插件，不包含独立应用、base 或 Web；宿主提供模型、默认 loop、会话存储和工具超时策略。

## 从源码加载

在 Banso 仓库根目录执行：

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm run dsh plugin --profile web add "link:$PWD/packages/preset"
pnpm dev
```

以上命令使用仓库内 `.dsh`。加载到已有外部 profile 时，改用 `pnpm exec dsh plugin --profile <名称> add "link:$PWD/packages/preset"` 和 `pnpm exec dsh --profile <名称>`，安装和启动保持同一个 `DSH_HOME`。安装会追加本 bundle，保留已有 presets 和默认选择。重启后，在新任务中选择 **Banso**；已开始的任务不能切换 preset。

不需要加载 `banso-dsh` 完整组合，也不要额外启用 materials 独立 bundle。

## 从 npm 加载

在已有 DSH 环境中执行：

```sh
dsh plugin --profile web add banso-dsh-preset@0.1.3
dsh --profile web
```

只安装 preset 即可，其依赖会自动获取；新任务中选择 **Banso**。安装和启动使用同一 `DSH_HOME`。

## 行为与配置

- 使用 Banso 研究身份、`banso-dsh-core/prompt` 和每轮 UTC 参考时间。当前 prompt 插件默认研究规则正文为空；可通过 `researchPrompt` 配置补充规则。`banso-dsh-core/materials` 与 `banso-dsh-core/admission` 提供网页阅读、预算与两区上下文准入指导（详见 [core 说明](https://github.com/Tindada/banso-dsh/blob/main/packages/core/README.md)）。
- 默认在 `banso` 作用域内过滤官方 Web 宿主注入的编码与自举开发提示（`ui:deliverable-file-references`、`harness:source`、`app:web-surface`）以及可选的宿主运行时上下文（`sandbox:policy`、`approval:policy`、`harness:source`、`app:web-surface`），不影响其他 preset；框架标为 `required` 的 `working-directory:current` 仍按宿主契约保留。
- `web_search` 搜索超时预算为 60 秒；`web_read` 支持 direct/extract 与 URL 正文缓存；`admit_materials` 负责将临时区材料准入永久保留区。每轮搜索与阅读共享默认 15 次尝试预算。
- 模型、`web` 服务及 provider 配置均继承宿主。

本包不限制宿主工具。在默认官方 Web 中，Banso 的三个研究工具之外还会继承 `working_directory`；其他 preset 的终端和文件编辑工具不会因此加入 Banso。用户额外注册的宿主全局工具也可能被继承，preset 不是安全沙箱。

在 profile 的 `cordis.patch.yml` 中切换搜索和抓取后端，例如：

```yaml
- id: web
  config:
    searchProvider: deepseek-search-api
    fetchProvider: deepseek-fetch-api
```

`config` 整体替换，须同时保留搜索与抓取选择；保存后自动重新加载。

会话和资料使用宿主原有存储，按会话隔离；不自动迁移旧 Banso Web/SDK 会话。materials 状态格式已随 core 更新，未验证由 `0.1.x` 创建的 Banso 任务能否继续，升级后请新建任务。官方页面沿用现有工具展示，没有新增材料面板；附件等扩展功能未验收。

## 验证

完成根目录构建后，执行 `pnpm --filter banso-dsh-preset test`。集成测试检查配置合成、真实 preset loader 和默认 loop、研究流程、工具列表、其他 preset 共存及打包产物，使用模拟模型/provider，不验证在线服务可用性。
