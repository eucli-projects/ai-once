> 归属：[开发工具](../README.md)

# eucli-testdata：ai-once 测试数据生成器

开发期测试数据生成器：在独立目录里生成可重复、可核验的 `ai-once` 应用数据，用于全新空数据、多空间演示、历史记录压力、定向注入、旧版迁移与异常样本回归。纯 Node ESM 实现，零第三方依赖，不修改产品源码、`package.json` 或 `pnpm-lock.yaml`。

全部 5 颗主题原子（`base` + 4 主题）与 3 套自由叠层封装均已挂载：

- 预设：`fresh-empty`、`showcase`、`stress-history`；
- 主题：`base`、`bulk-history`、`corrupt-and-legacy`、`custom-inject`、`workspace-showcase`。

## 快速开始

在仓库根运行：

```powershell
node .dev-tools/eucli-testdata/cli.mjs list --json
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\ai-once-demo"
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\ai-once-demo" --append --json
node .dev-tools/eucli-testdata/cli.mjs clean --out "$env:TEMP\ai-once-demo" --json
```

`generate` 的常用参数：

| 参数 | 说明 |
| --- | --- |
| `--out <dir>` | 输出目录，必填；必须是仓库之外的安全目录 |
| `--root <dir>` | 仓库根，缺省时从工具所在位置向上定位 |
| `--preset <name>` | 预设名称；与 `--topics` 同时给出时先预设后显式去重合并 |
| `--topics <a,b>` | 主题名称列表，逗号分隔 |
| `--seed <int>` | 随机种子，默认 `20261211` |
| `--scale <int>` | 生成规模，默认 `1`，必须大于等于 1 |
| `--reset` | 清空并重建本工具生成的目录 |
| `--append` | 在已有生成目录追加批次 |
| `--custom-file <path>` | 读取自定义规格原文 |
| `--custom-json <json>` | 直接提供自定义规格原文 |
| `--json` | 以 JSON 输出结果 |

退出码：成功 `0`，运行失败 `1`，参数错误 `2`。`clean --json` 返回 `{ ok: true, outDir, removed: true }`。

## 预设（自由叠层封装）

封装只声明主题组合与主题缺省值，不携带生成逻辑；`base` 由引擎自动前置，无需写入封装。

| 预设 | 主题组合 | 用途 |
| --- | --- | --- |
| `fresh-empty` | 仅引擎自动前置的 `base` | 全新空数据：默认供应商、默认空间与空历史 |
| `showcase` | `workspace-showcase` | 多空间、占位供应商、多套模板、问答历史与 PNG 历史附件演示态 |
| `stress-history` | `workspace-showcase`、`bulk-history` | 演示态之上叠加按规模线性放缩的大规模历史压力态 |

## 主题原子

| 主题 | 类别 | 落盘模式 | 职责 |
| --- | --- | --- | --- |
| `base` | base | 常规 | 契约元信息、迁移账本、规范化默认 `data.json` 与空 `history.json`；`--append` 时只核验并复用 |
| `workspace-showcase` | curated | 常规 | 多工作区空间、确定性占位供应商、多套提示词模板、多条问答历史与 1×1 PNG 历史附件 |
| `bulk-history` | synthetic | 常规 | 由 `--scale` 线性放缩的确定性模板与历史问答记录，历史空间显式覆盖上限避免启动裁剪 |
| `custom-inject` | custom | 常规 | 按 JSON 规格定向注入自定义空间、模板与历史记录；重名空间自动追加批次标识 |
| `corrupt-and-legacy` | legacy | standaloneRaw | 冻结旧版迁移、截断数据与截断历史的隔离快照；禁止 `--append` 或与常规主题混跑 |

`corrupt-and-legacy` 在 `<outDir>/` 下生成 3 个隔离变体目录：

- `legacy-settings/`：仅含旧版 `settings.json`，用于触发侧车 `migrateOrDefault()` 实测迁移；
- `corrupt-data/`：`data.json` 被截断，启动期 JSON 解析显式失败且不覆写损坏字节；
- `corrupt-history/`：`data.json` 合法、`history.json` 被截断，启动期历史裁剪显式失败。

可通过 `--custom-json '{"variant":"corrupt-data"}'` 只生成指定变体；`all-variants` 或空字符串表示全部。

