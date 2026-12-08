import { BufferJSON, getContentType } from '@whiskeysockets/baileys';

export function encodeBaileys(value) {
  return JSON.stringify(value, BufferJSON.replacer);
}

export function decodeBaileys(value) {
  return JSON.parse(value, BufferJSON.reviver);
}

export function toNumber(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  if (typeof value.toNumber === 'function') return value.toNumber();
  if (typeof value.low === 'number') {
    return value.low + (value.high || 0) * 0x100000000;
  }
  return null;
}

export function unwrapMessage(input) {
  let message = input;
  const wrappers = [
    'ephemeralMessage',
    'viewOnceMessage',
    'viewOnceMessageV2',
    'viewOnceMessageV2Extension',
    'documentWithCaptionMessage',
    'editedMessage'
  ];

  for (let depth = 0; depth < 8 && message; depth += 1) {
    const wrapper = wrappers.find((key) => message[key]?.message);
    if (!wrapper) break;
    message = message[wrapper].message;
  }
  return message || {};
}

function extractText(type, payload, message) {
  if (!type) return null;
  if (type === 'conversation') return message.conversation || null;
  if (typeof payload === 'string') return payload;
  return payload?.text
    ?? payload?.caption
    ?? payload?.selectedDisplayText
    ?? payload?.selectedButtonId
    ?? payload?.title
    ?? payload?.name
    ?? payload?.contentText
    ?? payload?.hydratedContentText
    ?? payload?.nativeFlowResponseMessage?.paramsJson
    ?? null;
}

function mediaDetails(type, payload) {
  const mediaTypes = new Set([
    'imageMessage',
    'videoMessage',
    'audioMessage',
    'documentMessage',
    'stickerMessage',
    'ptvMessage'
  ]);
  const hasMedia = mediaTypes.has(type);
  return {
    hasMedia,
    mediaMime: hasMedia ? (payload?.mimetype ?? null) : null,
    mediaFileName: hasMedia ? (payload?.fileName ?? null) : null,
    mediaSize: hasMedia ? toNumber(payload?.fileLength) : null
  };
}

export function normalizeMessage(info) {
  const chatId = info?.key?.remoteJid;
  const id = info?.key?.id;
  if (!chatId || !id) return null;

  const message = unwrapMessage(info.message);
  const type = getContentType(message) || Object.keys(message)[0] || 'unknown';
  const payload = type === 'conversation' ? message : message[type];
  const contextInfo = payload?.contextInfo ?? null;
  const text = extractText(type, payload, message);
  const caption = payload?.caption ?? null;
  const media = mediaDetails(type, payload);

  return {
    chatId,
    id,
    participantId: info.key.participant
      ?? info.key.participantAlt
      ?? info.participant
      ?? null,
    fromMe: Boolean(info.key.fromMe),
    timestamp: toNumber(info.messageTimestamp),
    type,
    text,
    caption,
    quotedMessageId: contextInfo?.stanzaId ?? null,
    status: info.status == null ? null : String(info.status),
    ...media,
    deleted: type === 'protocolMessage' && payload?.type === 0,
    rawJson: encodeBaileys(info)
  };
}

export function normalizeChat(chat) {
  if (!chat?.id) return null;
  return {
    id: chat.id,
    name: chat.name ?? chat.subject ?? null,
    kind: chat.id.endsWith('@g.us') ? 'group' : 'direct',
    unreadCount: chat.unreadCount ?? null,
    lastMessageTs: toNumber(chat.conversationTimestamp),
    raw: chat
  };
}

export function normalizeContact(contact) {
  if (!contact?.id) return null;
  const phone = contact.id.endsWith('@s.whatsapp.net')
    ? contact.id.slice(0, -'@s.whatsapp.net'.length)
    : null;
  return {
    id: contact.id,
    phone,
    name: contact.name ?? contact.shortName ?? null,
    notifyName: contact.notify ?? contact.pushName ?? null,
    verifiedName: contact.verifiedName ?? contact.verifiedNameCertificate ?? null,
    raw: contact
  };
}

export function publicMessage(message) {
  return {
    chatId: message.chatId,
    id: message.id,
    participantId: message.participantId,
    fromMe: message.fromMe,
    timestamp: message.timestamp,
    type: message.type,
    text: message.text,
    caption: message.caption,
    quotedMessageId: message.quotedMessageId,
    status: message.status,
    hasMedia: message.hasMedia,
    mediaMime: message.mediaMime,
    mediaFileName: message.mediaFileName,
    mediaSize: message.mediaSize,
    mediaPath: message.mediaPath ?? null,
    deleted: message.deleted
  };
}
