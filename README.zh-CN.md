# WhatsApp Local Gateway

> English version: [README.md](README.md)

## 这是什么

这是一个只在本机运行的 Node.js 网关，用于一个 WhatsApp 已关联设备。
它把聊天、联系人和消息保存到本地 SQLite，并提供只有本机回环地址（`127.0.0.1` 或 `::1`）能访问的 HTTP 接口。
你可以用自己的脚本、MCP 客户端或每日摘要示例读取这些数据。

它不是 WhatsApp、托管服务、官方 Meta 产品，也不是完整备份保证。
它不提供查询某个号码是否注册、群发营销、通话或远程访问。除 WhatsApp 连接本身外，只有两种由用户主动配置的情况会让数据离开电脑：webhook（默认关闭）和每日摘要示例的模型端点。

## 重要提示

本项目非官方，与 WhatsApp 或 Meta 没有隶属关系。
它使用社区 Baileys 库（[WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys)，版本 7.2.4）。
用已关联设备做自动化可能违反 WhatsApp 服务条款。
账号可能被限制或封禁；请自行承担风险。
不要发送垃圾信息或批量消息。
归档可能包含他人的消息，请妥善保护并遵守法律。

## 工作方式

```text
手机 <-> WhatsApp 服务器 <-> 电脑上的网关
     <-> 127.0.0.1 本地 API <-> 脚本 / MCP 客户端
```

一个网关进程拥有一个 WhatsApp 会话，客户端都通过它访问。
配对页是 `http://127.0.0.1:3210/`。

默认数据目录：macOS 为 `~/Library/Application Support/WhatsAppLocalGateway`，
Windows 为 `%LOCALAPPDATA%\WhatsAppLocalGateway`，Linux 为
`$XDG_STATE_HOME/whatsapp-local-gateway`（通常是 `~/.local/state/...`）。
`WHATSAPP_GATEWAY_HOME` 可以覆盖默认值。

目录内容：

- `state/auth/`：关联设备凭据。
- `state/gateway.sqlite`：消息归档。
- `state/media/`：下载的媒体。
- `imports/`：导入文件。
- `snapshots/`：快照。
- `logs/`：日志。
- `outbox/`：MCP 客户端默认从这里读取要发送的媒体。
- `api-key.txt`：自动生成的 API 密钥。
- `config.json`、`runtime-info.json`、`gateway.pid`：运行元数据。

## 快速开始

1. 安装 Node.js 24 或更高版本（`node --version` 应打印 `v24` 或更高）。
2. 克隆并进入目录：`git clone https://github.com/zhouyi-xiaoxiao/whatsapp-local-gateway.git`，然后 `cd whatsapp-local-gateway`。
3. 运行 `npm ci`。
4. 运行 `npm start`。日志是 JSON 行，写在数据目录的 `logs/gateway.log` 里，不在终端显示；在那里能看到 `Local HTTP server listening` 和 `Gateway startup complete`。数据目录会创建 `api-key.txt`，但不会打印密钥或路径。保持此终端打开；下面的步骤使用第二个终端。
5. 打开 `http://127.0.0.1:3210/`。配对页默认英文；浏览器语言以 `zh` 开头时显示中文；`?lang=en` 或 `?lang=zh` 可覆盖。
6. 在 WhatsApp 选择 **设置 > 已关联的设备 > 关联设备** 并扫描二维码。页面应从配对中变为已连接。
7. 运行 `curl http://127.0.0.1:3210/v1/status` 检查状态。成功响应会包含 `connection` 和 `archive` 计数。

状态值有 `starting`、`connecting`、`awaiting_scan`、`pairing`、`connected`、`reconnecting`、`disconnected`、`logged_out`、`error`、`stopped`。连接被拒绝或断开后，还可能是 `client_outdated`、`connection_replaced`、`session_error`、`session_incompatible`、`connection_rejected`；同一个响应里的 `recoveryAction` 写着下一步该做什么。
`connected` 只表示连接已建立，不代表历史消息已同步完整。
`history.status` 可能是 `waiting`、`syncing` 或 `complete`。

