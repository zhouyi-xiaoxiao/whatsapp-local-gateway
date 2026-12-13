# WhatsApp Local Gateway

> 中文版：[README.zh-CN.md](README.zh-CN.md)

## What this is

This is a local-only Node.js gateway for one WhatsApp linked device.
It archives chats, contacts, and messages in a local SQLite database and exposes a loopback HTTP API.
You can use the API from your own scripts or an MCP client, including the daily digest example.

It is not WhatsApp, a hosted service, a backup guarantee, or an official Meta product.
It does not provide phone-number discovery, bulk marketing, calls, or remote access.
Apart from the WhatsApp connection itself, data leaves the computer only through two user-configured cases: a webhook (off by default) and the model endpoint of the digest example.

## Notice

This project is unofficial and is not affiliated with WhatsApp or Meta.
It uses the community Baileys library (see `vendor/README.md`).
Using linked-device automation may violate WhatsApp's Terms of Service.
WhatsApp may restrict or ban the account; use your own account at your own risk.
Do not spam or send bulk messages.
The archive can contain other people's messages; protect it and respect applicable law.

## How it works

```text
phone <-> WhatsApp servers <-> gateway on your computer
       <-> local API on 127.0.0.1 <-> scripts / MCP client
```

One gateway process owns one WhatsApp session. Clients never create another session.
The pairing page is served at `http://127.0.0.1:3210/`.

The default home is `~/Library/Application Support/WhatsAppLocalGateway` on macOS,
`%LOCALAPPDATA%\WhatsAppLocalGateway` on Windows, and
`$XDG_STATE_HOME/whatsapp-local-gateway` (normally `~/.local/state/...`) on Linux.
`WHATSAPP_GATEWAY_HOME` overrides it.

Inside that home:

- `state/auth/` contains the linked-device credentials.
- `state/gateway.sqlite` contains the archive.
- `state/media/` contains downloaded media.
- `imports/` contains import inputs.
- `snapshots/` contains snapshots.
- `logs/` contains logs.
- `outbox/` is the default folder from which an MCP client may send media.
- `api-key.txt` contains the generated API key.
- `config.json`, `runtime-info.json`, and `gateway.pid` hold runtime metadata.

## Quick start

1. Install Node.js 24 or newer (`node --version` prints `v24` or higher).
2. Clone this repository and enter it:
   `git clone https://github.com/zhouyi-xiaoxiao/whatsapp-local-gateway.git` then `cd whatsapp-local-gateway`.
3. Install the locked dependencies with `npm ci`.
4. Start the gateway with `npm start`. The log is written as JSON lines to `logs/gateway.log` in the data home, not to the terminal; look there for `Local HTTP server listening` and `Gateway startup complete`. `api-key.txt` is created in the data home but its key and path are not printed. Keep this terminal open; the following steps use a second terminal.
5. Open `http://127.0.0.1:3210/` in a browser. The pairing page is English by default, Chinese when the browser language starts with `zh`; `?lang=en` or `?lang=zh` overrides it.
6. In WhatsApp choose **Settings > Linked devices > Link a device** and scan the QR.
   The page should change from pairing to connected.
7. Check the status:
   `curl http://127.0.0.1:3210/v1/status`.
   A successful response includes `connection` and an `archive` count.

Connection values are `starting`, `connecting`, `awaiting_scan`, `pairing`, `connected`, `reconnecting`, `disconnected`, `logged_out`, `error`, and `stopped`. After a refused or dropped connection the value can also be `client_outdated`, `connection_replaced`, `session_error`, `session_incompatible`, or `connection_rejected`; `recoveryAction` in the same response names the next step. `connected` means the connection is established; it does not promise complete history.
`history.status` can be `waiting`, `syncing`, or `complete`.

Stop with Ctrl-C, or call `POST /v1/admin/shutdown` with the API key.

## API key in a shell

The key is the single line in `api-key.txt`.

macOS:

