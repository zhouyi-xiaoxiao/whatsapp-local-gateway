import path from 'node:path';
import pino from 'pino';
import { errorSummary } from './diagnostics.mjs';

export function createLogger(config) {
  const destination = pino.destination({
    dest: path.join(config.paths.logs, 'gateway.log'),
    append: true,
    sync: false,
    mkdir: true
  });

  return pino(
    {
      level: config.logLevel,
      base: { app: 'whatsapp-local-gateway' },
      serializers: { err: errorSummary },
      redact: {
        paths: [
          'apiKey',
          'token',
          'qr',
          'message',
          'body',
          'text',
          '*.apiKey',
          '*.token',
          '*.qr',
          '*.message',
          '*.body',
          '*.text'
        ],
        censor: '[REDACTED]'
      },
      timestamp: pino.stdTimeFunctions.isoTime
    },
    destination
  );
}
