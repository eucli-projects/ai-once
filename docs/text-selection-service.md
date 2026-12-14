> 归属：[文档总索引](README.md)

# 划词动作服务提供说明（`text-selection.actions@1.0.0`）

`ai-once` 作为 FastWindow 业务服务提供方，实现了 `text-selection.actions` 协议 `1.0.0` 版本，供任何遵循该协议的服务消费方直连调用。

## 静态声明与连接隔离

- 应用包在 `fw-app.json` 同级发布静态声明 `fw-capabilities.json`（`schemaVersion: "1.0.0"`，声明 `text-selection.actions@1.0.0`）。
- 仅宿主控制的 `POST /control` 通道响应 `getServiceConnection` 请求，返回由 `ai-once-backend` 独立监听的回环 HTTP 服务地址与每进程随机 Bearer 令牌；单实例通道直接拒绝该指令。
- 业务直连通道与宿主控制通道、桌面内部 WebSocket 会话完全隔离，令牌不经 WebView IPC 暴露、不落盘、不写入普通日志。
- 后台尚未就绪时立即返回 `FW_APP_SERVICE_NOT_READY`，不支持的协议或版本返回 `FW_APP_SERVICE_UNAVAILABLE`。

## 已实现动作：`ask-once`

| 参数 | 类型 | 必填 | 取值来源与约束 |
| --- | --- | --- | --- |
| `input` | `string` | 是 | `selectionParam`，接收选中文本作为提问内容 |
| `spaceId` | `string` | 是 | 动态选项，支持 `search` 过滤与 `cursor`/`limit` 分页 |
| `templateId` | `string` | 是 | 动态选项，`dependsOn: ["spaceId"]`，支持 `search` 过滤与 `cursor`/`limit` 分页；工作空间未确定时拒绝查询（`MISSING_DEPENDENCY`），空间切换后跨空间旧模板在执行期直接拒绝（`TEMPLATE_NOT_FOUND`） |

## 执行语义与输出结构

- 业务直连执行不受宿主 3 秒连接超时限制：缺省 `timeoutMs` 时由 AI Once 配置的模型请求超时权威控制；传入正整数 `timeoutMs` 时与模型超时取较早者，超时返回 `504 TIMEOUT`。
- 客户端主动断开 HTTP 连接（包含上游已返回响应头或部分正文期间）时，后台立即取消在途模型请求且不写入历史记录。
- 划词直连提问只读取对应工作空间已配置的默认模型，执行完成时不会回写或覆盖用户的空间默认模型配置。
- 动作清单在 `output.schema` 中完整声明结构化输出对象（含 `spaceId`、`spaceName`、`templateId`、`templateName`、`providerId`、`model`、`historyRecorded`、`createdAt` 及开启历史时的 `historyId`）；成功执行返回 `status: "completed"`、AI 回答文本 `text` 与符合 Schema 的结构化 `data`。

<!-- edm-dep: fw-capabilities.json @ 7433f2dcdca7 -->
