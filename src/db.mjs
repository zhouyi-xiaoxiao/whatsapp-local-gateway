import { requestErrorBody } from './errors.mjs';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

function nowSeconds() {
  return Math.floor(Date.now() / 1000);
}

function safeJson(value) {
  if (value == null) return null;
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map((key) => (
      `${JSON.stringify(key)}:${canonicalJson(value[key])}`
    )).join(',')}}`;
  }
  return JSON.stringify(value);
}

export class GatewayDatabase {
  constructor(filePath) {
    this.db = new DatabaseSync(filePath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chats (
        id TEXT PRIMARY KEY,
        name TEXT,
        kind TEXT,
        unread_count INTEGER,
        last_message_ts INTEGER,
        raw_json TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS contacts (
        id TEXT PRIMARY KEY,
        phone TEXT,
        name TEXT,
        notify_name TEXT,
        verified_name TEXT,
        raw_json TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        chat_id TEXT NOT NULL,
        id TEXT NOT NULL,
        participant_id TEXT,
        from_me INTEGER NOT NULL DEFAULT 0,
        timestamp INTEGER,
        type TEXT,
        text TEXT,
        caption TEXT,
        quoted_message_id TEXT,
        status TEXT,
        has_media INTEGER NOT NULL DEFAULT 0,
        media_mime TEXT,
        media_file_name TEXT,
        media_size INTEGER,
        media_path TEXT,
        deleted INTEGER NOT NULL DEFAULT 0,
        raw_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, id)
      );

      CREATE INDEX IF NOT EXISTS idx_messages_timestamp
        ON messages(timestamp DESC);
      CREATE INDEX IF NOT EXISTS idx_messages_chat_timestamp
        ON messages(chat_id, timestamp DESC);

      CREATE TABLE IF NOT EXISTS message_sources (
        chat_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        source TEXT NOT NULL,
        first_seen_at INTEGER NOT NULL,
        last_seen_at INTEGER NOT NULL,
        PRIMARY KEY (chat_id, message_id, source),
        FOREIGN KEY (chat_id, message_id) REFERENCES messages(chat_id, id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS message_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        chat_id TEXT,
        message_id TEXT,
        event_type TEXT NOT NULL,
        payload_json TEXT,
        occurred_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS raw_events (
        event_id INTEGER PRIMARY KEY AUTOINCREMENT,
        source TEXT NOT NULL,
        chat_id TEXT,
        message_id TEXT,
        observed_at INTEGER NOT NULL,
        payload_sha256 TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_raw_events_message
        ON raw_events(chat_id, message_id, observed_at);

      CREATE TABLE IF NOT EXISTS lid_mappings (
        lid TEXT PRIMARY KEY,
        pn TEXT NOT NULL,
        raw_json TEXT,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbound_requests (
        idempotency_key TEXT PRIMARY KEY,
        request_type TEXT NOT NULL,
        request_hash TEXT,
        request_json TEXT,
        result_json TEXT,
        status TEXT NOT NULL DEFAULT 'completed',
        created_at INTEGER NOT NULL,
        updated_at INTEGER
      );

      CREATE TABLE IF NOT EXISTS history_runs (
        run_id INTEGER PRIMARY KEY AUTOINCREMENT,
        sync_type TEXT,
        progress INTEGER,
        message_count INTEGER NOT NULL DEFAULT 0,
        chat_count INTEGER NOT NULL DEFAULT 0,
        contact_count INTEGER NOT NULL DEFAULT 0,
        is_latest INTEGER,
        started_at INTEGER NOT NULL,
        completed_at INTEGER
      );
    `);

    const outboundColumns = new Set(
      this.db.prepare('PRAGMA table_info(outbound_requests)').all().map((column) => column.name)
    );
    if (!outboundColumns.has('request_hash')) {
      this.db.exec('ALTER TABLE outbound_requests ADD COLUMN request_hash TEXT');
    }
    if (!outboundColumns.has('status')) {
      this.db.exec("ALTER TABLE outbound_requests ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'");
    }
    if (!outboundColumns.has('updated_at')) {
      this.db.exec('ALTER TABLE outbound_requests ADD COLUMN updated_at INTEGER');
    }
  }

  close() {
    this.db.close();
  }

  setMeta(key, value) {
    this.db.prepare(`
      INSERT INTO meta(key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at
    `).run(key, safeJson(value), nowSeconds());
  }

  getMeta(key) {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    if (!row) return null;
    try { return JSON.parse(row.value); } catch { return row.value; }
  }

  upsertChat(chat) {
    if (!chat?.id) return;
    this.db.prepare(`
      INSERT INTO chats(id, name, kind, unread_count, last_message_ts, raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name=COALESCE(excluded.name, chats.name),
        kind=COALESCE(excluded.kind, chats.kind),
        unread_count=COALESCE(excluded.unread_count, chats.unread_count),
        last_message_ts=MAX(COALESCE(excluded.last_message_ts, 0), COALESCE(chats.last_message_ts, 0)),
        raw_json=COALESCE(excluded.raw_json, chats.raw_json),
        updated_at=excluded.updated_at
    `).run(
      chat.id,
      chat.name ?? null,
      chat.kind ?? null,
      chat.unreadCount ?? null,
      chat.lastMessageTs ?? null,
      safeJson(chat.raw),
      nowSeconds()
    );
  }

  upsertContact(contact) {
    if (!contact?.id) return;
    this.db.prepare(`
      INSERT INTO contacts(id, phone, name, notify_name, verified_name, raw_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        phone=COALESCE(excluded.phone, contacts.phone),
        name=COALESCE(excluded.name, contacts.name),
        notify_name=COALESCE(excluded.notify_name, contacts.notify_name),
        verified_name=COALESCE(excluded.verified_name, contacts.verified_name),
        raw_json=COALESCE(excluded.raw_json, contacts.raw_json),
        updated_at=excluded.updated_at
    `).run(
      contact.id,
      contact.phone ?? null,
      contact.name ?? null,
      contact.notifyName ?? null,
      contact.verifiedName ?? null,
      safeJson(contact.raw),
      nowSeconds()
    );
  }

  upsertMessage(message, source = 'live') {
    if (!message?.chatId || !message?.id) return false;
    const timestamp = message.timestamp ?? null;
    const now = nowSeconds();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = this.db.prepare(`
      INSERT INTO messages(
        chat_id, id, participant_id, from_me, timestamp, type, text, caption,
        quoted_message_id, status, has_media, media_mime, media_file_name,
        media_size, media_path, deleted, raw_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(chat_id, id) DO UPDATE SET
        participant_id=COALESCE(excluded.participant_id, messages.participant_id),
        from_me=excluded.from_me,
        timestamp=COALESCE(excluded.timestamp, messages.timestamp),
        type=COALESCE(excluded.type, messages.type),
        text=COALESCE(excluded.text, messages.text),
        caption=COALESCE(excluded.caption, messages.caption),
        quoted_message_id=COALESCE(excluded.quoted_message_id, messages.quoted_message_id),
        status=COALESCE(excluded.status, messages.status),
        has_media=MAX(excluded.has_media, messages.has_media),
        media_mime=COALESCE(excluded.media_mime, messages.media_mime),
        media_file_name=COALESCE(excluded.media_file_name, messages.media_file_name),
        media_size=COALESCE(excluded.media_size, messages.media_size),
        media_path=COALESCE(excluded.media_path, messages.media_path),
        deleted=MAX(excluded.deleted, messages.deleted),
        raw_json=COALESCE(excluded.raw_json, messages.raw_json),
        updated_at=excluded.updated_at
      `).run(
      message.chatId,
      message.id,
      message.participantId ?? null,
      message.fromMe ? 1 : 0,
      timestamp,
      message.type ?? null,
      message.text ?? null,
      message.caption ?? null,
      message.quotedMessageId ?? null,
      message.status ?? null,
      message.hasMedia ? 1 : 0,
      message.mediaMime ?? null,
      message.mediaFileName ?? null,
      message.mediaSize ?? null,
      message.mediaPath ?? null,
      message.deleted ? 1 : 0,
      message.rawJson ?? safeJson(message.raw),
      now,
      now
      );

      this.db.prepare(`
      INSERT INTO message_sources(chat_id, message_id, source, first_seen_at, last_seen_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(chat_id, message_id, source) DO UPDATE SET last_seen_at=excluded.last_seen_at
      `).run(message.chatId, message.id, source, now, now);

      this.upsertChat({
        id: message.chatId,
        kind: message.chatId.endsWith('@g.us') ? 'group' : 'direct',
        lastMessageTs: timestamp
      });

      const payload = message.rawJson ?? safeJson(message.raw) ?? '{}';
      this.db.prepare(`
        INSERT INTO raw_events(
          source, chat_id, message_id, observed_at, payload_sha256, payload_json
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        source,
        message.chatId,
        message.id,
        now,
        crypto.createHash('sha256').update(payload).digest('hex'),
        payload
      );
      this.db.exec('COMMIT');
      return result.changes > 0;
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  updateMessageStatus(chatId, id, status, payload = null) {
    this.db.prepare(`
      UPDATE messages SET status = ?, updated_at = ? WHERE chat_id = ? AND id = ?
    `).run(String(status), nowSeconds(), chatId, id);
    this.addEvent('message.status', chatId, id, payload ?? { status });
  }

  markDeleted(chatId, id, payload = null) {
    this.db.prepare(`
      UPDATE messages SET deleted = 1, updated_at = ? WHERE chat_id = ? AND id = ?
    `).run(nowSeconds(), chatId, id);
    this.addEvent('message.deleted', chatId, id, payload);
  }

  setMediaPath(chatId, id, mediaPath) {
    this.db.prepare(`
      UPDATE messages SET media_path = ?, updated_at = ? WHERE chat_id = ? AND id = ?
    `).run(mediaPath, nowSeconds(), chatId, id);
  }

  addEvent(eventType, chatId = null, messageId = null, payload = null) {
    this.db.prepare(`
      INSERT INTO message_events(chat_id, message_id, event_type, payload_json, occurred_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(chatId, messageId, eventType, safeJson(payload), nowSeconds());
  }

  upsertLidMapping(mapping) {
    if (!mapping?.lid || !mapping?.pn) return;
    this.db.prepare(`
      INSERT INTO lid_mappings(lid, pn, raw_json, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(lid) DO UPDATE SET
        pn=excluded.pn, raw_json=excluded.raw_json, updated_at=excluded.updated_at
    `).run(mapping.lid, mapping.pn, safeJson(mapping), nowSeconds());
  }

  getRawMessage(chatId, id) {
    return this.db.prepare(`
      SELECT raw_json FROM messages WHERE chat_id = ? AND id = ?
    `).get(chatId, id)?.raw_json ?? null;
  }

  getMessage(chatId, id) {
    return this.db.prepare(`
      SELECT * FROM messages WHERE chat_id = ? AND id = ?
    `).get(chatId, id) ?? null;
  }

  listMessageEvents({ chatId, messageId, limit = 50 }) {
    if (typeof chatId !== 'string' || !chatId || typeof messageId !== 'string' || !messageId) {
      throw new Error('Exact chatId and messageId are required.');
    }
    const rows = this.db.prepare(`
      SELECT chat_id, message_id, event_type, occurred_at, payload_json
      FROM message_events WHERE chat_id = ? AND message_id = ?
      ORDER BY event_id DESC LIMIT ?
    `).all(chatId, messageId, Math.max(1, Math.min(Number(limit) || 50, 100)));
    // Never expose raw protocol blobs, media keys, or archived bodies through event lookup.
    return rows.map(({ payload_json, ...row }) => {
      let payload = {}; try { payload = JSON.parse(payload_json) || {}; } catch {}
      const fields = ['status', 'receiptTimestamp', 'readTimestamp', 'playedTimestamp', 'state', 'remoteVerified'];
      return { ...row, details: Object.fromEntries(fields.filter(k =>
        ['string', 'number', 'boolean'].includes(typeof payload[k])).map(k => [k, payload[k]])) };
    });
  }

  getOutboundOperation(key) {
    const row = this.db.prepare(`SELECT request_type, status, result_json, created_at, updated_at
      FROM outbound_requests WHERE idempotency_key = ?`).get(key);
    if (!row) return null;
    let result = null; try { result = JSON.parse(row.result_json); } catch {}
    return { idempotencyKey: key, requestType: row.request_type, status: row.status,
      result, createdAt: row.created_at, updatedAt: row.updated_at,
      note: 'completed is a local operation record, not proof of recipient delivery or remote mutation.' };
  }

  getHistoryAnchor(chatId, messageId = null) {
    if (messageId) {
      return this.db.prepare(`
        SELECT chat_id, id, participant_id, from_me, timestamp
        FROM messages
        WHERE chat_id = ? AND id = ? AND timestamp IS NOT NULL
      `).get(chatId, messageId) ?? null;
    }
    return this.db.prepare(`
      SELECT chat_id, id, participant_id, from_me, timestamp
      FROM messages
      WHERE chat_id = ? AND timestamp IS NOT NULL
      ORDER BY timestamp ASC, id ASC
      LIMIT 1
    `).get(chatId) ?? null;
  }

  listMessages({
    chatId = null,
    messageId = null,
    query = null,
    before = null,
    after = null,
    limit = 100
  } = {}) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 1000));
    const clauses = [];
    const params = [];
    if (chatId) { clauses.push('m.chat_id = ?'); params.push(chatId); }
    if (messageId) { clauses.push('m.id = ?'); params.push(messageId); }
    if (query) {
      const safeQuery = String(query).trim().slice(0, 500);
      if (safeQuery) {
        clauses.push(`(
          instr(lower(COALESCE(m.text, '')), lower(?)) > 0 OR
          instr(lower(COALESCE(m.caption, '')), lower(?)) > 0
        )`);
        params.push(safeQuery, safeQuery);
      }
    }
    if (before) { clauses.push('m.timestamp < ?'); params.push(Number(before)); }
    if (after) { clauses.push('m.timestamp > ?'); params.push(Number(after)); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db.prepare(`
      SELECT
        m.chat_id, m.id, m.participant_id, m.from_me, m.timestamp, m.type,
        m.text, m.caption, m.quoted_message_id, m.status, m.has_media,
        m.media_mime, m.media_file_name, m.media_size, m.media_path, m.deleted,
        GROUP_CONCAT(ms.source) AS sources
      FROM messages m
      LEFT JOIN message_sources ms ON ms.chat_id=m.chat_id AND ms.message_id=m.id
      ${where}
      GROUP BY m.chat_id, m.id
      ORDER BY m.timestamp DESC
      LIMIT ?
    `).all(...params, safeLimit);
  }

  listChats(limit = 500) {
    return this.db.prepare(`
      SELECT c.*, COUNT(m.id) AS message_count, MIN(m.timestamp) AS earliest_message_ts,
             MAX(m.timestamp) AS latest_message_ts
      FROM chats c LEFT JOIN messages m ON m.chat_id=c.id
      GROUP BY c.id ORDER BY COALESCE(MAX(m.timestamp), c.last_message_ts) DESC LIMIT ?
    `).all(Math.max(1, Math.min(Number(limit) || 500, 5000)));
  }

  listContacts(limit = 1000) {
    return this.db.prepare(`
      SELECT id, phone, name, notify_name, verified_name, updated_at
      FROM contacts ORDER BY COALESCE(name, notify_name, phone, id) LIMIT ?
    `).all(Math.max(1, Math.min(Number(limit) || 1000, 10000)));
  }

  getCoverage() {
    return this.db.prepare(`
      SELECT
        m.chat_id,
        COALESCE(c.name, m.chat_id) AS chat_name,
        COUNT(*) AS message_count,
        MIN(m.timestamp) AS earliest_message_ts,
        MAX(m.timestamp) AS latest_message_ts,
        SUM(CASE WHEN m.has_media=1 THEN 1 ELSE 0 END) AS media_messages,
        SUM(CASE WHEN m.media_path IS NOT NULL THEN 1 ELSE 0 END) AS downloaded_media,
        SUM(CASE WHEN m.deleted=1 THEN 1 ELSE 0 END) AS deleted_messages,
        SUM(CASE WHEN EXISTS(
          SELECT 1 FROM message_sources s
          WHERE s.chat_id=m.chat_id AND s.message_id=m.id AND s.source LIKE 'history%'
        ) THEN 1 ELSE 0 END) AS history_messages,
        SUM(CASE WHEN EXISTS(
          SELECT 1 FROM message_sources s
          WHERE s.chat_id=m.chat_id AND s.message_id=m.id AND s.source='iphone-export'
        ) THEN 1 ELSE 0 END) AS iphone_export_messages
      FROM messages m LEFT JOIN chats c ON c.id=m.chat_id
      GROUP BY m.chat_id ORDER BY latest_message_ts DESC
    `).all();
  }

  getStats() {
    return this.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM messages) AS messages,
        (SELECT COUNT(*) FROM chats) AS chats,
        (SELECT COUNT(*) FROM contacts) AS contacts,
        (SELECT COUNT(*) FROM messages WHERE media_path IS NOT NULL) AS media_files,
        (SELECT MIN(timestamp) FROM messages) AS earliest_message_ts,
        (SELECT MAX(timestamp) FROM messages) AS latest_message_ts
    `).get();
  }

  hasOutboundRequest(idempotencyKey) {
    if (!idempotencyKey) return null;
    const row = this.db.prepare(`
      SELECT result_json FROM outbound_requests WHERE idempotency_key = ?
    `).get(idempotencyKey);
    if (!row) return null;
    try { return JSON.parse(row.result_json); } catch { return { raw: row.result_json }; }
  }

  reserveOutboundRequest(idempotencyKey, requestType, request, beforeReserve = null) {
    if (!idempotencyKey) {
      beforeReserve?.();
      return { state: 'untracked' };
    }
    const requestJson = canonicalJson(request);
    const requestHash = crypto.createHash('sha256')
      .update(`${requestType}\0${requestJson}`)
      .digest('hex');
    const now = nowSeconds();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const row = this.db.prepare(`
        SELECT request_type, request_hash, result_json, status
        FROM outbound_requests WHERE idempotency_key = ?
      `).get(idempotencyKey);
      if (row) {
        if (row.request_type !== requestType || (row.request_hash && row.request_hash !== requestHash)) {
          const error = new Error('Idempotency-Key was already used for a different request.');
          error.httpStatus = 409;
          throw error;
        }
        this.db.exec('COMMIT');
        if (row.status === 'completed' && row.result_json) {
          try { return { state: 'completed', result: JSON.parse(row.result_json) }; }
          catch { return { state: 'completed', result: { raw: row.result_json } }; }
        }
        return { state: row.status || 'uncertain' };
      }

      // Pure synchronous checks run after replay lookup and before reserving a key.
      beforeReserve?.();
      this.db.prepare(`
        INSERT INTO outbound_requests(
          idempotency_key, request_type, request_hash, request_json,
          result_json, status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, NULL, 'pending', ?, ?)
      `).run(idempotencyKey, requestType, requestHash, requestJson, now, now);
      this.db.exec('COMMIT');
      return { state: 'new' };
    } catch (error) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }

  completeOutboundRequest(idempotencyKey, result) {
    if (!idempotencyKey) return;
    this.db.prepare(`
      UPDATE outbound_requests
      SET result_json = ?, status = 'completed', updated_at = ?
      WHERE idempotency_key = ?
    `).run(safeJson(result), nowSeconds(), idempotencyKey);
  }

  markOutboundRejected(idempotencyKey, error) {
    if (!idempotencyKey) return;
    this.db.prepare(`
      UPDATE outbound_requests
      SET result_json = ?, status = 'rejected', updated_at = ?
      WHERE idempotency_key = ? AND status = 'pending'
    `).run(safeJson(requestErrorBody(error)), nowSeconds(), idempotencyKey);
  }

  markOutboundUncertain(idempotencyKey, error) {
    if (!idempotencyKey) return;
    this.db.prepare(`
      UPDATE outbound_requests
      SET result_json = ?, status = 'uncertain', updated_at = ?
      WHERE idempotency_key = ? AND status = 'pending'
    `).run(safeJson(requestErrorBody(error)), nowSeconds(), idempotencyKey);
  }

  saveOutboundRequest(idempotencyKey, requestType, request, result) {
    if (!idempotencyKey) return;
    this.db.prepare(`
      INSERT OR REPLACE INTO outbound_requests(
        idempotency_key, request_type, request_hash, request_json, result_json,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'completed', ?, ?)
    `).run(
      idempotencyKey,
      requestType,
      crypto.createHash('sha256').update(`${requestType}\0${canonicalJson(request)}`).digest('hex'),
      safeJson(request),
      safeJson(result),
      nowSeconds(),
      nowSeconds()
    );
  }

  recordHistoryRun({ syncType, progress, messages, chats, contacts, isLatest }) {
    const result = this.db.prepare(`
      INSERT INTO history_runs(
        sync_type, progress, message_count, chat_count, contact_count,
        is_latest, started_at, completed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(syncType ?? 'unknown'),
      progress ?? null,
      messages ?? 0,
      chats ?? 0,
      contacts ?? 0,
      isLatest == null ? null : (isLatest ? 1 : 0),
      nowSeconds(),
      isLatest ? nowSeconds() : null
    );
    return Number(result.lastInsertRowid);
  }
}
