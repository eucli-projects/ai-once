> 归属：[仓库总入口](../README.md)

# launch：启动配置

让同一个 App 在一台机器上同时跑多份、互不干扰。

## 文件

- `launch.example.json`：示例，进 git。花括号里的是占位，开分支时由 eucli-cf 替换成这个分支的值。
- `launch.local.json`：真正生效的那份，不进 git。开分支时自动生成；手工使用时把示例复制过来，把占位换成实际的值。

## 优先级与参数化覆盖

桌面壳与开发服务器均严格遵循 **`CLI > Env > launch.local.json > 默认值`**，所有显式传入的非法值都会立即报错拒绝启动，不静默回落默认值：

| 项 | CLI 参数 | 环境变量 | `launch.local.json` 字段 | 作用与默认值 |
| --- | --- | --- | --- | --- |
| 实例名 | `--instance <name>` | `AI_ONCE_INSTANCE` | `instance` | 追加到程序标识后，单实例锁按它区分；缺省用默认标识 |
| 实例数据目录 | `--data-dir <absPath>` | `AI_ONCE_DATA_DIR` | `dataDir` | 实例根目录（绝对路径），其下收口 `data/`、`webview2/` 与 `single-instance.json`；缺省位于程序本体旁边 |
| 侧车端口 | `--backend-port <0\|1024-65535>` | `AI_ONCE_BACKEND_PORT` | `backendPort` | 固定 Go 侧车本地监听端口，`0` 为动态分配；缺省 `0` |
| WebView2 CDP 端口 | `--cdp-port <1024-65535>` | `AI_ONCE_CDP_PORT` | `cdpPort` | 通过 WebView2 Host API 直接注入 `--remote-debugging-port`，兼容 Windows 提权环境；缺省关闭 |
| 前端开发服务器端口 | — | `AI_ONCE_DEV_SERVER_PORT` | `devServerPort` | 开发期 Vite 服务端口；缺省 `1436` |

Go 侧车（`ai-once-backend`）也独立支持 `-data-dir` / `-token` / `-port`（优先级 `CLI > Env > 默认值`，对应 `FW_APP_DATA_DIR` / `FW_APP_SESSION_TOKEN` / `FW_APP_PORT`），并在 `<dataDir>/.ai-once.lock` 施加进程级独占锁，冲突时以 `AI_ONCE_DATA_DIR_IN_USE` 立即退出。

所有隔离验证均直接基于仓内零依赖底座 `.dev-tools/common/node-cdp/` 执行，见
[verify-app-isolation](../.dev-tools/general-verification-tools/verify-app-isolation/README.md)、
[verify-ui-light](../.dev-tools/general-verification-tools/verify-ui-light/README.md) 与
[verify-desktop-silent](../.dev-tools/general-verification-tools/verify-desktop-silent/README.md)。

## 生效路径

- `pnpm run build:resources`（开发启动与开发构建都会执行）把 `launch.local.json` 复制到开发程序本体旁边；本地没有这份文件时，同时清掉本体旁边残留的旧副本。
- App 启动时只读本体旁边的这一份，与从哪里启动无关。
- `pnpm run dev`（vite 配置）与 `pnpm run tauri:dev` 都按 `AI_ONCE_DEV_SERVER_PORT > devServerPort > 1436` 对齐前端开发服务器端口。
- 正式发版包从不包含这份文件。

<!-- edm-dep: launch/launch.example.json @ f28d0763198c -->