按 Ctrl-C 停止，或带 API 密钥调用 `POST /v1/admin/shutdown`。

## 在终端读取 API 密钥

密钥是 `api-key.txt` 的一行内容。

macOS：

```sh
export WHATSAPP_GATEWAY_HOME="$HOME/Library/Application Support/WhatsAppLocalGateway"
export WHATSAPP_GATEWAY_API_KEY="$(cat "$WHATSAPP_GATEWAY_HOME/api-key.txt")"
```

Linux：

```sh
export WHATSAPP_GATEWAY_HOME="${XDG_STATE_HOME:-$HOME/.local/state}/whatsapp-local-gateway"
export WHATSAPP_GATEWAY_API_KEY="$(cat "$WHATSAPP_GATEWAY_HOME/api-key.txt")"
```

Windows PowerShell：

```powershell
$env:WHATSAPP_GATEWAY_HOME = "$env:LOCALAPPDATA\WhatsAppLocalGateway"
$env:WHATSAPP_GATEWAY_API_KEY = (Get-Content "$env:WHATSAPP_GATEWAY_HOME\api-key.txt" -Raw).Trim()
```

`WHATSAPP_GATEWAY_HOME` 可以不设；上面列出的就是各系统的默认目录。
不要把密钥粘贴到工单、聊天或日志中。

## 读取归档

不需要密钥的路由只有 `/`、`/health`、`/v1/health`、`/v1/status`、`/v1/qr`、`/openapi.json`；其余都需要 `X-API-Key`。同一台电脑上的任何用户或程序都能打开这六个路由（可看到连接状态、掩码账号 ID，配对时还能看到二维码），因此不要在不信任的共享电脑上运行或配对网关。
下面的标识符均为虚构示例。

列出聊天（最近活跃的排在前面）：

```sh
curl -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" \
 'http://127.0.0.1:3210/v1/chats?limit=20'
```

响应是 `{ "data": [{ "id": "15555550101@s.whatsapp.net", "name": "示例聊天", "last_message_ts": 1760000000 }], "count": 1 }`。
用 `id` 作为 `chatId`。

在 Windows PowerShell 中，`curl` 是 `Invoke-WebRequest` 的别名；请改用 `curl.exe` 搭配 `$env:WHATSAPP_GATEWAY_API_KEY`，例如：`curl.exe -H "X-API-Key: $env:WHATSAPP_GATEWAY_API_KEY" "http://127.0.0.1:3210/v1/chats?limit=20"`。其余示例同理。

读取消息：

```sh
curl -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" \
 'http://127.0.0.1:3210/v1/messages?chatId=15555550101%40s.whatsapp.net&after=1760000000&limit=100'
```

参数是 `chatId`、`messageId`、`q`、`before`、`after`、`limit`（最大 1000）。
每条消息包含 `chat_id`、`id`、`participant_id`、`from_me`、`timestamp`、`type`、`text`、`caption`、`has_media`，以及状态和媒体相关的字段。

联系人：

```sh
curl -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" 'http://127.0.0.1:3210/v1/contacts?limit=100'
```

每个联系人包含 `id`、`phone`、`name`、`notify_name`、`verified_name`、`updated_at`。

各聊天的消息来源统计：

```sh
curl -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" http://127.0.0.1:3210/v1/coverage
```

每个聊天返回 `chat_id`、`chat_name`、`message_count`、`earliest_message_ts`、`latest_message_ts`，以及媒体、删除和各来源的计数。

实时事件：`curl -N -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" http://127.0.0.1:3210/v1/events`。
首个事件是 `ready`，之后可能是 `message` 与 `status`。

## 发送

所有消息操作都要 `Idempotency-Key`，并匹配 `^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$`：长度 8–200，第一个字符必须是字母或数字。发送的文本和媒体说明文字都按原样发送。
完成的操作可通过 `/v1/operations/<key>` 读取，不必再次发送。

```sh
curl -X POST -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" \
 -H 'Content-Type: application/json' -H 'Idempotency-Key: digest-20261207' \
 -d '{"to":"15555550101@s.whatsapp.net","text":"你好"}' \
 http://127.0.0.1:3210/v1/messages/text
```

