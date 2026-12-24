# AI Once

一次性 AI 提问与 Prompt 工作流的 Fast Window v5 桌面应用（Tauri v2 壳 + Go sidecar 架构）。

**职责边界**
- 负责：一次性 AI 问答、多供应商与多空间模板管理；对外分别暴露宿主快捷命令（打开应用界面）与 `text-selection.actions@1.0.0` 划词动作业务服务（供任意遵循该协议的消费方直连调用）。桌面壳仅保存数据目录指针，业务数据由本地后台管理。
- 不负责：长会话工作台功能及人工维护远程发布凭据（商店化封装、校验、GitHub Release 发布与商店目录更新由本仓 GitHub Actions 云端发布流程 `.github/workflows/release.yml` 依托 `eucli-projects/fast-window-release-workflows` 完成，零外部私有 CLI 依赖）。

## 场景速查（先用现成工具，不另起炉灶）

- **本地看桌面效果 / 联调**：用 [dev-preview](.dev-tools/dev-preview/README.md) 一键拉起隔离桌面实例（默认灌入 `showcase` 预设、自动分配 CDP 端口并支持静默模式），不散装起进程。
- **造客户端测试数据**：优先用 [eucli-testdata](.dev-tools/eucli-testdata/README.md)，缺场景往生成器里补，不手拼假配置。
- **对接划词动作服务**：先看 [划词动作服务提供说明](docs/text-selection-service.md) 了解 `text-selection.actions@1.0.0` 直连隔离与 `ask-once` 契约，不猜协议字段。
- **改动验收**：统一走 `eucli-run.json` 动作（轻检跑本机 `verify-static` / `verify-unit` / `verify-fast`，重型真机 `verify-instances` / `verify-all` 默认经 [ci-route](.dev-tools/ci-route/README.md) 走云端 CI）。

## 完整总目录

### 一、开发、配置与对外服务（[文档总索引](docs/README.md)）

| 章节 | 干嘛的 | 什么时候翻阅 |
| --- | --- | --- |
| [开发、构建与测试](docs/development.md) | 本地启动、Go sidecar / Tauri 构建、全量自动化验证清单与云端 CI 协作流 | 初次接手、本地开发、跑验证或提 PR 时 |
| [划词动作服务提供说明](docs/text-selection-service.md) | `text-selection.actions@1.0.0` 静态声明、直连隔离与 `ask-once` 动作契约 | 消费方或平台联调 AI Once 划词动作服务时 |
| [开发配置 (`dev/`)](dev/README.md) | 本机编译产物与发版包输出目录覆盖规则 | 需要把构建/打包输出改到自定义目录时 |
| [启动配置 (`launch/`)](launch/README.md) | 同机多实例隔离标识、数据目录与开发服务器端口配置 | 本机多分支或同时运行多份实例时 |
| [更新日志 (`CHANGELOG.md`)](CHANGELOG.md) | 中文版本变更与未发布调整记录 | 查看近期行为调整或整理发版说明时 |

### 二、本地预览、造数与共享底座（[开发工具区](.dev-tools/README.md)）

| 工具 | 干嘛的 | 什么时候翻阅 |
| --- | --- | --- |
| [dev-preview](.dev-tools/dev-preview/README.md) | 本地隔离桌面预览启动器：自动灌数、分配 WebView2 CDP 端口与静默启动 | 一键拉起本地隔离桌面预览或联调时 |
| [eucli-testdata](.dev-tools/eucli-testdata/README.md) | 客户端测试数据生成器：空态、多空间演示、历史压力、定向注入与旧版迁移样本 | 需要铺设可复现客户端测试数据时 |
| [common (`localinst`)](.dev-tools/common/README.md) | 零依赖仓内自隔离与原生 CDP 共享底座（端口、哨兵主目录、工作区守卫与进程回收） | 维护或新增隔离验证与界面自动化原子时 |
| [ci-route](.dev-tools/ci-route/README.md) | 重型验证默认云端 CI 路由器（自动接管/触发云端，保留 `*-local` 本机兜底） | 理解或排查 `verify-all` / `verify-instances` 路由行为时 |

### 三、自动化验证工具（[长期验证原子](.dev-tools/general-verification-tools/README.md)）

| 验证原子 | 干嘛的 | 覆盖边界 |
| --- | --- | --- |
| [verify-static-lint](.dev-tools/general-verification-tools/verify-static-lint/README.md) | 三语言统一静态检查 | `tsc` / ESLint、Go `golangci-lint`、Rust `clippy` 与 `--rust-test` |
| [verify-secret-scan](.dev-tools/general-verification-tools/verify-secret-scan/README.md) | 静态密钥扫描 | 工作区、暂存区与全量历史 `gitleaks` 扫描 |
| [verify-doc-check](.dev-tools/general-verification-tools/verify-doc-check/README.md) | 静态文档体检 | 死链、野文档、根目录一跳直达硬门禁与锚点 `edm` 体检 |
| [verify-isolation](.dev-tools/general-verification-tools/verify-isolation/README.md) | 完整隔离自检器（真机） | 同机双侧车与双桌面并发隔离、目录锁、端口冲突与参数优先级 |
| [verify-testdata](.dev-tools/general-verification-tools/verify-testdata/README.md) | 造数器真机端到端验收（真机） | 真实 Go 侧车 RPC 回读、异常与旧版迁移反证与安全回收 |
| [verify-ui-light](.dev-tools/general-verification-tools/verify-ui-light/README.md) | 轻量快检档界面验收（真机） | 隔离 Vite + 真实侧车 + 无头浏览器原生 CDP 新建空间与刷新回环 |
| [verify-ui-property](.dev-tools/general-verification-tools/verify-ui-property/README.md) | 界面级随机属性探索（真机） | 固定种子确定性伪随机原生 CDP 多步交互与不变量校验 |
| [verify-desktop-silent](.dev-tools/general-verification-tools/verify-desktop-silent/README.md) | 完整静默实机档桌面验收（真机） | 真实 Tauri 桌面程序 + WebView2 CDP + 静默窗口与进程树清零 |

## 发布（Release）

- **默认方式（云端发布）**：手动触发 `.github/workflows/release.yml`（依托 `eucli-projects/fast-window-release-workflows`，零外部私有 CLI 依赖）。预演执行 `gh workflow run release.yml -f dry_run=true`，正式发布执行 `gh workflow run release.yml`；成品会发布到本仓 GitHub Releases，并自动更新 `eucli-projects/fast-window-plugins-download` 的 `catalog.json`（组织公开仓自动继承 `INDEX_REPO_TOKEN`）。
- **可选方式（本地发布）**：仅在明确要求本地执行时，先运行 `pnpm run build:app:package` 产出原始成品包，再使用同一套零依赖 Layer-2 `eucli-projects/fast-window-release-workflows` 引擎执行 `node <fast-window-release-workflows>/bin/fw-release.mjs app --core <release-workflows> --repo . --app-dir . --raw-zip <zip> --dry-run`（移除 `--dry-run` 为正式执行），不使用已退役的旧版外部发布 CLI。

<!-- edm-dep: eucli-run.json @ dd43b63f5dd5 -->