## 单仓用法

```powershell
# 全新空数据
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\ai-once-fresh" --preset fresh-empty --json

# 演示态：多空间、模板、问答历史与 PNG 附件
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\ai-once-showcase" --preset showcase --json

# 追加定向注入（批次 2），与演示数据共存
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\ai-once-showcase" --append `
  --topics custom-inject --custom-json '{"spaces":[{"name":"联调空间","templates":[{"name":"联调模板","systemPrompt":"你是联调模板。"}],"history":[{"templateName":"联调模板","model":"demo-model","input":"联调问题","output":"联调回答"}]}]}' --json

# 大规模历史压力态
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\ai-once-stress" --preset stress-history --scale 3 --json

# 冻结异常与旧版迁移样本（独立目录，不支持 --append）
node .dev-tools/eucli-testdata/cli.mjs generate --out "$env:TEMP\ai-once-legacy" --topics corrupt-and-legacy --json
```

`custom-inject` 规格的顶层键仅允许 `spaces`，每个空间可声明 `name`、`templates`、`history`：

```json
{
  "spaces": [
    {
      "name": "联调空间",
      "templates": [{ "name": "联调模板", "systemPrompt": "你是联调模板。" }],
      "history": [
        { "templateName": "联调模板", "model": "demo-model", "input": "联调问题", "output": "联调回答" }
      ]
    }
  ]
}
```

历史条目可选字段：`providerName`（按供应商名称选择）、`model`、`error`、`createdAt`（RFC3339）。省略模板时自动生成一颗默认模板；省略模型时使用供应商模型缓存的首项或确定性占位模型。

## 数据契约来源

所有文件名、字段名与版本号均以真实 Go 源码为准，引擎不硬编码版本数字：

- `backend-go/service.go`：`dataVersion`、`data.json`、`history.json`、`history-images/`、`_meta.json`、`_migrations.json` 的 schemaVersion，以及默认图片/历史/超时配额；
- `backend-go/types.go`：`AppData`、`Settings`、`Space`、`Template`、`HistoryDoc`、`HistoryEntry`、`ImageMeta` 的精确字段；
- `backend-go/history.go`：历史图片落盘、裁剪与孤儿回收行为。

`engine/paths.mjs` 在每次运行时解析 `backend-go/service.go` 的 `dataVersion` 与默认配额常量，并校验 `backend-go/types.go` 的 `HistoryDoc.SchemaVersion` 字段；分支升级数据版本后生成器自动跟随。

## 输出结构

常规主题在 `fresh` / `reset` 批次写入：

```text
<outDir>/
  .testdata-manifest.json
  _meta.json
  _migrations.json
  data.json
  history.json
  history-images/                 # workspace-showcase 主题写入
    img-<批次>-0001.png
