// Return only protocol status and error text, never arbitrary Boom data/config.
export function upstreamStatusCode(error) {
  const code = typeof error?.data === 'number' ? error.data : error?.data?.statusCode;
  return Number.isInteger(code) && code >= 400 && code <= 599 ? code : null;
}

export function requestErrorBody(error) {
  const code = upstreamStatusCode(error);
  return {
    ok: false,
    error: String(error?.message || 'Request failed.').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').slice(0, 2048),
    ...(code ? { upstreamStatusCode: code, scope: 'linked_device_operation' } : {})
  };
}

export function requestErrorStatus(error) {
  if (error?.httpStatus) return error.httpStatus;
  if (upstreamStatusCode(error)) return 502;
  if (/not connected/i.test(error?.message || '')) return 503;
  if (/rate limit/i.test(error?.message || '')) return 429;
  return 400;
}

export function isExplicitGroupRejection(error) {
  // Baileys assertNodeErrorFree puts the IQ error-node code in Boom.data.
  // Do not infer no-side-effect from an arbitrary exception or output.statusCode.
  return upstreamStatusCode(error) === 463;
}
