import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import AdmZip from 'adm-zip';
import { loadConfig } from '../src/config.mjs';
import { GatewayDatabase } from '../src/db.mjs';

function cleanUnicode(value) {
  return value
    .replace(/[\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/[\u00a0\u202f]/g, ' ')
    .trim();
}

function parseArgs(argv) {
  const args = { self: [], dateOrder: 'auto' };
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith('--') && !args.file) args.file = value;
    else if (value === '--chat-id') args.chatId = argv[++index];
    else if (value === '--chat-name') args.chatName = argv[++index];
    else if (value === '--self') args.self.push(argv[++index]);
    else if (value === '--date-order') args.dateOrder = argv[++index];
    else throw new Error(`Unknown argument: ${value}`);
  }
  if (!args.file) {
    throw new Error('Usage: npm run import:iphone -- <export.zip|txt> [--chat-id JID] [--chat-name NAME] [--self YOUR_NAME] [--date-order auto|dmy|mdy|ymd]');
  }
  if (!['auto', 'dmy', 'mdy', 'ymd'].includes(args.dateOrder)) {
    throw new Error('--date-order must be auto, dmy, mdy, or ymd.');
  }
  return args;
}

function parseDateTime(input, dateOrder = 'auto') {
  let value = cleanUnicode(input)
    .replace(/上午/g, 'AM')
    .replace(/下午/g, 'PM');
  value = value.replace(/^\[|\]$/g, '').trim();
  const match = value.match(/^(\d{1,4})[/.\-](\d{1,2})[/.\-](\d{1,4})[, ]+(.+)$/);
  if (!match) return null;
  let [, a, b, c, timePart] = match;
  let year;
  let month;
  let day;
  const A = Number(a); const B = Number(b); const C = Number(c);
  let order = dateOrder;
  if (order === 'auto') {
    if (a.length === 4) order = 'ymd';
    else if (A > 12) order = 'dmy';
    else if (B > 12) order = 'mdy';
    else order = 'dmy';
  }
  if (order === 'ymd') { year = A; month = B; day = C; }
  else if (order === 'mdy') { month = A; day = B; year = C; }
  else { day = A; month = B; year = C; }
  if (year < 100) year += year >= 70 ? 1900 : 2000;

  const timeMatch = timePart.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  if (!timeMatch) return null;
  let hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);
  const second = Number(timeMatch[3] || 0);
  const meridiem = timeMatch[4]?.toUpperCase();
  if (meridiem === 'PM' && hour < 12) hour += 12;
  if (meridiem === 'AM' && hour === 12) hour = 0;
  const date = new Date(year, month - 1, day, hour, minute, second, 0);
  if (Number.isNaN(date.getTime())) return null;
  return Math.floor(date.getTime() / 1000);
}

export function parseWhatsAppExport(text, { dateOrder = 'auto' } = {}) {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const records = [];
  let current = null;
  for (let index = 0; index < lines.length; index += 1) {
    const line = cleanUnicode(lines[index]);
    let timestampText;
    let remainder;
    const bracket = line.match(/^\[([^\]]+)\]\s*(.*)$/);
    const dashed = line.match(/^(.+?)\s+-\s+(.*)$/);
    if (bracket) { timestampText = bracket[1]; remainder = bracket[2]; }
    else if (dashed && parseDateTime(dashed[1], dateOrder)) {
      timestampText = dashed[1]; remainder = dashed[2];
    }

    const timestamp = timestampText ? parseDateTime(timestampText, dateOrder) : null;
    if (timestamp != null) {
      if (current) records.push(current);
      const senderMatch = remainder.match(/^([^:]{1,250}):\s?(.*)$/);
      current = {
        timestamp,
        sender: senderMatch ? senderMatch[1].trim() : null,
        text: senderMatch ? senderMatch[2] : remainder,
        startLine: index + 1,
        endLine: index + 1,
        system: !senderMatch
      };
    } else if (current) {
      current.text += `\n${lines[index]}`;
      current.endLine = index + 1;
    }
  }
  if (current) records.push(current);
  return records;
}

