# Changelog

## Unreleased

### Security

- The routes that need no API key now answer an internal failure with status `500` and one fixed sentence. Up to 1.1.1, `/v1/status` returned the database's error text when the archive could not be read, and `/` returned a local file path when `public/index.html` was missing. The log still has the kind of error.

## 1.1.1

### Security

- Errors are no longer written to `logs/gateway.log` as they are. Up to 1.1.0 the log hid an error's message but still wrote its stack trace, which repeats the message, and its other properties. That could put URLs, host names, file paths, phone numbers or a whole message object into the log. Now the log has `err.type` and, where there is one, a known error code, an HTTP status and `err.at`, the line of the gateway's own code. This covers every error the gateway logs, including startup and crashes. For a request the WhatsApp server refused, the log can have the status, a name from a fixed list or `other`, and a waiting time of at most seven days. Log files written by earlier versions are not changed.
- `/v1/status`, which needs no API key, no longer shows error text. `lastDisconnectReason` is a reason from a fixed list or `other`. `lastError` is one of the gateway's own fixed sentences, such a reason, `Connection closed (<code>)` or `WhatsApp initialization failed (<kind>)`. If the archive database could not be read, 1.1.1 still returned the database's error text.

### Changed

- The `media.download_failed` event has a short label in `error`, for example `TypeError ENOTFOUND`, instead of the error text.
- The log lines for a failed media download and a failed HTTP request no longer contain the message id or the request path. The HTTP line has `route`, with a placeholder for ids.

## 1.1.0

Upgrade notes, including how to go back: [`docs/upgrade-1.1.0.md`](docs/upgrade-1.1.0.md).

### Fixed

- The connection no longer drops about every 50 minutes with `Stream Errored (ack)`. WhatsApp now delivers contacts' status updates in a form the old library never acknowledged, and the server closed the connection for it ([Baileys #2858](https://github.com/WhiskeySockets/Baileys/issues/2858)). The library acknowledges them since 7.0.1.
- A stream error without a code is now treated as an ordinary dropped connection (`408`) and reconnected with the usual backoff. It used to be reported as a rejected session (`500`, `session_error`).
- `lastError` in `/v1/status` shows the same cleaned text as `lastDisconnectReason` after a dropped connection, instead of the raw error message.

### Security

- Baileys 7.0.0-rc14 is replaced by 7.2.4. Six published advisories cover versions up to 7.0.1, three of them rated high: [GHSA-xq6x-f65q-gm4j](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-xq6x-f65q-gm4j), [GHSA-mchp-4q3r-rw7m](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-mchp-4q3r-rw7m), [GHSA-mpch-h3qj-2v56](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-mpch-h3qj-2v56), [GHSA-j837-5w38-8ccf](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-j837-5w38-8ccf), [GHSA-cwvh-p3gm-x27q](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-cwvh-p3gm-x27q), [GHSA-6v5f-rv4q-qmqr](https://github.com/WhiskeySockets/Baileys/security/advisories/GHSA-6v5f-rv4q-qmqr).
- A "please resend" request is only answered with a message this account sent. In 1.0.0 a contact could make the gateway send a received message back as its own.
- The old library printed Signal session keys to standard output when a session was replaced. If you redirected the output of 1.0.0 to a file, delete that file.
- `@modelcontextprotocol/client`, `@modelcontextprotocol/server`, `adm-zip`, `zod`, `ws` and `cross-spawn` are updated to versions without a known advisory. `npm audit` reported 10 vulnerabilities for 1.0.0 (1 critical, 6 high, 3 moderate) and reports none for 1.1.0 (checked on 2026-12-24).

### Changed

- Baileys comes from npm, pinned to one version. The `vendor/` directory with the patched build is gone.
- The log line for a dropped connection contains `reason`, `connectedForMs` and, when the server missed an acknowledgement, `missingAckClass`. The values of `reason` and `missingAckClass` come from a fixed list; ids, phone numbers and message text are not logged there. The `transportError` object, which could carry text from the error, is removed.
- `sharp` is a direct dependency. Baileys no longer installs it by itself, and without it images are sent without a preview.

### Added

- `sim/`: a fake WhatsApp server for offline tests. It reproduces the 50-minute drop with 1.0.0, and compares what two versions send.

## 1.0.0

First public release.