```sh
export WHATSAPP_GATEWAY_HOME="$HOME/Library/Application Support/WhatsAppLocalGateway"
export WHATSAPP_GATEWAY_API_KEY="$(cat "$WHATSAPP_GATEWAY_HOME/api-key.txt")"
```

Linux:

```sh
export WHATSAPP_GATEWAY_HOME="${XDG_STATE_HOME:-$HOME/.local/state}/whatsapp-local-gateway"
export WHATSAPP_GATEWAY_API_KEY="$(cat "$WHATSAPP_GATEWAY_HOME/api-key.txt")"
```

Windows PowerShell:

```powershell
$env:WHATSAPP_GATEWAY_HOME = "$env:LOCALAPPDATA\WhatsAppLocalGateway"
$env:WHATSAPP_GATEWAY_API_KEY = (Get-Content "$env:WHATSAPP_GATEWAY_HOME\api-key.txt" -Raw).Trim()
```

`WHATSAPP_GATEWAY_HOME` is optional; the paths above are the built-in defaults.
Never paste the key into tickets or logs.

## Reading the archive

The routes that need no key are exactly `/`, `/health`, `/v1/health`, `/v1/status`, `/v1/qr`, and `/openapi.json`; every other route needs `X-API-Key`. Any user or program on the same computer can open those six routes (they show connection state, a masked account id and, while pairing, the QR), so do not run or pair the gateway on a computer shared with people you do not trust.
Examples use made-up identifiers only.

List chats (newest activity first):

```sh
curl -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" \
  'http://127.0.0.1:3210/v1/chats?limit=20'
```

The response is `{ "data": [{ "id": "15555550101@s.whatsapp.net", "name": "Example chat", "last_message_ts": 1760000000 }], "count": 1 }`.
Use the `id` as `chatId`.

In Windows PowerShell, `curl` is an alias for `Invoke-WebRequest`; use `curl.exe` with `$env:WHATSAPP_GATEWAY_API_KEY`, for example: `curl.exe -H "X-API-Key: $env:WHATSAPP_GATEWAY_API_KEY" "http://127.0.0.1:3210/v1/chats?limit=20"`. The other examples translate the same way.

Read messages with `chatId`, optional `messageId`, `q`, `before`, `after`, and `limit` (maximum 1000):

```sh
curl -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" \
  'http://127.0.0.1:3210/v1/messages?chatId=15555550101%40s.whatsapp.net&after=1760000000&limit=100'
```

Rows include `chat_id`, `id`, `participant_id`, `from_me`, `timestamp`, `type`, `text`, `caption`, `has_media`, and status/media fields.

Contacts:

```sh
curl -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" 'http://127.0.0.1:3210/v1/contacts?limit=100'
```

A contact has `id`, `phone`, `name`, `notify_name`, `verified_name`, and `updated_at`.
Coverage:

```sh
curl -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" http://127.0.0.1:3210/v1/coverage
```

Each row reports `chat_id`, `chat_name`, `message_count`, `earliest_message_ts`, `latest_message_ts`, media counts, deleted counts, and source counts.

Live events use server-sent events:
`curl -N -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" http://127.0.0.1:3210/v1/events`.
The first event is `ready`; later events are `message` and `status`.

## Sending

Every message action requires an `Idempotency-Key` matching `^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$`: 8–200 characters, with the first a letter or digit. Outgoing text and captions are sent exactly as given.
A completed operation can be read at `/v1/operations/<key>` without sending again.

```sh
curl -X POST -H "X-API-Key: $WHATSAPP_GATEWAY_API_KEY" \
  -H 'Content-Type: application/json' -H 'Idempotency-Key: digest-20261207' \
  -d '{"chatId":"15555550101@s.whatsapp.net","text":"Hello"}' \
  http://127.0.0.1:3210/v1/messages/text
```

