import { describe, expect, it, vi } from 'vitest';
import type { SFTPWrapper } from 'ssh2';
import type { SessionInfo } from '../../src/shared/types';
import type { SessionManager } from '../../src/main/session/manager';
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