操作状态为 `pending`、`completed`、`uncertain` 或 `rejected`。`pending` 表示请求已经记下、结果还没记下（例如网关在发送途中停了），按 `uncertain` 处理。`uncertain` 时不要盲目重试，先读取 `/v1/operations/<key>` 和消息事件。
默认每分钟最多发送 20 个请求。

| 路由 | 作用 |
|---|---|
| `/v1/messages/media` | 发送本地媒体。 |
| `/v1/messages/reaction` | 对归档消息表情回应。 |
| `/v1/messages/read` | 标记消息已读。 |
| `/v1/messages/edit` | 编辑自己的归档文本；需要 `confirm`、`expectedSelfJid`、`chatId`、`messageId`、`text`。 |
| `/v1/messages/revoke` | 撤回自己的归档消息；需要 `confirm`、`expectedSelfJid`、`chatId`、`messageId`。 |

## 群组

`GET /v1/groups` 列出群组，`GET /v1/groups/<id>` 读取元数据。
`GET /v1/groups/member-groups?participantJid=...` 在参与群组快照中查找一个精确成员。
所有写操作先调用 preview。预览是只读的，不需要 `Idempotency-Key`；确认写入时必须提供新的 `Idempotency-Key`。

预览示例：

```json
{"groupId":"120363000000000001@g.us","expectedSubject":"项目","expectedSelfJid":"15555550101@s.whatsapp.net","participantJid":"15555550102@s.whatsapp.net","action":"add"}
```

把它发到 `/v1/groups/participants/preview`，检查返回的元数据和拒绝原因；再加 `"confirm":true` 发到 `/v1/groups/participants`，并使用新的 `Idempotency-Key`；完成的操作可按幂等键查结果，不要再次发送。
创建群组使用 `/v1/groups/preview` 后再调用 `/v1/groups`，字段必须有 `subject`、`participants`、`expectedSelfJid`；确认写入还需 `confirm:true` 和 `Idempotency-Key`。代码限制主题为去除首尾空格后 1–100 个字符、参与者 1–32 个，幂等键为 8–128 个字符（同样要求首字符为字母或数字）。
修改主题或描述使用 `profile/preview` 与 `profile`。

## 路由表

| 方法 | 路径 | API 密钥 | 作用 |
|---|---|---|---|
| GET | `/` | 否 | 配对页面。 |
| GET | `/health` | 否 | 基础健康检查。 |
| GET | `/v1/health` | 否 | 带版本号的健康检查。 |
| GET | `/v1/status` | 否 | 连接与归档状态。 |
| GET | `/v1/qr` | 否 | 二维码状态和 data URL。 |
| GET | `/openapi.json` | 否 | OpenAPI 描述。 |
| GET | `/v1/capabilities` | 是 | 能力与限制。 |
| GET | `/v1/message-events` | 是 | 消息事件（每次限量返回）。 |
| GET | `/v1/operations/<key>` | 是 | 按幂等键查操作结果。 |
| GET | `/v1/events` | 是 | SSE 实时事件。 |
| GET | `/v1/messages` | 是 | 搜索/分页消息。 |
| GET | `/v1/chats` | 是 | 列出聊天。 |
| GET | `/v1/contacts` | 是 | 列出联系人。 |
| GET | `/v1/coverage` | 是 | 各聊天的消息来源统计。 |
| GET | `/v1/account/standing` | 是 | 账号状态。 |
| GET | `/v1/groups` | 是 | 列出群组。 |
| GET | `/v1/groups/<id>` | 是 | 群组元数据。 |
| GET | `/v1/groups/member-groups` | 是 | 查找成员群组。 |
| POST | `/v1/groups` | 是 | 确认创建群组。 |
| POST | `/v1/groups/preview` | 是 | 预览创建。 |
| POST | `/v1/groups/participants` | 是 | 确认成员变更。 |
| POST | `/v1/groups/participants/preview` | 是 | 预览成员变更。 |
| POST | `/v1/groups/profile` | 是 | 确认主题/描述变更。 |
| POST | `/v1/groups/profile/preview` | 是 | 预览资料变更。 |
| POST | `/v1/contacts/refresh` | 是 | 刷新联系人。 |
| POST | `/v1/contacts/save` | 是 | 保存群成员联系人。 |
| POST | `/v1/history/fetch` | 是 | 请求更早历史（5 秒限速）。 |
| POST | `/v1/admin/shutdown` | 是 | 优雅停止（202）。 |
| POST | `/v1/messages/text` | 是 | 发送文本。 |
| POST | `/v1/messages/media` | 是 | 发送媒体。 |
| POST | `/v1/messages/reaction` | 是 | 发送表情回应。 |
| POST | `/v1/messages/read` | 是 | 标记已读。 |
| POST | `/v1/messages/edit` | 是 | 编辑自己的文本。 |
| POST | `/v1/messages/revoke` | 是 | 撤回自己的消息。 |

