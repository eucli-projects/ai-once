> 归属：[应用验证插件](../README.md)

# verify-app-testdata：测试数据生成器端到端验收原子

通过仓内零依赖自隔离底座 `.dev-tools/common/node-cdp/` 闭环验收 `.dev-tools/eucli-testdata/` 的产物。纯 Node ESM、零第三方依赖；侧车现场编译到系统临时目录，所有隔离会话与临时目录在 `finally` 中可靠回收，源码工作区零污染。

## 用法

```powershell
node .dev-tools/general-verification-tools/verify-app-testdata/run.mjs
```

退出码：`0` 全部检查通过；`1` 任一检查失败。执行前需已运行 `pnpm install`（开发桥接需要 Vite）。

## 场景 A：自隔离会话全链路验收

1. 现场编译最新 `backend-go` 侧车到系统临时目录；
2. 通过 `localinst` 创建临时隔离会话并分配空闲本地端口；
3. 向 `session.dataDir` 灌入 `--preset showcase`，再以 `--append --topics custom-inject` 追加定向标记；
4. 通过 `scripts/dev-web-harness.mjs` 拉起真实 `ai-once-backend` 与隔离 Vite 开发桥接（`AI_ONCE_VITE_CACHE_DIR` 指向临时目录）；
5. 读取 `/__ai_once_dev_endpoint`，经真实 WebSocket RPC 核验：
   - `aiOnce.health`：`ok`、`version` 与 `dataDir`；
   - `aiOnce.data.get`：返回值与生成器落盘的 `data.json` 完全一致；
   - `aiOnce.history.list`：返回值与生成器落盘的 `history.json` 完全一致；
   - `aiOnce.history.entry`：逐条回读全部历史记录，图片 `dataUrl` 解码后与磁盘字节一致且 PNG 文件头合法；
6. 校验 `history-images/` 下全部 PNG 附件文件头；
7. 停机后断言追踪端口全部关闭、哨兵主目录全空、源码工作区 `git status` 零改动。

## 场景 B：冻结异常反证、旧版迁移与安全回收

1. 生成 `--topics corrupt-and-legacy` 冻结样本；
2. `corrupt-data` 副本：真实侧车启动期显式失败，`stderr` 指向 JSON 解析失败，且损坏的 `data.json` 字节未被静默覆盖；
3. `corrupt-history` 副本：真实侧车启动期显式失败，截断的 `history.json` 字节未被静默覆盖；
4. `legacy-settings` 副本：真实侧车 `migrateOrDefault()` 迁移成功，产出 `data.json`、`_migrations.json`、`_meta.json` 与 `history.json`，供应商、模型、系统提示词与迁移来源可核验；原冻结目录保持仅含 `settings.json`；
5. `eucli-testdata clean --json` 安全回收生成目录，并反证普通目录被拒绝且文件完好。

## 单元测试

```powershell
node --test ".dev-tools/general-verification-tools/verify-app-testdata/**/*.test.mjs"
```

覆盖 `run.mjs` 导出的输出解析与载荷断言纯函数：健康载荷、数据文档严格回读、历史文档严格回读、历史条目水合图片、PNG 文件头与历史图片目录校验。
