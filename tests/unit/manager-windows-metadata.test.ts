import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendHandlers } from '../../src/main/session/types';
import type { OsInfo, SessionSpec } from '../../src/shared/types';
import { createDefaultSettings } from '../../src/shared/defaults';

const mock = vi.hoisted(() => ({
  handlers: null as BackendHandlers | null,
  probe: vi.fn<() => Promise<OsInfo>>(),
  exec: vi.fn(),
  write: vi.fn(),
}));
vi.mock('../../src/main/session/local', () => ({
  planSession: (spec: SessionSpec) => ({ kind: spec.kind }),
  startLocalSession: async (plan: { kind: string }, handlers: BackendHandlers) => {
    mock.handlers = handlers;
    queueMicrotask(() => handlers.onStatus('connected'));
    return { kind: plan.kind, posixShell: false, probe: mock.probe, exec: mock.exec, write: mock.write, resize() {}, kill() {} };
  },
}));
const { SessionManager } = await import('../../src/main/session/manager');
let manager: InstanceType<typeof SessionManager>;
const output = (data: string) => mock.handlers?.onData(data);
beforeEach(() => {
  vi.useFakeTimers();
  mock.probe.mockReset().mockResolvedValue({ hostname: 'workstation', user: 'alice', os: 'Windows 11 Pro', osVersion: '10.0.26100', shell: 'pwsh.exe', probedAt: Date.now() });
  mock.exec.mockReset().mockResolvedValue({ code: 0, stdout: 'hostname=wsl\nos=Ubuntu 24.04', stderr: '', timedOut: false });
  mock.write.mockReset();
  const settings = createDefaultSettings('win32');
  settings.probe.enabled = false;
  manager = new SessionManager({ getSettings: () => settings, platform: 'win32', homeDir: '.', knownHosts: {} as never, emit() {} });
});
afterEach(() => { manager.shutdown(); vi.useRealTimers(); });

describe('Windows session metadata', () => {
  it('keeps Windows titles out of host identity and reads the actual host', async () => {
    const { id } = await manager.create({ kind: 'local', profileId: 'pwsh', command: 'pwsh.exe', args: [] });
    output('\x1b]0;C:\\Users\\alice\x07PS C:\\Users\\alice> ');
    expect(manager.get(id)?.metadata.os.hostname).toBeUndefined();
    await manager.probe(id);
    const session = manager.get(id)!;
    expect(session.metadata.os).toMatchObject({ hostname: 'workstation', user: 'alice', os: 'Windows 11 Pro', shell: 'pwsh.exe' });
    expect(session.metadata.endpoint.distribution).toBeUndefined();
    expect(session.metadata.endpoint.chain[0]?.identity?.hostname).toBe('workstation');
    expect(session.probe.channel).toBe('native');
    expect(session.probe.lastError).toBeUndefined();
    expect(mock.exec).not.toHaveBeenCalled();
    expect(mock.write).not.toHaveBeenCalled();
    output('\x1b]2;Administrator: Windows PowerShell\x07');
    expect(manager.get(id)?.metadata.os.hostname).toBe('workstation');
  });

  it('does not use native Windows data for WSL', async () => {
    const { id } = await manager.create({ kind: 'wsl', distribution: 'Ubuntu' });
    await manager.probe(id);
    expect(mock.probe).not.toHaveBeenCalled();
    expect(manager.get(id)?.metadata.os.hostname).toBe('wsl');
    expect(mock.exec.mock.calls[0]?.[1]).toMatchObject({ shell: 'posix' });
  });

  it('ignores native results arriving after a nested SSH login', async () => {
    const { id } = await manager.create({ kind: 'local', profileId: 'cmd', command: 'cmd.exe', args: [] });
    let finish!: (info: OsInfo) => void;
    mock.probe.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const pending = manager.probe(id);
    manager.write(id, 'ssh bob@192.0.2.9\r');
    output('\r\nWelcome to Ubuntu 24.04\r\nLast login: Monday\r\nbob@inner:~$ ');
    finish({ hostname: 'workstation', os: 'Windows 11 Pro' });
    await pending;
    expect(manager.get(id)?.metadata.os).toMatchObject({ hostname: 'inner', os: 'Ubuntu 24.04' });
    await manager.probe(id);
    expect(mock.probe).toHaveBeenCalledTimes(1);
    expect(manager.get(id)?.metadata.os.os).toBe('Ubuntu 24.04');
  });
});