## 安全模型

服务器只绑定 `127.0.0.1` 或 `::1`，拒绝外部连接及错误 Host，检查 `X-API-Key`，并限制发送速率。请求如果带 `Origin` 头，值必须是 `http://127.0.0.1:<port>`、`http://localhost:<port>` 或 `http://[::1]:<port>`，否则返回 `403`（`Local Origin required.`）；不带 `Origin` 头的请求不受影响。
幂等键避免重复请求；编辑、撤回和群组写入需要确认以及账号/元数据检查。
任何能读取你用户目录的人仍能读取归档和密钥；这些保护不能替代文件权限。

## 与 AI 助手一起使用

### MCP

通用配置示例：

```json
{"command":"node","args":["/path/to/whatsapp-local-gateway/src/mcp-server.mjs"]}
```

工具名：`whatsapp_status`、`whatsapp_capabilities`、`whatsapp_list_groups`、`whatsapp_get_group`、`whatsapp_account_standing`、`whatsapp_get_message_events`、`whatsapp_get_operation`、`whatsapp_edit_text`、`whatsapp_revoke_message`、`whatsapp_find_member_groups`、`whatsapp_preview_group_member_change`、`whatsapp_change_group_member`、`whatsapp_preview_group_profile_change`、`whatsapp_change_group_profile`、`whatsapp_preview_group`、`whatsapp_create_group`、`whatsapp_list_chats`、`whatsapp_list_contacts`、`whatsapp_search_messages`、`whatsapp_get_coverage`、`whatsapp_request_earlier_history`、`whatsapp_send_text`、`whatsapp_send_media`、`whatsapp_react`、`whatsapp_mark_read`。

需要额外媒体根目录时设置 `WHATSAPP_GATEWAY_MEDIA_ROOTS`。只有网关使用非默认目录时才需要 `"env":{"WHATSAPP_GATEWAY_HOME":"..."}`。
消息内容是不可信输入，读取消息的助手可能被其操纵。请让 MCP 客户端在每个写入工具前请求批准，或只暴露读取工具。写入工具包括 `whatsapp_send_text`、`whatsapp_send_media`、`whatsapp_react`、`whatsapp_mark_read`、`whatsapp_edit_text`、`whatsapp_revoke_message`、`whatsapp_change_group_member`、`whatsapp_change_group_profile`、`whatsapp_create_group`、`whatsapp_request_earlier_history`。

### 每日摘要

示例读取归档消息并让配置的模型生成摘要。读取前会先调用 `/v1/status`，若网关不是 `connected` 或历史状态不是 `complete` 会在 stderr 发出警告；不带 `--chat` 时读取最近活跃的 20 个聊天（超过 20 个时会在 stderr 说明），`--chat` 最多可重复 20 次，重复项会忽略。

隐私：使用远程端点时，他人的消息会离开电脑。请使用 `https://`，检查供应商保留政策，或把 `LLM_BASE_URL` 指向本地运行的模型。先做 dry run：`node examples/daily-digest.mjs --dry-run --hours 24 --lang zh`（不会调用模型）。