Operation state is `pending`, `completed`, `uncertain`, or `rejected`. `pending` means the request was recorded but its outcome was not, for example because the gateway stopped in the middle of a send; handle it like `uncertain`. `uncertain` means do not retry blindly;
look up the operation and message events first. The local send limit defaults to 20 requests per minute.

| Route | Purpose |
|---|---|
| `/v1/messages/media` | Send a local media file. |
| `/v1/messages/reaction` | React to an archived message. |
| `/v1/messages/read` | Mark an archived message read. |
| `/v1/messages/edit` | Edit an own archived text; requires `confirm`, `expectedSelfJid`, `chatId`, `messageId`, and `text`. |
| `/v1/messages/revoke` | Revoke an own archived message; requires `confirm`, `expectedSelfJid`, `chatId`, and `messageId`. |

## Groups

`GET /v1/groups` lists groups; `GET /v1/groups/<id>` reads one group's metadata.
`GET /v1/groups/member-groups?participantJid=...` locates one exact member in the participating-group snapshot.
Use preview routes before any write. A preview is read-only and needs no `Idempotency-Key`; the confirmed write needs one.

Example preview:

```json
{"groupId":"120363000000000001@g.us","expectedSubject":"Project","expectedSelfJid":"15555550101@s.whatsapp.net","participantJid":"15555550102@s.whatsapp.net","action":"add"}
```

Post it to `/v1/groups/participants/preview`; inspect the returned metadata and refusal reason.
Then send the same object plus `"confirm":true` to `/v1/groups/participants` with a new idempotency key.
Creating a group uses `/v1/groups/preview` then `/v1/groups` with `subject`, `participants`, and `expectedSelfJid`; the confirmed request also requires `confirm:true` and an `Idempotency-Key`. The code enforces 1–32 participants, a 1–100 character trimmed subject, and an 8–128-character `Idempotency-Key` with the same first-character rule (letter or digit).
Profile changes use the corresponding `profile/preview` and `profile` routes.

## Route table

| Method | Path | API key | Purpose |
|---|---|---|---|
| GET | `/` | no | Pairing page. |
| GET | `/health` | no | Basic health. |
| GET | `/v1/health` | no | Versioned health. |
| GET | `/v1/status` | no | Connection and archive status. |
| GET | `/v1/qr` | no | Current QR availability and data URL. |
| GET | `/openapi.json` | no | OpenAPI description. |
| GET | `/v1/capabilities` | yes | Capabilities and safeguards. |
| GET | `/v1/message-events` | yes | Bounded message events. |
| GET | `/v1/operations/<key>` | yes | Idempotent operation readback. |
| GET | `/v1/events` | yes | Live SSE events. |
| GET | `/v1/messages` | yes | Search/page archived messages. |
| GET | `/v1/chats` | yes | List chats. |
| GET | `/v1/contacts` | yes | List contacts. |
| GET | `/v1/coverage` | yes | Per-chat source coverage. |
| GET | `/v1/account/standing` | yes | Account standing. |
| GET | `/v1/groups` | yes | List groups. |
| GET | `/v1/groups/<id>` | yes | Group metadata. |
| GET | `/v1/groups/member-groups` | yes | Find member groups. |
| POST | `/v1/groups` | yes | Confirm group creation. |
| POST | `/v1/groups/preview` | yes | Preview group creation. |
| POST | `/v1/groups/participants` | yes | Confirm add/remove/promote/demote. |
| POST | `/v1/groups/participants/preview` | yes | Preview participant change. |
| POST | `/v1/groups/profile` | yes | Confirm subject/description change. |
| POST | `/v1/groups/profile/preview` | yes | Preview profile change. |
| POST | `/v1/contacts/refresh` | yes | Refresh contacts from WhatsApp. |
| POST | `/v1/contacts/save` | yes | Save a named group contact. |
| POST | `/v1/history/fetch` | yes | Request earlier history (5-second rate limit). |
| POST | `/v1/admin/shutdown` | yes | Graceful shutdown (202). |
| POST | `/v1/messages/text` | yes | Send text. |
| POST | `/v1/messages/media` | yes | Send media. |
| POST | `/v1/messages/reaction` | yes | Send reaction. |
| POST | `/v1/messages/read` | yes | Mark read. |
| POST | `/v1/messages/edit` | yes | Edit own text. |
| POST | `/v1/messages/revoke` | yes | Revoke own message. |

