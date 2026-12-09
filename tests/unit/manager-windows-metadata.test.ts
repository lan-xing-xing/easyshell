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

  it.each(['\x1b[O', '\x1b[I', '\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[8;24;80t'])(
    'does not treat terminal report %j as an unfinished command after SSH', async (report) => {
      const { id } = await manager.create({ kind: 'local', profileId: 'cmd', command: 'cmd.exe', args: [] });
      manager.write(id, 'ssh root@192.0.2.2\r');
      output('\r\nWelcome to Ubuntu 24.04\r\nLast login: Monday\r\nroot@first:~# ');
      manager.write(id, report);
      expect(mock.write).toHaveBeenLastCalledWith(report);
      await answerProbe(id, 'first', 'root');
      expect(manager.get(id)?.probe.lastError).toBeUndefined();
    },
  );

  it('keeps terminal replies from cancelling a probe that is waiting for its results', async () => {
    const { id } = await manager.create({ kind: 'local', profileId: 'cmd', command: 'cmd.exe', args: [] });
    manager.write(id, 'ssh root@192.0.2.2\r');
    output('\r\nLast login: Monday\r\nroot@first:~# ');
    const probing = manager.probe(id);
    await vi.advanceTimersByTimeAsync(500);
    const line = mock.write.mock.calls.find(([text]) => text.includes('YSHELL-ESB-'))?.[0] as string;
    const token = /YSHELL-ESB-(\w+)/.exec(line)?.[1];
    manager.write(id, '\x1b[O');
    output(`\r\nEASYSHELL-ESB-${token}\r\nhostname=first\r\ncpuCount=8\r\nEASYSHELL-ESE-${token}:0\r\nroot@first:~# `);
    await probing;
    expect(manager.get(id)?.metadata.os.cpuCount).toBe(8);
    expect(manager.get(id)?.probe.lastError).toBeUndefined();
  });

  it('accepts a cursor response requested by the PTY without blocking a remote probe', async () => {
    const { id } = await manager.create({ kind: 'local', profileId: 'cmd', command: 'cmd.exe', args: [] });
    manager.write(id, 'ssh root@192.0.2.2\r');
    output('\r\nLast login: Monday\r\nroot@first:~# \x1b[');
    output('6n');
    manager.write(id, '\x1b[24;14R');
    expect(mock.write).toHaveBeenLastCalledWith('\x1b[24;14R');
    await answerProbe(id, 'first', 'root');
    expect(manager.get(id)?.probe.lastError).toBeUndefined();
  });

  it('still protects an unfinished command when focus changes', async () => {
    const { id } = await manager.create({ kind: 'local', profileId: 'cmd', command: 'cmd.exe', args: [] });
    manager.write(id, 'ssh root@192.0.2.2\r');
    output('\r\nLast login: Monday\r\nroot@first:~# ');
    manager.write(id, 'echo unfinished\x1b[O');
    manager.write(id, '\x1b[I');
    const before = mock.write.mock.calls.length;
    const probing = manager.execViaShell(id, 'echo probe', 400);
    await vi.advanceTimersByTimeAsync(3500);
    expect(await probing).toMatchObject({ stderr: 'session is busy', timedOut: true });
    expect(mock.write).toHaveBeenCalledTimes(before);
    manager.write(id, '\x03');
    output('^C\r\nroot@first:~# ');
    await answerProbe(id, 'first', 'root');
    expect(manager.get(id)?.probe.lastError).toBeUndefined();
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
    await answerProbe(id, 'inner', 'bob');
    expect(mock.probe).toHaveBeenCalledTimes(1);
    expect(manager.get(id)?.metadata.os.os).toBe('Ubuntu 24.04');
  });

  it.each(['cmd.exe', 'powershell.exe', 'pwsh.exe', 'pwsh'])(
    'probes each remote hop from %s after cancelling a login and returns to native Windows facts', async (command) => {
      const { id } = await manager.create({ kind: 'local', profileId: command, command, args: [] });
      output('C:\\Users\\alice> ');
      await manager.probe(id);
      manager.write(id, 'ssh root@192.0.2.2\r');
      output("\r\nroot@192.0.2.2's password: ");
      const pending = await manager.probe(id);
      expect(pending?.os.probeError).toBe('sessionInfo.reason.loginPending');
      expect(mock.write).toHaveBeenCalledTimes(1);
      manager.write(id, 'test-password\r');
      output('\r\nWelcome to Ubuntu 22.04.5 LTS (GNU/Linux 5.15.0-185-generic x86_64)\r\nLast login: Monday\r\nroot@first:~# ');
      await answerProbe(id, 'first', 'root');
      expect(manager.get(id)?.metadata.os).toMatchObject({ hostname: 'first', shell: '/bin/bash', cpuCount: 8, memoryMb: 4096 });

      manager.write(id, 'ssh root@192.0.2.203\r');
      manager.write(id, '\x03');
      output('^C\r\nroot@first:~# ');
      // ConPTY can repaint the old prompt as the next command is echoed.
      manager.write(id, 'ssh root@192.0.2.3\r');
      output('\x1b]0;root@first: ~\x07root@first:~# ');
      output("ssh root@192.0.2.3\r\nroot@192.0.2.3's password: ");
      manager.write(id, 'test-password\r');
      output('\r\nWelcome to Ubuntu 22.04.5 LTS (GNU/Linux 5.15.0-185-generic x86_64)\r\n');
      output('Last login: Tuesday\r\nroot@second:~# ');
      await answerProbe(id, 'second', 'root');
      const nested = manager.get(id)!;
      expect(nested.metadata.endpoint.chain).toHaveLength(3);
      expect(nested.metadata.endpoint.chain[2]?.access).toMatchObject({ method: 'ssh', host: '192.0.2.3', port: 22, username: 'root' });
      expect(nested.metadata.os).toMatchObject({ hostname: 'second', cpuCount: 8 });
      expect(nested.probe.channel).toBe('shell');

      manager.write(id, 'exit\r');
      output('\r\nConnection to 192.0.2.3 closed.\r\nroot@first:~# ');
      manager.write(id, 'exit\r');
      output('\r\nConnection to 192.0.2.2 closed.\r\nC:\\Users\\alice> ');
      await manager.probe(id);
      expect(manager.get(id)?.metadata.os.os).toBe('Windows 11 Pro');
      expect(manager.get(id)?.metadata.endpoint.chain).toHaveLength(1);
      expect(manager.get(id)?.probe.channel).toBe('native');
    },
  );

  it('recovers a history-recalled SSH target from its password prompt without inventing a port', async () => {
    const { id } = await manager.create({ kind: 'local', profileId: 'cmd', command: 'cmd.exe', args: [] });
    output('C:\\Users\\alice> ');
    await manager.probe(id);
    manager.write(id, '\x1b[A\r');
    output("\r\nroot@192.0.2.2's password: ");
    manager.write(id, 'test-password\r');
    output('\r\nroot@first:~# ');
    expect(manager.get(id)?.metadata.endpoint.chain).toHaveLength(2);
    expect(manager.get(id)?.metadata.endpoint.chain[0]?.identity?.os).toBe('Windows 11 Pro');
    await answerProbe(id, 'first', 'root');

    manager.write(id, 'ssh root@192.0.2.203\r');
    manager.write(id, '\x03');
    output('^C\r\nroot@first:~# ');
    manager.write(id, '\x1b[A\x7f\x7f\x7f3\r');
    output("\r\nroot@192.0.2.3's pass");
    output('word: ');
    manager.write(id, 'test-password\r');
    output('\r\nWelcome to Ubuntu 24.04\r\nLast login: Monday\r\nroot@second:~# ');
    await answerProbe(id, 'second', 'root');
    const chain = manager.get(id)!.metadata.endpoint.chain;
    expect(chain).toHaveLength(3);
    expect(chain[2]?.access).toEqual({ method: 'ssh', via: 'observed', host: '192.0.2.3', username: 'root' });
    expect(chain[2]?.port).toBeUndefined();
  });

  it('does not create a hop for scp authentication returning to the same host', async () => {
    const { id } = await manager.create({ kind: 'local', profileId: 'cmd', command: 'cmd.exe', args: [] });
    await manager.probe(id);
    manager.write(id, 'ssh root@192.0.2.2\r');
    output('\r\nroot@first:~# ');
    manager.write(id, 'scp file root@192.0.2.3:/tmp\r');
    output("\r\nroot@192.0.2.3's password: ");
    manager.write(id, 'test-password\r');
    output('\r\nfile 100%\r\nroot@first:~# ');
    expect(manager.get(id)?.metadata.endpoint.chain).toHaveLength(2);
    await answerProbe(id, 'first', 'root');
  });
});

