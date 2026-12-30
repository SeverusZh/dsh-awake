# @seve2us/dsh-awake 守夜人 v0.2.8-beta.0

> DeepSeek Harness 插件：在 **agent 任务执行期间阻止操作系统休眠**，任务结束
> （含出错、中断、取消）后恢复允许休眠。跨平台：**Windows / Linux / macOS**。

电脑在 dsh 执行任务时自动休眠，会导致任务中断、重启后服务报错、会话数据损坏。
`@seve2us/dsh-awake` 像守夜人一样盯住任务：任务开始 → 点亮「防休眠」，任务结束 → 熄灭。

**v0.2.0 是破坏性重构**：方式子系统（平台优先、实现级粒度）、动态配置 schema、
单通道数据面（设置页不再碰官方 settings wire）、浏览器 Wake Lock 独立为
每浏览器状态（localStorage）、一键更新/重启。0.1.x 旧配置在首次加载时自动迁移。

**v0.2.1 修正 DSH 0.1.5-rc 兼容性**：数据面从 `connection.rpc` 专用通道改为
`POST /api/dsh-awake` 精确路由——旧写法在新版 DSH 上启动即报
`cannot get property "webServer" without inject`（整棵树加载失败），详见「数据面」
一节；同时插件不再声明任何必需服务（headless / tui 档位也能加载）。

**v0.2.2 适配 DSH 0.1.7**：DSH 0.1.7 移除了 `settings.register` / `settings.get`
（旧设置 API），设置改为「插件 Config schema + `configEditor`」。本版把配置声明迁到
插件自己的 `Config` schema（live 字段 `.volatile()`，`config.<field>.get()` 读实时值），
写入走 `configEditor.edit(entry, …)` 落盘当前 profile 的插件配置；页面策略用
`settings.configure({ auto: false })`（awake 自带设置页）。同时移除 `dsh.client.inject`
里 0.1.7 已删除的 `@deepseek-ai/dsh-client-runtime`（换成 `@deepseek-ai/dsh-cordis-client-runner`）。

**v0.2.3 适配 DSH 0.2.1**：新增 `engines.dsh: ">=0.1.7-rc.2"`（0.2.1 起兼容门禁
优先读取该字段）与 `0.2.1-rc.1` / `0.2.1-rc.2` 兼容矩阵。0.2.1 未移除本插件使用的
`Config` schema、`configEditor`、`connection.fetch.register`、`settings.section` 或
`ctx.sessions`；`dsh.client.inject` 中的 `@deepseek-ai/dsh-client-ui-slots` /
`@deepseek-ai/dsh-cordis-client-runner` 也仍可用。无需改动运行时代码。

**v0.2.6 适配 DSH 0.2.3-alpha.3**：React 19 运行时与 `@types/react` ~19.3 下
类型检查、组件测试与构建通过；真实 systemd 抑制测试在缺少 polkit 授权的环境会
先探测 `sleep:idle` 抑制能力，不可用时整组跳过，不把环境限制误报为插件失败。

**v0.2.7 适配 DSH 0.4.0-alpha.1**：在隔离的真实 npm 宿主 `@deepseek-ai/dsh@0.4.0-alpha.1`
（对应上游 tag `dsh-v0.4.0-alpha.1` `e018ed8b99ec`；`0.4.0` 正式版尚未发布）与回归
宿主 `0.3.0-rc.4` 上完成安装、加载、设置页数据面与卸载验证；`engines.dsh` 仍为
`>=0.1.7-rc.2`，保留既有 DSH 支持与配置格式。`settings.configure`、`configEditor.edit`、
`connection.fetch.register` 与 `session/event` 均按 0.4 实现核对可用；浏览器 Wake Lock
补齐申请在途时的并发去重、迟到锁释放与卸载清理。测试默认使用替代电源控制。

