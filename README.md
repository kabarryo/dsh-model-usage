> **本插件全程由 DeepSeek Harness（DSH）+ DeepSeek V4.1 Flash 开发与维护：100% 纯 AI 生成，人工代码 0 添加。**

# dsh-model-usage

DSH 的模型额度插件。在会话输入框下方的状态区加一枚 pill，显示订阅的 5 小时 / 本周 / 本月用量，点开看重置时间、倒计时，以及按 DeepSeek 官方价目参考计价的本会话费用与当前模型累计费用。

```
5H 26% · W 23% · M 25% · ¥4.90
```

## 先说范围：目前只支持 opencode-go

名字叫 model usage，但**当前只实现了 opencode-go 订阅**（含同一套 `/usage` 端点的 Go / Go Plus 计划）。

- 数据来自 OpenCode 的订阅用量端点，只有这类订阅会返回该结构。
- 其它供应商（DeepSeek 官方、第三方中转、BYOK）没有这个端点：插件不报错，pill 直接不显示。
- 其它订阅**随缘开发**，不做承诺。想加自己的订阅，看下面的「配置」——只要对方也有等价的用量端点，填一行 meter 即可。

## 效果

收起态（在内置统计 pill 旁边，样式与之一致）：

```
5H 26% · W 23% · M 25% · ¥4.90
```

末尾的 `¥4.90` 是本会话的参考费用；超过 100 元收起态只显示整数。

点开是一张窄面板，只放数字：

```
go23-DeepSeek V4.1 Flash            已用
5 小时  ▂▂▂▂▂▂▂▂  17%
        1 小时 24 分后重置
本周    ▂▂▂▂▂▂▂▂  11%
        5 天 14 小时后重置
本月    ▂▂▂▂▂▂▂▂   8%
        6 天 17 小时后重置
────────────────────────────
本会话     ¥20.15
当前模型   ¥157.90
全局合计   ¥673.15
18 秒前                      刷新
```

- 左上角是当前模型名，取模型目录里的显示名（与会话输入框的模型选择器一致，如 `go23-DeepSeek V4.1 Flash`）；悬停看它跑在哪条 `provider` 上。
- 额度行只有一列数字：进度条、百分比；下一行小字是重置倒计时，鼠标移到倒计时上显示重置时间点（如「重置于 12-21 08:00」）。右上角「已用」即百分比列的表头。
- 费用三行放在通栏浅色底带上：本会话、当前模型（当前 provider）、全局合计（该模型跨所有 provider）。金额右对齐，与上面的百分比落在同一条右基准线上；首次后台统计未完成时金额后带 `…`。
- 面板每 3 秒自动轮询，底部另带一个手动刷新按钮。

进度条按用量分五档：绿（0–69%）、黄（70–79%）、橙（80–89%）、红（90–99%），到 100% 或端点拒绝时转红并在 pill 图标位与行首出现 ⚠。橙色没有专用主题 token，用黄红两色混合，浅色主题随 token 自动换算。

## 数据来源与口径

Host 侧调用 `GET {baseURL}/usage`，用与对话同一把 API Key：

```
{"usage":{
  "rolling":{"status":"ok","percent":26,"resetsAt":"2026-10-27T04:37:33Z"},
  "weekly": {"status":"ok","percent":23,"resetsAt":"2026-11-02T00:00:00Z"},
  "monthly":{"status":"ok","percent":25,"resetsAt":"2026-11-22T03:26:20Z"}}}
```

- **三个窗口**：5 小时 / 本周 / 本月。端点没有「日」窗口，所以 pill 用 `5H · W · M`，不用 `D`。
- **重置语义**：`rolling` 是 5 小时滚动窗；`weekly` 每周一 00:00 UTC；`monthly` 是订阅周年日，**不是自然月 1 号**。倒计时按 `resetsAt` 渲染，不做任何自然月假设。
- **无模型细分**：返回的是订阅级数字，不区分模型（`?model=` 之类的参数会被忽略）。所以弹层写明「订阅级用量，不区分模型」。
- **Key 不出进程**：API Key 只在 Host 进程里使用，浏览器只拿到百分比；快照路由 `/api/dsh-model-usage` 仅接受本机回环请求。

