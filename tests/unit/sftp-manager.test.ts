import { describe, expect, it, vi } from 'vitest';
import type { SFTPWrapper } from 'ssh2';
import type { SessionInfo } from '../../src/shared/types';
import type { SessionManager } from '../../src/main/session/manager';
import type { ChainChannel } from '../../src/main/session/chain-channel';
import { SftpManager } from '../../src/main/sftp/manager';

function setup() {
  const session = {
    id: 'ssh-1', kind: 'ssh', title: 'demo', status: 'connecting',
    metadata: { endpoint: { chain: [{ label: 'demo@host' }] } },
  } as SessionInfo;
  const channel = {
    realpath: (_path: string, callback: (error: null, path: string) => void) =>
      callback(null, '/home/demo'),
    readdir: (_path: string, callback: (error: null, entries: []) => void) =>
      callback(null, []),
  } as unknown as SFTPWrapper;
  const openSftp = vi.fn<() => Promise<SFTPWrapper | null>>().mockResolvedValue(channel);
  const sessions = { get: () => session, openSftp } as unknown as SessionManager;
  const manager = new SftpManager({
    sessions, platform: 'linux', homeDir: '/home/demo', tempDir: '/unused', emit: () => undefined,
  });
  return { manager, session, channel, openSftp };
}

describe('SFTP channel initialization', () => {
  it('retries after the panel was opened while SSH was still connecting', async () => {
    const { manager, session, openSftp } = setup();
    openSftp.mockResolvedValueOnce(null);

    expect(await manager.origin(session.id)).toBeNull();
    session.status = 'connected';
    expect(await manager.origin(session.id)).toMatchObject({ home: '/home/demo' });
    expect(await manager.list(session.id, '/home/demo')).toMatchObject({ entries: [] });
    expect(openSftp).toHaveBeenCalledTimes(2);
  });

  it('can retry repeatedly while a channel remains unavailable', async () => {
    const { manager, session, openSftp } = setup();
    openSftp.mockResolvedValueOnce(null).mockResolvedValueOnce(null);

    expect(await manager.origin(session.id)).toBeNull();
    expect(await manager.origin(session.id)).toBeNull();
    expect(await manager.origin(session.id)).toMatchObject({ home: '/home/demo' });
    expect(openSftp).toHaveBeenCalledTimes(3);
  });

  it('retries rejected initialization without caching the failure', async () => {
    const { manager, session, openSftp } = setup();
    openSftp.mockRejectedValueOnce(new Error('channel unavailable'));

    expect(await manager.origin(session.id)).toBeNull();
    expect(await manager.origin(session.id)).toMatchObject({ home: '/home/demo' });
    expect(openSftp).toHaveBeenCalledTimes(2);
  });

  it('shares an in-flight channel and keeps a successful provider cached', async () => {
    const { manager, session, channel, openSftp } = setup();
    let ready!: (channel: SFTPWrapper) => void;
    openSftp.mockReturnValueOnce(new Promise((resolve) => { ready = resolve; }));

    const first = manager.origin(session.id);
    const second = manager.origin(session.id);
    expect(openSftp).toHaveBeenCalledTimes(1);
    ready(channel);
    expect(await first).toMatchObject({ home: '/home/demo' });
    expect(await second).toMatchObject({ home: '/home/demo' });
    await manager.list(session.id, '/home/demo');
    expect(openSftp).toHaveBeenCalledTimes(1);
  });
});

/**
 * The second machine of a tab: the one the shell is standing on.
 *
 * The panel keeps showing the host the tab was dialed on, but the machine behind
 * a nested login is not out of reach — the chain channel dials it, and these are
 * the rules for asking that channel for something.
 */
function nestedSetup() {
  const session = {
    id: 'ssh-2', kind: 'ssh', title: 'inner', status: 'connected', cwd: '/srv',
    metadata: {
      endpoint: {
        chain: [
          { label: 'ops@bastion', host: '172.20.20.2', username: 'ops' },
          { label: 'root@inner', host: '172.20.20.5', username: 'root' },
        ],
      },
    },
  } as unknown as SessionInfo;
  const channel = {
    realpath: (_path: string, callback: (error: null, path: string) => void) => callback(null, '/root'),
    readdir: (_path: string, callback: (error: null, entries: []) => void) => callback(null, []),
  } as unknown as SFTPWrapper;
  const connect = vi.fn(async () => ({
    label: 'root@inner',
    sftp: async () => channel,
    close: () => undefined,
  }));
  const plan = {
    view: {
      hops: [], nested: true, fileHop: 0, shellHop: 1,
      fileLabel: 'ops@bastion', shellLabel: 'root@inner', reachable: true, missing: [],
    },
    steps: [{ host: '172.20.20.5', port: 22, username: 'root', password: 'secret' }],
  };
  const manager = new SftpManager({
    sessions: { get: () => session } as unknown as SessionManager,
    platform: 'linux',
    homeDir: '/home/demo',
    tempDir: '/unused',
    emit: () => undefined,
    chain: { plan: () => plan, connect } as unknown as ChainChannel,
  });
  return { manager, connect, session };
}

describe('the machine behind a nested login', () => {
  it("reports the shell's own machine as the terminal target", async () => {
    const { manager, connect } = nestedSetup();

    expect(await manager.origin('ssh-2', 'terminal')).toMatchObject({
      label: 'root@inner',
      home: '/root',
      nested: true,
      canFollow: false,
    });
    expect(connect).toHaveBeenCalledWith('ssh-2');
    expect(await manager.list('ssh-2', '/root', 'terminal')).toMatchObject({ entries: [] });
  });

  it('says so instead of guessing when no chain service is wired', async () => {
    const { manager } = setup();
    await expect(manager.list('ssh-1', '/', 'terminal')).rejects.toThrow(/not available/);
  });

  it('refuses a terminal upload aimed at another machine', async () => {
    const { manager } = nestedSetup();
    const signal = new AbortController().signal;

    await expect(
      manager.uploadNewFile('ssh-2', 'root@other', '/tmp', '/nope', signal, 'terminal'),
    ).rejects.toThrow(/target changed/);
  });
});
