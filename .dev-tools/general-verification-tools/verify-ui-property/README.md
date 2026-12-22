> 归属：[长期验证原子](../README.md)

# verify-ui-property：界面级随机属性探索原子

在仓内自隔离会话（`.dev-tools/common/localinst/`）内拉起最新 Go 侧车与 Vite 开发服务器，用确定性 Mulberry32 伪随机序列经原生 CDP 驱动无头 Chromium/Edge 对真实页面连续执行多步加权交互，每一步都校验硬不变量。同一 `seed` 与 `steps` 必然得到完全相同的动作序列。纯 Node ESM、零第三方依赖。

## 调用方式

```powershell
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --seed 20261211 --steps 40
node .dev-tools/general-verification-tools/verify-ui-property/run.mjs --backend-exe <path>
```

| 参数 | 说明 |
| --- | --- |
| `--seed <safeInt>` | 非负安全整数伪随机种子，默认 `20261210`；内部以低 32 位驱动 Mulberry32 |
| `--steps <1..500>` | 随机交互步数，默认 `24` |
| `--backend-exe <path>` | 复用指定 `ai-once-backend`；缺省在隔离会话临时目录现场编译并在结束后清理 |
| `-h` / `--help` | 显示帮助 |

## 动作空间

每步先按权重抽取动作，再执行交互并校验不变量：

| 动作 | 权重 | 行为 |
| --- | --- | --- |
| `open_create_space_and_cancel` | 3 | 打开新建空间对话框后取消，断言空间数量不变 |
| `create_space_or_fill_name` | 3 | 打开对话框并填写确定性名称，未达上限时创建，达到上限时取消 |
| `toggle_settings_dialog` | 2 | 打开「供应商设置」或「应用设置」后关闭 |
| `reload_page` | 1 | 刷新页面，等待主界面恢复就绪并断言空间数量不变 |
| `resize_viewport` | 2 | 在多种视口尺寸间切换并等待尺寸生效 |
| `press_navigation_key` | 2 | 发送 `Tab` / `Shift+Tab` / `Escape` / 方向键等导航按键 |

权重与随机抽取全部由 `mulberry32(seed)` 驱动，不使用时钟或 `Math.random()`。

## 逐步不变量

每一步交互结束后立即校验，任一失败即中止：

1. 页面未捕获 `error` / `unhandledrejection` 数量为 0，`console error` 数量为 0；
2. 顶栏与主内容容器仍完整挂载（高度大于 0），页面文本非空，存在可交互按钮；
3. 水平溢出不超过视口宽度的 2%（最少 24px 容差）；
4. 未陷入「后台启动失败」错误横幅态；
5. `reload_page` 后主界面恢复就绪、空间数量保持不变，异常采集器重新生效且无未处理异常。

所有等待均为带上限的条件轮询，不使用盲目 `sleep`。

## 故障复现

任一步失败时，校验器会：

1. 立即截取故障截图 `ui-property-failure.png`；
2. 写出 `verify-ui-property.report.json`，包含 `seed`、`failedStep`、完整 `trace` 与 `reproduceCommand`；
3. 保留故障会话目录并向 stderr 打印复现命令，以非 0 退出。

直接执行报告中的 `reproduceCommand`（同一 `--seed` 与 `--steps`）即可重放同一动作序列。全部通过时留存终态截图 `ui-property-final.png`（大于 1KB）并自动回收会话目录。

## 隔离与回收

- 结束时校验追踪端口全部关闭、哨兵用户主目录全空与源码工作区零污染；
- `finally` 必回收无头浏览器、Vite 与 Go 侧车进程树；
- 侧车编译产物与 Vite 缓存均落在隔离会话临时目录，源码仓零构建残留。
