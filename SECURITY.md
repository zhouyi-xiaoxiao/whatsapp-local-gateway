# Security policy

## Private reporting

Please use GitHub's **Report a vulnerability** feature for private reports. Do not open a public issue with exploitable details. Include a minimal reproduction, affected version, platform, and whether the issue requires local filesystem access.

## Supported versions

Only the latest released version is supported. Upgrade before investigating a report on an older checkout.

## What counts as a vulnerability

Report issues that allow another local user or a web page to:

- reach the HTTP API despite the loopback, `Host` and `Origin` checks;
- read or exfiltrate `api-key.txt` or other gateway secrets;
- read archived messages without the API key;
- send, edit, revoke, or change groups without the API key or required confirmation;
- bypass idempotency, operation-state, or rate-limit safeguards in a way that causes an unintended action;
- make the gateway send archive content to a destination the user did not configure.

The server must remain bound to `127.0.0.1` or `::1`; it rejects other configured hosts. Each request is checked in order: the peer address must be loopback (`127.0.0.1`, `::1`, or IPv4-mapped loopback); the `Host` header must be `127.0.0.1:<port>`, `localhost:<port>`, or `[::1]:<port>`; and if an `Origin` header is present it must be `http://127.0.0.1:<port>`, `http://localhost:<port>`, or `http://[::1]:<port>` (otherwise the gateway answers `403` `Local Origin required.`, while requests without `Origin` are unaffected).

## Not vulnerabilities in this project

WhatsApp account restrictions, bans, Terms-of-Service decisions, protocol changes, QR expiry, and remote service outages are not gateway vulnerabilities. They should be reported as operational issues with logs redacted.

## User hardening checklist

- Never forward or proxy port `3210` to a LAN, VPN, tunnel, or public address.
- Keep the gateway home directory owner-only; it contains unencrypted messages, auth state, logs, and `api-key.txt`.
- Do not paste logs, screenshots, QR data URLs, or status payloads publicly without checking for personal message content and identifiers.
- Do not run the gateway on a computer you share with people you do not trust. A separate operating-system account protects the files on disk, not the keyless loopback routes described below.
- Keep `WHATSAPP_GATEWAY_MEDIA_ROOTS` and imported files limited to directories you intend the gateway to read.
- Leave `webhookUrl` unset unless you run the receiver yourself. It must be `https://`, or `http://` to `127.0.0.1`, `localhost` or `[::1]`, with no user name or password in it; any other value stops the gateway at startup, and redirects are not followed. When it is set, message content is sent to that URL; set `webhookSecret` and verify the `x-whatsapp-gateway-signature` header (`sha256=` followed by the hex HMAC-SHA256 of the request body) in the receiver.
- Stop the process before copying or deleting its state.
- To rotate the key, stop the gateway and delete `api-key.txt`; the next start generates a new random key. Update every script and MCP client that used the old one. Never print the key in a bug report.
- Remove the linked device from WhatsApp when retiring the gateway.

## Data handling

On macOS and Linux the gateway creates its home directories owner-only; existing directories keep their permissions. On Windows it relies on the user profile's permissions, so a custom home outside the profile must be restricted by the user. Logs can contain masked account ids. Lines written by 1.1.0 or earlier stay in the same file after an upgrade and can also contain URLs, phone numbers, file paths or a whole message. The archive and downloaded media are unencrypted on disk. API-key authentication protects HTTP routes, not the files themselves. Anyone holding the API key can read the archive, send messages and stop the gateway (`POST /v1/admin/shutdown` answers `202` before the process has exited). The project does not promise deletion from WhatsApp servers; deleting the local home removes only the local copy.

## What local users and programs can see without the key

These routes need no key: `/`, `/health`, `/v1/health`, `/v1/status`, `/v1/qr`, and `/openapi.json`. They expose the pairing page, process health, connection state and uptime, the status timestamps, a fixed description of the last error, archive counts, masked account id and history state, the OpenAPI description, and (while waiting for a scan) the live pairing QR. If the gateway fails while answering one of them, the reply is a fixed sentence; up to 1.1.1 it could contain the database's error text or a local file path. Any user or program on the same computer can read them, including the pairing QR whenever the gateway is waiting for a scan (at first start, or after the link expires). Do not run or pair the gateway on a computer you share with people you do not trust, and after pairing confirm that the masked account id in `/v1/status` is yours.

## Assistants and model endpoints

The daily-digest example sends other people's messages to the model endpoint you configure. With a remote endpoint those messages leave the computer: use `https://`, check the provider's retention policy, or use a local model. Message content is untrusted input; an assistant connected through MCP can be steered by a message it reads. Require approval in the MCP client for every tool that writes, or expose only the read tools.
