> 归属：[长期验证原子](../README.md)

# verify-ui-light：轻量快检档界面自动化验收

在仓内自隔离会话（`.dev-tools/common/localinst/`）内拉起最新 Go 侧车与 Vite 开发服务器，用无头 Chromium/Edge 经原生 CDP 驱动真实页面完成核心交互与持久化回环。纯 Node ESM、零第三方依赖。

## 调用方式

```powershell
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs
node .dev-tools/general-verification-tools/verify-ui-light/run.mjs --backend-exe <path>
```

- 未传 `--backend-exe` 时，在隔离会话临时目录现场执行 `go -C backend-go build` 编译最新 `ai-once-backend` 并在结束时回收；
- 浏览器可执行文件自动探测本机 Edge/Chrome，也可用环境变量 `FAST_WINDOW_CDP_BROWSER` 显式指定。

## 验收项

1. `GET /__ai_once_dev_endpoint` 返回 200、`Cache-Control: no-store`，`url` 为本机 `ws://127.0.0.1:`，`token` 非空，`dataDir` 与隔离会话 `session.dataDir` 同址；
2. 无头浏览器以视口 `1280×800` 打开真实页面，主界面就绪（`新建空间` 可用，未停留在启动失败报错态）；
3. 点击 `新建空间`、填写 `烟测空间-01` 并提交，断言空间名称渲染在空间列表；
4. 刷新页面后空间仍存在，证明 `ai-once-backend` 已把数据持久化到隔离数据目录；
5. 控制台错误与页面未捕获异常均为 0，截图 `ui-light-verified.png` 大于 1KB，并写出 `verify-ui-light.report.json`。

所有等待都基于带上限的条件轮询，不使用盲目等待；失败时保留会话目录与留证报告便于排查。

## 隔离与回收

- 结束时校验追踪端口全部关闭、哨兵用户主目录全空与源码工作区零污染；
- `finally` 必回收无头浏览器、Vite 与 Go 侧车进程树；
- 侧车编译产物与 Vite 缓存均落在隔离会话临时目录，源码仓零构建残留。
