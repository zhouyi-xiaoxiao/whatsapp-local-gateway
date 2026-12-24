import { validateParticipantAction, previewParticipantAction, executeParticipantAction, validateProfileAction, previewProfileAction, executeProfileAction } from './group-management.mjs';
import { createGroup, previewGroup, validateGroupRequest, groupRequestSchema } from './groups.mjs';
import { requestErrorBody, requestErrorStatus, isExplicitGroupRejection } from './errors.mjs';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { secureEqualHash } from './config.mjs';

function urlHost(host) { return host.includes(':') ? `[${host}]` : host; }

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(moduleDir, '..', 'public');

function sendJson(response, status, value, extraHeaders = {}) {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders
  });
  response.end(body);
}

function sendFile(response, filePath, contentType) {
  const body = fs.readFileSync(filePath);
  response.writeHead(200, {
    'content-type': contentType,
    'content-length': body.length,
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    'content-security-policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    'referrer-policy': 'no-referrer'
  });
  response.end(body);
}

async function parseJson(request, limit = 1024 * 1024) {
  let size = 0;
  const chunks = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('Request body is too large.');
    chunks.push(chunk);
  }
  if (chunks.length === 0) return {};
  const contentType = request.headers['content-type'] || '';
  if (!contentType.toLowerCase().startsWith('application/json')) {
    throw new Error('Content-Type must be application/json.');
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sanitizeRow(row) {
  return Object.fromEntries(Object.entries(row).filter(([key]) => key !== 'raw_json'));
}

export class GatewayHttpServer {
  constructor({ config, db, whatsapp, logger }) {
    this.config = config;
    this.db = db;
    this.whatsapp = whatsapp;
    this.logger = logger.child({ component: 'http' });
    this.server = null;
    this.sseClients = new Set();
    this.sendTimestamps = [];
    this.lastHistoryFetchAt = 0;
    this.boundMessageHandler = (message) => this.broadcastEvent('message', message);
    this.boundStatusHandler = (status) => this.broadcastEvent('status', status);
    this.onShutdown = null;
  }

  async start() {
    this.whatsapp.on('message', this.boundMessageHandler);
    this.whatsapp.on('status', this.boundStatusHandler);
    this.server = http.createServer((request, response) => this.route(request, response));
    this.server.requestTimeout = 30_000;
    this.server.headersTimeout = 15_000;
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(this.config.port, this.config.host, resolve);
    });
    this.logger.info({ host: this.config.host, port: this.config.port }, 'Local HTTP server listening');
  }

  async stop() {
    this.whatsapp.off('message', this.boundMessageHandler);
    this.whatsapp.off('status', this.boundStatusHandler);
    for (const client of this.sseClients) client.end();
    this.sseClients.clear();
    if (this.server) {
      await new Promise((resolve) => this.server.close(resolve));
      this.server = null;
    }
  }

  isAuthorized(request) {
    const value = request.headers['x-api-key'];
    return typeof value === 'string' && secureEqualHash(value, this.config.apiKeyHash);
  }

  enforceSendRate() {
    const now = Date.now();
    this.sendTimestamps = this.sendTimestamps.filter((timestamp) => now - timestamp < 60_000);
    if (this.sendTimestamps.length >= this.config.sendRateLimitPerMinute) {
      throw new Error('Local send rate limit exceeded; wait before retrying.');
    }
    this.sendTimestamps.push(now);
  }

  enforceHistoryFetchRate() {
    const now = Date.now();
    if (now - this.lastHistoryFetchAt < 5_000) {
      throw new Error('History fetch rate limit exceeded; wait five seconds before retrying.');
    }
    this.lastHistoryFetchAt = now;
  }

  async route(request, response) {
    const remote = request.socket.remoteAddress;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(remote)) {
      return sendJson(response, 403, { error: 'Loopback access only.' });
    }

    // Reject foreign Host headers as well as non-loopback peers (DNS rebinding).
    const allowedHosts = new Set([`127.0.0.1:${this.config.port}`, `localhost:${this.config.port}`, `[::1]:${this.config.port}`]);
    if (!allowedHosts.has(request.headers.host)) {
      return sendJson(response, 403, { error: 'Local Host header required.' });
    }

    const origin = request.headers.origin;
    if (origin !== undefined && !new Set([`http://127.0.0.1:${this.config.port}`, `http://localhost:${this.config.port}`, `http://[::1]:${this.config.port}`]).has(origin)) {
      return sendJson(response, 403, { error: 'Local Origin required.' });
    }

    const url = new URL(request.url, `http://${urlHost(this.config.host)}:${this.config.port}`);
    const pathname = url.pathname;
    let authorized = false;

    try {
      if (request.method === 'GET' && pathname === '/') {
        return sendFile(response, path.join(publicDir, 'index.html'), 'text/html; charset=utf-8');
      }
      if (request.method === 'GET' && (pathname === '/health' || pathname === '/v1/health')) {
        return sendJson(response, 200, {
          ok: true,
          service: 'whatsapp-local-gateway',
          connection: this.whatsapp.publicStatus().connection,
          uptimeSeconds: Math.floor(process.uptime())
        });
      }
      if (request.method === 'GET' && pathname === '/v1/status') {
        return sendJson(response, 200, {
          ...this.whatsapp.publicStatus(),
          archive: this.db.getStats()
        });
      }
      if (request.method === 'GET' && pathname === '/v1/qr') {
        const status = this.whatsapp.publicStatus();
        return sendJson(response, 200, {
          connection: status.connection,
          available: status.qrAvailable,
          generatedAt: status.qrGeneratedAt,
          dataUrl: status.qrAvailable ? this.whatsapp.state.qrDataUrl : null
        });
      }
      if (request.method === 'GET' && pathname === '/openapi.json') {
        return sendJson(response, 200, this.openapi());
      }

      if (!this.isAuthorized(request)) {
        return sendJson(response, 401, { error: 'Missing or invalid X-API-Key.' });
      }
      authorized = true;

      if (request.method === 'GET' && pathname === '/v1/capabilities') {
        return sendJson(response, 200, {
          revision: 'group-management-1', connection: this.whatsapp.publicStatus().connection,
          selfJid: this.whatsapp.publicStatus().connection === 'connected'
            ? this.whatsapp.socket?.user?.id?.replace(/:\d+@/, '@') ?? null : null,
          api: ['status', 'chats', 'contacts', 'message_search', 'coverage', 'group_list', 'group_metadata',
            'group_preview', 'group_create', 'account_standing', 'text', 'media_send', 'reaction',
            'read_receipt', 'text_edit', 'own_message_revoke', 'message_events', 'operation_readback', 'member_group_lookup', 'group_member_preview', 'group_member_add',
            'group_member_remove', 'group_admin_promote', 'group_admin_demote', 'group_profile_preview', 'group_subject_update', 'group_description_update'],
          safeguards: { loopbackOnly: true, apiKeyRequired: true, messageIdempotencyRequired: true,
            editRevokeConfirmationRequired: true },
          unsupported: ['voice_video_calls', 'automatic_phone_pairing', 'guaranteed_full_history',
            'automatic_bulk_group_changes', 'group_invite_link_management', 'on_demand_media_download'],
          note: 'Capability availability is not proof of live permission, successful delivery, or remote effect. Edit/revoke require an exact archived own message and account binding.'
        });
      }
      if (request.method === 'GET' && pathname === '/v1/message-events') {
        const rows = this.db.listMessageEvents({ chatId: url.searchParams.get('chatId'),
          messageId: url.searchParams.get('messageId'), limit: url.searchParams.get('limit') });
        return sendJson(response, 200, { data: rows, count: rows.length });
      }
      if (request.method === 'GET' && pathname.startsWith('/v1/operations/')) {
        const key = decodeURIComponent(pathname.slice('/v1/operations/'.length));
        if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/.test(key)) throw new Error('Invalid Idempotency-Key.');
        const operation = this.db.getOutboundOperation(key);
        return sendJson(response, operation ? 200 : 404, operation || { error: 'Operation not found. This does not prove that nothing was sent; check the archive before retrying.' });
      }

      if (request.method === 'GET' && pathname === '/v1/events') {
        response.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-cache, no-store',
          connection: 'keep-alive',
          'x-accel-buffering': 'no'
        });
        response.write(`event: ready\ndata: ${JSON.stringify({ connected: true })}\n\n`);
        this.sseClients.add(response);
        request.on('close', () => this.sseClients.delete(response));
        return;
      }

      if (request.method === 'GET' && pathname === '/v1/messages') {
        const rows = this.db.listMessages({
          chatId: url.searchParams.get('chatId'),
          messageId: url.searchParams.get('messageId'),
          query: url.searchParams.get('q'),
          before: url.searchParams.get('before'),
          after: url.searchParams.get('after'),
          limit: url.searchParams.get('limit')
        });
        return sendJson(response, 200, { data: rows.map(sanitizeRow), count: rows.length });
      }
      if (request.method === 'GET' && pathname === '/v1/chats') {
        const rows = this.db.listChats(url.searchParams.get('limit'));
        return sendJson(response, 200, { data: rows.map(sanitizeRow), count: rows.length });
      }
      if (request.method === 'GET' && pathname === '/v1/groups/member-groups') {
        return sendJson(response, 200, await this.whatsapp.readMemberGroups(url.searchParams.get('participantJid')));
      }
      if (request.method === 'POST' && ['/v1/groups/participants', '/v1/groups/participants/preview',
        '/v1/groups/profile', '/v1/groups/profile/preview'].includes(pathname)) {
        const execute = !pathname.endsWith('/preview');
        const member = pathname.startsWith('/v1/groups/participants');
        const key = request.headers['idempotency-key'];
        const body = (member ? validateParticipantAction : validateProfileAction)(await parseJson(request), { execute, key });
        const args = { gateway: this.whatsapp, db: this.db, request: body, key, enforceRate: () => this.enforceSendRate() };
        const result = await (member ? (execute ? executeParticipantAction : previewParticipantAction)
          : (execute ? executeProfileAction : previewProfileAction))(args);
        return sendJson(response, 200, result);
      }
      if (request.method === 'POST' && ['/v1/groups', '/v1/groups/preview'].includes(pathname)) {
        const create = pathname === '/v1/groups';
        const key = request.headers['idempotency-key'];
        const body = validateGroupRequest(await parseJson(request), { create, key });
        const result = create
          ? await createGroup({ gateway: this.whatsapp, db: this.db, request: body, key, enforceRate: () => this.enforceSendRate() })
          : previewGroup(this.whatsapp, body);
        return sendJson(response, 200, result);
      }
      if (request.method === 'GET' && pathname === '/v1/groups') {
        const rows = await this.whatsapp.readGroups();
        return sendJson(response, 200, { data: rows, count: rows.length });
      }
      if (request.method === 'GET' && pathname.startsWith('/v1/groups/')) {
        const groupId = decodeURIComponent(pathname.slice('/v1/groups/'.length));
        const result = await this.whatsapp.readGroupMetadata(groupId);
        return sendJson(response, 200, result);
      }
      if (request.method === 'POST' && pathname === '/v1/contacts/refresh') {
        return sendJson(response, 200, await this.whatsapp.refreshContacts());
      }
      if (request.method === 'POST' && pathname === '/v1/contacts/save') {
        const body = await parseJson(request);
        const result = await this.whatsapp.saveGroupContact(body);
        return sendJson(response, 200, result);
      }
      if (request.method === 'GET' && pathname === '/v1/account/standing') {
        return sendJson(response, 200, await this.whatsapp.readAccountStanding());
      }
      if (request.method === 'GET' && pathname === '/v1/contacts') {
        const rows = this.db.listContacts(url.searchParams.get('limit'));
        return sendJson(response, 200, { data: rows, count: rows.length });
      }
      if (request.method === 'GET' && pathname === '/v1/coverage') {
        const rows = this.db.getCoverage();
        return sendJson(response, 200, {
          data: rows,
          count: rows.length,
          note: 'Counts describe locally observed sources and do not prove server-side completeness.'
        });
      }

      if (request.method === 'POST' && pathname === '/v1/admin/shutdown') {
        sendJson(response, 202, { ok: true, shuttingDown: true });
        setImmediate(() => this.onShutdown?.());
        return;
      }

      if (request.method === 'POST' && pathname === '/v1/history/fetch') {
        this.enforceHistoryFetchRate();
        const body = await parseJson(request);
        const result = await this.whatsapp.fetchEarlierHistory(body);
        return sendJson(response, 202, { ok: true, ...result });
      }

      if (request.method === 'POST' && pathname.startsWith('/v1/messages/')) {
        const body = await parseJson(request);
        const idempotencyKey = request.headers['idempotency-key'];
        if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$/.test(idempotencyKey)) {
          throw new Error('Idempotency-Key is required: 8..200 ASCII characters, starting with a letter or digit, then letters, digits, dot, underscore, colon or hyphen.');
        }
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('A JSON object is required.');
        let requestType;
        let action;
        if (pathname === '/v1/messages/text') {
          requestType = 'text';
          action = () => this.whatsapp.sendText(body);
        } else if (pathname === '/v1/messages/media') {
          requestType = 'media';
          action = () => this.whatsapp.sendMedia(body);
        } else if (pathname === '/v1/messages/reaction') {
          requestType = 'reaction';
          action = () => this.whatsapp.sendReaction(body);
        } else if (pathname === '/v1/messages/edit') {
          requestType = 'edit';
          action = () => this.whatsapp.editText(body);
        } else if (pathname === '/v1/messages/revoke') {
          requestType = 'revoke';
          action = () => this.whatsapp.revokeMessage(body);
        } else if (pathname === '/v1/messages/read') {
          requestType = 'read';
          action = () => this.whatsapp.markRead(body);
        } else {
          return sendJson(response, 404, { error: 'Unknown message action.' });
        }

        if (typeof idempotencyKey === 'string') {
          const reservation = this.db.reserveOutboundRequest(idempotencyKey, requestType, body, () => {
            this.whatsapp.ensureConnected();
            this.enforceSendRate();
          });
          if (reservation.state === 'completed') {
            return sendJson(response, 200, {
              ok: true,
              ...reservation.result,
              idempotentReplay: true
            });
          }
          if (reservation.state !== 'new') {
            const error = new Error(`This idempotency key is ${reservation.state}; automatic retry is blocked because the prior send result may be uncertain.`);
            error.httpStatus = 409;
            throw error;
          }
        }

        if (typeof idempotencyKey !== 'string') {
          this.whatsapp.ensureConnected();
          this.enforceSendRate();
        }
        let result;
        try {
          result = await action();
        } catch (error) {
          if (typeof idempotencyKey === 'string') {
            this.db.markOutboundUncertain(idempotencyKey, error);
          }
          throw error;
        }
        if (typeof idempotencyKey === 'string') {
          this.db.completeOutboundRequest(idempotencyKey, result);
        }
        return sendJson(response, 200, { ok: true, ...result });
      }

      return sendJson(response, 404, { error: 'Not found.' });
    } catch (error) {
      this.logger.warn({ err: error, method: request.method, route: this.routeName(pathname) }, 'HTTP request failed');
      // Without a key only a fixed text: the error can name a local path or carry database text.
      if (!authorized) return sendJson(response, 500, { ok: false, error: 'The gateway could not answer this request. See logs/gateway.log.' });
      return sendJson(response, requestErrorStatus(error), requestErrorBody(error));
    }
  }

  // For the log: the documented route, never the group id or idempotency key in the path.
  routeName(pathname) {
    if (Object.hasOwn(this.openapi().paths, pathname)) return pathname;
    if (pathname.startsWith('/v1/groups/')) return '/v1/groups/{groupId}';
    if (pathname.startsWith('/v1/operations/')) return '/v1/operations/{idempotencyKey}';
    return 'other';
  }

  broadcastEvent(event, data) {
    const frame = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const client of this.sseClients) {
      try { client.write(frame); } catch { this.sseClients.delete(client); }
    }
  }

  openapi() {
    const spec = {
      openapi: '3.1.0',
      info: {
        title: 'WhatsApp Local Gateway',
        version: '1.1.1',
        description: 'Loopback-only, unofficial linked-device gateway. Every /v1 route requires X-API-Key except /v1/health, /v1/status and /v1/qr.'
      },
      servers: [{ url: `http://${urlHost(this.config.host)}:${this.config.port}` }],
      components: {
        securitySchemes: {
          ApiKey: { type: 'apiKey', in: 'header', name: 'X-API-Key' }
        }
      },
      paths: {
        '/health': { get: { summary: 'Service health' } },
        '/v1/status': { get: { summary: 'Pairing, connection, history, and archive status' } },
        '/v1/health': { get: { summary: 'Service health' } },
        '/v1/qr': { get: { summary: 'Current local pairing QR image' } },
        '/v1/messages': { get: { summary: 'Query or substring-search archived messages', security: [{ ApiKey: [] }] } },
        '/v1/chats': { get: { summary: 'Query chats', security: [{ ApiKey: [] }] } },
        '/v1/groups': {
          get: { summary: 'Read current participating group names', security: [{ ApiKey: [] }] },
          post: { summary: 'Create one explicitly confirmed group; no messages or invitations. Preserve key and groupId; never blindly retry.', security: [{ ApiKey: [] }],
            parameters: [{ in: 'header', name: 'Idempotency-Key', required: true, schema: { type: 'string', minLength: 8, maxLength: 128 } }],
            requestBody: { required: true, content: { 'application/json': { schema: { ...groupRequestSchema, required: [...groupRequestSchema.required, 'confirm'], properties: { ...groupRequestSchema.properties, confirm: { const: true } } } } } },
            responses: { 200: { description: 'Inspect created, state and membershipVerified; metadata failure retains groupId.' }, 409: { description: 'Account/idempotency conflict or previous unresolved operation.' } }
          }
        },
        '/v1/groups/preview': { post: { summary: 'Local-only validation; no registration query, group creation or invitation.', security: [{ ApiKey: [] }], requestBody: { required: true, content: { 'application/json': { schema: groupRequestSchema } } }, responses: { 200: { description: 'Dry run only; not proof of membership.' } } } },
        '/v1/groups/{groupId}': { get: { summary: 'Read current group metadata and participants', security: [{ ApiKey: [] }] } },
        '/v1/contacts/refresh': { post: { summary: 'Refresh contacts from the linked device', security: [{ ApiKey: [] }] } },
        '/v1/contacts/save': { post: { summary: 'Save a named current group participant without overwriting an existing contact name', security: [{ ApiKey: [] }] } },
        '/v1/contacts': { get: { summary: 'Query contacts', security: [{ ApiKey: [] }] } },
        '/v1/account/standing': { get: { summary: 'Read current linked-device account standing from WhatsApp', security: [{ ApiKey: [] }] } },
        '/v1/coverage': { get: { summary: 'Per-chat source coverage', security: [{ ApiKey: [] }] } },
        '/v1/events': { get: { summary: 'Server-sent real-time status and message events', security: [{ ApiKey: [] }] } },
        '/v1/history/fetch': { post: { summary: 'Best-effort request for messages older than a local chat anchor', security: [{ ApiKey: [] }] } },
        '/v1/admin/shutdown': { post: { summary: 'Gracefully stop the local gateway', security: [{ ApiKey: [] }] } },
        '/v1/capabilities': { get: { summary: 'Gateway capability and limitation inventory', security: [{ ApiKey: [] }] } },
        '/v1/message-events': { get: { summary: 'Bounded redacted events for exact chatId and messageId', security: [{ ApiKey: [] }] } },
        '/v1/operations/{idempotencyKey}': { get: { summary: 'Read local request state without resending', security: [{ ApiKey: [] }] } },
        '/v1/messages/edit': { post: { summary: 'Edit own archived text; confirm, expectedSelfJid, chatId, messageId, text and Idempotency-Key required. Accepted is not remote verification.', security: [{ ApiKey: [] }] } },
        '/v1/messages/revoke': { post: { summary: 'Revoke own archived message; confirm, expectedSelfJid, chatId, messageId and Idempotency-Key required. Accepted is not remote verification.', security: [{ ApiKey: [] }] } },
        '/v1/messages/text': { post: { summary: 'Send text', security: [{ ApiKey: [] }] } },
        '/v1/messages/media': { post: { summary: 'Send a local media file', security: [{ ApiKey: [] }] } },
        '/v1/messages/reaction': { post: { summary: 'React to a message', security: [{ ApiKey: [] }] } },
        '/v1/messages/read': { post: { summary: 'Mark a message read', security: [{ ApiKey: [] }] } }
      }
    };
    for (const action of ['text', 'media', 'reaction', 'read', 'edit', 'revoke']) {
      spec.paths[`/v1/messages/${action}`].post.parameters = [{ in: 'header', name: 'Idempotency-Key', required: true,
        schema: { type: 'string', minLength: 8, maxLength: 200, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$' } }];
    }
    for (const action of ['edit', 'revoke']) {
      spec.paths[`/v1/messages/${action}`].post.requestBody = { required: true, content: { 'application/json': { schema: {
        type: 'object', required: ['chatId', 'messageId', 'expectedSelfJid', 'confirm', ...(action === 'edit' ? ['text'] : [])],
        properties: { chatId: { type: 'string' }, messageId: { type: 'string' }, expectedSelfJid: { type: 'string' },
          confirm: { const: true }, ...(action === 'edit' ? { text: { type: 'string', minLength: 1, maxLength: 60000 } } : {}) }
      } } } };
    }
    spec.paths['/v1/groups/member-groups'] = { get: { summary: 'Locate one exact member in one participating-group snapshot, without per-group sweeps or writes',
      security: [{ ApiKey: [] }], parameters: [{ in: 'query', name: 'participantJid', required: true, schema: { type: 'string' } }] } };
    for (const kind of ['participants', 'profile']) for (const preview of [true, false]) {
      const common = { groupId: { type: 'string', pattern: '^\\d+(?:-\\d+)?@g\\.us$' }, expectedSubject: { type: 'string', minLength: 1, maxLength: 100 },
        expectedSelfJid: { type: 'string' }, confirm: preview ? { type: 'boolean' } : { const: true } };
      const fields = kind === 'participants' ? { participantJid: { type: 'string' }, action: { enum: ['add', 'remove', 'promote', 'demote'] } }
        : { field: { enum: ['subject', 'description'] }, value: { type: 'string', maxLength: 2048 } };
      spec.paths[`/v1/groups/${kind}${preview ? '/preview' : ''}`] = { post: {
        summary: preview ? 'Read-only fresh metadata preflight; no participant/profile change' : 'One explicitly authorized group change with durable key, admin/account checks and metadata readback',
        security: [{ ApiKey: [] }], parameters: preview ? [] : [{ in: 'header', name: 'Idempotency-Key', required: true,
          schema: { type: 'string', minLength: 8, maxLength: 200, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{7,199}$' } }],
        requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', additionalProperties: false,
          properties: { ...common, ...fields }, required: ['groupId', 'expectedSubject', 'expectedSelfJid', ...Object.keys(fields), ...(preview ? [] : ['confirm'])] } } } },
        responses: { 200: { description: 'Inspect state and verification; accepted is not verified. No automatic retry.' }, 403: { description: 'No current administrator permission or protected target.' }, 409: { description: 'Account, group name, key or pending-operation conflict.' } }
      } };
    }
    return spec;
  }
}
