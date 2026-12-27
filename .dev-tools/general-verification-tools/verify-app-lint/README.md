> 归属：[应用验证插件](../README.md)

# verify-app-lint

- **定位与禁区**：前端与 Rust 桌面壳静态检查插槽原子，串行执行 TypeScript 类型检查（`tsc`）、类型感知 ESLint（禁空 `catch`、悬空 Promise、三大治理隔离规则）与 Rust `cargo clippy --all-targets -- -D warnings`（激活 `src-tauri/Cargo.toml` `[lints.clippy]`）；Go 静态门禁统一由 `.dev-tools/cmd/verify-static-lint` 覆盖。绝不修改源码，也禁止自动修复后静默放行。
- **核心调用方式**：`node .dev-tools/general-verification-tools/verify-app-lint/run.mjs`；加 `--rust-test` 执行带零污染保护的 `cargo test`；参数见 `--help`。
- **读写范围与产物落点**：Rust 检查前自动快照 `src-tauri/gen/schemas/*.json` 并在 `finally` 还原，按需创建并清理 `dist/index.html` 与侧车最小占位文件；默认 `src-tauri/target` 路径超过 100 字符时自动改道至系统临时目录 `ai-once-cargo-target`；任一阶段失败立即返回非零退出码。
- **构建与自测**：纯 Node ESM 无需编译；离线单测见 `verify-app-lint.test.mjs`，实跑通过 `go -C .dev-tools run ./cmd/run-actions --root .. atom-app-lint` 验证。