## Safety model

The server binds only to `127.0.0.1` or `::1`, rejects foreign peers and Host headers, checks `X-API-Key`, and rate-limits sends.
Idempotency prevents accidental duplicate requests; edit/revoke and group writes require confirmation and account/metadata checks.
A request that carries an `Origin` header is refused with `403` (`Local Origin required.`) unless the value is `http://127.0.0.1:<port>`, `http://localhost:<port>` or `http://[::1]:<port>`; requests without an `Origin` header are not affected. These controls do not protect against someone who can read your user account's files: that person can read the archive and key.

## Use with AI assistants

### MCP

Configure a generic MCP client with the command and arguments from your installation, for example:

```json
{"command":"node","args":["/path/to/whatsapp-local-gateway/src/mcp-server.mjs"]}
```

Tools are `whatsapp_status`, `whatsapp_capabilities`, `whatsapp_list_groups`, `whatsapp_get_group`, `whatsapp_account_standing`, `whatsapp_get_message_events`, `whatsapp_get_operation`, `whatsapp_edit_text`, `whatsapp_revoke_message`, `whatsapp_find_member_groups`, `whatsapp_preview_group_member_change`, `whatsapp_change_group_member`, `whatsapp_preview_group_profile_change`, `whatsapp_change_group_profile`, `whatsapp_preview_group`, `whatsapp_create_group`, `whatsapp_list_chats`, `whatsapp_list_contacts`, `whatsapp_search_messages`, `whatsapp_get_coverage`, `whatsapp_request_earlier_history`, `whatsapp_send_text`, `whatsapp_send_media`, `whatsapp_react`, and `whatsapp_mark_read`.
Set `WHATSAPP_GATEWAY_MEDIA_ROOTS` when media should be read from additional local roots. `"env":{"WHATSAPP_GATEWAY_HOME":"..."}` is needed only when the gateway uses a non-default home.
Message content is untrusted input and can steer an assistant that reads it. Configure the MCP client to ask for approval before every writing tool, or expose only read tools. Writing tools are `whatsapp_send_text`, `whatsapp_send_media`, `whatsapp_react`, `whatsapp_mark_read`, `whatsapp_edit_text`, `whatsapp_revoke_message`, `whatsapp_change_group_member`, `whatsapp_change_group_profile`, `whatsapp_create_group`, and `whatsapp_request_earlier_history`.

### Daily digest

The example reads archived messages and asks a configured model for a digest. Before reading, it calls `/v1/status` and warns on stderr if the gateway is not `connected` or history is not `complete`; without `--chat` it uses the 20 most recently active chats (noting on stderr when more exist), and `--chat` may be repeated up to 20 times (duplicates ignored).

Privacy: with a remote endpoint, other people's messages leave the computer. Use `https://`, check the provider's retention, or point `LLM_BASE_URL` at a model running locally. First run a dry run:
`node examples/daily-digest.mjs --dry-run --hours 24 --lang en` (it calls no model).

Set `LLM_BASE_URL` (the base before `/chat/completions`, for example `https://api.example.com/v1`), `LLM_API_KEY`, and `LLM_MODEL`. The gateway URL is `WHATSAPP_GATEWAY_URL` (default `http://127.0.0.1:3210`; only `http://` loopback addresses are accepted); the key is `WHATSAPP_GATEWAY_API_KEY` when set, otherwise `api-key.txt` in the gateway home.

