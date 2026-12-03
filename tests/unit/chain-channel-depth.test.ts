import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Duplex } from 'node:stream';
import type { SessionHop, SessionInfo, Settings, SshCredential } from '../../src/shared/types';

/**
 * A chain three machines deep: bastion ticket → 172.20.20.2 → .3 → .5.
 *
 * `ssh2` is replaced so the shape of the dial can be read: which connection is
 * asked for a channel, in which order, and whose SFTP subsystem ends up being
 * written to. Nothing is logged into twice.
 */
const state = vi.hoisted(() => ({ clients: [] as Array<Record<string, unknown>> }));

vi.mock('ssh2', () => {
  interface FakeChannel {
    fake: boolean;
  }
  class FakeClient {
    config: Record<string, unknown> | null = null;
    forwarded: Array<{ host: string; port: number }> = [];
    sftpCalls = 0;
    private handlers: Record<string, (...args: unknown[]) => void> = {};

    constructor() {
      state.clients.push(this as unknown as Record<string, unknown>);
    }

    on(name: string, handler: (...args: unknown[]) => void) {
      this.handlers[name] = handler;
      return this;
    }

    connect(config: Record<string, unknown>) {
      this.config = config;
      // The handshake resolves as soon as the client is given its socket.
      this.handlers['ready']?.();
    }

    forwardOut(
      _srcHost: string,
      _srcPort: number,
      host: string,
      port: number,
      callback: (error: Error | null, channel: FakeChannel) => void,
    ) {
      this.forwarded.push({ host, port });
      callback(null, { fake: true });
    }

    sftp(callback: (error: Error | null, channel: unknown) => void) {
      this.sftpCalls += 1;
      callback(null, { sftpOf: this.config?.['username'] });
    }

    end() {
      // Nothing to release in the fake transport.
    }
  }
  return { Client: FakeClient };
});

import { ChainChannel } from '../../src/main/session/chain-channel';
import type { SessionManager } from '../../src/main/session/manager';

function hop(overrides: Partial<SessionHop> & { label: string }): SessionHop {
  return { detectedBy: 'session', confidence: 'high', at: 0, ...overrides };
}

function credential(username: string, host: string): SshCredential {
  return { id: `${username}@${host}`, username, host, password: 'secret', createdAt: 0, updatedAt: 0 };
}

function deepSession(): SessionInfo {
  return {
    id: 'sess-1',
    kind: 'ssh',
    title: 'root@172.20.20.5',
    status: 'connected',
    createdAt: 0,
    lastActivityAt: 0,
    cols: 80,
    rows: 24,
    origin: { type: 'ui' },
    metadata: {
      endpoint: {
        kind: 'ssh',
        displayName: 'root@172.20.20.5',
        username: 'root',
        source: 'nested',
        chain: [
          hop({
            label: 'ops@172.20.20.2',
            host: '172.20.20.2',
            username: 'ops',
            port: 22,
            access: { method: 'ssh', via: 'ui', host: '172.20.20.2', username: 'ops' },
          }),
          hop({
            label: 'deploy@172.20.20.3',
            host: '172.20.20.3',
            username: 'deploy',
            port: 22,
            detectedBy: 'prompt',
            access: { method: 'ssh', via: 'observed', host: '172.20.20.3', username: 'deploy' },
          }),
          hop({
            label: 'root@172.20.20.5',
            host: '172.20.20.5',
            username: 'root',
            port: 22,
            detectedBy: 'prompt',
            access: { method: 'ssh', via: 'observed', host: '172.20.20.5', username: 'root' },
          }),
        ],
      },
      os: {},
      extra: {},
      updatedAt: 0,
    },
    probe: { enabled: false, intervalMs: 30_000 },
    attachedClients: 0,
    bufferBytes: 0,
  } as SessionInfo;
}

function setup() {
  const one = deepSession();
  const tunnel = vi.fn(async () => ({ fakeSocket: true } as unknown as Duplex));
  const sessions = {
    get: (id: string) => (id === one.id ? one : null),
    list: () => [one],
    tunnel,
  } as unknown as SessionManager;
  const settings = {
    vault: {
      credentials: [credential('deploy', '172.20.20.3'), credential('root', '172.20.20.5')],
    },
  } as unknown as Settings;
  const chain = new ChainChannel({ sessions, getSettings: () => settings });
  return { chain, tunnel };
}

interface FakeClient {
  config: Record<string, unknown> | null;
  forwarded: Array<{ host: string; port: number }>;
  sftpCalls: number;
}

beforeEach(() => {
  state.clients.length = 0;
});

describe('a chain three machines deep', () => {
  it('reaches the deepest machine without logging into the first one again', async () => {
    const { chain, tunnel } = setup();

    const handle = await chain.connect('sess-1');

    // One tunnel, asked of the tab itself, aimed at the machine behind it.
    expect(tunnel).toHaveBeenCalledTimes(1);
    expect(tunnel).toHaveBeenCalledWith('sess-1', '172.20.20.3', 22);

    const clients = state.clients as unknown as FakeClient[];
    expect(clients).toHaveLength(2);
    // The second hop carries the last: .3 is asked for a channel to .5.
    expect(clients[0]?.forwarded).toEqual([{ host: '172.20.20.5', port: 22 }]);
    expect(clients[1]?.forwarded).toEqual([]);
    expect(clients[0]?.config?.['username']).toBe('deploy');
    expect(clients[1]?.config?.['username']).toBe('root');
    expect(handle.label).toBe('root@172.20.20.5');
  });

  it('writes through the file subsystem of the deepest machine, not the bastion', async () => {
    const { chain } = setup();

    const handle = await chain.connect('sess-1');
    const sftp = await handle.sftp();

    expect(sftp).toEqual({ sftpOf: 'root' });
    const clients = state.clients as unknown as FakeClient[];
    expect(clients[1]?.sftpCalls).toBe(1);
    expect(clients[0]?.sftpCalls).toBe(0);
  });

  it('reuses the channel on a second call instead of dialing the chain again', async () => {
    const { chain, tunnel } = setup();

    const first = await chain.connect('sess-1');
    const second = await chain.connect('sess-1');

    expect(second).toBe(first);
    expect(tunnel).toHaveBeenCalledTimes(1);
    expect(state.clients).toHaveLength(2);
  });
});
