> 归属：[文档总索引](README.md)

# 开发、构建与测试

本应用采用 Tauri v2（Rust）+ React/Vite（pnpm）+ Go sidecar 架构。完整脚本清单以 `package.json` 为准，应用声明以 `fw-app.json` 为准。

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

自动化验证统一由仓库根 `eucli-run.json` 编排，在仓库根执行：

```powershell
eucli-run run ai-once verify-fast     # 快速闭环：静态检查 + 属性单测 + 轻量界面验收
eucli-run run ai-once verify-all      # 整仓全量验收：静态 + 全部单测 + 界面快检 + 测试数据真机 + 桌面静默实机
eucli-run run ai-once testdata-list   # 查看测试数据生成器的预设与主题清单
```

底层 `atom-*` 原子可单独直调，上层 `verify-*` 薄封装只按动作名引用编排；完整契约以 `eucli-run.json` 为准，本文不重复抄写参数细节：

- [开发工具入口](../.dev-tools/README.md)：开发工具目录总览
- [长期验证原子](../.dev-tools/general-verification-tools/README.md)：原子清单与 `verify-*` 封装关系
- [测试数据生成器](../.dev-tools/eucli-testdata/README.md)：预设、主题与生成器 CLI

<!-- edm-dep: package.json @ 0beebcd10bfc -->
<!-- edm-dep: fw-app.json @ 7433f2dcdca7 -->
<!-- edm-dep: eucli-run.json @ 918583fab61f -->
