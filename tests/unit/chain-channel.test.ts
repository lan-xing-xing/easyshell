import { describe, expect, it, vi } from 'vitest';
import { ChainChannel } from '../../src/main/session/chain-channel';
import type { SessionManager } from '../../src/main/session/manager';
import type { SessionHop, SessionInfo, Settings, SshCredential } from '../../src/shared/types';

/**
 * What the chain channel dials, and what it does not.
 *
 * The one rule worth proving: the first layer is never logged into again. That
 * connection is the tab, and a bastion ticket is often valid for a single login
 * — so the second machine is reached as a channel *through the first*, which
 * costs no authentication and cannot invalidate the ticket.
 */
function hop(overrides: Partial<SessionHop> & { label: string }): SessionHop {
  return { detectedBy: 'session', confidence: 'high', at: 0, ...overrides };
}

function credential(username: string, host: string): SshCredential {
  return { id: `${username}@${host}`, username, host, password: 'secret', createdAt: 0, updatedAt: 0 };
}

function session(): SessionInfo {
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

function setup(options?: { credentials?: SshCredential[]; tunnel?: () => Promise<never> }) {
  const one = session();
  const tunnel = vi.fn(
    options?.tunnel ??
      (async () => {
        throw new Error('Administratively prohibited');
      }),
  );
  const sessions = {
    get: (id: string) => (id === one.id ? one : null),
    list: () => [one],
    tunnel,
  } as unknown as SessionManager;
  const settings = {
    vault: { credentials: options?.credentials ?? [credential('ops', '172.20.20.2'), credential('root', '172.20.20.5')] },
  } as unknown as Settings;
  const chain = new ChainChannel({ sessions, getSettings: () => settings });
  return { chain, tunnel };
}

describe('the chain channel', () => {
  it('opens a channel through the tab instead of logging into the bastion again', async () => {
    const { chain, tunnel } = setup();

    await expect(chain.connect('sess-1')).rejects.toThrow(/Administratively prohibited/);

    // The tab's own session id, and the address of the machine *behind* the
    // bastion: one `direct-tcpip` request, no second login for hop one.
    expect(tunnel).toHaveBeenCalledTimes(1);
    expect(tunnel).toHaveBeenCalledWith('sess-1', '172.20.20.5', 22);
  });

  it('says what to do when the bastion refuses a channel to the machine behind it', async () => {
    const { chain } = setup();

    await expect(chain.connect('sess-1')).rejects.toThrow(/sftp_upload/);
    await expect(chain.connect('sess-1')).rejects.toThrow(/session and SFTP channels/);
  });

  it('dials nothing at all when the chain has no password for the hop', async () => {
    const { chain, tunnel } = setup({ credentials: [credential('ops', '172.20.20.2')] });

    await expect(chain.connect('sess-1')).rejects.toThrow(/no saved password for root@172\.20\.20\.5/);
    expect(tunnel).not.toHaveBeenCalled();
  });
});