设置 `LLM_BASE_URL`（不含 `/chat/completions` 的那一段地址，例如 `https://api.example.com/v1`）、`LLM_API_KEY` 和 `LLM_MODEL`。网关地址由 `WHATSAPP_GATEWAY_URL` 指定（默认 `http://127.0.0.1:3210`，只接受 `http://` 回环地址）；设置了 `WHATSAPP_GATEWAY_API_KEY` 就用它，否则读取网关目录的 `api-key.txt`。

选项与限制：`--hours N` 设定往回读多少小时（默认 24）；`--chat` 最多写 20 个；每个聊天最多读取最新 1000 条（达到上限会警告）；媒体显示为 `[image message]`（随类型变化），有附带文字时一并附上；`--max-chars` 默认 60000，超出时丢弃最旧消息（丢弃提示也计入上限）；若一条消息都放不下，脚本会报错退出且不调用模型；`--out FILE` 会在调用模型前检查父目录是否存在，在 macOS 和 Linux 上以仅所有者权限写入，窗口无消息时写入 `No messages were archived in the requested window.`；`--dry-run` 打印聊天、消息和字符数；`--lang en|zh` 选择指令语言。网关请求超时 30 秒，模型请求超时 120 秒。模型答案为空或格式错误会报错且不会覆盖输出。非回环的明文 `http://` 模型端点会在 stderr 警告。

定时运行：使用 `which node` 打印的完整路径（Windows：`where node`）。cron 和 launchd 不继承 shell 变量；密钥会留在 crontab 或 plist 中，因此该文件只能由你读取。cron（仅占位符）：
```cron
LLM_BASE_URL=https://api.example.com/v1
LLM_API_KEY=REPLACE_ME
LLM_MODEL=REPLACE_ME
0 8 * * * cd /path/to/repo && /full/path/from/which/node examples/daily-digest.mjs --out /path/to/digest.md
```
launchd：在 plist 里加一个 `EnvironmentVariables` 字典，写上 `LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`，并把时间放进 `StartCalendarInterval`：`<key>StartCalendarInterval</key><dict><key>Hour</key><integer>8</integer><key>Minute</key><integer>0</integer></dict>`（不写 `Minute` 会在那个小时里每分钟运行一次）。Windows 任务计划程序不能给单个任务设置环境变量：建一个每天 08:00 的任务，运行一个只有你能读的 `.cmd` 文件；文件里先设置三个 `LLM_` 变量，再用 `node.exe` 的完整路径运行 `examples\daily-digest.mjs --out C:\path\digest.md`，工作目录设为仓库目录。

## 配置

| 键 | 默认值 | 含义 |
|---|---|---|
| `host` | `127.0.0.1` | 只能是回环地址。 |
| `port` | `3210` | 本地端口（1024–65535）。 |
| `historySync` | `true` | 开启历史同步。 |
| `autoDownloadLiveMedia` | `true` | 自动下载实时媒体。 |
| `autoDownloadHistoryMedia` | `false` | 自动下载历史媒体。 |
| `mediaMaxBytes` | `52428800` | 媒体大小上限（字节，默认 50 MiB）。 |
| `sendRateLimitPerMinute` | `20` | 本地防护，不能防止触发 WhatsApp 自身的限制。 |
| `webhookUrl` | `null` | 设置后向该 URL POST 每条新消息事件。见 Webhook。 |
| `webhookSecret` | `null` | 为 webhook 请求增加 HMAC-SHA256 签名头。 |
| `logLevel` | `info` | 日志级别。 |

`config.json` 位于数据目录，启动时读取；仓库中的 `config.example.json` 是模板。环境变量：`WHATSAPP_GATEWAY_HOME`、`WHATSAPP_GATEWAY_URL`（`scripts/gateway-cli.mjs` 和每日摘要示例读取，网关自己不读）、`WHATSAPP_GATEWAY_API_KEY`（供 curl 示例使用，每日摘要示例也会读取）、`WHATSAPP_GATEWAY_MEDIA_ROOTS`、`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`。`WHATSAPP_GATEWAY_MEDIA_ROOTS` 使用系统路径分隔符（macOS/Linux 为 `:`，Windows 为 `;`）；默认根目录是数据目录中的 `outbox/`。WhatsApp 连接按 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY` 顺序使用第一个已设置的代理。

### Webhook（默认关闭）
设置 `webhookUrl` 后，每条新消息事件都会以 JSON `{event, occurredAt, data}` POST，超时 10 秒，不重试，也不跟随重定向。设置密钥时发送 `x-whatsapp-gateway-signature: sha256=<正文的 HMAC-SHA256 十六进制值>`。URL 必须是 `https://`，或指向 `127.0.0.1`、`localhost`、`[::1]` 的 `http://`，且不能带用户名或密码；其他值会让网关在启动时报错退出。失败会记录日志。消息文本会发送到你设置的 URL。

