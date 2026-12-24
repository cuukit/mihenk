import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { connectRenderer } from '../src/adapters/lonca/cdp.js';

/*
 * The bridge to Lonca's window over a stand-in DevTools endpoint: an app that
 * goes away, or a window that never answers, fails the call and does not hold
 * the run.
 */

let server: Server | undefined;
let sockets: Socket[] = [];
afterEach(() => {
  for (const s of sockets) s.destroy();
  sockets = [];
  server?.close();
});

/** One masked text frame of a client, whole in one read. */
function read(b: Buffer): string {
  const short = b[1]! & 0x7f;
  const at = short === 126 ? 4 : 2;
  const length = short === 126 ? b.readUInt16BE(2) : short;
  const mask = b.subarray(at, at + 4);
  return Buffer.from(b.subarray(at + 4, at + 4 + length).map((x, i) => x ^ mask[i % 4]!)).toString('utf8');
}

/** A page whose bridge is there; what `window.lonca.invoke` does is the test's. */
async function devtools(onInvoke: (reply: (value: unknown) => void, socket: Socket) => void): Promise<number> {
  server = createServer((_, res) => res.end(JSON.stringify([{ type: 'page', url: 'app://lonca', webSocketDebuggerUrl: `ws://127.0.0.1:${(server!.address() as AddressInfo).port}/page` }])));
  server.on('upgrade', (req, socket: Socket) => {
    sockets.push(socket);
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    socket.on('data', (b) => {
      if ((b[0]! & 0x0f) !== 1) return;
      const m = JSON.parse(read(b)) as { id: number; params: { expression: string } };
      const reply = (value: unknown) => {
        const text = Buffer.from(JSON.stringify({ id: m.id, result: { result: { value } } }));
        socket.write(Buffer.concat([Buffer.from([0x81, text.length]), text]));
      };
      if (m.params.expression.startsWith('typeof')) reply(true);
      else onInvoke(reply, socket);
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return (server.address() as AddressInfo).port;
}

describe("the bridge to Lonca's window", () => {
  it('gives what the bridge answers, and a refusal as an error', async () => {
    const answers: unknown[] = [{ ok: true, data: 7 }, { ok: false, error: 'stale' }];
    const r = await connectRenderer(await devtools((reply) => reply(answers.shift())), 5_000);
    expect(await r.invoke('x')).toBe(7);
    await expect(r.invoke('pipeline.answer')).rejects.toThrow('Lonca refused pipeline.answer: "stale"');
    r.close();
  });

  it('a window that goes away while a call waits fails that call, and every later one at once (abuse case)', async () => {
    const r = await connectRenderer(await devtools((_, socket) => socket.destroy()), 5_000);
    await expect(r.invoke('pipeline.status')).rejects.toThrow(/window went away/);
    await expect(r.invoke('pipeline.status')).rejects.toThrow(/window went away/);
  });

  it('a call nobody answers ends by its own limit (abuse case)', async () => {
    const r = await connectRenderer(await devtools(() => undefined), 5_000, 200);
    await expect(r.invoke('pipeline.status')).rejects.toThrow(/did not answer within/);
    r.close();
  });
});
