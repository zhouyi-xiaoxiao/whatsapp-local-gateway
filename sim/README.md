# Offline simulation

Runs the real gateway and the real Baileys code against a fake WhatsApp server in the same process. Only the WebSocket client and the Noise encryption layer are replaced; connections to other computers are refused. Accounts, keys and groups are made up.

| Command | What it does |
|---|---|
| `node sim/run.mjs <gateway-dir> [seconds] [strict]` | Delivers contact statuses and shows whether they are answered and whether the server closes the connection. The 50 minutes of the real server are shortened to 1.5 seconds. `strict` is the worst case, in which one status counts as unanswered. |
| `node sim/actions.mjs <gateway-dir> [server-dir]` | Performs every message and group action and prints what the recipient decrypted. |
| `node sim/roundtrip.mjs <old-dir> <new-dir>` | Runs two versions alternately on one login directory. |

`<gateway-dir>` is a checkout with its dependencies installed. To compare with release 1.0.0:

```sh
git worktree add ../gateway-1.0.0 ef69cf2
(cd ../gateway-1.0.0 && npm ci)
node sim/run.mjs ../gateway-1.0.0
node sim/run.mjs .
```

The fake server is a model built from public issue reports. It shows how the gateway reacts; it does not prove how the real server behaves.

The test suite can run the same alternation: `OLD_GATEWAY_DIR=../gateway-1.0.0 npm test`.

`test/fixtures/actions-1.0.0.json` is the output of `sim/actions.mjs` for release 1.0.0. The test suite compares the current version with it.
