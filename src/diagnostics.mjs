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

export function safeIqError(node) {
  if (node?.tag !== 'iq' || node?.attrs?.type !== 'error') return null;
  const err = Array.isArray(node.content) ? node.content.find(n => n?.tag === 'error') : null;
  if (!err?.attrs) return null;
  const code = Number(err.attrs.code);
  const result = { code: Number.isInteger(code) ? code : null };
  if (typeof err.attrs.text === 'string' && /^[a-z][a-z0-9_:-]{0,120}$/i.test(err.attrs.text)) result.text = err.attrs.text;
  for (const name of ['retry_after', 'retry-after', 'duration', 'expiration', 'expires']) {
    if (/^\d{1,15}$/.test(String(err.attrs[name] ?? ''))) result[name] = String(err.attrs[name]);
  }
  // Do not retain the IQ payload, sender, auth values or arbitrary attributes.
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
