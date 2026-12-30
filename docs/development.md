> 归属：[文档总索引](README.md)

# 开发、构建与测试

本应用采用 Tauri v2（Rust）+ React/Vite（pnpm）+ Go sidecar 架构。完整脚本清单以 `package.json` 为准，应用声明以 `fw-app.json` 为准，模板底座版本印记以 `eucli-templates.json`（`eucli-repo-base@0.1.0` + `eucli-test-base@0.8.0`）为准。

如需自定义输出目录或多实例并行调试，先看 [dev/README.md](../dev/README.md) 与 [launch/README.md](../launch/README.md)。

## 常用开发与构建入口

```powershell
pnpm run tauri:dev           # 开发启动（前端端口按 launch/launch.local.json 对齐）
pnpm run build:backend       # 编译 Go sidecar
pnpm run build:ui            # backend + vite + resources
pnpm run build:app:dev       # 装配开发态程序目录
pnpm run build:app           # 装配正式态程序目录
pnpm run apps:version:check  # 校验版本号一致性
```

## 自动化验证

本地与云端共享同一套基于仓根 `eucli-run.json` 的动作清单，既可以通过 `eucli-run` 调用，也可以直接通过 `.dev-tools/cmd/run-actions`（纯标准库 Go 跨平台动作执行器）运行：

| 命令 | 用途 |
| --- | --- |
| `go -C .dev-tools run ./cmd/run-actions --root .. --list` | 查看全部可用动作名 |
| `go -C .dev-tools run ./cmd/run-actions --root .. verify-static` | 静态门禁：Go/TS/ESLint/Clippy + 密钥扫描 + 文档一跳门禁 + SSOT/多栈 Lint/超时基线 + 测试体系元自检 + 版本一致性 |
| `go -C .dev-tools run ./cmd/run-actions --root .. verify-unit` | 全量单测与属性测试（`.dev-tools` Go 底座、Go 侧车、Rust、构建脚本、前端单测/属性测试、造数器与原生 CDP 应用插件自测） |
| `go -C .dev-tools run ./cmd/run-actions --root .. verify-fast` | 本地快速闭环：`verify-static` → `verify-unit` |
| `go -C .dev-tools run ./cmd/run-actions --root .. dev-preview` | 一键拉起本地隔离桌面预览实例（详情见 [`.dev-tools/dev-preview/README.md`](../.dev-tools/dev-preview/README.md)） |
| `go -C .dev-tools run ./cmd/run-actions --root .. verify-instances` | 默认路由到云端 CI 执行全量真机实例闭环（未提交/未推送时拦截并提示） |
| `go -C .dev-tools run ./cmd/run-actions --root .. verify-instances-local` | 本机兜底：Go 底座隔离/造数/可复现构建/性能基准 + 保留占位提示 + 真机多实例隔离/造数 RPC/界面快检与属性探索/静默桌面实机 |
| `go -C .dev-tools run ./cmd/run-actions --root .. package` | 正式编译并装配 Windows 商店基础成品包（zip） |
| `go -C .dev-tools run ./cmd/run-actions --root .. ci-status` | 查看最近 5 次云端 CI 运行状态（`gh run list --limit 5`） |
| `go -C .dev-tools run ./cmd/run-actions --root .. ci-watch` | 按 30 秒间隔跟踪云端 CI 运行直至结束（`gh run watch --interval 30 --exit-status`） |
| `eucli-run run ai-once verify-fast` | 通过 `eucli-run` 执行本地快速闭环 |
| `eucli-run run ai-once verify-all` | 默认路由到云端 CI 执行整仓全量验收（复用已有结果或按 30 秒间隔接管） |
| `eucli-run run ai-once verify-all-local` | 本机兜底：整仓全量验收（`verify-static` → `verify-unit` → `verify-instances-local`） |
| `eucli-run run ai-once testdata-list` | 查看应用测试数据生成器预设与主题清单 |

底层 `atom-*` 原子与上层 `verify-*` 自由叠层封装的真实契约以 `eucli-run.json` 为准；各原子职责与用法见：

- [开发工具总索引](../.dev-tools/README.md)：纯 Go 治理底座与应用工具总览
- [跨平台动作执行器](../.dev-tools/cmd/run-actions/README.md)：`eucli-run.json` 串行/有界并行编排与防环守卫
- [默认云端 CI 路由器](../.dev-tools/cmd/ci-route/README.md)：`verify-all`/`verify-instances` 默认路由与防递归守卫
- [共享支撑底座](../.dev-tools/common/README.md)：Go 公共底座与 `node-cdp` 共享模块
- [本地隔离预览启动器](../.dev-tools/dev-preview/README.md)：一键拉起隔离桌面预览实例
- [应用验证插件](../.dev-tools/general-verification-tools/README.md)：前端/Rust 静态检查插槽与原生 CDP 实机验收插件
- [应用测试数据生成器](../.dev-tools/eucli-testdata/README.md)：客户端预设、主题与生成器 CLI

## Windows 云端 CI 与分支协作流

仓库通过 [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) 在 GitHub Actions `windows-latest` 上运行全量云端验证（直接调用 `go -C .dev-tools run ./cmd/run-actions --root ..`）：

- **云端自动执行**：`verify-static`（Go/TS/Rust 静态门禁、密钥扫描、文档一跳门禁、SSOT/Lint/超时基线、元自检与版本校验）→ `verify-unit`（全量单测与属性测试）→ `package`（Windows 正式编译、元数据核验与成品 zip 打包）→ `verify-instances-local`（Go 底座验收 + 真实侧车/桌面隔离、造数真机 RPC、界面快检/属性探索及静默桌面实机验收）→ 上传 14 天构建产物。同时由独立轻量工作流 [`.github/workflows/doc-check.yml`](../.github/workflows/doc-check.yml) 调用 `eucli-doc-manager` 共享可复用工作流在十余秒内完成严格文档体检（纯 `**/*.md` 文档变更自动跳过重型 `ci.yml`）。

推荐日常协作流程：

```powershell
# 1. 从最新 main 开独立开发分支（main 保持干净，不直接提交）
git switch main
git pull --ff-only
git switch -c feat/your-feature

# 2. 本地改完后推分支并提 PR，由 pull_request 事件自动触发云端 Windows CI 全检与打包
git push -u origin feat/your-feature
gh pr create --base main --head feat/your-feature
go -C .dev-tools run ./cmd/run-actions --root .. ci-watch
```

<!-- edm-dep: package.json @ 0beebcd10bfc -->
<!-- edm-dep: fw-app.json @ 7433f2dcdca7 -->
<!-- edm-dep: eucli-run.json @ a169647c484a -->
