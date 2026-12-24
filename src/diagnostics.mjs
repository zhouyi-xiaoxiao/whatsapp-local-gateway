import os from 'node:os';

export function maskedJid(jid) {
  if (!jid) return null;
  const normalized = String(jid).replace(/:\d+(?=@)/, '');
  const [left, domain = ''] = normalized.split('@');
  return left.length < 5 ? `***@${domain}` : `${left.slice(0, 2)}***${left.slice(-2)}@${domain}`;
}

export function statusCode(error) {
  const values = [typeof error?.data === 'number' ? error.data : null,
    error?.data?.statusCode, error?.output?.statusCode, error?.statusCode];
  return values.find(v => Number.isInteger(v) && v >= 100 && v <= 599) ?? null;
}

// 405 is not in Baileys' DisconnectReason: it means the client version is out of date.
export const CLIENT_OUTDATED_CODE = 405;

export function disconnectDiagnosis(code, reasons) {
  if (code === CLIENT_OUTDATED_CODE) return { connection: 'client_outdated', recoveryAction: 'update_client', message: 'WhatsApp rejected the gateway client version (405). The gateway needs a newer WhatsApp Web version; restarting alone does not help.' };
  if (code === reasons.loggedOut) return { connection: 'logged_out', recoveryAction: 'relink', message: 'WhatsApp reported that this linked session was logged out.' };
  if (code === reasons.connectionReplaced) return { connection: 'connection_replaced', recoveryAction: 'inspect_duplicate_connection', message: 'This linked-device connection was replaced. Check for another gateway instance before reconnecting.' };
  if (code === reasons.badSession) return { connection: 'session_error', recoveryAction: 'inspect_session', message: 'The linked-device session was rejected. Preserve its state and inspect the session before relinking.' };
  if (code === reasons.multideviceMismatch) return { connection: 'session_incompatible', recoveryAction: 'inspect_client_compatibility', message: 'The server reported a linked-device compatibility mismatch.' };
  if (code === reasons.forbidden) return { connection: 'connection_rejected', recoveryAction: 'inspect_server_response', message: 'WhatsApp rejected this linked-device connection; this alone does not establish an account-wide restriction.' };
  return null;
}

// Every reason Baileys 7.2 gives when a connection ends. WebSocket errors embed the socket's own
// text, so only their prefix is kept.
const KNOWN_REASONS = new Set(['Connection Closed', 'Connection Failure', 'Connection Terminated',
  'Connection Terminated by Server', 'Connection was lost', 'Intentional Logout',
  'Multi-device beta not joined', 'QR refs attempts ended']);
const KNOWN_STREAM_ERRORS = new Set(['ack', 'conflict', 'restart required', 'unknown', 'xml-not-well-formed']);
const KNOWN_ACK_CLASSES = new Set(['call', 'message', 'notification', 'receipt', 'status']);

function knownReason(message) {
  if (typeof message !== 'string') return null;
  if (KNOWN_REASONS.has(message)) return message;
  if (message.startsWith('WebSocket Error (')) return 'WebSocket Error';
  const stream = /^Stream Errored \((.*)\)$/s.exec(message);
  if (stream) return `Stream Errored (${KNOWN_STREAM_ERRORS.has(stream[1]) ? stream[1] : 'other'})`;
  return 'other';
}

// Why a connection ended, for the log and /v1/status. Values come from the fixed lists above, never
// from the stanza: no ids, no sender, no content. missingAckClass is set when the server closed the
// stream because a stanza of that class was never acknowledged (Baileys issue #2858).
export function disconnectDetail(error) {
  const detail = { reason: knownReason(error?.message) };
  const node = error?.data;
  if (node?.tag === 'ack' && KNOWN_ACK_CLASSES.has(node.attrs?.class)) detail.missingAckClass = node.attrs.class;
  return detail;
}

const KNOWN_ERROR_TYPES = new Set(['AbortError', 'AggregateError', 'AssertionError', 'Error', 'RangeError',
  'ReferenceError', 'SyntaxError', 'TimeoutError', 'TypeError', 'URIError', 'ZodError']);
const KNOWN_ERROR_CODES = new Set([...Object.keys(os.constants.errno), 'EAI_AGAIN', 'EAI_FAIL', 'ENOTFOUND',
  'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'ERR_INVALID_ARG_TYPE', 'ERR_INVALID_ARG_VALUE',
  'ERR_INVALID_URL', 'ERR_MODULE_NOT_FOUND', 'ERR_SQLITE_ERROR', 'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_BODY_TIMEOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET']);
const SOURCE_URL = new URL('.', import.meta.url).href;

