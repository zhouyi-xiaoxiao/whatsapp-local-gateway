// General single-group operations. No invitations, private messages or introductions.
import { upstreamStatusCode } from './errors.mjs';

function fail(message, status = 400) { const error = new Error(message); error.httpStatus = status; throw error; }
const normalize = (id) => typeof id === 'string' ? id.replace(/:\d+@/, '@') : '';
export function participantJid(value) {
  if (typeof value !== 'string') fail('Each participant must be an explicit international phone number or personal JID.');
  if (/^\+?[1-9]\d{5,14}$/.test(value)) return `${value.replace(/^\+/, '')}@s.whatsapp.net`;
  if (/^[1-9]\d{5,14}@s\.whatsapp\.net$/.test(value) || /^[1-9]\d{5,19}@lid$/.test(value)) return value;
  fail('Invalid participant: use international digits or a personal PN/LID JID, not names, devices or groups.');
}
export function validateGroupRequest(body, { create = false, key } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('Group request must be an object.');
  if (Object.keys(body).some((key) => !['subject', 'participants', 'expectedSelfJid', 'confirm'].includes(key))) fail('Unexpected group request field.');
  if (typeof body.subject !== 'string' || body.subject !== body.subject.trim() || [...body.subject].length < 1 || [...body.subject].length > 100 || /[\x00-\x1f\x7f]/.test(body.subject)) fail('subject must be 1..100 characters, trimmed and without control characters.');
  if (!/^[1-9]\d{5,14}@s\.whatsapp\.net$/.test(body.expectedSelfJid || '')) fail('expectedSelfJid must be the exact linked account phone JID.');
  if (!Array.isArray(body.participants) || body.participants.length < 1 || body.participants.length > 32) fail('participants must contain 1..32 explicit entries.');
  if ('confirm' in body && typeof body.confirm !== 'boolean') fail('confirm must be boolean.');
  if (create && body.confirm !== true) fail('Explicit confirm:true is required to create a group.');
  if (create && (typeof key !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,127}$/.test(key))) fail('A stable Idempotency-Key of 8..128 characters is required.');
  const participants = [...new Set(body.participants.map(participantJid))].filter((jid) => jid !== body.expectedSelfJid).sort();
  if (!participants.length) fail('At least one non-self participant is required.');
  return { subject: body.subject, participants, expectedSelfJid: body.expectedSelfJid, ...(create ? { confirm: true } : {}) };
}
function assertAccount(gateway, expected) {
  gateway.ensureConnected();
  const user = gateway.socket?.user || gateway.socket?.authState?.creds?.me;
  if (normalize(user?.id) !== expected) fail('Gateway account mismatch or unavailable identity; expectedSelfJid must match the linked account.', 409);
}
export function previewGroup(gateway, request) {
  assertAccount(gateway, request.expectedSelfJid);
  return { ok: true, dryRun: true, created: false, ...request, registrationVerified: false,
    aliasResolutionPending: request.participants.some((id) => id.endsWith('@lid')),
    effects: [], note: 'Local validation only. Creation rechecks account, registration and aliases; preview is not creation or membership evidence.' };
}
async function resolveParticipants(gateway, request) {
  const socket = gateway.socket;
  const resolved = new Map();
  const selfAliases = new Set([request.expectedSelfJid, normalize(socket.user?.lid)].filter(Boolean));
  for (const input of request.participants) {
    if (selfAliases.has(input)) continue;
    let pn = input;
    if (pn.endsWith('@lid')) {
      pn = normalize(await socket.signalRepository?.lidMapping?.getPNForLID?.(input));
      if (!/^[1-9]\d{5,14}@s\.whatsapp\.net$/.test(pn)) fail(`Cannot unambiguously resolve participant ${input}; supply the verified phone JID.`);
    }
    if (pn === request.expectedSelfJid) continue;
    const matches = await socket.onWhatsApp(pn);
    if (!Array.isArray(matches) || matches.length !== 1 || matches[0]?.exists !== true || normalize(matches[0]?.jid) !== pn) fail(`Participant ${input} is unregistered or ambiguous; no group created.`);
    const match = matches[0];
    const aliases = new Set([pn, input, normalize(match.lid)].filter(Boolean));
    const lid = normalize(await socket.signalRepository?.lidMapping?.getLIDForPN?.(pn));
    if (lid) aliases.add(lid);
    if ([...aliases].some((id) => selfAliases.has(id))) continue;
    // PN is the canonical send identity. A conflicting alias map is refused, never guessed.
    for (const [otherPn, other] of resolved) {
      if (otherPn !== pn && [...aliases].some((id) => other.aliases.has(id))) fail('Conflicting phone/LID identities; resolve participants manually.');
    }
    const entry = resolved.get(pn) || { jid: pn, aliases: new Set() };
    for (const alias of aliases) entry.aliases.add(alias);
    resolved.set(pn, entry);
  }
  if (!resolved.size) fail('No non-self registered participants remain.');
  return [...resolved.values()];
}
export async function createGroup({ gateway, db, request, key, enforceRate }) {
  let reservation;
  try {
    reservation = db.reserveOutboundRequest(key, 'general-group-create', request, () => {
      assertAccount(gateway, request.expectedSelfJid);
      enforceRate();
    });
  } catch (error) {
    if (/Idempotency-Key was already used/.test(error.message)) error.httpStatus = 409;
    throw error;
  }
  if (reservation.state === 'completed') return { ...reservation.result, idempotentReplay: true };
  if (reservation.state !== 'new') fail(`Group key is ${reservation.state}; do not retry with a new key. Reconcile existing groups manually.`, 409);
  let creationStarted = false;
  let result;
  try {
    const participants = await resolveParticipants(gateway, request);
    assertAccount(gateway, request.expectedSelfJid);
    creationStarted = true;
    const created = await gateway.socket.groupCreate(request.subject, participants.map((entry) => entry.jid));
    if (!/^\d+(?:-\d+)?@g\.us$/.test(created?.id || '')) fail('Creation uncertain: no valid group ID returned. Do not retry.', 502);
    result = { ok: true, created: true, groupId: created.id, subject: request.subject, selfJid: request.expectedSelfJid,
      participantJids: participants.map((entry) => entry.jid), state: 'needs_verification', membershipVerified: false,
      members: [], missing: [], invitationRequired: false, messagesSent: false };
    // Persist the ID before any further await. A failed metadata read must never permit recreation.
    db.completeOutboundRequest(key, result);
    try {
      const metadata = await gateway.readGroupMetadata(result.groupId);
      if (metadata?.id !== result.groupId || !Array.isArray(metadata?.participants)) throw new Error('Metadata identity or participants unavailable.');
      const ids = new Set(metadata.participants.flatMap((entry) => [entry.id, entry.phoneNumber, entry.lid]).map(normalize).filter(Boolean));
      result.observedSubject = metadata.subject ?? null;
      const creatorAliases = [request.expectedSelfJid, normalize(gateway.socket.user?.lid)].filter(Boolean);
      result.creatorPresent = creatorAliases.some((id) => ids.has(id));
      result.subjectVerified = metadata.subject === request.subject;
      result.members = participants.map((entry) => ({ jid: entry.jid, present: [...entry.aliases].some((id) => ids.has(id)) }));
      result.missing = result.members.filter((entry) => !entry.present).map((entry) => entry.jid);
      result.membershipVerified = result.missing.length === 0 && result.creatorPresent && result.subjectVerified;
      result.state = result.membershipVerified ? 'verified' : result.missing.length ? 'partial_membership' : 'needs_verification';
      if (!result.creatorPresent || !result.subjectVerified) result.verificationError = 'Creator membership or group subject could not be confirmed; do not recreate.';
      result.invitationRequired = result.missing.length > 0;
      if (result.missing.length) result.note = 'Missing participants may need an invitation or manual action; no invitation or private message was sent. Do not recreate.';
    } catch (error) { result.verificationError = String(error.message).slice(0, 512); }
    db.completeOutboundRequest(key, result);
    return result;
  } catch (error) {
    if (result?.groupId) {
      // ID is still returned even if persistence itself fails. The reserved key remains blocked.
      return { ...result, state: 'needs_verification', membershipVerified: false, persistenceError: 'Could not finish recording the result; preserve this groupId and do not retry.' };
    }
    if (!creationStarted || [429, 463].includes(upstreamStatusCode(error))) db.markOutboundRejected(key, error);
    else db.markOutboundUncertain(key, error);
    throw error;
  }
}
export const groupRequestSchema = {
  type: 'object', additionalProperties: false, required: ['subject', 'participants', 'expectedSelfJid'],
  properties: {
    subject: { type: 'string', minLength: 1, maxLength: 100 },
    participants: { type: 'array', minItems: 1, maxItems: 32, items: { type: 'string', description: 'International phone number, phone JID or resolvable LID; never a group or name.' } },
    expectedSelfJid: { type: 'string', pattern: '^[1-9][0-9]{5,14}@s\\.whatsapp\\.net$' },
    confirm: { type: 'boolean' }
  }
};