**v0.2.8-beta.0 适配 DSH 0.4.0-rc.2**：目标宿主为 npm 已发布的 `@deepseek-ai/dsh@0.4.0-rc.2`（上游 tag `dsh-v0.4.0-rc.2` `29eacede`）。本版为预发布 beta，通过 tag `v0.2.8-beta.0` 发布至 npm `beta` 通道并创建 GitHub prerelease；发布后可用 `dsh plugin --profile web add @seve2us/dsh-awake@beta` 或 `@seve2us/dsh-awake@0.2.8-beta.0` 安装。`release.yml` 在 `v*` tag 去掉前缀 `v` 后与 `package.json` 版本做原始字符串全等比较，并严格拒绝前导零、rc 等其他版本格式；正式版才进 npm `latest` 与非 prerelease Release。`engines.dsh` 仍为 `>=0.1.7-rc.2`，兼容矩阵新增 `0.4.0-rc.2`，保留原有基线。运行时代码未改动，0.4.0-rc.2 与 0.3.0-rc.4 均完成真实隔离宿主验证。

**v0.2.4 改用新包名**：上游 `dsh-awake`（npm maintainer `htfc786`）无法由本仓库
发布，因此 fork 从 **0.2.4** 起改用 **`@seve2us/dsh-awake`**。Cordis 条目 id、
配置条目 id、设置页 slot id、RPC 路径与 localStorage 键仍保持 `dsh-awake`，
已有 profile 配置可以继续复用；只有 npm 包名和客户端 bundle id 改为新包名。

**v0.2.5 设置页视觉重做**：按 DSH 官方设计语言重做「防休眠」设置页的状态行、通知条、更新卡、方式选择与动态表单、浏览器 / 常开开关。颜色、字体、圆角、阴影全部改用官方 `--dsw-*` 主题令牌，亮色 / 暗色主题一致；开关轨道 36×20 与官方一致，按钮与输入框补齐焦点环和克制的交互态。功能、配置格式、RPC 与兼容矩阵不变。

---

## 兼容性

- **支持 DSH `0.1.7-rc.2` / `0.2.1-rc.1` / `0.2.1-rc.2` / `0.2.3-alpha.3` /
  `0.3.0-rc.4` / `0.4.0-alpha.1` / `0.4.0-rc.2`**。0.2.1-rc.1 上通过 typecheck、构建与 120/123 项
  测试；其余 3 项是 `systemd-inhibit` 真实集成用例，在当前 WSL 环境因
  systemd-inhibit 未登记 inhibitor 而失败，与 0.2.1 无关。0.2.1-rc.2 上通过兼容门禁。
  `0.4.0-rc.2` 适配的精确目标是 npm 已发布的 **`@deepseek-ai/dsh@0.4.0-rc.2`**（对应上游
  tag `dsh-v0.4.0-rc.2` `29eacede`）；此前 `0.4.0-alpha.1` 与 `0.3.0-rc.4` 保留为基线与回归。
  `0.4.0` 正式版尚未发布，本版不宣称兼容正式版。
- **宿主 Node 要求**：DSH 0.4.0-rc.2 / 0.4.0-alpha.1 与 0.3.0-rc.4 的宿主要求
  `^24.22.3 || >=26.13.1`，验证使用 Node `26.13.1`；本插件自身 `engines.node` 与
  `dsh.compatibility.node` 仍保留 `>=20`，不抬高旧宿主用户的最低 Node 要求。
- **client inject 与 DI 的区别**：`dsh.client.inject` 只是包级加载顺序信息，
  Cordis 服务注入仍由客户端导出的 `inject = ['slots', 'sessions', 'locale']` 完成；
  DSH 0.4 的关联服务键使用 `:`（如 `remote:settings`），本插件未使用带点的关联键。
- **不兼容 DSH 0.1.5-rc 及更早**：那些版本用的是旧的 `settings.register` / `settings.get`
  API，设置子系统已被 0.1.7 整体替换。旧宿主请继续用上游 **`dsh-awake` `0.2.1`**；
  本 fork 的 **`@seve2us/dsh-awake`** 从 0.2.4 起只支持 0.1.7+。