// The line of the gateway's own code an error passed through, e.g. "whatsapp.mjs:351".
function ownSourceLine(error) {
  if (typeof error?.stack !== 'string') return null;
  const start = error.stack.indexOf(SOURCE_URL);
  if (start < 0) return null;
  return /^[a-z-]{1,40}\.mjs:\d{1,5}(?=:\d)/.exec(error.stack.slice(start + SOURCE_URL.length))?.[0] ?? null;
}

// What may be written down about an error. Its message, stack and other properties can carry
// addresses, file paths, ids or text from a server, so only values from the lists above, an HTTP
// status and, if the stack has one, a line of this code are kept. The logger applies this to every { err }.
export function errorSummary(error) {
  const code = [error?.code, error?.cause?.code].find(c => KNOWN_ERROR_CODES.has(c));
  const status = statusCode(error);
  const at = ownSourceLine(error);
  return {
    type: KNOWN_ERROR_TYPES.has(error?.name) ? error.name : 'other',
    ...(code ? { code } : {}), ...(status ? { status } : {}), ...(at ? { at } : {})
  };
}

// The same as one short text, e.g. "TypeError ENOTFOUND" or "Error 404".
export function errorLabel(error) {
  const { type, code, status } = errorSummary(error);
  return [type, code ?? status].filter(Boolean).join(' ');
}

const KNOWN_IQ_ERRORS = new Set(['bad-request', 'conflict', 'feature-not-implemented', 'forbidden', 'gone',
  'internal-server-error', 'item-not-found', 'not-acceptable', 'not-allowed', 'not-authorized', 'rate-overlimit',
  'resource-limit', 'service-unavailable']);
const MAX_WAIT_SECONDS = 7 * 24 * 3600;

// A request the server refused, for the log: its status, its name if it is on the list above, and
// how long to wait. The IQ payload, the sender, and any other text or number are left out.
export function safeIqError(node) {
  if (node?.tag !== 'iq' || node?.attrs?.type !== 'error') return null;
  const err = Array.isArray(node.content) ? node.content.find(n => n?.tag === 'error') : null;
  if (!err?.attrs) return null;
  const code = Number(err.attrs.code);
  const result = Number.isInteger(code) && code >= 100 && code <= 599 ? { code } : {};
  if (err.attrs.text !== undefined) result.name = KNOWN_IQ_ERRORS.has(err.attrs.text) ? err.attrs.text : 'other';
  for (const name of ['retry_after', 'retry-after', 'duration', 'expiration', 'expires']) {
    const value = String(err.attrs[name] ?? '');
    if (/^\d{1,6}$/.test(value) && Number(value) <= MAX_WAIT_SECONDS) result[name] = Number(value);
  }
  return result;
}

export function parseReachoutStanding(node, dataPath) {
  const child = Array.isArray(node?.content) ? node.content.find(n => n?.tag === 'result') : null;
  if (!child?.content) return { status: 'unknown', isActive: null, reason: 'missing_result' };
  let parsed;
  try { parsed = JSON.parse(child.content.toString()); }
  catch { return { status: 'unknown', isActive: null, reason: 'invalid_result_json' }; }
  if (Array.isArray(parsed.errors) && parsed.errors.length) return { status: 'unknown', isActive: null, reason: 'upstream_query_error' };
  const raw = parsed?.data?.[dataPath];
  if (!raw || typeof raw.is_active !== 'boolean') return { status: 'unknown', isActive: null, reason: 'missing_explicit_status' };
  const seconds = Number(raw.time_enforcement_ends);
  const validDate = Number.isFinite(seconds) && seconds > 0 && seconds < 8640000000000;
  return {
    status: 'observed', isActive: raw.is_active,
    timeEnforcementEnds: validDate ? new Date(seconds * 1000).toISOString() : null,
    enforcementType: ['string', 'number'].includes(typeof raw.enforcement_type) ? raw.enforcement_type : null
  };
}

export async function readAccountStanding(socket, queryId, dataPath) {
  const node = await socket.query({
    tag: 'iq', attrs: { id: socket.generateMessageTag(), type: 'get', to: 's.whatsapp.net', xmlns: 'w:mex' },
    content: [{ tag: 'query', attrs: { query_id: queryId }, content: Buffer.from(JSON.stringify({ variables: {} }), 'utf8') }]
  });
  return { source: 'whatsapp_reachout_timelock_query', observedAt: new Date().toISOString(),
    reachoutTimeLock: parseReachoutStanding(node, dataPath),
    interpretation: 'This is the server state observed through this linked-device session, not a diagnosis of all official clients.' };
}
