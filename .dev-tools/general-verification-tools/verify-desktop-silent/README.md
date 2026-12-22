> 归属：[长期验证原子](../README.md)

# verify-desktop-silent：完整静默实机档桌面验收

在仓内自隔离会话（`.dev-tools/common/localinst/`）内组装独立桌面副本，以 `--instance <id> --data-dir <dir> --cdp-port <port> --fw-launched --fw-action hide` 静默启动真实 Tauri 客户端与 WebView2 远程调试端口，通过原生 CDP 与 Win32 进程/窗口探针完成真机验收。纯 Node ESM、零第三方依赖。

## 调用方式

```powershell
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --build-if-missing
node .dev-tools/general-verification-tools/verify-desktop-silent/run.mjs --app-dir <dir>
```

- 未传 `--app-dir` 时按顺序探测 `dist-app/v5-windows/package` 与 `dist-app/v5-windows-dev/package`；两者都不存在且传入 `--build-if-missing` 时执行 `pnpm run build:app:dev`；
- 仅支持 Windows 平台，与 GitHub Actions `windows-latest` CI 共用同一入口。

## 前提应用包

应用目录需包含 `ai-once.exe`、`ai-once-backend.exe` 与 `assets/`。启动前会把整个目录复制到隔离会话 `temp/app` 后再拉起，源应用目录不会被改写。

## 验收项

1. `http://127.0.0.1:<cdpPort>/json/version` 与 `/json/list` 出现应用页面目标（`http://tauri.localhost` 或 `http://127.0.0.1`）；
2. Win32 静默隐藏窗口：通过 `user32.dll` 的 `EnumWindows` / `IsWindowVisible` / `GetClassName` 核验可见应用窗口数为 0（排除 `Tao Thread Event Target`、`IME`、`MSCTFIME UI` 基础设施窗口），`Tauri Window` 不可见，`MainWindowHandle` 为 0 或仅指向基础设施窗口；
3. 真机运行时：`__TAURI_INTERNALS__` 为对象，主界面 `新建空间` 可用且无启动失败横幅；
4. 隔离边界：`msedgewebview2.exe` 的 `--user-data-dir` 严格位于 `<dataDir>/webview2`，毒化环境变量 `WEBVIEW2_USER_DATA_FOLDER` 被忽略且目录未被创建，`single-instance.json` 收口于 `<dataDir>/single-instance.json`；
5. 控制台错误与页面未捕获异常均为 0；尝试留存 `desktop-silent.png`，并写出 `verify-desktop-silent.report.json`。

## 停机与零污染硬核验

- 停机后通过 `Win32_Process` 查询确认路径位于隔离 `temp/app` 或命令行包含隔离 `dataDir` 的残留进程数为 0；
- TCP 探针确认 `127.0.0.1:<cdpPort>` 已关闭不可建连；
- 哨兵用户主目录（`HOME` / `XDG_*` / `APPDATA` / `LOCALAPPDATA`）全空，源码工作区 `git status` 零改动。