```

- `_meta.json`：`schemaVersion`（与 `dataVersion` 同源）、`createdAt`（本批次确定性基准时间）、`app: "ai-once"`；
- `_migrations.json`：`schemaVersion`、`items`（首条为 `fresh` 来源、`to-data-v<版本>`）；
- `data.json`：与 Go 侧 `AppData` 字段完全对齐，默认供应商、默认空间、默认模板与超时/历史配额；
- `history.json`：`schemaVersion`、`dataVersion`、`items`，历史图片以 `fileName` 指向 `history-images/`；
- `history-images/`：1×1 RGBA PNG，文件名满足 `^[A-Za-z0-9_-]{1,64}\.png$`。

`append` 批次的 `base` 只核验上述基底文件存在、JSON 合法且版本与当前仓库一致，随后原样复用，绝不覆盖已有内容；其余主题按各自语义合并，新批次 ID 与名称携带批次前缀，重复运行不会冲突。

清单 `.testdata-manifest.json` 由本工具独占维护：

```json
{
  "tool": "ai-once-testdata",
  "schemaVersion": 1,
  "dataSchemaVersion": 4,
  "dataVersion": 4,
  "batches": [
    {
      "batchIndex": 1,
      "batchPrefix": "b001",
      "mode": "fresh",
      "seed": 20261211,
      "preset": "showcase",
      "topics": ["base", "workspace-showcase"],
      "counts": { "base": { "meta": 1, "migrations": 1, "data": 1, "history": 1 } }
    }
  ]
}
```

`counts` 按主题名分组，指标值均为非负整数。清单采用同目录临时文件 + 原子重命名落盘。

## 确定性

- 批次基准时间固定为 `Date.UTC(2026, 0, 1) + batchIndex * 86400000`，绝不读取当前系统时钟；
- 每个主题的伪随机源由 `(seed, batchIndex, topicName)` 经 FNV-1a 与 mulberry32 派生，相同输入产出逐位一致的序列；
- 相同 `--seed`、相同批次与主题组合，在两个目录生成的产物逐字节一致；
- 所有 ID、名称与时间戳均由批次前缀、分配序号与基准时间派生，append 批次不会与既有批次冲突。

## 安全守则

- 输出目录必须是仓库之外、文件系统根目录之外、当前用户主目录之外，且不能是当前工作目录、仓库根、仓库根的任意子路径或上级目录；
- 路径判定前先消解已存在父目录的符号链接；
- `fresh` 只接受不存在或为空的目录；
- `reset` 只接受空目录或带本工具合法清单的生成器目录；
- `clean` 只删除带本工具合法清单的目录，普通目录与外来清单一律拒绝；
- `append` 要求合法清单且数据契约版本一致；
- `fresh` / `reset` 在新建目录后若主题失败，自动回滚删除，不留半成品。

## 目录与模块

```text
.dev-tools/eucli-testdata/
  cli.mjs                 CLI 入口：挂载全部主题与预设
  presets.mjs             新增 2 套自由叠层封装
  engine/
    errors.mjs            统一错误类型
    validation.mjs        共享值校验
    atomic-file.mjs       原子落盘
    paths.mjs             仓库根定位、契约版本与默认配额读取、输出目录守卫
    prng.mjs              确定性伪随机源
    ids.mjs               批次内全局确定性 ID 分配
    manifest.mjs          清单结构与读写
    lifecycle.mjs         fresh / reset / append / clean 生命周期
    data-io.mjs           data.json 领域模型、规范化校验与读写
    history-io.mjs        history.json 领域模型、历史图片与读写
    png.mjs               零依赖 PNG 二进制构造
    runner.mjs            批次上下文与主题编排
  topics/
    base.mjs              必备基底主题
    workspace-showcase.mjs 演示态主题
    bulk-history.mjs      大规模历史压力主题
    custom-inject.mjs     定向注入主题
    corrupt-and-legacy.mjs 冻结异常与旧版迁移主题
  tests/                  node:test 单测
```

## 主题接口

```js
{
  name: 'topic-name',
  category: 'base' | 'curated' | 'synthetic' | 'custom' | 'legacy',
  description: '主题说明',
  standaloneRaw: false,
  generate(context) {
    return { counts: { metric: 1 }, notes: ['可选说明'] }
  },
}
```

- `generate` 返回对象可省略；`counts` 为可选的非负整数指标表，`notes` 为可选的字符串说明数组；
- `standaloneRaw: true` 的主题不前置 `base`，且禁止与常规主题混跑、禁止用于 `--append`；
- 常规主题自动前置 `base`；
- 批次上下文提供 `outDir`、`repoRoot`、契约版本与默认配额、`seed`、`batchIndex`、`batchPrefix`、`scale`、`mode`、`baseTimeMs`、`baseTimeISO`、确定性 `rng`、`customSpecRaw`、共享 `state` 与全局 `alloc`。

## 验证

```text
node --test ".dev-tools/eucli-testdata/tests/**/*.test.mjs" ".dev-tools/general-verification-tools/verify-app-testdata/**/*.test.mjs"
node .dev-tools/eucli-testdata/cli.mjs list --json
node .dev-tools/general-verification-tools/verify-app-testdata/run.mjs
```

单测覆盖受保护路径守卫、完整生命周期、逐字节确定性、非生成器目录反证、版本不匹配拒绝、`standaloneRaw` 约束、预设展开与叠加去重、各主题产物合法性（含 PNG 文件头）与 CLI 退出码；`verify-app-testdata` 覆盖仓内自隔离会话、真实本地侧车 RPC、冻结样本反证、旧版迁移与 `clean` 安全回收。