function readExport(filePath) {
  const bytes = fs.readFileSync(filePath);
  const hash = crypto.createHash('sha256').update(bytes).digest('hex');
  if (path.extname(filePath).toLowerCase() !== '.zip') {
    return { text: bytes.toString('utf8'), hash, sourceName: path.basename(filePath), entryName: null };
  }

  const zip = new AdmZip(bytes);
  const entries = zip.getEntries();
  if (entries.length > 10_000) throw new Error('ZIP has too many entries.');
  let totalSize = 0;
  for (const entry of entries) {
    const name = entry.entryName.replace(/\\/g, '/');
    if (name.startsWith('/') || name.split('/').includes('..')) throw new Error('Unsafe ZIP path rejected.');
    totalSize += entry.header.size;
    if (entry.header.size > 200 * 1024 * 1024) throw new Error('ZIP entry is too large.');
  }
  if (totalSize > 1024 * 1024 * 1024) throw new Error('ZIP expands beyond the 1 GB safety limit.');
  const textEntries = entries.filter((entry) => !entry.isDirectory && entry.entryName.toLowerCase().endsWith('.txt'));
  if (textEntries.length === 0) throw new Error('No WhatsApp TXT transcript was found in the ZIP.');
  const transcript = textEntries.sort((left, right) => right.header.size - left.header.size)[0];
  return {
    text: transcript.getData().toString('utf8'),
    hash,
    sourceName: path.basename(filePath),
    entryName: transcript.entryName
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const filePath = path.resolve(args.file);
  if (!fs.statSync(filePath).isFile()) throw new Error('Export path must be a file.');
  const source = readExport(filePath);
  const records = parseWhatsAppExport(source.text, { dateOrder: args.dateOrder });
  if (records.length === 0) throw new Error('No WhatsApp messages could be parsed. Check --date-order.');

  const config = loadConfig();
  const db = new GatewayDatabase(config.paths.db);
  const fallbackName = path.basename(filePath, path.extname(filePath)).replace(/^WhatsApp Chat with /i, '');
  const chatId = args.chatId || `iphone-export:${source.hash.slice(0, 20)}`;
  const chatName = args.chatName || fallbackName;
  const selfNames = new Set(args.self.map((value) => value.trim()));
  const archivedCopy = path.join(config.paths.imports, `${source.hash}${path.extname(filePath).toLowerCase()}`);
  if (!fs.existsSync(archivedCopy)) fs.copyFileSync(filePath, archivedCopy);

  try {
    db.upsertChat({ id: chatId, name: chatName, kind: 'imported' });
    for (let index = 0; index < records.length; index += 1) {
      const record = records[index];
      const digest = crypto.createHash('sha256')
        .update(`${source.hash}\0${index}\0${record.timestamp}\0${record.sender || ''}\0${record.text}`)
        .digest('hex');
      db.upsertMessage({
        chatId,
        id: `iphone:${digest}`,
        participantId: record.sender ? `export-name:${record.sender}` : null,
        fromMe: record.sender ? selfNames.has(record.sender) : false,
        timestamp: record.timestamp,
        type: record.system ? 'system-export' : 'text-export',
        text: record.text,
        hasMedia: /<attached:|附件|已附加/i.test(record.text),
        rawJson: JSON.stringify({
          sourceSha256: source.hash,
          sourceName: source.sourceName,
          zipEntry: source.entryName,
          sender: record.sender,
          startLine: record.startLine,
          endLine: record.endLine
        })
      }, 'iphone-export');
    }
    db.setMeta(`iphone_import:${source.hash}`, {
      chatId,
      chatName,
      sourceSha256: source.hash,
      archivedCopy,
      importedAt: new Date().toISOString(),
      parsedMessages: records.length,
      dateOrder: args.dateOrder
    });
  } finally {
    db.close();
  }

  process.stdout.write(`${JSON.stringify({
    ok: true,
    chatId,
    chatName,
    parsedMessages: records.length,
    sourceSha256: source.hash,
    archivedCopy
  }, null, 2)}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`Import failed: ${error.message}\n`);
    process.exitCode = 1;
  });
}
