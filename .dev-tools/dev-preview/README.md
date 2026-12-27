> 归属：[开发工具](../README.md)

# dev-preview：本地隔离预览启动器

为 `ai-once`（Windows）一键拉起零污染的本地隔离桌面预览实例：按需构建（经 `schema-guard.mjs` 保护受控 `src-tauri/gen/schemas/*.json` 零改动）或复用开发包、复制至临时隔离目录、按预设灌入测试数据、自动分配空闲 WebView2 CDP 端口并探活主界面与后台就绪，stdout 输出一行 JSON 就绪信息，退出时回收进程树、核验 CDP 端口关闭并清理临时目录。

## 运行方式

```powershell
# 一键启动独立预览（默认 showcase 预设）
node .dev-tools/dev-preview/run.mjs

# 复用已有开发包并以历史压力预设启动
node .dev-tools/dev-preview/run.mjs --preset stress-history --no-build

# 或通过仓根动作清单直接触发
go -C .dev-tools run ./cmd/run-actions --root .. dev-preview
```

## 常用参数

| 参数 | 说明 | 默认值 |
| --- | --- | --- |
| `--preset <name>` | 测试数据预设：`showcase`、`fresh-empty`、`stress-history`、`none` | `showcase` |
| `--instance <id>` | 显式实例 ID（须以字母或数字开头，仅含字母/数字/`.`/`_`/`-`） | 自动生成 |
| `--data-dir <absPath>` | 显式隔离实例根目录（传入时退出不会删除） | 自动创建临时目录 |
| `--keep-data` | 退出时保留自动创建的临时实例目录 | `false` |
| `--no-build` | 跳过 `pnpm run build:app:dev`，复用 `dist-app/v5-windows-dev/package` 已有开发包 | `false` |
| `--exe <absPath>` | 显式指定已装配的 `ai-once.exe` 路径（同目录需含 `ai-once-backend.exe`） | 自动探测开发包 |
| `--headless` | 静默隐藏窗口启动（`--fw-launched --fw-action hide`） | `false` |
| `--cdp-port <0\|1024-65535>` | WebView2 CDP 端口（`0` 表示自动分配空闲回环端口） | `0` |
| `--ready-file <absPath>` | 原子写入 JSON 就绪信息到指定路径 | 空 |
| `--stop-on-stdin-eof` | 监听 stdin EOF 或 `stop` 行触发优雅退出 | `false` |
| `-h, --help` | 显示帮助并退出 | — |

退出码：正常退出 `0`，运行失败 `1`，参数错误 `2`。

## 离线自测

```powershell
go -C .dev-tools run ./cmd/run-actions --root .. atom-test-app-plugins
```

<!-- edm-dep: .dev-tools/dev-preview/args.mjs @ 29a8cabaeb1f -->
<!-- edm-dep: .dev-tools/dev-preview/run.mjs @ a169647c484a -->
<!-- edm-dep: .dev-tools/dev-preview/runner.mjs @ a169647c484a -->
