# Upgrading from 1.0.0 to 1.1.0

## Do I have to scan the QR code again?

Normally not. 1.1.0 reads the login in `state/auth/` that 1.0.0 wrote. This was tested offline with made-up accounts: 1.0.0, 1.1.0, 1.0.0 and 1.1.0 ran one after the other on the same data directory, and each could decrypt new messages and send its own, in a direct chat and in a group. It has not been tested against the real WhatsApp servers with many different accounts.

You do have to scan again if WhatsApp has logged the device out in the meantime (`logged_out` in `/v1/status`).

## Upgrade

1. Stop the gateway (Ctrl-C, or `POST /v1/admin/shutdown`) and wait until the process has ended.
2. Copy the data directory somewhere safe. It contains your login and all messages, so keep the copy private.
3. In the repository, run `git pull` and `npm ci`. Node.js 24 or newer is required, as before.
4. Start the gateway with `npm start`.
5. Check `curl http://127.0.0.1:3210/v1/status`: `version` is `baileys-7.2.4` and `connection` is `connected`.

To confirm that the regular drop is gone, look at `connectedAt` in `/v1/status` after a few hours. If the connection still drops, `logs/gateway.log` has a line with `reason`, and `missingAckClass` if the server missed an acknowledgement.

## Going back

1. Stop the gateway.
2. `git checkout ef69cf2 && npm ci`
3. `npm start`

Keep the current data directory. Do not restore the login from the copy made before the upgrade unless the current one is damaged: encryption keys move on with every message, and with an older copy some messages can no longer be decrypted.

Going back also brings back the 50-minute drop and the security problems listed in the [changelog](../CHANGELOG.md).

## What is different afterwards

- Contacts' status updates arrive again. They are stored under the chat `status@broadcast`, their media is downloaded when `autoDownloadLiveMedia` is on, and they are sent to the webhook if you set one. Filter on `chat_id` if you do not want them.
- `state/auth/` grows. Baileys keeps a `.bak` copy of the files it rewrites, and writes one small `message-secret-*` file for each message that carries a secret, including messages from a history sync. A busy account can collect many thousands of these files. Do not delete them by hand while the gateway is running; 1.0.0 ignores them.
- Read and delivery receipts in direct chats now also create a `message.receipt` event.
- Media whose checksum does not match is rejected instead of saved.

## The three patches in the old bundled build

1.0.0 shipped Baileys 7.0.0-rc14 with three upstream pull requests applied. All three behaviours are in 7.2.4, and `test/library-upgrade.test.mjs` checks them:

| Pull request | Purpose | In 7.2.4 |
|---|---|---|
| [#2741](https://github.com/WhiskeySockets/Baileys/pull/2741) | Identify as `WIN_HYBRID` on Windows | Yes, merged |
| [#2749](https://github.com/WhiskeySockets/Baileys/pull/2749) | Acknowledge notifications before login | Yes; the pull request was closed, the same change is in the code |
| [#2765](https://github.com/WhiskeySockets/Baileys/pull/2765) | Show a new QR code when the server retires the old secret | Yes, through #3020 (7.2.0) |

## Why 7.2.4 and not 7.3.0

7.3.0 was published on 2026-12-22, two days before this change was prepared. Its release notes list new features (offer buttons, Bun support, poll votes), and no published advisory affects 7.2.4. The gateway needs none of the new features, so it uses the version that has been in use for longer.