## 费用（参考计价）

Pill 末尾的本会话费用、弹层里的当前模型累计，都由 Host 从会话日志本地算出来，不额外请求任何账单接口：每条 `assistant/message` 自带该步的 `usage`（未命中输入 / 缓存命中 / 输出）与产生它的 `provider`/`model`，按官方价目逐条计价后求和。

计量口径与 DSH 自己的 token 统计同源：111 个有投影缓存的会话逐字节对账一致，差异只出现在缓存行落后于日志的会话（插件按日志算实时数）。

**四个 token 桶互不重叠**，相加等于内置 pill 的 `N tok`：`inputTokens`（未命中缓存）+ `cacheReadTokens`（命中）+ `outputTokens`（输出，含思考）+ `cacheWriteTokens`（DS 不收费）。

- **重试/失败也计价**：一次调用中途失败、重试、被取消时没有可见回复，但 token 已经花掉，日志里记为 `assistant/attempt`；插件把它的用量一起算入（这类模型归属取最近的 `request/context`）。本机语料实测 198 次此类调用。
- **不重复计费继承上下文**：seeded/forked 会话的日志前部是从父会话复制来的前缀，这些 token 父会话已经付过，插件只算本会话自己的调用，弹层标「已扣继承上下文」。

官方价目取自 [模型 & 价格](https://api-docs.deepseek.com/zh-cn/quick_start/pricing)（本版按 2026-12 的表，单位：元 / 百万 tokens）：

| 模型 | 缓存命中 | 缓存未命中 | 输出 |
| --- | --- | --- | --- |
| Flash（`deepseek-flash`） | 0.02 / 0.04 | 1 / 2 | 4 / 8 |
| Pro（`deepseek-v4-pro`） | 0.15 / 0.30 | 4.5 / 9 | 13.5 / 27 |

单元格为「空闲 / 高峰」两价。

- **高峰时段**：北京时间周一至周五 9:00–12:00、14:00–18:00 且非法定节假日；其余时间（含周末与节假日）全按空闲价。插件按**每次调用的时间点**逐条判定，不整天一刀切。
- **法定节假日表**：按国务院办公厅通知内置 2025–2027 三年（2025 年为国办发明电〔2024〕7号，2026 年为〔2025〕7号，2027 年为〔2026〕10号）。该表只用于「节假日全天按空闲价」；通知里调休上班的周末，按价目页字面（「周一至周五」，其余含周末为空闲）仍算空闲。
- **缓存写入不单独计费**：DeepSeek 不收缓存写入费，`cacheWriteTokens` 按 0 计价，避免与未命中输入重复计费。
- **模型名归并**：同一模型经不同路由 id 不同（`deepseek-v4.1-flash`、`deepseek-flash`、`deepseek-ai/DeepSeek-V4-Flash-0731` 等），按名称归到 Flash / Pro 两档；非 DeepSeek 模型（Qwen 等）只记调用次数与 token，标「未计价」，不硬套 Flash 价。
- **按 provider 分开计费**：同一个模型名跑在不同路由上（`opencode-go`、`opencode-go-2`、`swufe`、`deepseek-account`…）是不同账单，插件按 `provider` 分别累计。本会话费用若跨多条路由，弹层在总额下再列各路由金额。
- **当前模型（主数字）**：当前会话所在 provider 上、该模型**同一价目档**（`deepseek-v4.1-flash`、`deepseek-flash`、`deepseek-ai/DeepSeek-V4-Flash-0731` 等）的累计；下一行「全局合计」是该模型跨所有 provider 的合计。未计价模型按 id 精确统计。首次加载后台扫一遍，几秒内收敛。
- **参考价口径**：非 DeepSeek 官方计费的路由（opencode 订阅、swufe 内网网关等）同样按 DS 官方价目折算，只作横向参考，不代表这些路由的实付金额。
- **本会话费用**：本会话自身计价 + 由它派生的子任务会话（子 agent）费用，按 `parentSession` 血缘递归汇总。
- **性质**：这是按官方价目的**参考成本**，不是订阅实际扣费——opencode-go 按订阅额度结算，两者不可混同；弹层底部写明这一点。

## 安装

### 推荐：让 agent 安装

把下面这段交给任意能执行命令的 agent（DSH、Claude Code 等），它会完成克隆、安装、重启核对：

```
安装 dsh-model-usage 插件：
1. git clone https://github.com/kabarryo/dsh-model-usage.git（已有目录则 git pull）
2. 用 dsh 的 plugin_manager install_bundle，target 指向上一步的目录绝对路径
3. 如果当前 profile 不是我正在用的那个（web / desktop），改用对应 profile 重装
4. 确认 curl http://127.0.0.1:<当前 GUI 端口>/api/dsh-model-usage?provider=opencode-go 返回 200 与 usage 数字
5. 刷新页面，确认输入框下方出现 5H/W/M 三个百分比
```

比手动安装省事的地方：agent 能自己判断该装 Web 还是桌面版 profile、核对端口、看返回码、刷新后再验收。手动安装最容易漏的是 profile 归属和刷新这两步。

### 手动安装

要求：DSH 0.2.x（Web 或桌面版 profile 均可），Node 20+，`OPENCODE_GO_API_KEY` 已配好（与模型调用用的是同一把）。

在 DSH 会话里让 agent 执行：

```
plugin_manager install_bundle target=/绝对路径/dsh-model-usage
```

或者直接改 profile（等价于 `install_bundle` 做的事）：

1. `~/.dsh/profiles/<profile>/package.json`：`dependencies` 加 `"dsh-model-usage": "link:/绝对路径/dsh-model-usage"`，`dsh.profile.bundles` 追加 `"dsh-model-usage"`。
2. 在该目录跑 `pnpm install`。
3. 重启对应的 DSH；客户端半需要刷新一次页面。

## 配置

`cordis.patch.yml` 里的 `meters` 决定「哪条路由用哪把 key 查哪个端点」。一个 meter = 一个订阅 = 一把 key：

```yaml
- insert:
    - id: dsh-model-usage
      name: dsh-model-usage
      config:
        refreshSeconds: 60
        meters:
          - id: opencode-go
            label: opencode-go
            providers: [opencode-go]          # 路由名，见 profile 的 llm-pi-ai 配置
            baseURL: https://opencode.ai/zen/go/v1
            keyRef: OPENCODE_GO_API_KEY      # provider 配置里 apiKeyEnv 的变量名
```

- 换 key 只需改 `keyRef`；加一个订阅就加一行 meter。
- meter 是懒加载的：只有当前会话所在的 `provider` 命中时才会去查，未命中的 meter 不会产生请求。
- 切到另一条路由的模型时，插件自动换用那条路由的 key 重新取数，不需要重启。
- 未配置的 key 只会在切到该路由时显示「未配置凭据」，不影响其它订阅。

## 刷新时机

- 页面可见时每 3 秒轮询本机快照路由。
- Host 侧缓存 TTL 60 秒；每轮 `assistant/message` 落盘后把对应 meter 标脏，下一次轮询即回源。
- 切换模型后，轮询里带的 `provider` 变了，立刻改用新 meter。
- 有旧数据时先返回旧值、后台刷新，不做阻塞等待。

## 自动更新

Host 半每 6 小时（可配置）通过 GitHub Releases 的 Atom 订阅源（`https://github.com/<repo>/releases.atom`）查一次最新稳定版，结果缓存在 `$DSH_HOME/model-usage/update-check.json`。查询不走 `api.github.com`，不占用未认证 REST API 每 IP 每小时 60 次的额度，避免共享出口 IP 用尽后返回 403；检查失败时 1 分钟后会自动重试，也可手动点「检查更新」。发现新版时：

- pill 展开面板底部出现「新版本 vX 已发布 · 更新」；
- 插件管理页对应的徽标与区块出现同样的提示和按钮。

点「更新」执行 `git pull --ff-only`，要求插件目录是 git 工作区（按上面的 git clone 方式安装即可满足）。完成后区分两种情况：

- 变更只涉及客户端文件（`client.js`、`locale/`、`icon.svg`）→ 面板提示「刷新页面」，点一下就生效；
- 变更涉及 Host 文件（`index.js`、`usage.js`、`package.json`、`cordis.patch.yml`）→ 提示「重启 DSH 后生效」。

失败会给出具体原因（不是 git 仓库、拉取冲突、网络不通），不静默吞掉。

```yaml
config:
  repo: kabarryo/dsh-model-usage   # 被查询的仓库，默认为此
  checkIntervalHours: 6            # 检查间隔，默认 6 小时
```

## 已知限制

- 只统计订阅端点报告的数量，与 Console 页面同源；端点未公开文档，形状变了会降级为「暂不可用」而不是显示错数。
- 额度不区分模型，只有订阅级百分比；费用才按模型分。
- 费用是按官方价目的参考值，不读账单：与订阅实际扣费、赠送余额抵扣无关。
- 节假日表内置到 2027 年；超出范围的年份只按「工作日 + 时段」判定，节假日的空闲价会被算成高峰价。
- 非 DeepSeek 模型不计价，只显示调用次数。
- 各 provider 的折算价统一取 DS 官方价目；未按各商家实际单价配置（需要时需另行提供单价表）。
- 标题生成、服务端联网搜索等辅助请求在日志里只记请求体、不记用量，无法计价（占比很小）。
- 重试与失败尝试按 `assistant/attempt` 计入；个别历史版本未记录该事件时，这部分会缺失。
- 非 opencode-go 订阅不显示 pill。
- 依赖 `resetsAt` 做倒计时；该字段缺失时只显示百分比。
- 自动更新只对 git 工作区有效；用压缩包或 npm 安装的目录只会提示手动更新。
- 更新不会自动重启进程：Host 侧改动需要退出并重开 DSH。

## 卸载

```
plugin_manager remove_bundle target=dsh-model-usage
```

手工卸载：从 profile 的 `dsh.profile.bundles` 与 `dependencies` 移除该项，`pnpm install`，重启。

## 开发

纯 JS，无构建步骤：Host 半 `index.js`（路由 + 缓存 + 凭据解析 + 会话费用折叠），纯函数在 `usage.js`（用量解析）与 `cost.js`（价目、节假日日历、逐条计价），客户端半 `client.js`（`window.__ModuleLoader__.load` 注册到 `conversation.composer.dock`）。

```bash
npm test                             # 解析 / meter 路由 / 价目与日历 / provider 分行，34 项
npm run check:wiring                 # 模块装载与槽位注册
npm run check:cost                   # 用本机会话日志跑通费用折叠、血缘与增量
node scripts/smoke.mjs               # 真实端点全链路（读本机凭据，不打印、不上传）
```

改代码不必每次重启：DSH 的 `hmr` 模块默认 `root: []`（只热加载配置），在所用 profile 的
`cordis.patch.yml` 里加一条开发目录即可源码热重载——

```yaml
- id: hmr
  disabled: false
  config:
    root:
      - /绝对路径/dsh-model-usage
```

Host 半（`index.js` / `cost.js` / `usage.js`）改动约 1 秒重载插件；客户端半（`client.js`）
的 bundle 是源文件、版本号取 mtime，`client-hmr` 会把它换进页面（面板会重挂，本地打开状态丢失）。

## License

MIT
