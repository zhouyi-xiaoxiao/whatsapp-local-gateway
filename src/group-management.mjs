// Single-group administration only. No invitations, messages, or implicit batches.
import { upstreamStatusCode } from './errors.mjs';

const PN = /^[1-9]\d{5,14}@s\.whatsapp\.net$/;
const LID = /^[1-9]\d{5,19}@lid$/;
const GROUP = /^\d+(?:-\d+)?@g\.us$/;
const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/;
const normalize = (value) => typeof value === 'string' ? value.replace(/:\d+@/, '@') : '';
const personal = (value) => PN.test(value) || LID.test(value);
const intersects = (a, b) => [...a].some((value) => b.has(value));
function fail(message, httpStatus = 400) { const error = new Error(message); error.httpStatus = httpStatus; throw error; }
function validateBase(body, options, extras) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('A single group-management object is required.');
  if (Object.keys(body).some((key) => !['groupId', 'expectedSubject', 'expectedSelfJid', 'confirm', ...extras].includes(key))) fail('Unexpected group-management field; batches are not supported.');
  if (typeof body.groupId !== 'string' || body.groupId.length > 200 || !GROUP.test(body.groupId)) fail('groupId must be an exact group JID.');
  if (typeof body.expectedSubject !== 'string' || !body.expectedSubject.trim() || [...body.expectedSubject].length > 100 || /[\x00-\x1f\x7f]/.test(body.expectedSubject)) fail('expectedSubject must be the exact current group name (1..100 characters).');
  if (typeof body.expectedSelfJid !== 'string' || !PN.test(body.expectedSelfJid)) fail('expectedSelfJid must be the exact linked account phone JID.');
  if ('confirm' in body && typeof body.confirm !== 'boolean') fail('confirm must be boolean.');
  if (options.execute && body.confirm !== true) fail('Explicit confirm:true is required.');
  if (options.execute && (typeof options.key !== 'string' || !KEY.test(options.key))) fail('A stable Idempotency-Key of 8..200 safe characters is required.');
  return { groupId: body.groupId, expectedSubject: body.expectedSubject, expectedSelfJid: body.expectedSelfJid,
    ...(options.execute ? { confirm: true } : {}) };
}
export function validateParticipantAction(body, { execute = false, key } = {}) {
  const base = validateBase(body, { execute, key }, ['participantJid', 'action']);
  if (typeof body.participantJid !== 'string' || !personal(body.participantJid)) fail('participantJid must be one exact personal PN/LID JID, not a name, number, device or group.');
  if (!['add', 'remove', 'promote', 'demote'].includes(body.action)) fail('action must be add, remove, promote or demote.');
  return { ...base, participantJid: body.participantJid, action: body.action };
}
export function validateProfileAction(body, { execute = false, key } = {}) {
  const base = validateBase(body, { execute, key }, ['field', 'value']);
  if (!['subject', 'description'].includes(body.field)) fail('field must be subject or description.');
  const limit = body.field === 'subject' ? 100 : 2048;
  if (typeof body.value !== 'string' || [...body.value].length > limit) fail(`value must be a string of at most ${limit} characters.`);
  if (body.field === 'subject' && (!body.value.trim() || body.value !== body.value.trim() || /[\x00-\x1f\x7f]/.test(body.value))) fail('subject must be nonempty, trimmed and without control characters.');
  if (body.field === 'description' && /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body.value)) fail('description contains unsupported control characters.');
  return { ...base, field: body.field, value: body.value };
}
function assertAccount(gateway, request, expectedSocket) {
  gateway.ensureConnected();
  const socket = gateway.socket;
  if (!socket || (expectedSocket && socket !== expectedSocket)) fail('Linked-device connection changed; no further action is allowed.', 409);
  const user = socket.user || socket.authState?.creds?.me;
  if (normalize(user?.id) !== request.expectedSelfJid) fail('Linked account does not match expectedSelfJid.', 409);
  return socket;
}
function indexMetadata(metadata, request, expectedSubject = request.expectedSubject) {
  if (!metadata || metadata.id !== request.groupId || !Array.isArray(metadata.participants)) fail('Group metadata identity or participants unavailable.', 409);
  if (metadata.subject !== expectedSubject) fail('Group subject changed; recheck the exact target before action.', 409);
  if (Number.isInteger(metadata.size) && metadata.size > metadata.participants.length) fail('Group metadata has an incomplete participant list.', 409);
  const entries = metadata.participants.map((participant) => {
    if (![null, undefined, 'admin', 'superadmin'].includes(participant.admin)) fail('Group participant role is unsupported or ambiguous.', 409);
    const aliases = new Set([participant.id, participant.jid, participant.phoneNumber, participant.lid].map(normalize).filter(personal));
    assertConsistentAliases(aliases);
    const jid = normalize(participant.id);
    if (!personal(jid) || !aliases.size) fail('Group participant identity is incomplete or unsupported.', 409);
    return { jid, aliases, admin: participant.admin ?? null };
  });
  const aliases = new Map();
  for (const entry of entries) for (const alias of entry.aliases) {
    if (aliases.has(alias)) fail('Ambiguous PN/LID identities in group metadata.', 409);
    aliases.set(alias, entry);
  }
  return { metadata, entries, aliases };
}
function assertConsistentAliases(aliases) {
  if ([...aliases].filter((id) => PN.test(id)).length > 1 || [...aliases].filter((id) => LID.test(id)).length > 1) {
    fail('Conflicting PN/LID aliases identify different people.', 409);
  }
}
function targetFromAliases(index, aliases) {
  assertConsistentAliases(aliases);
  const matched = new Set([...aliases].map((id) => index.aliases.get(id)).filter(Boolean));
  if (matched.size > 1) fail('Participant aliases identify multiple group members.', 409);
  return [...matched][0] || null;
}
function assertUnambiguousAbsence(index, aliases) {
  // A PN cannot prove absence among LID-only records (and vice versa).
  const hasPn = [...aliases].some((id) => PN.test(id));
  const hasLid = [...aliases].some((id) => LID.test(id));
  if ((!hasPn && index.entries.some((entry) => ![...entry.aliases].some((id) => LID.test(id))))
      || (!hasLid && index.entries.some((entry) => ![...entry.aliases].some((id) => PN.test(id))))) {
    fail('Cannot prove participant absence across unresolved PN/LID aliases; use an exact metadata identity.', 409);
  }
}
function checkAdmin(index, socket, request) {
  const selfAliases = new Set([request.expectedSelfJid, normalize(socket.user?.lid), normalize(socket.authState?.creds?.me?.lid)].filter(personal));
  const self = targetFromAliases(index, selfAliases);
  if (!self || !['admin', 'superadmin'].includes(self.admin)) fail('The linked account must be a current group administrator.', 403);
  for (const alias of self.aliases) selfAliases.add(alias);
  return selfAliases;
}
async function fresh(gateway, request) {
  const socket = assertAccount(gateway, request);
  const metadata = await socket.groupMetadata(request.groupId);
  assertAccount(gateway, request, socket);
  const index = indexMetadata(metadata, request);
  const selfAliases = checkAdmin(index, socket, request);
  return { socket, index, selfAliases };
}
async function registeredAliases(socket, input) {
  let pn = input;
  if (LID.test(input)) {
    pn = normalize(await socket.signalRepository?.lidMapping?.getPNForLID?.(input));
    if (!PN.test(pn)) fail('Cannot resolve the requested LID unambiguously; supply its verified phone JID.', 409);
  }
  const found = await socket.onWhatsApp(pn);
  if (!Array.isArray(found) || found.length !== 1 || found[0]?.exists !== true || normalize(found[0]?.jid) !== pn) fail('Participant registration is missing or ambiguous; no addition is permitted.', 409);
  const lid = normalize(found[0].lid);
  if (lid && !LID.test(lid)) fail('Registration returned an invalid LID.', 409);
  if (LID.test(input) && lid && lid !== input) fail('Registration disagrees with the requested LID.', 409);
  const aliases = new Set([input, pn, lid].filter(personal));
  return { aliases, pn };
}
async function prepareParticipant(gateway, request) {
  const context = await fresh(gateway, request);
  const { socket, index, selfAliases } = context;
  let aliases = new Set([request.participantJid]);
  let target = targetFromAliases(index, aliases);
  if (target) aliases = new Set(target.aliases);
  let sendJid = target?.jid ?? request.participantJid;
  if (request.action === 'add' && !target) {
    const registration = await registeredAliases(socket, request.participantJid);
    assertAccount(gateway, request, socket);
    aliases = registration.aliases;
    target = targetFromAliases(index, aliases);
    sendJid = target?.jid ?? registration.pn;
    if (target) for (const alias of target.aliases) aliases.add(alias);
    assertConsistentAliases(aliases);
  }
  if (intersects(aliases, selfAliases)) fail('Self membership or administrator changes are not supported by this route.', 403);
  if (!target) assertUnambiguousAbsence(index, aliases);
  const ownerAliases = new Set([index.metadata.owner, index.metadata.ownerPn].map(normalize).filter(personal));
  const owner = targetFromAliases(index, ownerAliases);
  if (owner) for (const alias of owner.aliases) ownerAliases.add(alias);
  if (['remove', 'demote'].includes(request.action) && target && (target.admin === 'superadmin' || intersects(aliases, ownerAliases))) fail('Removing or demoting the group owner is refused.', 403);
  if (['promote', 'demote'].includes(request.action) && !target) fail('The exact target is not a current group member.', 404);
  const isAdmin = target && ['admin', 'superadmin'].includes(target.admin);
  const noOp = (request.action === 'add' && Boolean(target)) || (request.action === 'remove' && !target)
    || (request.action === 'promote' && Boolean(isAdmin)) || (request.action === 'demote' && !isAdmin);
  return { ...context, aliases, sendJid, target, noOp };
}
async function prepareProfile(gateway, request) {
  const context = await fresh(gateway, request);
  const currentValue = request.field === 'subject' ? context.index.metadata.subject : context.index.metadata.desc ?? '';
  if (typeof currentValue !== 'string') fail('Current group profile field is unavailable.', 409);
  return { ...context, noOp: currentValue === request.value };
}
function identity(request) {
  return { groupId: request.groupId, expectedSubject: request.expectedSubject, selfJid: request.expectedSelfJid,
    ...(request.action ? { action: request.action, participantJid: request.participantJid } : { field: request.field, value: request.value }) };
}
function resultBase(request) {
  return { ...identity(request), mutationStarted: false, changed: false, state: 'needs_verification',
    verified: false, observationScope: 'linked_device_metadata', invitationsSent: false, messagesSent: false };
}
export async function previewParticipantAction({ gateway, request }) {
  request = validateParticipantAction(request);
  const prepared = await prepareParticipant(gateway, request);
  return { ...resultBase(request), ok: true, dryRun: true, canExecute: true, noOp: Boolean(prepared.noOp),
    state: prepared.noOp ? 'no_change' : 'ready', resolvedParticipantJid: prepared.sendJid, effects: [] };
}
export async function previewProfileAction({ gateway, request }) {
  request = validateProfileAction(request);
  const prepared = await prepareProfile(gateway, request);
  return { ...resultBase(request), ok: true, dryRun: true, canExecute: true, noOp: prepared.noOp,
    state: prepared.noOp ? 'no_change' : 'ready', effects: [] };
}
function reserve(gateway, db, request, key, type) {
  const reservation = db.reserveOutboundRequest(key, type, request, () => assertAccount(gateway, request));
  if (reservation.state === 'completed') return { ...reservation.result, idempotentReplay: true };
  if (reservation.state !== 'new') fail(`Operation key is ${reservation.state}; do not retry with a new key. Read back the current group and operation.`, 409);
  return null;
}
function persist(db, key, result) {
  try { db.completeOutboundRequest(key, result); return null; }
  catch {
    // The original pending reservation blocks any retry even if result persistence fails.
    return { ...result, state: 'needs_verification', verified: false,
      persistenceError: 'Operation result could not be persisted; preserve this key and do not retry.' };
  }
}
function rejectBeforeMutation(db, key, error) {
  try { db.markOutboundRejected(key, error); } catch {} // A surviving pending row remains blocked.
  throw error;
}
function safeParticipantResult(upstream, aliases) {
  if (!Array.isArray(upstream) || upstream.length !== 1) return { valid: false, result: [] };
  const raw = upstream[0];
  const jid = normalize(raw?.jid);
  const status = /^\d{3}$/.test(String(raw?.status ?? '')) ? Number(raw.status) : null;
  const valid = personal(jid) && aliases.has(jid) && status !== null;
  return { valid, result: [{ ...(personal(jid) ? { jid } : {}), ...(status !== null ? { status } : {}) }], status };
}
function handleMutationError(db, key, request, error) {
  const status = upstreamStatusCode(error);
  if ([400, 401, 403, 404, 405, 406, 409, 429, 463].includes(status)) {
    const result = { ...resultBase(request), ok: false, mutationStarted: true, state: 'rejected', upstreamStatus: status };
    return persist(db, key, result) || result;
  }
  try { db.markOutboundUncertain(key, new Error('Group mutation result is uncertain; do not retry.')); } catch {}
  return { ...resultBase(request), ok: false, mutationStarted: true, changed: null,
    ...(status ? { upstreamStatus: status } : {}),
    error: 'Mutation result is uncertain; read back the group and operation, and never automatically retry.' };
}
async function verifyParticipant(gateway, request, prepared) {
  assertAccount(gateway, request, prepared.socket);
  const metadata = await prepared.socket.groupMetadata(request.groupId);
  assertAccount(gateway, request, prepared.socket);
  const index = indexMetadata(metadata, request);
  const target = targetFromAliases(index, prepared.aliases);
  if (!target) assertUnambiguousAbsence(index, prepared.aliases);
  const admin = target && ['admin', 'superadmin'].includes(target.admin);
  const verified = request.action === 'remove' ? !target : request.action === 'add' ? Boolean(target)
    : request.action === 'promote' ? Boolean(target && admin) : Boolean(target && !admin);
  return { verified, observedPresent: Boolean(target), ...(target ? { observedAdmin: target.admin } : {}) };
}
export async function executeParticipantAction({ gateway, db, request, key, enforceRate = () => {} }) {
  request = validateParticipantAction(request, { execute: true, key });
  const replay = reserve(gateway, db, request, key, 'group-participant-action');
  if (replay) return replay;
  let prepared;
  try {
    prepared = await prepareParticipant(gateway, request);
    if (!prepared.noOp) prepared = await prepareParticipant(gateway, request);
    assertAccount(gateway, request, prepared.socket);
    if (prepared.noOp) {
      const result = { ...resultBase(request), ok: true, state: 'no_change', noOp: true, verified: true };
      return persist(db, key, result) || result;
    }
    enforceRate();
  } catch (error) { return rejectBeforeMutation(db, key, error); }
  let upstream;
  try { upstream = await prepared.socket.groupParticipantsUpdate(request.groupId, [prepared.sendJid], request.action); }
  catch (error) { return handleMutationError(db, key, request, error); }
  const response = safeParticipantResult(upstream, prepared.aliases);
  let result = { ...resultBase(request), ok: true, mutationStarted: true, changed: null, upstream: response.result,
    ...(request.action === 'add' && response.valid && response.status === 403 ? { invitationRequired: true } : {}) };
  if (response.valid && response.status >= 400 && response.status < 500 && response.status !== 408) {
    result = { ...result, ok: false, state: 'rejected', changed: false };
    return persist(db, key, result) || result;
  }
  // Persist bounded upstream result synchronously before the metadata await.
  const failure = persist(db, key, result);
  if (failure) return failure;
  try {
    const observation = await verifyParticipant(gateway, request, prepared);
    result = { ...result, ...observation, verified: response.valid && response.status === 200 && observation.verified,
      state: response.valid && response.status === 200 && observation.verified ? 'verified' : 'needs_verification',
      changed: response.valid && response.status === 200 && observation.verified ? true : null };
    if (!response.valid) result.verificationError = 'Upstream response did not identify exactly the requested participant; metadata observation alone does not verify this operation.';
  } catch { result.verificationError = 'Fresh group metadata could not verify this operation; do not retry.'; }
  return persist(db, key, result) || result;
}
export async function executeProfileAction({ gateway, db, request, key, enforceRate = () => {} }) {
  request = validateProfileAction(request, { execute: true, key });
  const replay = reserve(gateway, db, request, key, 'group-profile-action');
  if (replay) return replay;
  let prepared;
  try {
    prepared = await prepareProfile(gateway, request);
    if (!prepared.noOp) prepared = await prepareProfile(gateway, request);
    assertAccount(gateway, request, prepared.socket);
    if (prepared.noOp) {
      const result = { ...resultBase(request), ok: true, state: 'no_change', noOp: true, verified: true };
      return persist(db, key, result) || result;
    }
    enforceRate();
  } catch (error) { return rejectBeforeMutation(db, key, error); }
  try {
    // These two installed Baileys APIs resolve void; only a fresh readback verifies their effect.
    if (request.field === 'subject') await prepared.socket.groupUpdateSubject(request.groupId, request.value);
    else await prepared.socket.groupUpdateDescription(request.groupId, request.value);
  } catch (error) { return handleMutationError(db, key, request, error); }
  let result = { ...resultBase(request), ok: true, mutationStarted: true, changed: null, upstreamAccepted: true };
  const failure = persist(db, key, result);
  if (failure) return failure;
  try {
    assertAccount(gateway, request, prepared.socket);
    const metadata = await prepared.socket.groupMetadata(request.groupId);
    assertAccount(gateway, request, prepared.socket);
    const index = indexMetadata(metadata, request, request.field === 'subject' ? request.value : request.expectedSubject);
    const observed = request.field === 'subject' ? index.metadata.subject : index.metadata.desc ?? '';
    const verified = observed === request.value;
    result = { ...result, verified, changed: verified ? true : null, state: verified ? 'verified' : 'needs_verification' };
  } catch { result.verificationError = 'Fresh group metadata could not verify the exact requested profile value; do not retry.'; }
  return persist(db, key, result) || result;
}
