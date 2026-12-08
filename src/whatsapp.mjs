import { maskedJid, statusCode, disconnectDiagnosis, safeIqError, readAccountStanding, CLIENT_OUTDATED_CODE } from './diagnostics.mjs';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import NodeCache from '@cacheable/node-cache';
import {
  Browsers,
  DEFAULT_CONNECTION_CONFIG,
  QueryIds,
  XWAPaths,
  DisconnectReason,
  WAMessageStubType,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  makeCacheableSignalKeyStore,
  useMultiFileAuthState
} from '@whiskeysockets/baileys';
import makeWASocket from '@whiskeysockets/baileys';
import mime from 'mime-types';
import QRCode from 'qrcode';
import { HttpsProxyAgent } from 'https-proxy-agent';
import {
  decodeBaileys,
  normalizeChat,
  normalizeContact,
  normalizeMessage,
  publicMessage
} from './normalize.mjs';

// When the latest WhatsApp Web version cannot be fetched, fall back to the last version that was
// fetched and saved, but only if it is newer than the one bundled with Baileys. A 405 bypasses the
// 10-minute cache and forces a new fetch.
const BUNDLED_WA_WEB_VERSION = Array.isArray(DEFAULT_CONNECTION_CONFIG?.version) ? DEFAULT_CONNECTION_CONFIG.version : null;
const WA_WEB_VERSION_CACHE_MS = 10 * 60_000;

export function isValidWaWebVersion(v) {
  return Array.isArray(v) && v.length === 3 && v.every(n => Number.isSafeInteger(n) && n >= 0);
}