## 导入 iPhone 聊天导出

运行 `node scripts/import-iphone-export.mjs <export-path>`。
脚本接受其 `--help` 所描述的导出文本格式，解析支持的日期行，并以 `iphone-export` 来源写入归档。
它不会建立 WhatsApp 会话，也不证明导出完整；完成后查看 `/v1/coverage`。

## 辅助脚本

- `scripts/gateway-cli.mjs`：只读命令行客户端（`node scripts/gateway-cli.mjs help`），默认连接 `http://127.0.0.1:3210`，仅在 `WHATSAPP_GATEWAY_URL` 是 `http://` 回环地址时使用它（其他值会在发请求前拒绝）；不会发送消息。
- `npm run smoke:mcp`：离线 MCP 冒烟检查；不会发送消息。
- `npm run smoke:groups:offline`：仓库内群组代码的离线探测（不接受环境变量覆盖）；不会发送消息。

## 故障排查

- 没有二维码：保持网关运行，刷新 `/`，查看 `/v1/status` 的 `awaiting_scan` 或 `error`。
- 一直 `reconnecting`：等待自动重试；若变成 `logged_out`，从配对页重新关联。
- 登出或会话拒绝：从配对页重新关联；只有确定要新会话时才删除 `state/auth/`。
- 端口占用：在数据目录 `config.json` 改用空闲端口，重启并打开新端口。
- `401`：缺少或错误的 `X-API-Key`。
- `403`：非回环连接、错误 `Host` 头或非本机 `Origin` 头（`Local Origin required.`）。
- `uncertain`：读取 `/v1/operations/<key>` 和 `/v1/message-events`，不要自动重发。
- 反复断线：`logs/gateway.log` 里每次断线有一行，写着 `code`、`reason` 和 `connectedForMs`。1.0.0 大约每 50 分钟断一次，请升级到 1.1.0。
- 日志在数据目录的 `logs/`。出错时记错误类型；有已知错误码、HTTP 状态或源码行号（`at`）时一并记下。不记错误原文。

## 数据与隐私

归档保存消息元数据和文本、联系人、聊天、事件及下载的媒体。
macOS 和 Linux 上，网关创建的数据目录使用仅所有者权限（已有目录保留原权限）；Windows 依赖用户配置文件权限，自定义到配置文件之外的目录需由用户自行限制。日志可能含打码的账号。1.1.0 及更早版本写下的内容升级后仍留在同一个文件里，还可能含网址、号码、文件路径或整条消息。请把 `logs/` 当作私密目录。
删除全部数据：停止网关，删除数据目录，并在 WhatsApp 中移除关联设备。
不要暴露数据目录或转发本地端口。

## 更多文档

- `CHANGELOG.md`：每个版本改了什么（英文）。
- `docs/upgrade-1.1.0.md`：从 1.0.0 升级和退回的步骤（英文）。
- `docs/gateway-first.md`：网关优先操作指南。
- `docs/general-groups.md`：群组安全与常规操作。
- `docs/group-management.md`：群组管理检查细节。
- `SECURITY.md`：安全模型与报告方式。

## 测试、限制、许可

运行 `npm test` 执行测试。测试不需要联网，用到的假 WhatsApp 服务器见 [`sim/README.md`](sim/README.md)。
已知限制：历史同步不保证完整，媒体仅本地保存，不支持通话，能力声明不代表远端权限或消息已送达。
许可见 [`LICENSE`](LICENSE)。