it('preserves native facts when an unrecognised login only supplies a banner and prompt', async () => {
  const { id } = await manager.create({ kind: 'local', profileId: 'cmd', command: 'cmd.exe', args: [] });
  await manager.probe(id);
  manager.write(id, '\x1b[A\r');
  output('\r\nWelcome to Ubuntu 24.04\r\nLast login: Monday\r\n');
  expect(manager.get(id)?.metadata.os.os).toBe('Windows 11 Pro');
  output('root@first:~# ');
  const chain = manager.get(id)!.metadata.endpoint.chain;
  expect(chain).toHaveLength(2);
  expect(chain[0]?.identity?.os).toBe('Windows 11 Pro');
  expect(chain[1]?.access?.method).toBe('unknown');
  await answerProbe(id, 'first', 'root');
});

it('keeps POSIX probe commands out of a nested Windows shell', async () => {
  const { id } = await manager.create({ kind: 'local', profileId: 'cmd', command: 'cmd.exe', args: [] });
  await manager.probe(id);
  manager.write(id, 'ssh bob@192.0.2.9\r');
  output('\r\nbob@windows-host C:\\Users\\bob> ');
  await manager.probe(id);
  expect(manager.get(id)?.probe.lastError).toBe('sessionInfo.reason.shellNotProbed');
  expect(mock.write).toHaveBeenCalledTimes(1);
  expect(mock.probe).toHaveBeenCalledTimes(1);
});

async function answerProbe(id: string, hostname: string, user: string) {
  const before = mock.write.mock.calls.length;
  const probing = manager.probe(id);
  await vi.advanceTimersByTimeAsync(500);
  const line = mock.write.mock.calls.slice(before).find(([text]) => text.includes('YSHELL-ESB-'))?.[0] as string | undefined;
  expect(line, 'probe must run in the remote shell reached from Windows').toBeDefined();
  const token = /YSHELL-ESB-(\w+)/.exec(line!)?.[1];
  output(`\r\nEASYSHELL-ESB-${token}\r\nhostname=${hostname}\r\nuser=${user}\r\nos=Ubuntu 24.04\r\nkernel=Linux 6.8\r\nshell=/bin/bash\r\ncpuCount=8\r\nmemoryKb=4194304\r\nEASYSHELL-ESE-${token}:0\r\n${user}@${hostname}:~# `);
  await probing;
  await vi.advanceTimersByTimeAsync(500);
}
