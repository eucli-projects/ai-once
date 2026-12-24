> 归属：[开发工具](../README.md)

# general-verification-tools：长期验证原子

本目录存放 `ai-once` 的长期验证工具，一个工具一个子目录。全部工具可独立直调，并由仓根 `eucli-run.json` 的薄封装按动作名自由叠层：底层原子只做一件事，上层封装只做串行编排。真机实例验收统一建立在仓内零依赖底座 [`.dev-tools/common/localinst/`](../common/README.md) 与原生 CDP 之上。

## 原子清单

| 原子 | 入口 | 职责 |
| --- | --- | --- |
| [`verify-static-lint`](verify-static-lint/README.md) | `node .dev-tools/general-verification-tools/verify-static-lint/run.mjs` | 统一静态检查：`tsc --noEmit`、`eslint .`、Go `golangci-lint`、Rust `cargo clippy -- -D warnings`；`--rust-test` 复用同一零污染保护执行 Rust 单测 |
| [`verify-secret-scan`](verify-secret-scan/README.md) | `node .dev-tools/general-verification-tools/verify-secret-scan/run.mjs` | 静态密钥扫描：以仓根 `.gitleaks.toml`（继承上游默认规则集）扫描工作树、暂存区与全量历史，命中内容强制脱敏 |
| [`verify-doc-check`](verify-doc-check/README.md) | `node .dev-tools/general-verification-tools/verify-doc-check/run.mjs` | 静态文档体检：基于 `edm` 校验死链、野文档、根 `README.md` 一跳直达硬门禁（`depth-exceeded`）与全部 Git 依赖锚点 |
| [`verify-isolation`](verify-isolation/README.md) | `node .dev-tools/general-verification-tools/verify-isolation/run.mjs` | 完整自隔离自检：同机并发双侧车/双桌面实例、数据目录锁冲突、端口冲突、参数优先级（`CLI > Env > launch.local.json`）与零越界/清零核验 |
| [`verify-ui-light`](verify-ui-light/README.md) | `node .dev-tools/general-verification-tools/verify-ui-light/run.mjs` | 轻量快检档界面自动化：在 `localinst` 自隔离会话内拉起 Go 侧车与 Vite，用无头 Chromium/Edge 原生 CDP 完成新建空间交互与刷新持久化回环 |
| [`verify-ui-property`](verify-ui-property/README.md) | `node .dev-tools/general-verification-tools/verify-ui-property/run.mjs` | 界面级随机属性探索：确定性 Mulberry32 序列经原生 CDP 驱动多步加权交互，逐步校验异常、挂载与溢出等硬不变量，失败保留种子、轨迹与故障截图 |
| `atom-test-property`（仓根动作） | `pnpm run test:property` | 代码级属性测试：`fast-check` 以固定种子与固定运行次数验证域纯函数不变量，`PROPERTY_SEED` 可覆盖种子复现 |
| [`verify-desktop-silent`](verify-desktop-silent/README.md) | `node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs` | 完整静默实机档：在 `localinst` 自隔离会话内拉起隔离桌面副本与 WebView2 原生 CDP，验收 Win32 隐藏窗口、真机运行时、隔离目录与进程树清零 |
| [`verify-testdata`](verify-testdata/README.md) | `node .dev-tools/general-verification-tools/verify-testdata/run.mjs` | 测试数据生成器端到端验收：在 `localinst` 自隔离会话内灌入演示数据并经真实侧车 RPC 回读，再反证冻结异常、旧版迁移与 clean 安全回收 |

## `eucli-run` 封装入口

下列封装均通过 `node scripts/run-eucli-actions.mjs <动作名>` 直接驱动（与 GitHub Actions 云端 CI 共享同一入口），也可通过 `eucli-run` 调用：

| 封装 | 串行动作 | 用途 |
| --- | --- | --- |
| `verify-static` | `atom-static-lint` → `atom-secret-scan` → `atom-doc-check` → `atom-version-check` | 静态检查、密钥扫描、文档一跳门禁与版本一致性 |
| `verify-unit` | `atom-test-build` → `atom-test-unit` → `atom-test-go` → `atom-test-rust` → `atom-test-property` → `atom-test-secret-scan` → `atom-test-doc-check` → `atom-test-testdata` → `atom-test-localinst` → `atom-test-ci-route` → `atom-test-dev-preview` | 全部单测、属性测试、密钥扫描单测、文档体检单测、测试数据单测、隔离底座、`ci-route` 与 `dev-preview` 离线自测 |
| `verify-ui-fast` | `atom-ui-light` → `atom-ui-property` | 轻量界面验收后接随机属性探索 |
| `verify-instances` | `ci-route`（默认路由至云端 CI） | 默认接管/触发云端 CI 真机实例闭环 |
| `verify-instances-local` | `atom-verify-isolation` → `atom-inst-testdata` → `verify-ui-fast` → `atom-desktop-silent` | 本机兜底与 Windows 云端 CI 实际执行的真机实例闭环 |
| `verify-fast` | `verify-static` → `atom-test-property` → `atom-ui-light` | 静态检查、属性测试与轻量界面快检的快速闭环 |
| `verify-all` | `ci-route`（默认路由至云端 CI） | 默认接管/触发云端 CI 整仓全量闭环 |
| `verify-all-local` | `verify-static` → `verify-unit` → `verify-instances-local` | 本机兜底的整仓全量闭环：静态、单测与真机实例验证 |

配套底座与预览动作：

- `atom-test-localinst`：仓内自隔离底座（[`.dev-tools/common/localinst/`](../common/README.md)）与 `verify-isolation` 单测；
- `atom-test-dev-preview`：本地隔离预览启动器（[`.dev-tools/dev-preview/`](../dev-preview/README.md)）离线单测；
- `dev-preview`：一键拉起本地隔离桌面预览实例（详见 [`dev-preview/README.md`](../dev-preview/README.md)）。

<!-- edm-dep: eucli-run.json @ dd43b63f5dd5 -->