- 从 0.2.x 升级到 0.2.2：DSH 首次启动会把旧的 `settings.yaml` 里的 `dsh-awake`
  段一次性导入为插件配置（`SettingsForms.importLegacyDocument`），设置基本无感
  迁移；更早的 0.1.x 旧形状（`enabled` / `shellWakeLock` / …）仍由宿主侧自动识别
  并转换。

---

## 从上游 `dsh-awake` 迁移

本仓库的 npm 包名是 **`@seve2us/dsh-awake`**（上游包 `dsh-awake` 仍由 `htfc786`
维护，本仓库无法向该包名发布新版本）。

```sh
# 卸载上游包，安装 fork
dsh plugin --profile web remove dsh-awake
dsh plugin --profile web add @seve2us/dsh-awake
```

Cordis 条目 id 仍为 `dsh-awake`，所以 profile 的 `cordis.patch.yml` 里已有条目
可以保留，只需把 `name:` 从 `dsh-awake` 改成 `@seve2us/dsh-awake`；条目
`config:` 不需要改。若 `remove` 同时删除了条目配置，请先备份
`$DSH_HOME/profiles/<name>/cordis.patch.yml`，重新添加后把原 `config:` 合并回去。

---

## 安装

```sh
# 1. 安装到目标 profile（例如 web）
dsh plugin --profile web add @seve2us/dsh-awake

# 安装预发布 beta（0.2.8-beta.0 通过 v0.2.8-beta.0 tag 发布后可用）
dsh plugin --profile web add @seve2us/dsh-awake@beta
# 或指定精确预发布版本
dsh plugin --profile web add @seve2us/dsh-awake@0.2.8-beta.0

# 2. 把仓库根目录的 cordis.patch.yml 里的 `- insert:` 段追加到
#    $DSH_HOME/profiles/web/cordis.patch.yml
```

> 运行中的 DSH 会**热监视** profile 的 `cordis.patch.yml`：追加配置后立即生效，
> 无需重启。本地开发可用 `pnpm add @seve2us/dsh-awake@link:...` 直接链接源码目录。

---

## 配置格式

配置在设置页「防休眠」里热改。**DSH 0.1.7 起，配置持久化在当前 profile 的插件条目
config**（即 profile 配置层里 `dsh-awake` 条目的 `config:`，由 `configEditor` 写入；
写入是 live 的 `.volatile()` 更新，不重启插件）。形状：

```yaml
# profile 配置层（cordis.patch.yml 里的 dsh-awake 条目 config）
version: 2          # 配置文件版本：2；有老配置（0.1.x）自动转换
platform: linux     # 锚点：上次写入配置的平台（复制 .dsh 到其他系统时识别）
mode: systemd       # 当前平台选中的方式（= 实现文件名）；'off' = 关闭服务端
config:             # 该方式的配置；字段由方式自己声明（动态表单），多为空 {}
  why: 'dsh 任务执行中'
```

> 0.2.1 及更早把配置放在 `$DSH_HOME/settings.yaml`；0.1.7 首次启动会把它一次性
> 导入为 profile 插件配置。

- **宽松 schema**：`config` 是任意对象，键由方式声明、校验在 host 侧——加实现不动 schema。
- **常开防休眠（页面底部开关）**：一键开启后服务端**无论是否有任务运行都持续
  值守**（不等 turn/start）。它是**纯内存状态——不写配置文件，宿主重启即失效**，
  每次需要时再开。模式为 `off`（服务端不值守）时无法开启，开关禁用并提示先选择方式。
- **跨平台复制**：配置的 `platform` 与当前系统不一致时，运行时自动用当前平台默认
  方式，设置页黄色提示「配置来自 Windows，当前为 Linux…」，**不覆盖文件**；
  下次保存时 `platform` 更新为当前平台。
- **`mode: 'off'`**：服务端不值守，状态行显示「未启用」，无红色提示（用户主动选择）。
- 插件升级后配置的方式被删除 → 同样兜底到默认方式并提示。

