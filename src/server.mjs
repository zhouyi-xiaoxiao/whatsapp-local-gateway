import fs from 'node:fs';
import { loadConfig } from './config.mjs';
import { GatewayDatabase } from './db.mjs';
import { GatewayHttpServer } from './http.mjs';
import { createLogger } from './logger.mjs';
import { WhatsAppGateway } from './whatsapp.mjs';

const config = loadConfig();
const logger = createLogger(config);
const db = new GatewayDatabase(config.paths.db);
const whatsapp = new WhatsAppGateway({ config, db, logger });
const httpServer = new GatewayHttpServer({ config, db, whatsapp, logger });
let shuttingDown = false;

fs.writeFileSync(config.paths.pid, `${process.pid}\n`, { encoding: 'utf8', mode: 0o600 });

async function shutdown(reason, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ reason }, 'Gateway shutting down');
  const forceTimer = setTimeout(() => process.exit(1), 15_000);
  forceTimer.unref();
  try {
    await whatsapp.stop();
    await httpServer.stop();
    db.close();
    try { fs.unlinkSync(config.paths.pid); } catch {}
    logger.info('Gateway stopped cleanly');
  } catch (error) {
    logger.error({ err: error }, 'Gateway shutdown encountered an error');
    exitCode = 1;
  } finally {
    process.exit(exitCode);
  }
}

httpServer.onShutdown = () => shutdown('local-api');

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'Uncaught exception');
  shutdown('uncaughtException', 1);
});
process.on('unhandledRejection', (error) => {
  logger.error({ err: error }, 'Unhandled rejection');
});

try {
  await httpServer.start();
  await whatsapp.start();
  logger.info({ pid: process.pid }, 'Gateway startup complete');
} catch (error) {
  logger.fatal({ err: error }, 'Gateway startup failed');
  try { db.close(); } catch {}
  try { fs.unlinkSync(config.paths.pid); } catch {}
  process.exit(1);
}
