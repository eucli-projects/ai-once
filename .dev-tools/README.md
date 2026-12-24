> 归属：[仓库总入口](../README.md)

# .dev-tools：开发工具与分支适配器

本目录存放仓库级长期开发工具与分支适配器配置，与产品源码分离。

## 现有内容

- `adapter.toml`（契约 4）：供 `eucli-cf` 在开分支时读取，按模板 `launch/launch.example.json` 渲染生成当前分支专用的 `launch/launch.local.json`（不进 Git）。配置项语义见 [launch/README.md](../launch/README.md)。
- [ci-route/](ci-route/README.md)：重型验证默认云端 CI 路由器，将 `verify-all`、`verify-instances` 默认路由至 GitHub Actions 云端 CI 并保留 `*-local` 纯本机兜底。
- [common/localinst/](common/README.md)：仓内零第三方依赖的自隔离会话与原生 CDP 驱动底座，负责动态端口、隔离目录、哨兵主目录、进程树回收、源码树零污染守卫及无头 Chromium/Edge 与 WebView2 CDP 接入。
- [dev-preview/](dev-preview/README.md)：本地隔离预览启动器（按预设灌入测试数据、自动分配 WebView2 CDP 端口、支持静默模式，退出自动回收进程树与临时目录）。
- [eucli-testdata/](eucli-testdata/README.md)：纯 Node ESM 零第三方依赖的测试数据生成器，产出全新空数据、多空间演示、历史压力、定向注入与旧版迁移样本。
- [general-verification-tools/](general-verification-tools/README.md)：长期验证原子（统一静态检查、静态密钥扫描、自隔离自检、界面验收、静默实机与测试数据端到端验收），并由仓根 `eucli-run.json` 自由叠层封装。

<!-- edm-dep: .dev-tools/adapter.toml @ f28d0763198c -->
