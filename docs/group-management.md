# Group management

Group administration is intentionally narrow: one group, one participant or one
profile field per request. The linked account must be connected and an
administrator of the target group. No invitations, private messages, or batches
are sent by these routes.

## Common request rules

All routes require the API key, reject unknown JSON fields, and require
`expectedSelfJid`, the linked account's phone JID, for example
`15555550102@s.whatsapp.net`. Routes that address an existing group also require
`groupId`, matching `^\d+(?:-\d+)?@g\.us$`, and `expectedSubject`, the exact
current subject (1–100 characters).

Execution requests also require `confirm: true` and an `Idempotency-Key` header.
The key must match `^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$` (8–200 characters, starting with an ASCII letter or digit).
Use the same key to read back a replay; never generate a replacement after an
uncertain result. Group creation enforces an `Idempotency-Key` of 8–128 characters matching `^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$` (first character a letter or digit).

## Create a group

Preview first. This validates the shape and linked account locally; it does not
query registration or create anything.

```sh
curl -X POST -H "x-api-key: $WHATSAPP_GATEWAY_API_KEY" \
  -H 'content-type: application/json' \
  --data '{"subject":"Project","participants":["15555550101@s.whatsapp.net"],"expectedSelfJid":"15555550102@s.whatsapp.net"}' \
  http://127.0.0.1:3210/v1/groups/preview
```

Participants are 1–32 explicit international numbers, phone JIDs, or resolvable
LIDs. Names, device JIDs and group JIDs are refused. The preview returns
`dryRun:true`, `registrationVerified:false`, `aliasResolutionPending`, and an
`effects` array; it is not membership evidence.

After checking the subject and every participant, send the same request with
`"confirm":true` and a fresh key to `POST /v1/groups`.

```json
{"subject":"Project","participants":["15555550101@s.whatsapp.net"],"expectedSelfJid":"15555550102@s.whatsapp.net","confirm":true}
```

The response contains `groupId`, `state`, `membershipVerified`, `members`,
`missing`, and `invitationRequired`. A missing participant may require manual
WhatsApp action; this gateway sends no invitation. Preserve the returned group id
and do not recreate if metadata verification fails.

## Change participants

Use `POST /v1/groups/participants/preview` with the common fields plus:

```json
{"participantJid":"15555550101@s.whatsapp.net","action":"add"}
```

`action` is exactly one of `add`, `remove`, `promote`, or `demote`. A participant must be one exact PN (`...@s.whatsapp.net`) or LID (`...@lid`). Names, device JIDs, and group JIDs are refused; a bare number is not accepted by this route (unlike group creation, which explicitly converts international digits to a phone JID). Preview returns `canExecute`,
`noOp`, `resolvedParticipantJid`, and `state` (`ready` or `no_change`).

Execute the identical body plus `confirm:true` at
`POST /v1/groups/participants`, with `Idempotency-Key`. The route refreshes
metadata, checks the linked account and admin role, applies one update, then
reads metadata again. A successful response should have `state:"verified"`,
`changed:true`, and `verified:true`; `needs_verification` means inspect before
retrying.

## Change subject or description

Preview with `POST /v1/groups/profile/preview`:

```json
{"groupId":"120363000000000001@g.us","expectedSubject":"Project","expectedSelfJid":"15555550102@s.whatsapp.net","field":"description","value":"Agenda"}
```

`field` is `subject` or `description`. Subjects are trimmed, non-empty, and at
most 100 characters without control characters. Descriptions are at most 2048
characters and reject unsupported control characters. Execute the same object
with `confirm:true` and an idempotency key at `/v1/groups/profile`.

A profile change is verified only when a fresh metadata read exactly equals the
requested value. `upstreamAccepted:true` alone is not proof.

## Refusals and what they mean

- `400`: malformed object, unknown field, invalid JID, subject/value limit,
  missing confirmation, or invalid idempotency key.
- `401`: missing or incorrect API key.
- `403`: linked account is not an administrator; self changes are forbidden;
  removing or demoting the owner is forbidden. The server-wide `403` cases
  (non-loopback peer, foreign `Host` or `Origin` header) are described in
  `gateway-first.md`.
- `404`: promote/demote target is not an exact current member.
- `409`: account or group subject changed, metadata is incomplete/ambiguous,
  PN/LID aliases conflict, an operation key is pending/rejected/uncertain, or
  the linked device changed.
- `429`: the gateway's outbound per-minute rate limit was reached.
- `502`/other upstream errors: creation or mutation outcome may be uncertain.
  Read the operation and group metadata; do not retry automatically.

A no-op (`state:"no_change"`) is a verified statement that the requested state
already held. It is not an error and does not call the upstream mutation.

## Verify afterwards

1. Save the returned operation key and any `groupId`.
2. Read `GET /v1/groups/<groupId>` and compare the exact subject and participant
   aliases.
3. For an execution response, check `state`, `changed`, `verified`, and any
   `verificationError`.
4. If the result is `needs_verification`, query again later and inspect
   `GET /v1/operations/<key>`; preserve the key and never create a second
   mutation.

All changes are single-target operations. The route deliberately refuses bulk
changes, invitations, and automatic retries so that a stale snapshot cannot
silently modify another group.