### 方式清单

| 平台 | 方式（实现文件） | 默认 | 原理 |
|---|---|---|---|
| Linux | `systemd`（systemd-inhibit）、`gnome-gsettings` | `systemd` | 看门狗进程持锁 / 临时改 GNOME 电源设置 |
| macOS | `caffeinate`、`pmset` | `caffeinate` | 看门狗进程持锁 / 临时改电源设置 |
| Windows | `powershell`（SetThreadExecutionState）、`powercfg` | `powershell` | 看门狗进程持锁 / 临时改电源方案 |

拿锁回退链：首选 = 配置的方式；失败则按平台 order 依次尝试；全部失败 →
服务端未值守，设置页红色列出每个原因。

### 浏览器 Wake Lock

「为当前浏览器开启页面防休眠」是**每浏览器**状态，走
`localStorage['dsh-awake.webWakeLock']`（默认开），**不进配置文件**；与服务端
方式完全独立。有任务在运行且页面可见时持有 `navigator.wakeLock`，页面切后台
自动重取。

---

## 设置页

打开 dsh web → 设置 → **防休眠**：

```
[● 后端已连接] [● 值守中 · systemd]                 [🔄 刷新]
⚠ 配置来自 Windows，当前为 Linux，已使用默认方式 systemd   ← stale（黄）
❌ 防休眠未能生效：systemd-inhibit 未找到；…                ← 全失败（红）
📦 新版本 v0.2.6（当前 v0.2.5）                  [一键更新]   ← 仅新版时渲染
为当前浏览器开启页面防休眠                        [开/关]      ← localStorage
插件运行模式
[systemd-inhibit ▾]（不可用项 disabled + 原因）
说明：通过 systemd-inhibit 阻止系统休眠，需要 systemd 环境…
阻止原因 [dsh 任务执行中                ]                     ← 动态表单
🛡 常开防休眠（无论是否有任务都持续值守）        [开/关]      ← 页面底部一键开关
```

- 状态行每 5s 轮询；刷新按钮 = 重新探测方式可用性。
- **常开防休眠**：页面底部开关，开启后服务端立即值守（无需任务）；**仅本次运行
  生效，不写配置文件，宿主重启后恢复关闭**；模式为「关闭（off）」时开关禁用并
  提示先选择方式。
- 更新卡片：npm registry 比对版本，一键更新（`dsh plugin update`）+ 自动重启生效；
  DSH Desktop 环境不渲染（更新由桌面版管理）。
- 视觉：状态行、通知条、更新卡、方式选择、动态表单与开关共用一套官方设计令牌样式，
  亮色 / 暗色主题一致，键盘焦点可见。

---

## 界面预览

以下截图来自本地一次性预览实例，示例数据仅用于演示；更新卡片中的版本号为演示用假数据：

![设置页](docs/assets/screenshots/settings-page.png)

## 开发

```sh
pnpm install
pnpm typecheck   # tsc 双半
pnpm test        # vitest（单测 + 看门狗进程测试 + 替代电源控制测试）
pnpm build       # host → lib/index.js（ESM）；client → lib/client.js（ModuleLoader 壳）
# 默认只用替代电源控制；CI 显式设 DSH_AWAKE_TEST_REAL_POWER=1 保留原 systemd 覆盖：
DSH_AWAKE_TEST_REAL_POWER=1 pnpm test
node scripts/verify-package.mjs   # 打包并检查内容白名单与产物
node scripts/verify-host.mjs --dsh-version 0.4.0-rc.2  # 隔离真实宿主安装/加载/卸载
```

工程化对齐 dsh-win-mgr：`tsconfig.{base,host,client}.json` + `tsdown.{host,client}.config.ts`
+ vitest；host 打 ESM 单文件，client 打 `window.__ModuleLoader__.load` CJS 工厂壳
（react 系列走页面模块表 external）。

### 加一个实现 / 平台