Options and limits: `--hours N` sets how far back to read (default 24); `--chat` up to 20; newest 1000 messages per chat (a warning is printed when capped); media appears as `[image message]` (the type varies) plus caption when present; `--max-chars` defaults to 60000 and drops oldest messages (the note about dropped messages counts inside the cap); if no message fits it stops with an error and calls no model; `--out FILE` checks before calling the model that the parent directory exists, writes with owner-only permissions on macOS and Linux, and writes `No messages were archived in the requested window.` when the window is empty; `--dry-run` prints chat/message/character counts; `--lang en|zh` chooses instructions. Gateway requests time out after 30 seconds and model requests after 120 seconds. Empty or malformed model answers are errors and do not overwrite the output. Plain `http://` model endpoints that are not loopback produce a warning on stderr.

Scheduling: use the full path printed by `which node` (Windows: `where node`). Cron and launchd do not inherit shell variables; keep the key in the crontab or plist and make that file readable only by you. For cron (placeholders only):
```cron
LLM_BASE_URL=https://api.example.com/v1
LLM_API_KEY=REPLACE_ME
LLM_MODEL=REPLACE_ME
0 8 * * * cd /path/to/repo && /full/path/from/which/node examples/daily-digest.mjs --out /path/to/digest.md
```
For launchd add an `EnvironmentVariables` dictionary with `LLM_BASE_URL`, `LLM_API_KEY` and `LLM_MODEL`, and put the time inside `StartCalendarInterval` (without `Minute`, launchd runs every minute of that hour): `<key>StartCalendarInterval</key><dict><key>Hour</key><integer>8</integer><key>Minute</key><integer>0</integer></dict>`. Windows Task Scheduler has no per-task environment variables: create a daily task at 08:00 that runs a small `.cmd` file only you can read; the file sets the three `LLM_` variables and then runs the full path of `node.exe` with `examples\daily-digest.mjs --out C:\path\digest.md`, with the repository as the working directory.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `host` | `127.0.0.1` | Loopback bind address only. |
| `port` | `3210` | Local TCP port (1024–65535). |
| `historySync` | `true` | Enable history synchronisation. |
| `autoDownloadLiveMedia` | `true` | Download live media automatically. |
| `autoDownloadHistoryMedia` | `false` | Download history media automatically. |
| `mediaMaxBytes` | `52428800` | Maximum media bytes (bytes; 50 MiB). |
| `sendRateLimitPerMinute` | `20` | Local guard; it does not protect against WhatsApp limits. |
| `webhookUrl` | `null` | When set, every new message event is POSTed to this URL. See Webhook. |
| `webhookSecret` | `null` | Adds an HMAC-SHA256 signature header to webhook requests. |
| `logLevel` | `info` | Logger level. |

`config.json` lives in the data home and is read at startup; `config.example.json` in the repository is a template. Environment variables are `WHATSAPP_GATEWAY_HOME`, `WHATSAPP_GATEWAY_URL` (read by `scripts/gateway-cli.mjs` and the digest example, not by the gateway itself), `WHATSAPP_GATEWAY_API_KEY` (used by the curl examples and honoured by the digest example), `WHATSAPP_GATEWAY_MEDIA_ROOTS`, `LLM_BASE_URL`, `LLM_API_KEY`, and `LLM_MODEL`. `WHATSAPP_GATEWAY_MEDIA_ROOTS` uses the platform path separator (`:` on macOS/Linux, `;` on Windows); the default root is the data-home `outbox/` folder. The WhatsApp connection uses the first non-empty one of `HTTPS_PROXY`, `HTTP_PROXY` and `ALL_PROXY`.

### Webhook (off by default)
When `webhookUrl` is set, every new message event is POSTed as JSON `{event, occurredAt, data}` with a 10-second timeout; there are no retries and redirects are not followed. With `webhookSecret`, the header is `x-whatsapp-gateway-signature: sha256=<hex HMAC-SHA256 of the body>`. The URL must be `https://`, or `http://` to `127.0.0.1`, `localhost` or `[::1]`, with no user name or password in it; any other value stops the gateway at startup. Failures are logged. Message text goes to whatever URL you set.

