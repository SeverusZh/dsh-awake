# Changelog

本文件自 0.2.5 起记录本仓库的显著变更；更早版本的说明见 README 的版本注记。格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## 0.2.8-beta.0 - 2026-12-30

### 兼容性

- **DSH 0.4.0-rc.2**：目标为 npm 已发布的 `@deepseek-ai/dsh@0.4.0-rc.2`（上游 tag `dsh-v0.4.0-rc.2` `29eacede`）；兼容矩阵新增 `0.4.0-rc.2`，保留 `0.4.0-alpha.1` 与 `0.3.0-rc.4` 基线。
- `engines.dsh` 保持 `>=0.1.7-rc.2`，按宿主 `includePrerelease` 规则判定接受 `0.4.0-rc.2`；`engines.node` 与 `dsh.compatibility.node` 保持 `>=20`。运行时代码未改动。
- 在隔离 `DSH_HOME` 中安装真实 `@deepseek-ai/dsh@0.4.0-rc.2` 与 `0.3.0-rc.4` 宿主，验证 Loader 激活、`configEditor` 配置写入、客户端 `settings.section` 注册、热禁用/恢复与卸载清理。

### 发布与工程化

- **`release.yml` 通道分流**：`v*` tag 去掉前缀 `v` 后与 `package.json` 版本做原始字符串全等比较并严格校验 SemVer 形状，拒绝前导零与 rc 等其他格式；正式版 `X.Y.Z` 发布 npm `latest` 并创建非 prerelease Release，`X.Y.Z-beta.N` 使用 `--tag beta` 与 `--prerelease`。npm/GitHub 查询仅对明确 404 进入写入，其他错误终止；已存在发布仅在非草稿、prerelease 标记与附件匹配时幂等跳过。
- CI 宿主矩阵加入 `0.4.0-rc.2`，保留 `0.4.0-alpha.1` 与 `0.3.0-rc.4`；新增离线测试覆盖 `engines.dsh` 判定、tag 校验、beta/latest 分流与幂等跳过。

## 0.2.7 - 2026-12-24

### 兼容性

- **DSH 0.4.0-alpha.1**：目标为 npm 已发布的 `@deepseek-ai/dsh@0.4.0-alpha.1`（上游 tag `dsh-v0.4.0-alpha.1` `e018ed8b99ec`）；`0.4.0` 正式版尚未发布，本版不宣称兼容正式版。
- **DSH 0.3.0-rc.4**：回归验证安装、加载、设置页数据面与卸载。
- 在真实宿主核对 Cordis 4.2.2-alpha.3（关联服务键 `:`、事件选项对象）、schemastery 3.20.2-alpha.3、React/DOM 19.3.1；`engines.dsh` 保持 `>=0.1.7-rc.2`，`engines.node` 保持 `>=20`，不抬高旧宿主最低限，未改动依赖版本与锁文件策略。
- `dsh.client.inject` 仍为包级加载顺序信息，客户端 DI 依赖 `inject = ['slots', 'sessions', 'locale']`。

### 修复

- **浏览器 Wake Lock 生命周期**：申请在途时去重；任务结束、页面隐藏、配置关闭或插件卸载时取消在途申请并释放迟到的 sentinel；卸载后不再通知或续订。

### 测试与工程化

- 新增替代电源控制的 `AwakeService` 测试与真实 Cordis 挂载测试，默认测试不调用真实电源命令；真实 `systemd-inhibit` 集成测试由 `DSH_AWAKE_TEST_REAL_POWER=1` 显式开启，CI 与发布测试通过该环境变量保留原覆盖。

## 0.2.6 - 2026-11-29

### 兼容性

- **DSH 0.2.3-alpha.3**：React 19 类型与运行时声明通过类型检查与组件测试；
  真实 systemd 抑制测试在缺少 polkit 授权的环境按能力探测跳过。
- 本机 alpha.3 隔离实例：113 项测试通过、构建通过，`awake.status` RPC 实测可用。

## 0.2.5 - 2026-10-19

### 新增

- **设置页视觉重做**：按 DSH 官方设计语言重做「防休眠」设置页——状态行、通知条、版本更新卡、方式选择与动态配置表单、浏览器 / 常开开关。颜色、字体、圆角、阴影全部使用官方 `--dsw-*` 主题令牌，亮色 / 暗色主题一致，层级靠字号、字重、颜色与间距表达。
- **统一控件体系**：开关轨道 36×20、开态使用官方品牌色令牌、滑块使用 switch-thumb 令牌；按钮、输入框、选择器、通知条共用一套样式，补齐 `:focus-visible` 焦点环、hover 与 disabled 过渡，移除全部硬编码颜色。
- **可维护性**：设置页样式收敛到一份随插件卸载清理的样式表，交互态由真实 CSS 规则表达，组件只引用主题令牌与 class。

### 文档

- README 与 DESIGN 同步 0.2.5 的界面说明，全部 Markdown 标题去除括号并精简；新增本 CHANGELOG。

