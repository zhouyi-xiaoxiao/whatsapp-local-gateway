# Gateway-first operating model

This gateway is a local process with one owner for one linked WhatsApp session. Do not start a second copy against the same home directory.

## Start and pair

1. Run `npm start` in the repository.
2. Open `http://127.0.0.1:3210/` on the same computer.
3. In WhatsApp choose **Settings > Linked devices > Link a device**, then scan the QR shown by the page.
4. Check `GET /v1/status`; this route needs no key. The connection values are `starting`, `connecting`, `awaiting_scan`, `pairing`, `connected`, `reconnecting`, `disconnected`, `logged_out`, `error`, and `stopped`. After a refused or dropped connection the value can also be `client_outdated`, `connection_replaced`, `session_error`, `session_incompatible`, or `connection_rejected`; `recoveryAction` in the same response names the next step.
5. Continue only after `connection` is `connected`. A QR being visible is not proof that the session is connected.

`GET /health` and `/v1/health` are unauthenticated process checks. They report `ok`, `service`, `connection`, and `uptimeSeconds`.

## One process, one archive

The phone remains the primary WhatsApp account. WhatsApp servers relay the linked-device session to this gateway. Every script, MCP client, or browser on this computer calls the gateway's loopback HTTP API; clients do not open their own WhatsApp sessions.

```
phone <-> WhatsApp servers <-> gateway process <-> 127.0.0.1 API <-> scripts / MCP client
```

By default the gateway keeps its files in:

- macOS: `~/Library/Application Support/WhatsAppLocalGateway`
- Windows: `%LOCALAPPDATA%\WhatsAppLocalGateway`
- Linux and other Unix: `$XDG_STATE_HOME/whatsapp-local-gateway`, or `~/.local/state/whatsapp-local-gateway`

Set `WHATSAPP_GATEWAY_HOME` to use another home. Inside it, `state/auth` stores linked-session credentials, `state/gateway.sqlite` stores the archive, `state/media` stores downloaded media, `imports` stores import inputs, `snapshots` stores snapshots, `logs` stores logs, `config.json` stores persisted settings, `api-key.txt` stores the local API key, `gateway.pid` stores the process id, and `runtime-info.json` records host, port, and home.

## Archive first, then answer

Incoming events are written to SQLite before clients consume them. Read `/v1/chats`, then `/v1/messages?chatId=...`. Use `after`, `before`, `q`, `messageId`, and `limit` to keep reads bounded. Message rows are local observations; they do not prove that WhatsApp retained every historical message.

Use `GET /v1/coverage` to see per-chat source counts. Its note explicitly says that observed counts do not prove server-side completeness. If older messages are needed, call `POST /v1/history/fetch` with a JSON body of `chatId` (required), `count` (1–100, default 50) and optionally `anchorMessageId` (an archived message to fetch older messages from; without it the gateway picks an archived message of that chat itself), then wait for the resulting archive events. The chat needs at least one archived message with a timestamp. The endpoint returns `202`; it is rate limited to one request every five seconds.

Do not ask an assistant to infer missing history from a live screen. Have it cite the archived rows and label gaps or uncertain coverage.

## Read and monitor

All `/v1` routes except `/v1/health`, `/v1/status`, and `/v1/qr` require `X-API-Key`. `GET /v1/events` is server-sent events: the first frame is `event: ready`; subsequent `message` and `status` frames are emitted by the gateway. `GET /v1/message-events` reads bounded event records, optionally filtered by exact `chatId`, `messageId`, and `limit`.

`GET /v1/operations/<key>` reads the durable state of a send or group operation without sending again. Keep the exact `Idempotency-Key` used for the request. Possible outbound states include `completed`, `uncertain`, and rejected/error responses. A completed operation may be replayed safely; an uncertain one must be investigated from the operation record and archive before any human-authorized retry.

## Sending and shutdown

Every message action (`text`, `media`, `reaction`, `read`, `edit`, `revoke`) requires an `Idempotency-Key` matching `^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$`: 8–200 ASCII characters (letters, digits, dot, underscore, colon, or hyphen), starting with a letter or digit. The local send limit defaults to 20 requests per minute. Edit and revoke additionally require an exact archived own message, `expectedSelfJid`, and `confirm: true`.

Accepted means the local client accepted the request; it is not remote delivery proof. Check the response, then read `/v1/operations/<key>` and the archive or message events for durable evidence. Never change the key when checking a possibly uncertain operation.

For a clean stop, send `POST /v1/admin/shutdown` with the API key. The response is `202` with `{ "ok": true, "shuttingDown": true }`; wait for the process to exit before moving or deleting its home directory. This closes SSE clients and detaches message/status listeners.

## Boundaries

The server answers `403` in three cases, checked in this order: the peer address is not loopback (`Loopback access only.`); the `Host` header is not `127.0.0.1:<port>`, `localhost:<port>` or `[::1]:<port>` (`Local Host header required.`); an `Origin` header is present and is not `http://127.0.0.1:<port>`, `http://localhost:<port>` or `http://[::1]:<port>` (`Local Origin required.`). Requests without `Origin` are not affected. `/`, `/health`, `/v1/health`, `/v1/status`, `/v1/qr` and `/openapi.json` need no key, so any user or program on the same computer can read them; do not run or pair the gateway on a computer you share with people you do not trust. Keep `api-key.txt`, the SQLite archive, auth state, and logs private. The archive is unencrypted: anyone who can read your user account's files can read it regardless of the API key.


## A repeatable daily routine

1. Check `/v1/status` and record `connection` and `history.status`.
2. Read `/v1/coverage` before stating that a period is complete.
3. Fetch a bounded message window with `after` and `limit`.
4. If the archive has a gap, request earlier history and wait for events.
5. Give scripts the archived rows, not an unverified live-screen transcription.
6. For sends, keep the idempotency key and operation response together.
7. On shutdown, wait for the process to exit before copying or deleting files.

The gateway intentionally does not claim guaranteed full history, delivery, or remote effect.

The send-rate window is kept in memory, so a restart resets it. If the gateway stops in the middle of a send, the operation stays `pending`, a repeat with the same key is refused, and the right move is to read the operation and the archive, not to send again with a new key.
A local `completed` record means the gateway completed its local operation; it is not a promise that a recipient read it.