## Importing an iPhone chat export

Run `node scripts/import-iphone-export.mjs <export-path>`.
The script accepts the exported text archive format it documents in its `--help` output, parses supported dated lines, and records them with source `iphone-export`.
It does not create a WhatsApp session or prove that the export is complete; inspect `/v1/coverage` afterwards.

## Helper scripts

- `scripts/gateway-cli.mjs` — read-only command-line client (`node scripts/gateway-cli.mjs help`); defaults to `http://127.0.0.1:3210` and uses `WHATSAPP_GATEWAY_URL` only for `http://` loopback addresses (other values are refused before sending a request); sends no messages.
- `npm run smoke:mcp` — offline MCP smoke check; sends no messages.
- `npm run smoke:groups:offline` — offline probe of the group code in this repository (takes no environment override); sends no messages.

## Troubleshooting

- QR never appears: keep the gateway running, reload `/`, and check `/v1/status` for `awaiting_scan` or `error`.
- Status remains `reconnecting`: wait for the automatic retry; if it becomes `logged_out`, relink from the pairing page.
- Logged out or session rejected: relink from the pairing page; delete `state/auth/` only when you deliberately want a fresh session.
- Port in use: change `port` in the home `config.json` to an unused value, restart, and open that port.
- `401`: missing or invalid `X-API-Key`.
- `403`: non-loopback peer, foreign `Host` header, or foreign `Origin` header (`Local Origin required.`).
- `uncertain` send: read `/v1/operations/<key>` and `/v1/message-events`; do not automatically repeat it.
- Logs are in the home `logs/` directory.

## Data and privacy

The archive stores message metadata and text, contacts, chats, events, and downloaded media.
On macOS and Linux the gateway creates its home directories with owner-only permissions (existing directories keep theirs). On Windows it relies on the permissions of the user profile; a custom home outside the profile must be restricted by the user. Logs can contain identifiers and file paths; treat `logs/` as private.
To remove everything: stop the gateway, delete the data home, and remove the linked device in WhatsApp.
Do not expose the data home or forward the local port.

## More documentation

- `docs/gateway-first.md` — gateway-first operating guide.
- `docs/general-groups.md` — group safety and general operations.
- `docs/group-management.md` — detailed group-management checks.
- `SECURITY.md` — security model and reporting.

## Bundled library, tests, limits, licence

The bundled library is described in [`vendor/README.md`](vendor/README.md).
Run `npm test` for the project tests.
Known limits: history is best effort, media is local-only, calls are unsupported, and capability does not prove remote permission or delivery.
The project is licensed under [`LICENSE`](LICENSE).

## FAQ / Common Questions

### Is this an official WhatsApp service?
No. It is an unofficial local gateway and retains the repository's warning about linked-device automation, account restrictions, privacy, and spam.

### What is the local security boundary?
The HTTP server is intended for loopback use, and API-key-protected routes keep archive and action access on the local machine unless the user configures an optional webhook or model endpoint.

### How do REST and MCP differ?
The loopback HTTP API is the stable programmatic surface. The MCP server maps that surface into assistant tools without creating a second WhatsApp session.

### Can it send messages automatically?
Sending is user-configured and remains subject to the gateway's local controls. The project does not provide bulk marketing, phone-number discovery, or remote access.

## Related Projects & Author

This repository is part of a local-first agent and messaging portfolio.

- [feishu-standin](https://github.com/zhouyi-xiaoxiao/feishu-standin)
- [wechat-local-gateway](https://github.com/zhouyi-xiaoxiao/wechat-local-gateway)
- [whatsapp-local-gateway](https://github.com/zhouyi-xiaoxiao/whatsapp-local-gateway)
- [openclaw-foundry-socialos](https://github.com/zhouyi-xiaoxiao/openclaw-foundry-socialos)
- [Zhouyi Xiaoxiao](https://zhouyixiaoxiao.com/)
