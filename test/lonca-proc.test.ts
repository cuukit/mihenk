import { createHash } from 'node:crypto';
import { createServer } from 'node:net';
import { describe, expect, it } from 'vitest';
import { freePort, freePortRange, holdersOf, orchestratorDirFor, portIsFree, shutdownTargets, tmuxSocketFor } from '../src/adapters/lonca/proc.js';

const DB = '/t/mihenk-attempt-1/adapter/lonca/config/lonca.db';
const APP = '/Applications/Cuukit Lonca.app/Contents/MacOS/Cuukit Lonca';

describe('the database holders', () => {
  it('reads only the pids that hold exactly this profile’s database', () => {
    // Arrange: lsof -F pn output, our app, another profile's Lonca, and a file that only starts like ours.
    const out = [
      'p501',
      `n${DB}`,
      `n${DB}-wal`,
      'p777',
      'n/Users/person/.config/lonca/lonca.db',
      'p888',
      `n${DB}-shm`,
      'p999',
      `n${DB}x`,
      '',
    ].join('\n');

    // Act / Assert
    expect(holdersOf(out, DB)).toEqual([501]);
  });
});

describe('the shutdown targets', () => {
  it('are the database holders when there are any', () => {
    expect(shutdownTargets({ dbHolders: [501], debugListeners: [{ pid: 600, args: `${APP} --remote-debugging-port=9333` }], debugPort: 9333, appBinary: APP })).toEqual([501]);
  });

  it('fall back to the app listening on this attempt’s DevTools port, and nothing else', () => {
    // Arrange
    const debugListeners = [
      { pid: 600, args: `${APP} --remote-debugging-port=9333 --use-mock-keychain` },
      { pid: 601, args: `${APP} --remote-debugging-port=9334` },
      { pid: 602, args: '/usr/bin/python3 -m http.server --remote-debugging-port=9333' },
    ];

    // Act / Assert
    expect(shutdownTargets({ dbHolders: [], debugListeners, debugPort: 9333, appBinary: APP })).toEqual([600]);
  });

  it('never include this process', () => {
    expect(shutdownTargets({ dbHolders: [process.pid], debugListeners: [], debugPort: 1, appBinary: APP })).toEqual([]);
    expect(shutdownTargets({ dbHolders: [], debugListeners: [{ pid: process.pid, args: `${APP} --remote-debugging-port=1` }], debugPort: 1, appBinary: APP })).toEqual([]);
  });
});

describe("the profile's names", () => {
  it("are Lonca's: the first 8 hex of the config folder's sha256", () => {
    const digest = createHash('sha256').update('/x/config').digest('hex').slice(0, 8);
    expect(tmuxSocketFor('/x/config')).toBe(`lonca-${digest}`);
    expect(orchestratorDirFor('/x/config', '/tmp')).toBe(`/tmp/lonca-orchestrator-${digest}`);
    expect(tmuxSocketFor('/x/config')).not.toBe('lonca');
  });
});

describe('port picking', () => {
  it('picks a port nothing listens on', async () => {
    const p = await freePort();
    expect(await portIsFree(p)).toBe(true);
  });

  it('never picks a port that is taken', async () => {
    // Arrange
    const s = createServer();
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
    const taken = (s.address() as { port: number }).port;

    // Act
    const picked = await freePort(new Set([taken]));
    const range = await freePortRange(3, new Set([taken]));
    const freeWhileHeld = await portIsFree(taken);
    await new Promise<void>((r) => s.close(() => r()));

    // Assert
    expect(freeWhileHeld).toBe(false);
    expect(picked).not.toBe(taken);
    expect([range, range + 1, range + 2]).not.toContain(taken);
  });
});