export function compareWaWebVersions(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

// After a rejected session (500, inspect_session) keep the session state and reconnect in-process,
// with a limit on attempts inside a rolling 24-hour window.
const SESSION_RETRY_DELAY_MS = 3 * 60_000;
const SESSION_RETRY_MAX = 3;
const SESSION_RETRY_WINDOW_MS = 24 * 3600_000;
// A 500 after the connection has been up this long is treated as a routine server-side drop:
// reconnect in-process without counting it against the 24-hour limit.
const SESSION_STABLE_MIN_MS = 30 * 60_000;
const SESSION_STABLE_RETRY_DELAY_MS = 20_000;

// Short text for a disconnect reason (the Boom message, e.g. "Stream Errored (xxx)"), used only in
// logs and /v1/status: drop anything containing @ (JIDs) and digit runs of 6 or more, keep letters,
// digits, spaces, parentheses, underscores, hyphens and colons, and cut at 80 characters.
export function shortDisconnectReason(error) {
  const message = error?.message;
  if (typeof message !== 'string') return null;
  const cleaned = message
    .slice(0, 200)
    .replace(/\S*@\S*/g, ' ')
    .replace(/\d{6,}/g, ' ')
    .replace(/[^A-Za-z0-9 ()_:-]/g, '')
    .replace(/ {2,}/g, ' ')
    .trim()
    .slice(0, 80)
    .trim();
  return cleaned || null;
}

function safeFileSegment(value) {
  return String(value || 'unknown').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
}

function normalizeTarget(target) {
  if (!target || typeof target !== 'string') throw new Error('A target number or JID is required.');
  const trimmed = target.trim();
  if (trimmed.includes('@')) {
    if (!/^[0-9A-Za-z_.:-]+@(s\.whatsapp\.net|g\.us|lid|newsletter)$/.test(trimmed)) {
      throw new Error('Unsupported WhatsApp JID.');
    }
    return trimmed;
  }
  const digits = trimmed.replace(/\D/g, '');
  if (!/^\+?[0-9 ()-]+$/.test(trimmed)) {
    throw new Error('Phone number contains unsupported separators or characters.');
  }
  if (digits.length < 7 || digits.length > 15) {
    throw new Error('Phone number must include its country code.');
  }
  return `${digits}@s.whatsapp.net`;
}

export class WhatsAppGateway extends EventEmitter {
  constructor({ config, db, logger }) {
    super();
    this.config = config;
    this.db = db;
    this.logger = logger.child({ component: 'whatsapp' });
    // Baileys info/trace logs can contain ephemeral pairing and protocol key material.
    // Keep protocol internals silent and emit only our own deliberately bounded status logs.
    this.protocolLogger = logger.child({ component: 'baileys-protocol' }, { level: 'silent' });
    this.socket = null;
    this.stopping = false;
    this.connecting = false;
    this.reconnectTimer = null;
    this.reconnectAttempts = 0;
    this.connectionGeneration = 0;
    this.qrGeneration = 0;
    this.retryCounterCache = new NodeCache({ stdTTL: 3600, useClones: false });
    this.mediaQueue = Promise.resolve();
    this.waWebVersion = null;
    this.waWebVersionFetchedAt = 0;
    this.forceWaWebVersionRefresh = false;
    this.fetchWaWebVersion = fetchLatestWaWebVersion;
    this.bundledWaWebVersion = BUNDLED_WA_WEB_VERSION;
    this.waWebVersionFile = config?.paths?.home ? path.join(config.paths.home, 'state', 'wa-web-version.json') : null;
    this.sessionRetryDelayMs = SESSION_RETRY_DELAY_MS;
    this.sessionRetryMax = SESSION_RETRY_MAX;
    this.sessionRetryWindowMs = SESSION_RETRY_WINDOW_MS;
    this.sessionRetryTimes = [];
    this.sessionRetryAt = null;
    this.sessionStableMinMs = SESSION_STABLE_MIN_MS;
    this.sessionStableRetryDelayMs = SESSION_STABLE_RETRY_DELAY_MS;
    this.sessionStableTimes = [];
    this.sessionStableTotal = 0;
    this.state = {
      connection: 'starting',
      qrAvailable: false,
      qrDataUrl: null,
      qrGeneratedAt: null,
      connectedAt: null,
      disconnectedAt: null,
      lastMessageAt: null,
      lastError: null,
      self: null,
      lastDisconnectCode: null,
      lastDisconnectReason: null,
      recoveryAction: null,
      version: null,
      waWebVersion: null,
      history: {
        status: 'waiting',
        syncType: null,
        progress: null,
        messages: 0,
        chats: 0,
        contacts: 0,
        lastChunkAt: null,
        explicit: null,
        chunkOrder: null,
        peerDataRequestSessionId: null
      }
    };
  }

  publicStatus() {
    return {
      connection: this.state.connection,
      qrAvailable: this.state.qrAvailable,
      qrGeneratedAt: this.state.qrGeneratedAt,
      connectedAt: this.state.connectedAt,
      disconnectedAt: this.state.disconnectedAt,
      lastMessageAt: this.state.lastMessageAt,
      lastError: this.state.lastError,
      self: maskedJid(this.state.self),
      version: this.state.version,
      waWebVersion: Array.isArray(this.state.waWebVersion) ? [...this.state.waWebVersion] : null,
      lastDisconnectCode: this.state.lastDisconnectCode,
      lastDisconnectReason: this.state.lastDisconnectReason,
      recoveryAction: this.state.recoveryAction,
      sessionAutoReconnects: this.sessionRetriesInWindow(),
      sessionAutoReconnectAt: this.sessionRetryAt,
      sessionStableReconnects: this.sessionStableInWindow(),
      sessionStableReconnectsTotal: this.sessionStableTotal,
      history: { ...this.state.history }
    };
  }

  sessionRetriesInWindow(now = Date.now()) {
    this.sessionRetryTimes = this.sessionRetryTimes.filter(t => now - t < this.sessionRetryWindowMs);
    return this.sessionRetryTimes.length;
  }

  // Uncounted reconnects after a 500 on a stable connection: how many happened in the rolling
  // 24-hour window. Informational only (drops per day); there is no limit.
  sessionStableInWindow(now = Date.now()) {
    this.sessionStableTimes = this.sessionStableTimes.filter(t => now - t < this.sessionRetryWindowMs);
    return this.sessionStableTimes.length;
  }

  loadSavedWaWebVersion() {
    if (!this.waWebVersionFile) return null;
    try {
      const saved = JSON.parse(fs.readFileSync(this.waWebVersionFile, 'utf8'));
      return isValidWaWebVersion(saved?.version) ? saved.version : null;
    } catch {
      return null;
    }
  }

  saveWaWebVersion(version) {
    if (!this.waWebVersionFile) return;
    const tempPath = `${this.waWebVersionFile}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.waWebVersionFile), { recursive: true });
      fs.writeFileSync(tempPath, `${JSON.stringify({ version, fetchedAt: new Date().toISOString() })}\n`, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tempPath, this.waWebVersionFile);
    } catch (error) {
      try { fs.unlinkSync(tempPath); } catch {}
      this.logger.warn({ reason: typeof error?.code === 'string' ? error.code : 'write_failed' }, 'Could not save WhatsApp Web client version');
    }
  }

  // Used when the latest version cannot be fetched (both the unavailable and the fetch-failed
  // branch): the saved version if it is newer than the bundled one, otherwise null (use the bundled one).
  fallbackWaWebVersion() {
    const saved = this.loadSavedWaWebVersion();
    if (saved && (!isValidWaWebVersion(this.bundledWaWebVersion) || compareWaWebVersions(saved, this.bundledWaWebVersion) > 0)) {
      this.logger.warn({ waWebVersion: saved }, 'Using last saved WhatsApp Web client version');
      return saved;
    }
    this.logger.warn('Using bundled WhatsApp Web client version');
    return null;
  }

  async resolveWaWebVersion({ force = false } = {}) {
    const now = Date.now();
    if (force) {
      this.waWebVersion = null;
      this.waWebVersionFetchedAt = 0;
    }
    if (Array.isArray(this.waWebVersion) && now - this.waWebVersionFetchedAt < WA_WEB_VERSION_CACHE_MS) {
      return this.waWebVersion;
    }
    try {
      const latest = await this.fetchWaWebVersion({ signal: AbortSignal.timeout(10_000) });
      if (latest?.isLatest && isValidWaWebVersion(latest.version)) {
        this.waWebVersion = latest.version;
        this.waWebVersionFetchedAt = now;
        this.logger.info({ waWebVersion: latest.version, forced: force }, 'Fetched latest WhatsApp Web client version');
        this.saveWaWebVersion(latest.version);
        return latest.version;
      }
      this.logger.warn('Latest WhatsApp Web client version unavailable');
    } catch (error) {
      this.logger.warn({ reason: typeof error?.message === 'string' ? error.message.slice(0, 120) : 'fetch_failed' }, 'Latest WhatsApp Web client version fetch failed');
    }
    return this.fallbackWaWebVersion();
  }

  async readAccountStanding() {
    this.ensureConnected();
    return readAccountStanding(this.socket, QueryIds.REACHOUT_TIMELOCK, XWAPaths.xwa2_fetch_account_reachout_timelock);
  }

  async start() {
    this.stopping = false;
    await this.connect();
  }

  async stop() {
    this.stopping = true;
    this.connectionGeneration += 1;
    this.qrGeneration += 1;
    this.connecting = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.sessionRetryAt = null;
    const socket = this.socket;
    this.socket = null;
    this.state.connection = 'stopped';
    this.state.qrAvailable = false;
    this.state.qrDataUrl = null;
    if (socket) {
      try { await socket.end(new Error('Gateway shutdown')); } catch {}
    }
  }

  async connect() {
    if (this.connecting || this.stopping) return;
    this.connecting = true;
    const generation = ++this.connectionGeneration;
    this.qrGeneration += 1;
    this.state.qrAvailable = false;
    this.state.qrDataUrl = null;
    this.state.connection = 'connecting';
    this.emit('status', this.publicStatus());

    try {
      const { state, saveCreds } = await useMultiFileAuthState(this.config.paths.auth);
      if (this.stopping || generation !== this.connectionGeneration) return;
      this.state.version = 'baileys-7.0.0-rc14+pr2741+pr2749+pr2765';
      const forceVersion = this.forceWaWebVersionRefresh;
      this.forceWaWebVersionRefresh = false;
      const waWebVersion = await this.resolveWaWebVersion({ force: forceVersion });
      // The WhatsApp Web version this connection uses (the bundled one when none could be fetched),
      // exposed in /v1/status so it can be checked without reading the session state directory.
      this.state.waWebVersion = waWebVersion || this.bundledWaWebVersion;
      if (this.stopping || generation !== this.connectionGeneration) return;

      // The local tunnel can occasionally leave fake-IP DNS entries reachable without
      // their hostname mapping. Route the WhatsApp WebSocket through the configured
      // loopback HTTP proxy so TLS SNI and the destination hostname stay coupled.
      const proxyUrl = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.ALL_PROXY;
      const proxyAgent = proxyUrl ? new HttpsProxyAgent(proxyUrl) : undefined;

      const socket = makeWASocket({
        agent: proxyAgent,
        fetchAgent: proxyAgent,
        ...(waWebVersion ? { version: waWebVersion } : {}),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(state.keys, this.protocolLogger)
        },
        logger: this.protocolLogger,
        // macOS uses the upstream default Web client configuration. The legacy
        // WEB + DARWIN Desktop combination is rejected before QR (upstream #2677/#2741).
        // Each installation creates its own pairing keys.
        browser: process.platform === 'darwin' ? Browsers.macOS('Chrome') : Browsers.windows('Desktop'),
        printQRInTerminal: false,
        // Text/media sends are explicitly archived after sendMessage returns.
        // Do not synthesize local edit/revoke updates that resemble server echoes.
        emitOwnEvents: false,
        markOnlineOnConnect: false,
        generateHighQualityLinkPreview: false,
        fireInitQueries: true,
        msgRetryCounterCache: this.retryCounterCache,
        syncFullHistory: Boolean(this.config.historySync),
        shouldSyncHistoryMessage: () => Boolean(this.config.historySync),
        getMessage: async (key) => {
          if (!key?.remoteJid || !key?.id) return undefined;
          const raw = this.db.getRawMessage(key.remoteJid, key.id);
          if (!raw) return undefined;
          try { return decodeBaileys(raw)?.message; } catch { return undefined; }
        }
      });

      this.socket = socket;
      socket.ev.on('creds.update', (...args) => {
        if (!this.stopping && this.socket === socket && generation === this.connectionGeneration) {
          return saveCreds(...args);
        }
      });
      this.attachEvents(socket, generation);
      this.logger.info({ version: this.state.version }, 'WhatsApp socket initialized');
    } catch (error) {
      if (this.stopping || generation !== this.connectionGeneration) return;
      this.state.connection = 'error';
      this.state.lastError = error?.message || String(error);
      this.logger.error({ err: error }, 'WhatsApp initialization failed');
      this.scheduleReconnect();
    } finally {
      if (generation === this.connectionGeneration) this.connecting = false;
    }
  }

  attachEvents(socket, generation = this.connectionGeneration) {
    // When this socket itself opened (taken from connectedAt). Stays null if it never opened, so a
    // previous connection's connectedAt cannot make this one look stable.
    let openedAtMs = null;
    const isCurrent = () => !this.stopping && this.socket === socket && generation === this.connectionGeneration;
    const on = (event, handler) => socket.ev.on(event, (...args) => {
      if (isCurrent()) return handler(...args);
    });
    socket.ws.on('CB:iq,,error', (node) => {
      if (!isCurrent()) return;
      const diagnostic = safeIqError(node);
      if (diagnostic) this.logger.warn({ upstream: diagnostic }, 'WhatsApp IQ request rejected');
    });
    on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr, isNewLogin } = update;
      if (qr) {
        const qrGeneration = ++this.qrGeneration;
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, {
            errorCorrectionLevel: 'M',
            margin: 2,
            width: 360
          });
          if (!isCurrent() || qrGeneration !== this.qrGeneration) return;
          this.state.qrDataUrl = qrDataUrl;
          this.state.qrAvailable = true;
          this.state.qrGeneratedAt = new Date().toISOString();
          this.state.connection = 'awaiting_scan';
          this.state.lastError = null;
          // A QR code means the version was accepted and only a scan is missing: replace the
          // update_client left by an earlier 405 so status checks do not report that an update is needed.
          this.state.recoveryAction = 'relink';
          this.emit('status', this.publicStatus());
        } catch (error) {
          this.logger.error({ err: error }, 'Failed to render pairing QR');
        }
      }

      if (isNewLogin) {
        this.qrGeneration += 1;
        this.state.qrAvailable = false;
        this.state.qrDataUrl = null;
        this.state.connection = 'pairing';
        this.state.lastError = null;
        this.state.recoveryAction = null;
        this.emit('status', this.publicStatus());
      }

      if (connection === 'open') {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
        this.qrGeneration += 1;
        this.reconnectAttempts = 0;
        this.sessionRetryAt = null;
        this.state.connection = 'connected';
        this.state.lastDisconnectCode = null;
        this.state.lastDisconnectReason = null;
        this.state.recoveryAction = null;
        this.state.qrAvailable = false;
        this.state.qrDataUrl = null;
        this.state.connectedAt = new Date().toISOString();
        openedAtMs = Date.parse(this.state.connectedAt);
        this.state.lastError = null;
        this.state.self = socket.user?.id ?? null;
        this.db.setMeta('linked_self', { jid: this.state.self, connectedAt: this.state.connectedAt });
        this.logger.info({ self: maskedJid(this.state.self) }, 'WhatsApp linked and connected');
        this.emit('status', this.publicStatus());
      }

      if (connection === 'close') {
        this.qrGeneration += 1;
        this.sessionRetryAt = null;
        const code = statusCode(lastDisconnect?.error);
        const safeReason = (value) => {
          if (typeof value !== 'string') return null;
          const trimmed = value.trim().slice(0, 120);
          return /^[A-Za-z0-9 _./:-]*$/.test(trimmed) ? trimmed : null;
        };
        const transportError = {
          name: typeof lastDisconnect?.error?.name === 'string' ? lastDisconnect.error.name.slice(0, 80) : null,
          kind: typeof lastDisconnect?.error?.constructor?.name === 'string' ? lastDisconnect.error.constructor.name.slice(0, 80) : null,
          data: typeof lastDisconnect?.error?.data === 'number' ? lastDisconnect.error.data : null,
          outputStatus: Number.isInteger(lastDisconnect?.error?.output?.statusCode) ? lastDisconnect.error.output.statusCode : null,
          reason: safeReason(lastDisconnect?.error?.message),
          payloadError: safeReason(lastDisconnect?.error?.output?.payload?.error),
          payloadReason: safeReason(lastDisconnect?.error?.output?.payload?.reason),
          causeCode: Number.isInteger(lastDisconnect?.error?.cause?.code) ? lastDisconnect.error.cause.code : null,
          causeName: typeof lastDisconnect?.error?.cause?.name === 'string' ? lastDisconnect.error.cause.name.slice(0, 80) : null
        };
        this.state.disconnectedAt = new Date().toISOString();
        this.state.qrAvailable = false;
        this.state.qrDataUrl = null;
        this.state.lastDisconnectCode = code;
        const reason = shortDisconnectReason(lastDisconnect?.error);
        this.state.lastDisconnectReason = reason;
        const connectedForMs = Number.isFinite(openedAtMs) ? Date.now() - openedAtMs : null;
        openedAtMs = null;
        const diagnosis = disconnectDiagnosis(code, DisconnectReason);
        if (code === DisconnectReason.restartRequired) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
          this.reconnectAttempts = 0;
          this.state.connection = 'reconnecting';
          this.state.recoveryAction = 'reconnect';
          this.state.lastError = null;
          this.logger.info({ code }, 'WhatsApp requested a linked-device connection restart');
          this.scheduleReconnect({ delayMs: 1_000 });
        } else if (diagnosis) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
          this.state.connection = diagnosis.connection;
          this.state.recoveryAction = diagnosis.recoveryAction;
          this.state.lastError = diagnosis.message;
          this.logger.warn({ code, reason, recoveryAction: diagnosis.recoveryAction, connectedForMs }, 'WhatsApp linked-device connection needs attention');
          if (code === CLIENT_OUTDATED_CODE) {
            // Version rejected: keep client_outdated/update_client so status checks flag it for a
            // person, and reconnect with the usual backoff after fetching the version again without the cache.
            this.forceWaWebVersionRefresh = true;
            this.scheduleReconnect();
          } else if (code === DisconnectReason.badSession) {
            this.scheduleSessionRetry({ connectedForMs });
          }
        } else {
          this.state.connection = 'disconnected';
          // Ordinary drops (428, 408, ...) are handled by the gateway's own backoff: clear any
          // recoveryAction left by an earlier 500, 405 or QR so status checks do not ask for a person.
          this.state.recoveryAction = null;
          this.state.lastError = lastDisconnect?.error?.message || `Connection closed (${code ?? 'unknown'})`;
          this.logger.warn({ code, transportError }, 'WhatsApp connection closed; reconnect scheduled');
          this.scheduleReconnect();
        }
        this.emit('status', this.publicStatus());
      }
    });

    on('messaging-history.set', (event) => {
      const source = `history:${event.syncType ?? 'unknown'}`;
      for (const chat of event.chats || []) {
        const normalized = normalizeChat(chat);
        if (normalized) this.db.upsertChat(normalized);
      }
      for (const contact of event.contacts || []) {
        const normalized = normalizeContact(contact);
        if (normalized) this.db.upsertContact(normalized);
      }
      for (const info of event.messages || []) {
        this.persistMessage(info, source, Boolean(this.config.autoDownloadHistoryMedia), false);
      }
      for (const mapping of event.lidPnMappings || []) this.db.upsertLidMapping(mapping);

      this.state.history = {
        status: event.isLatest ? 'complete' : 'syncing',
        syncType: event.syncType ?? null,
        progress: event.progress ?? null,
        messages: this.state.history.messages + (event.messages?.length || 0),
        chats: this.state.history.chats + (event.chats?.length || 0),
        contacts: this.state.history.contacts + (event.contacts?.length || 0),
        lastChunkAt: new Date().toISOString(),
        explicit: null,
        chunkOrder: event.chunkOrder ?? null,
        peerDataRequestSessionId: event.peerDataRequestSessionId
          ? String(event.peerDataRequestSessionId)
          : null
      };
      this.db.recordHistoryRun({
        syncType: event.syncType,
        progress: event.progress,
        messages: event.messages?.length || 0,
        chats: event.chats?.length || 0,
        contacts: event.contacts?.length || 0,
        isLatest: event.isLatest
      });
      this.db.addEvent('history.chunk', null, null, {
        syncType: event.syncType ?? null,
        progress: event.progress ?? null,
        isLatest: event.isLatest ?? null,
        chunkOrder: event.chunkOrder ?? null,
        peerDataRequestSessionId: event.peerDataRequestSessionId
          ? String(event.peerDataRequestSessionId)
          : null,
        messages: event.messages?.length || 0,
        chats: event.chats?.length || 0,
        contacts: event.contacts?.length || 0
      });
      this.emit('status', this.publicStatus());
    });

    on('messaging-history.status', (event) => {
      this.state.history.status = event.status;
      this.state.history.syncType = event.syncType;
      this.state.history.lastChunkAt = new Date().toISOString();
      this.state.history.explicit = event.explicit;
      this.db.addEvent('history.status', null, null, event);
      this.emit('status', this.publicStatus());
    });

    on('messages.upsert', ({ messages, type, requestId }) => {
      const source = type === 'notify' ? 'live' : `upsert:${type}`;
      for (const info of messages || []) {
        this.persistMessage(
          info,
          source,
          type === 'notify' && Boolean(this.config.autoDownloadLiveMedia),
          type === 'notify' && !requestId
        );
      }
      if (requestId) this.db.addEvent('messages.requested', null, null, { requestId, type });
    });

    on('messages.update', (updates) => this.applyMessageUpdates(updates));

    on('messages.delete', (event) => {
      if ('keys' in event) {
        for (const key of event.keys || []) {
          if (key.remoteJid && key.id) this.db.markDeleted(key.remoteJid, key.id, event);
        }
      } else if (event.jid) {
        this.db.addEvent('chat.messages_deleted', event.jid, null, event);
      }
    });

    on('messages.reaction', (events) => {
      for (const event of events || []) {
        this.db.addEvent('message.reaction', event.key?.remoteJid, event.key?.id, event.reaction);
      }
    });

    on('message-receipt.update', (events) => {
      for (const event of events || []) {
        this.db.addEvent('message.receipt', event.key?.remoteJid, event.key?.id, event.receipt);
      }
    });

    on('chats.upsert', (chats) => this.persistChats(chats));
    on('chats.update', (chats) => this.persistChats(chats));
    on('contacts.upsert', (contacts) => this.persistContacts(contacts));
    on('contacts.update', (contacts) => this.persistContacts(contacts));
    on('lid-mapping.update', (mapping) => this.db.upsertLidMapping(mapping));
    on('groups.upsert', (groups) => this.persistChats(groups));
    on('groups.update', (groups) => this.persistChats(groups));
  }

  applyMessageUpdates(updates) {
    for (const { key, update } of updates || []) {
      if (!key?.remoteJid || !key?.id) continue;
      if (update?.status != null) {
        this.db.updateMessageStatus(key.remoteJid, key.id, update.status, update);
      }
      // A linked-device REVOKE update uses a null body and this exact stub.
      // An absent/null body alone is not evidence of deletion.
      if (update?.messageStubType === WAMessageStubType.REVOKE) {
        this.db.markDeleted(key.remoteJid, key.id, update);
        continue;
      }
      if (!update?.message) continue;
      const existing = this.db.getMessage(key.remoteJid, key.id);
      let original = {};
      if (existing?.raw_json) {
        try { original = decodeBaileys(existing.raw_json); } catch {}
      }
      const mergedKey = { ...(original.key || {}), ...key };
      if (key.fromMe == null && existing) mergedKey.fromMe = Boolean(existing.from_me);
      if (key.participant == null && existing?.participant_id) mergedKey.participant = existing.participant_id;
      const isEdit = Boolean(update.message.editedMessage);
      const merged = normalizeMessage({
        ...original,
        key: mergedKey,
        message: update.message,
        // The edit event time must not move the original message in history.
        messageTimestamp: isEdit && existing?.timestamp != null
          ? existing.timestamp : update.messageTimestamp ?? existing?.timestamp,
        status: update.status ?? existing?.status
      });
      if (merged) this.db.upsertMessage(merged, 'message-update');
      if (isEdit) this.db.addEvent('message.edited', key.remoteJid, key.id, {
        observedVia: 'messages.update', observationScope: 'linked_device', remoteVerified: false,
        eventTimestamp: update.messageTimestamp ?? null
      });
    }
  }

  persistChats(chats) {
    for (const chat of chats || []) {
      const normalized = normalizeChat(chat);
      if (normalized) this.db.upsertChat(normalized);
    }
  }

  persistContacts(contacts) {
    for (const contact of contacts || []) {
      const normalized = normalizeContact(contact);
      if (normalized) this.db.upsertContact(normalized);
    }
  }

  persistMessage(info, source, downloadMedia, announce = false) {
    const normalized = normalizeMessage(info);
    if (!normalized) return;
    this.db.upsertMessage(normalized, source);
    this.state.lastMessageAt = new Date().toISOString();
    if (announce) {
      const event = publicMessage(normalized);
      this.emit('message', event);
      this.dispatchWebhook('message', event);
    }

    if (downloadMedia && normalized.hasMedia) {
      this.queueMediaDownload(info, normalized);
    }
  }

  queueMediaDownload(info, normalized) {
    if (normalized.mediaSize && normalized.mediaSize > this.config.mediaMaxBytes) {
      this.db.addEvent('media.skipped_size', normalized.chatId, normalized.id, {
        size: normalized.mediaSize,
        limit: this.config.mediaMaxBytes
      });
      return;
    }

    this.mediaQueue = this.mediaQueue
      .then(async () => {
        if (!this.socket) return;
        const buffer = await downloadMediaMessage(
          info,
          'buffer',
          {},
          { logger: this.protocolLogger, reuploadRequest: this.socket.updateMediaMessage }
        );
        if (buffer.length > this.config.mediaMaxBytes) {
          this.db.addEvent('media.skipped_size', normalized.chatId, normalized.id, {
            size: buffer.length,
            limit: this.config.mediaMaxBytes
          });
          return;
        }
        const day = new Date((normalized.timestamp || Math.floor(Date.now() / 1000)) * 1000)
          .toISOString().slice(0, 10);
        const dir = path.join(this.config.paths.media, day);
        fs.mkdirSync(dir, { recursive: true });
        const extension = mime.extension(normalized.mediaMime || '') || 'bin';
        const chatHash = crypto.createHash('sha256').update(normalized.chatId).digest('hex').slice(0, 12);
        const fileName = `${chatHash}-${safeFileSegment(normalized.id)}.${extension}`;
        const filePath = path.join(dir, fileName);
        fs.writeFileSync(filePath, buffer, { mode: 0o600 });
        this.db.setMediaPath(normalized.chatId, normalized.id, filePath);
        this.db.addEvent('media.downloaded', normalized.chatId, normalized.id, {
          filePath,
          size: buffer.length
        });
      })
      .catch((error) => {
        this.logger.warn({ err: error, messageId: normalized.id }, 'Media download failed');
        this.db.addEvent('media.download_failed', normalized.chatId, normalized.id, {
          error: error?.message || String(error)
        });
      });
  }

  // After a 500: leave the session state alone and reconnect in-process once after
  // sessionRetryDelayMs; when the window's attempts are used up, stay at inspect_session until a
  // person acts. If the dropped connection had been up for at least sessionStableMinMs, reconnect
  // after sessionStableRetryDelayMs instead; that is counted separately, not against the window.
  scheduleSessionRetry({ connectedForMs = null } = {}) {
    const now = Date.now();
    this.sessionRetryAt = null;
    if (this.stopping) return false;
    if (Number.isFinite(connectedForMs) && connectedForMs >= this.sessionStableMinMs) {
      this.sessionStableInWindow(now);
      this.sessionStableTimes.push(now);
      this.sessionStableTotal += 1;
      this.sessionRetryAt = new Date(now + this.sessionStableRetryDelayMs).toISOString();
      this.logger.warn({ sessionStableReconnects: this.sessionStableTimes.length, connectedForMs, delayMs: this.sessionStableRetryDelayMs }, 'Session rejected after a stable connection; reconnect scheduled (not counted toward the limit)');
      this.scheduleReconnect({ delayMs: this.sessionStableRetryDelayMs });
      return true;
    }
    if (this.sessionRetriesInWindow(now) >= this.sessionRetryMax) {
      this.logger.warn({ sessionAutoReconnects: this.sessionRetryTimes.length }, 'Session auto-reconnect limit reached; waiting for inspection');
      return false;
    }
    this.sessionRetryTimes.push(now);
    this.sessionRetryAt = new Date(now + this.sessionRetryDelayMs).toISOString();
    this.logger.warn({ sessionAutoReconnects: this.sessionRetryTimes.length, delayMs: this.sessionRetryDelayMs }, 'Session rejected; auto-reconnect scheduled with preserved state');
    this.scheduleReconnect({ delayMs: this.sessionRetryDelayMs });
    return true;
  }

  scheduleReconnect({ delayMs } = {}) {
    if (this.stopping || this.reconnectTimer) return;
    const generation = this.connectionGeneration;
    const baseDelay = Math.min(30_000, 1_000 * 2 ** Math.min(this.reconnectAttempts, 5));
    const delay = delayMs ?? Math.round(baseDelay * (0.8 + Math.random() * 0.4));
    if (delayMs == null) this.reconnectAttempts += 1;
    const timer = setTimeout(() => {
      if (this.reconnectTimer !== timer) return;
      this.reconnectTimer = null;
      this.sessionRetryAt = null;
      if (this.stopping || generation !== this.connectionGeneration || this.state.connection === 'connected') return;
      this.socket = null;
      this.connect();
    }, delay);
    this.reconnectTimer = timer;
    this.reconnectTimer.unref?.();
  }

  ensureConnected() {
    if (!this.socket || this.state.connection !== 'connected') {
      throw new Error('WhatsApp is not connected. Open the local dashboard and scan the QR code.');
    }
  }

  async readGroups() {
    this.ensureConnected();
    const groups = await this.socket.groupFetchAllParticipating();
    return Object.values(groups).map((group) => ({
      id: group.id,
      subject: group.subject ?? null,
      size: group.size ?? group.participants?.length ?? null
    }));
  }

  async readMemberGroups(participantJid) {
    const pn = /^[1-9]\d{5,14}@s\.whatsapp\.net$/;
    const lid = /^[1-9]\d{5,19}@lid$/;
    if (typeof participantJid !== 'string' || (!pn.test(participantJid) && !lid.test(participantJid))) {
      throw new Error('Use one exact participant phone JID or LID, never a name or group.');
    }
    this.ensureConnected();
    const socket = this.socket;
    const normalize = id => typeof id === 'string' ? id.replace(/:\d+@/, '@') : '';
    const accountId = normalize(socket.user?.id);
    const aliases = new Set([participantJid]);
    const mapping = socket.signalRepository?.lidMapping;
    const paired = pn.test(participantJid) ? await mapping?.getLIDForPN?.(participantJid) : await mapping?.getPNForLID?.(participantJid);
    if (paired && !(pn.test(participantJid) ? lid.test(paired) : pn.test(paired))) throw new Error('Invalid participant alias mapping; no group search performed.');
    if (paired) {
      const reverse = pn.test(paired) ? await mapping?.getLIDForPN?.(paired) : await mapping?.getPNForLID?.(paired);
      if (reverse && reverse !== participantJid) throw new Error('Conflicting participant alias mapping; no guessed identity used.');
      aliases.add(paired);
    }
    // One server snapshot replaces N sequential groupMetadata calls. No mutation, invitation or retry.
    const groups = await socket.groupFetchAllParticipating();
    if (this.socket !== socket || this.state.connection !== 'connected' || normalize(socket.user?.id) !== accountId) throw new Error('Account connection changed during group lookup.');
    if (!groups || typeof groups !== 'object' || Array.isArray(groups)) throw new Error('Participating-group snapshot unavailable.');
    const data = []; const unresolved = []; const ambiguous = [];
    const self = new Set([normalize(socket.user?.id), normalize(socket.user?.lid)].filter(Boolean));
    const expectedPn = [...aliases].find(x => pn.test(x));
    const expectedLid = [...aliases].find(x => lid.test(x));
    for (const g of Object.values(groups)) {
      if (!g || !/^\d+(?:-\d+)?@g\.us$/.test(g.id) || !Array.isArray(g.participants)) {
        unresolved.push(g?.id ?? null); continue;
      }
      // A truncated/empty participating-group snapshot cannot prove a person's absence.
      // Keep any positive match, but expose the incomplete coverage explicitly.
      if (g.participants.length === 0 || (Number.isInteger(g.size) && g.size > g.participants.length)) unresolved.push(g.id);
      const ids = person => [person.id, person.phoneNumber, person.lid].map(normalize).filter(Boolean);
      const matches = g.participants.filter(person => ids(person).some(id => aliases.has(id)));
      if (matches.length > 1 || matches.some(person => ids(person).some(id =>
        (expectedPn && pn.test(id) && id !== expectedPn) || (expectedLid && lid.test(id) && id !== expectedLid)))) {
        ambiguous.push(g.id); continue;
      }
      if (matches.length) {
        const participant = matches[0]; const me = g.participants.filter(person => ids(person).some(id => self.has(id)));
        data.push({ id: g.id, subject: g.subject ?? null, participant: { id: participant.id, phoneNumber: participant.phoneNumber ?? null,
          lid: participant.lid ?? null, admin: participant.admin ?? null }, selfIsAdmin: me.length === 1 ? ['admin','superadmin'].includes(me[0].admin) : null });
      } else if (g.participants.some(person => {
        const values = ids(person);
        return !values.length || (expectedPn && !expectedLid && !values.some(x => pn.test(x))) ||
          (expectedLid && !expectedPn && !values.some(x => lid.test(x)));
      }) && !unresolved.includes(g.id)) unresolved.push(g.id);
    }
    return { data, count: data.length, participantJid, fetchedAt: new Date().toISOString(),
      groupsInspected: Object.values(groups).length, unresolvedIdentityGroups: unresolved, ambiguousIdentityGroups: ambiguous,
      complete: unresolved.length === 0 && ambiguous.length === 0, coverage: 'only_current_participating_groups_returned_by_protocol',
      note: 'No per-group sweep, membership change or invitation. Missing/ambiguous identities are unverified, not proof of absence. Confirm the exact group and current admin permission before any change.' };
  }

  async readGroupMetadata(groupId) {
    if (typeof groupId !== 'string' || !/^\d+(?:-\d+)?@g\.us$/.test(groupId)) {
      throw new Error('A valid WhatsApp group JID is required.');
    }
    this.ensureConnected();
    const group = await this.socket.groupMetadata(groupId);
    if (group.id !== groupId) throw new Error('Group metadata identity mismatch.');
    return {
      id: group.id,
      subject: group.subject ?? null,
      description: group.desc ?? null,
      owner: group.owner ?? null,
      ownerPn: group.ownerPn ?? null,
      announce: group.announce ?? null,
      restrict: group.restrict ?? null,
      size: group.size ?? group.participants?.length ?? null,
      fetchedAt: new Date().toISOString(),
      participants: (group.participants || []).map((participant) => ({
        id: participant.id,
        phoneNumber: participant.phoneNumber ?? null,
        lid: participant.lid ?? null,
        admin: participant.admin ?? null
      }))
    };
  }

  async refreshContacts() {
    this.ensureConnected();
    await this.socket.resyncAppState(['critical_unblock_low'], false);
    return { refreshed: true, contacts: this.db.listContacts(10000).length };
  }

  async saveGroupContact({ jid, fullName, groupId }) {
    if (typeof jid !== 'string' || !/^\d{7,15}@s\.whatsapp\.net$/.test(jid)) {
      throw new Error('A phone-number WhatsApp JID is required.');
    }
    if (typeof fullName !== 'string' || !fullName.trim() || fullName.length > 100 || /[\r\n\x00-\x1f]/.test(fullName)) {
      throw new Error('A valid visible contact name is required.');
    }
    this.ensureConnected();
    const self = String(this.socket.user?.id || '').replace(/:\d+@/, '@');
    const me = this.socket.authState?.creds?.me || {};
    const selfIds = new Set([self, this.socket.user?.lid, me.id, me.lid].filter(Boolean).map((id) => String(id).replace(/:\d+@/, '@')));
    if (selfIds.has(jid)) return { status: 'excluded_self', jid, changed: false };
    const metadata = await this.readGroupMetadata(groupId);
    const participant = metadata.participants.find((person) => person.id === jid || person.phoneNumber === jid);
    if (!participant) throw new Error('Contact is not a current participant of the specified group.');
    if ([participant.id, participant.lid, participant.phoneNumber].some((id) => selfIds.has(id))) return { status: 'excluded_self', jid, changed: false };
    const ids = new Set([jid, participant.id, participant.lid].filter(Boolean));
    const lookup = () => this.db.listContacts(10000).filter((contact) => ids.has(contact.id));
    const existing = lookup().find((contact) => contact.name?.trim());
    if (existing) return { status: 'already_saved', jid, name: existing.name, changed: false };
    const name = fullName.trim();
    const lid = participant.id.endsWith('@lid') ? participant.id : participant.lid;
    await this.socket.addOrEditContact(jid, {
      fullName: name,
      firstName: name.split(/\s+/)[0],
      ...(lid ? { lidJid: lid } : {})
    });
    const synced = lookup().find((contact) => contact.name === name);
    return { status: synced ? 'saved_and_synced' : 'server_acknowledged_pending_sync', jid, name, changed: true, serverAcknowledged: true, syncedContact: synced || null };
  }

  resolveQuoted(chatId, quotedMessageId) {
    if (!quotedMessageId) return undefined;
    const raw = this.db.getRawMessage(chatId, quotedMessageId);
    if (!raw) throw new Error('Quoted message was not found in the local archive.');
    return decodeBaileys(raw);
  }

  async fetchEarlierHistory({ chatId, count = 50, anchorMessageId = null }) {
    this.ensureConnected();
    const jid = normalizeTarget(chatId);
    const requestedCount = Number(count);
    if (!Number.isInteger(requestedCount) || requestedCount < 1 || requestedCount > 100) {
      throw new Error('count must be an integer between 1 and 100.');
    }

    const anchor = this.db.getHistoryAnchor(jid, anchorMessageId);
    if (!anchor) {
      throw new Error('No local timestamped message is available as a history anchor for this chat.');
    }

    const key = {
      remoteJid: jid,
      id: anchor.id,
      fromMe: Boolean(anchor.from_me)
    };
    if (anchor.participant_id) key.participant = anchor.participant_id;

    // Baileys' on-demand history request names this wire field oldestMsgTimestampMs.
    const anchorTimestampMs = Number(anchor.timestamp) * 1000;
    const sessionId = await this.socket.fetchMessageHistory(
      requestedCount,
      key,
      anchorTimestampMs
    );
    const result = {
      accepted: true,
      sessionId: String(sessionId),
      chatId: jid,
      requestedCount,
      anchorMessageId: anchor.id,
      anchorTimestamp: Number(anchor.timestamp),
      note: 'A session ID confirms only that the request was sent; older messages are recorded only if the primary device returns a matching history chunk.'
    };
    this.db.addEvent('history.fetch_requested', jid, anchor.id, result);
    return result;
  }

  async sendText({ to, text, quotedMessageId = null, mentions = [] }) {
    this.ensureConnected();
    if (typeof text !== 'string' || !text.trim()) throw new Error('Text is required.');
    if (text.length > 60_000) throw new Error('Text is too long.');
    const jid = normalizeTarget(to);
    if (!Array.isArray(mentions)) throw new Error('mentions must be an array of WhatsApp participant JIDs.');
    if (mentions.length > 32) throw new Error('At most 32 mentions are supported in one message.');
    const mentionedJids = [...new Set(mentions.map((mention) => normalizeTarget(mention)))];
    if (mentionedJids.some((mention) => !mention.endsWith('@s.whatsapp.net') && !mention.endsWith('@lid'))) {
      throw new Error('Mention JIDs must identify WhatsApp participants.');
    }
    if (mentionedJids.length && !jid.endsWith('@g.us')) {
      throw new Error('Mentions are supported only for WhatsApp group messages.');
    }
    if (mentionedJids.length) {
      const metadata = await this.socket.groupMetadata(jid);
      const participantJids = new Set((metadata?.participants ?? []).flatMap((participant) => [
        participant?.id,
        participant?.jid,
        participant?.lid,
        participant?.phoneNumber
      ]).filter(Boolean).map(String));
      const unknownMention = mentionedJids.find((mention) => !participantJids.has(mention));
      if (unknownMention) throw new Error(`Mention target is not a current group participant: ${unknownMention}`);
    }
    for (const mention of mentionedJids) {
      const marker = `@${mention.slice(0, mention.indexOf('@'))}`;
      if (!text.includes(marker)) throw new Error(`Text must contain the visible mention marker ${marker}.`);
    }
    const quoted = this.resolveQuoted(jid, quotedMessageId);
    const content = mentionedJids.length ? { text, mentions: mentionedJids } : { text };
    const result = await this.socket.sendMessage(jid, content, quoted ? { quoted } : undefined);
    if (typeof result?.key?.id !== 'string' || !result.key.id) throw new Error('Send result is uncertain: no message ID returned; do not retry with a new key.');
    const normalized = normalizeMessage(result);
    if (normalized) this.db.upsertMessage(normalized, 'outbound-api');
    return {
      chatId: jid,
      messageId: result?.key?.id,
      timestamp: normalized?.timestamp ?? null,
      mentionedJids
    };
  }

  async sendMedia({ to, filePath, caption = '', asDocument = false, ptt = false, quotedMessageId = null }) {
    this.ensureConnected();
    if (!filePath || typeof filePath !== 'string') throw new Error('filePath is required.');
    const resolved = path.resolve(filePath);
    const stat = fs.statSync(resolved);
    if (!stat.isFile()) throw new Error('filePath must point to a file.');
    if (stat.size > this.config.mediaMaxBytes) throw new Error('Media file exceeds the configured limit.');

    const jid = normalizeTarget(to);
    const quoted = this.resolveQuoted(jid, quotedMessageId);
    const data = fs.readFileSync(resolved);
    const mimetype = mime.lookup(resolved) || 'application/octet-stream';
    const fileName = path.basename(resolved);
    let content;
    if (asDocument) {
      content = { document: data, mimetype, fileName, caption };
    } else if (mimetype.startsWith('image/')) {
      content = { image: data, mimetype, caption };
    } else if (mimetype.startsWith('video/')) {
      content = { video: data, mimetype, caption };
    } else if (mimetype.startsWith('audio/')) {
      content = { audio: data, mimetype, ptt: Boolean(ptt) };
    } else {
      content = { document: data, mimetype, fileName, caption };
    }

    const result = await this.socket.sendMessage(jid, content, quoted ? { quoted } : undefined);
    if (typeof result?.key?.id !== 'string' || !result.key.id) throw new Error('Send result is uncertain: no message ID returned; do not retry with a new key.');
    const normalized = normalizeMessage(result);
    if (normalized) this.db.upsertMessage(normalized, 'outbound-api');
    return { chatId: jid, messageId: result?.key?.id, timestamp: normalized?.timestamp ?? null };
  }

  resolveArchivedMessage({ chatId, messageId, fromMe, participant }, { own = false } = {}) {
    if (typeof chatId !== 'string' || !/^[1-9]\d{5,19}(?:-\d+)?@(s\.whatsapp\.net|g\.us|lid)$/.test(chatId)
      || ((chatId.endsWith('@s.whatsapp.net') || chatId.endsWith('@lid')) && chatId.includes('-'))) {
      throw new Error('chatId must be one exact personal or group archived JID.');
    }
    if (typeof messageId !== 'string' || !/^[A-Za-z0-9._:-]{1,250}$/.test(messageId)) {
      throw new Error('messageId must be one exact archived message ID.');
    }
    const message = this.db.getMessage(chatId, messageId);
    if (!message) throw new Error('Exact message was not found in the local archive.');
    if (message.deleted) throw new Error('The archived message is already deleted.');
    if (own && !message.from_me) throw new Error('Only a message sent by the linked account may be changed.');
    let original = {};
    const raw = message.raw_json ?? this.db.getRawMessage?.(chatId, messageId);
    if (raw) {
      try { original = decodeBaileys(raw); } catch { throw new Error('Archived message key cannot be decoded.'); }
    }
    const key = { ...(original.key || {}), remoteJid: chatId, id: messageId, fromMe: Boolean(message.from_me) };
    if (original.key && (original.key.remoteJid !== chatId || original.key.id !== messageId
      || (original.key.fromMe != null && Boolean(original.key.fromMe) !== Boolean(message.from_me)))) {
      throw new Error('Archived message identity is inconsistent; no action was sent.');
    }
    if (!key.participant && message.participant_id) key.participant = message.participant_id;
    // Older MCP clients inject fromMe:false by default. It is not authoritative;
    // an explicit true or participant must agree with the actual archive key.
    if (fromMe != null && typeof fromMe !== 'boolean') throw new Error('fromMe must be boolean when supplied.');
    if (fromMe === true && !key.fromMe) throw new Error('fromMe conflicts with the archived message.');
    if (participant != null && participant !== key.participant && participant !== key.participantAlt) {
      throw new Error('participant conflicts with the archived message.');
    }
    if (chatId.endsWith('@g.us') && !key.fromMe && !key.participant) {
      throw new Error('The archived group message has no exact sender key.');
    }
    return { message, key };
  }

  assertMessageMutationAccount({ confirm, expectedSelfJid }) {
    this.ensureConnected();
    if (confirm !== true) throw new Error('Explicit confirm:true is required for a message change.');
    if (typeof expectedSelfJid !== 'string' || !/^[1-9]\d{5,14}@s\.whatsapp\.net$/.test(expectedSelfJid)) {
      throw new Error('expectedSelfJid must be the exact linked account phone JID.');
    }
    const user = this.socket.user || this.socket.authState?.creds?.me;
    if (typeof user?.id !== 'string' || user.id.replace(/:\d+@/, '@') !== expectedSelfJid) {
      throw new Error('Gateway account mismatch; no message change was sent.');
    }
  }

  async editText({ chatId, messageId, text, confirm, expectedSelfJid }) {
    this.assertMessageMutationAccount({ confirm, expectedSelfJid });
    if (typeof text !== 'string' || !text.trim() || text.length > 60_000) throw new Error('text must be 1..60000 characters and not blank.');
    const { message, key } = this.resolveArchivedMessage({ chatId, messageId }, { own: true });
    if (!['conversation', 'extendedTextMessage'].includes(message.type)) {
      throw new Error('Only ordinary text messages can be edited through this route.');
    }
    const result = await this.socket.sendMessage(chatId, { text, edit: key });
    if (typeof result?.key?.id !== 'string' || !result.key.id) throw new Error('Edit result is uncertain: no message ID returned; do not retry with a new key.');
    const accepted = { chatId, messageId, requestMessageId: result.key.id,
      accepted: true, remoteVerified: false, state: 'accepted_not_confirmed' };
    this.db.addEvent('message.edit_requested', chatId, messageId, accepted);
    return accepted;
  }

  async revokeMessage({ chatId, messageId, confirm, expectedSelfJid }) {
    this.assertMessageMutationAccount({ confirm, expectedSelfJid });
    const { key } = this.resolveArchivedMessage({ chatId, messageId }, { own: true });
    const result = await this.socket.sendMessage(chatId, { delete: key });
    if (typeof result?.key?.id !== 'string' || !result.key.id) throw new Error('Revoke result is uncertain: no message ID returned; do not retry with a new key.');
    const accepted = { chatId, messageId, requestMessageId: result.key.id,
      accepted: true, remoteVerified: false, state: 'accepted_not_confirmed' };
    this.db.addEvent('message.revoke_requested', chatId, messageId, accepted);
    return accepted;
  }

  async sendReaction({ chatId, messageId, emoji, fromMe, participant }) {
    this.ensureConnected();
    if (typeof emoji !== 'string' || emoji.length > 16) throw new Error('A valid emoji is required.');
    const { key } = this.resolveArchivedMessage({ chatId, messageId, fromMe, participant });
    const result = await this.socket.sendMessage(chatId, { react: { text: emoji, key } });
    if (typeof result?.key?.id !== 'string' || !result.key.id) throw new Error('Reaction result is uncertain: no message ID returned; do not retry with a new key.');
    return { chatId, messageId: result.key.id, reactedTo: messageId, accepted: true, remoteVerified: false };
  }

  async markRead({ chatId, messageId, fromMe, participant }) {
    this.ensureConnected();
    const { key } = this.resolveArchivedMessage({ chatId, messageId, fromMe, participant });
    await this.socket.readMessages([key]);
    return { chatId, messageId, read: true, accepted: true, remoteVerified: false };
  }

  async dispatchWebhook(event, payload) {
    if (!this.config.webhookUrl) return;
    const body = JSON.stringify({ event, occurredAt: new Date().toISOString(), data: payload });
    const headers = { 'content-type': 'application/json' };
    if (this.config.webhookSecret) {
      headers['x-whatsapp-gateway-signature'] = `sha256=${crypto
        .createHmac('sha256', this.config.webhookSecret)
        .update(body)
        .digest('hex')}`;
    }
    try {
      const response = await fetch(this.config.webhookUrl, {
        method: 'POST',
        headers,
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000)
      });
      if (!response.ok) throw new Error(`Webhook returned HTTP ${response.status}`);
    } catch (error) {
      this.logger.warn({ err: error }, 'Webhook delivery failed');
    }
  }
}

export { normalizeTarget };