- **加实现**：`src/modes/<platform>/<name>.ts` 导出 `WakeMode`（fields 声明动态
  配置字段），在 `<platform>/index.ts` 的 `order`/`modes` 注册一行。
- **加平台**：`src/modes/<platform>/` 目录 + `src/modes/index.ts` 静态 import 聚合。

### 数据面

所有设置页数据走 `POST /api/dsh-awake`（单通道，绕开官方 settings wire 白名单），
请求体 `{ method, payload }`、响应体 `RpcResult`；端点：`awake.status` /
`awake.refresh` / `awake.select` / `awake.alwaysOn` / `awake.version` /
`awake.update` / `awake.restart`；错误形状对齐 `rpcErrorSchema`
（`{ ok: false, error: { code, message, details } }`）。

host 半用 `connection.fetch.register` 注册这条 /api 共享通道的**精确路由**
（官方 file-upload / deliverables / session-log-export 同款扩展点），因此自动
沿用 Connection 的 Host/Origin + 浏览器登录栅栏（未登录 = 401）。

> **为什么不用 `connection.rpc.handle`（0.2.1 起改）**
> DSH 0.1.5-rc 的 `dsh-client-connection` 在注册专用通道时会执行
> `owner.effect(() => owner.webServer.register(route))`，而 `owner` 是「提供方
> fiber 的影子上下文」——`webServer` 于是沿 **webserver 条目的 fiber 祖先链**解析。
> 第三方插件的条目与 webserver 条目是**兄弟**（profile 补丁把每个 bundle 的
> insert 行平铺在同一层），祖先链上没有 webServer，于是启动即抛
> `cannot get property "webServer" without inject` 并整棵树加载失败
> （dsh-pocket 1.16.x 同源问题）。`connection.fetch` 只碰消费方自己的 fiber，
> 没有这个限制。

---

## 迁移指南

旧配置 `{ enabled, shellWakeLock, powerCfgWakeLock, webWakeLock, why }` 在 host
首次加载时识别并自动转换（写回一次，不循环）：

- `webWakeLock` → 浏览器 localStorage（默认开），settings 旧字段删除；
- `shellWakeLock / powerCfgWakeLock` → `mode`：只开 powerCfg → 该平台电源类实现
  （gnome-gsettings / pmset / powercfg），否则 → 平台默认实现；
- `why` → `config.why`。

## Compatibility (English)

- Supported DSH releases: `0.1.7-rc.2`, `0.2.1-rc.1`, `0.2.1-rc.2`, `0.2.3-alpha.3`,
  `0.3.0-rc.4`, `0.4.0-alpha.1`, and `0.4.0-rc.2` (upstream tag `dsh-v0.4.0-rc.2`,
  `29eacede`). The unreleased `0.4.0` final is not claimed.
- When released from tag `v0.2.8-beta.0`, this prerelease publishes to the npm `beta`
  dist-tag with a GitHub prerelease; only `X.Y.Z` versions publish to npm `latest`.
  Install the beta with `dsh plugin --profile web add @seve2us/dsh-awake@beta` (or
  `@seve2us/dsh-awake@0.2.8-beta.0`).
- DSH 0.4.0-rc.2, 0.4.0-alpha.1 and 0.3.0-rc.4 hosts require Node `^24.22.3 || >=26.13.1`; this
  release was verified on Node `26.13.1`. The plugin's own `engines.node` remains
  `>=20` and `engines.dsh` remains `>=0.1.7-rc.2` to keep older hosts supported.
- `dsh.client.inject` is package-level load ordering, not Cordis service DI; the client
  face still injects services `['slots', 'sessions', 'locale']`. DSH 0.4 associated
  service keys use `:` (for example `remote:settings`); this plugin uses none of the
  dotted forms.
- Tests default to substitute power control; CI sets `DSH_AWAKE_TEST_REAL_POWER=1`
  to keep the existing real `systemd-inhibit` coverage, and local runs can opt in
  with the same variable. No test touches the real user home,
  credentials, notifications, shared directories, or external services.

## License

MIT
