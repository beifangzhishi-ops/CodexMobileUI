import type { IncomingMessage, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { SchedulerService } from './schedulerService.js';

/** Host-local scheduler RPC. The transport never opens a native WebSocket. */
export async function handleAutomationHttp(req: IncomingMessage, res: ServerResponse,
    scheduler: Pick<SchedulerService, 'handle'>, tokenFile: string): Promise<void> {
  const header = req.headers.authorization ?? '';
  let authorized = false;
  if (req.socket.remoteAddress === '127.0.0.1' && req.headers.host === '127.0.0.1:48889' &&
      !req.headers.origin && /^Bearer [a-f0-9]{64}$/.test(header) &&
      String(req.headers['content-type'] ?? '').startsWith('application/json')) {
    try {
      const token = readFileSync(tokenFile, 'utf8').trim();
      authorized = /^[a-f0-9]{64}$/.test(token) && timingSafeEqual(Buffer.from(header), Buffer.from('Bearer ' + token));
    } catch { /* Deny without a verified token. */ }
  }
  if (!authorized) { res.writeHead(403).end(); return; }
  const reply = (code: number, value: unknown) => {
    if (!res.destroyed) res.writeHead(code, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(JSON.stringify(value));
  };
  try {
    const chunks: Buffer[] = []; let bytes = 0;
    for await (const chunk of req) {
      bytes += chunk.length; if (bytes > 65536) throw Error('INVALID_PARAMS'); chunks.push(chunk);
    }
    const p = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!p || Object.keys(p).sort().join(',') !== 'method,params' ||
        typeof p.method !== 'string' || !/^automation\/(list|inbox|runs|read|create|update|toggle|delete|run)$/.test(p.method))
      throw Error('INVALID_PARAMS');
    reply(200, { result: await scheduler.handle(p.method, p.params) });
  } catch (error) {
    const message = error instanceof Error && /^[A-Z][A-Z_]{2,80}$/.test(error.message) ? error.message : 'AUTOMATION_UNAVAILABLE';
    reply(200, { error: message });
  }
}
