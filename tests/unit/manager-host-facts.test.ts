import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordInitialHostFacts } from '../../src/main/metadata/host-facts';
import { createDefaultSettings } from '../../src/shared/defaults';
import { createSshProfile } from '../../src/shared/profiles';
import type { ExecResult, Settings } from '../../src/shared/types';
import type { BackendHandlers } from '../../src/main/session/types';

const mock = vi.hoisted(() => ({
  handlers: null as BackendHandlers | null,
  exec: vi.fn<() => Promise<ExecResult>>(),
}));

vi.mock('../../src/main/session/ssh', () => ({
  startSshSession: async ({ handlers }: { handlers: BackendHandlers }) => {
    mock.handlers = handlers;
    queueMicrotask(() => handlers.onStatus('connected'));
    return { kind: 'ssh', posixShell: true, write() {}, resize() {}, kill() {}, exec: mock.exec };
  },
}));

const { SessionManager } = await import('../../src/main/session/manager');
let manager: InstanceType<typeof SessionManager>;
let settings: Settings;
const changes: string[][] = [];
const output = (data: string) => mock.handlers?.onData(data);
const result = (stdout: string): ExecResult => ({ code: 0, stdout, stderr: '', timedOut: false });
const distributions = () => settings.ssh.profiles.map((profile) => profile.detected?.distribution ?? 'unknown');

beforeEach(() => {
  vi.useFakeTimers();
  settings = createDefaultSettings('linux');
  settings.probe.enabled = false;
  settings.ssh.profiles = [
    createSshProfile({ id: 'outer', host: '198.18.0.5', port: 2222, username: 'alice' }),
    createSshProfile({ id: 'inner', host: '198.18.0.9', port: 22, username: 'bob' }),
  ];
  changes.length = 0;
  mock.handlers = null;
  mock.exec.mockReset().mockResolvedValue(result('hostname=outer\nuser=alice\nos=Ubuntu 24.04 LTS\nkernel=Linux 6.8'));
  manager = new SessionManager({
    getSettings: () => settings,
    platform: 'linux',
    homeDir: '/tmp',
    knownHosts: {} as never,
    emit(event) {
      if (event.type !== 'session-metadata') return;
      const profiles = recordInitialHostFacts(settings.ssh.profiles, event.metadata, Date.now());
      if (profiles) {
        settings.ssh.profiles = profiles;
        changes.push(distributions());
      }
    },
  });
});

afterEach(() => {
  manager.shutdown();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function open(host = '198.18.0.5', port = 2222) {
  const session = await manager.create({
    kind: 'ssh',
    target: { host, port, username: 'alice', auth: { type: 'agent' }, hostKeyPolicy: 'accept-new' },
  });
  return session.id;
}

function initialLogin() {
  output('Welcome to Ubuntu 24.04 LTS\r\nalice@outer:~$ ');
  expect(distributions()).toEqual(['Ubuntu', 'unknown']);
}

describe('saved SSH icons belong to the initial connection', () => {
  it('records the initial login banner without requiring an active probe', async () => {
    await open();
    initialLogin();
    expect(mock.exec).not.toHaveBeenCalled();
  });

  it('records an initial banner that arrives before the prompt', async () => {
    await open();
    output('Welcome to Ubuntu 24.04 LTS\r\n');
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
    output('alice@outer:~$ ');
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
  });

  it('records an initial probe that identifies the system without a hostname', async () => {
    const id = await open();
    mock.exec.mockResolvedValue(result('os=Ubuntu 24.04 LTS\nkernel=Linux 6.8'));
    await manager.probe(id);
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
  });

  it('matches the original address and port after a probe learns an internal address', async () => {
    settings.ssh.profiles[0] = createSshProfile({ id: 'outer', host: 'gateway.example', port: 2222, username: 'alice' });
    const id = await open('gateway.example');
    output('alice@outer:~$ ');
    mock.exec.mockResolvedValue(result('hostname=outer\nuser=alice\nos=Ubuntu 24.04 LTS\nips=10.0.0.5'));
    await manager.probe(id);
    expect(manager.get(id)?.metadata.endpoint.host).toBe('10.0.0.5');
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
  });

  it('keeps nested banners and probes out of saved profiles through multiple hops and exits', async () => {
    const id = await open();
    initialLogin();
    manager.write(id, 'ssh bob@198.18.0.9\r');
    output('\r\nWelcome to Debian 12\r\nLast login: Monday\r\n');
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
    output('bob@inner:~$ ');
    expect(manager.get(id)?.metadata.os.os).toBe('Debian 12');
    const probe = vi.spyOn(manager, 'execViaShell').mockResolvedValue(result('hostname=inner\nuser=bob\nos=Debian 12'));
    await manager.probe(id);

    manager.write(id, 'ssh -p 2222 root@198.18.0.5\r');
    output('\r\nWelcome to Rocky Linux 9.3\r\nLast login: Tuesday\r\nroot@leaf:~# ');
    expect(manager.get(id)?.metadata.endpoint.chain).toHaveLength(3);
    expect(manager.get(id)?.metadata.os.os).toBe('Rocky Linux 9.3');
    probe.mockResolvedValue(result('hostname=leaf\nuser=root\nos=Rocky Linux 9.3'));
    await manager.probe(id);
    manager.write(id, 'exit\r');
    output('\r\nbob@inner:~$ ');
    manager.write(id, 'exit\r');
    output('\r\nalice@outer:~$ ');

    expect(manager.get(id)?.metadata.endpoint.chain).toHaveLength(1);
    expect(manager.get(id)?.metadata.os.os).toBe('Ubuntu 24.04 LTS');
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
    expect(changes).toEqual([['Ubuntu', 'unknown']]);
  });

  it('does not fill in an unknown initial system with the nested system', async () => {
    const id = await open();
    output('alice@outer:~$ ');
    manager.write(id, 'ssh -p 2222 bob@198.18.0.5\r');
    output('\r\nWelcome to Debian 12\r\nLast login: Monday\r\nbob@inner:~$ ');
    expect(manager.get(id)?.metadata.os.os).toBe('Debian 12');
    expect(distributions()).toEqual(['unknown', 'unknown']);
    expect(changes).toEqual([]);
  });

  it('ignores a nested login confirmed by a terminal title and a plain prompt', async () => {
    const id = await open();
    initialLogin();
    manager.write(id, 'ssh -J relay.example -p 2222 bob@198.18.0.5\r');
    output('\r\nLast login: Monday\r\nWelcome to Debian 12\r\n');
    output('\x1b]0;bob@inner: ~\x07$ ');
    expect(manager.get(id)?.metadata.endpoint.chain).toHaveLength(2);
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
    expect(changes).toEqual([['Ubuntu', 'unknown']]);
  });

  it('keeps a history-recalled login banner from changing the icon before its prompt arrives', async () => {
    const id = await open();
    output('alice@outer:~$ ');
    await manager.probe(id);
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
    manager.write(id, '\x1b[A\r');
    output('\r\nWelcome to Debian 12\r\n');
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
    output('Last login: Monday\r\nbob@inner:~$ ');
    expect(manager.get(id)?.metadata.endpoint.chain).toHaveLength(2);
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
    expect(changes).toEqual([['Ubuntu', 'unknown']]);
  });

  it('keeps the icon when nested detection is disabled', async () => {
    settings.probe.nestedDetection = false;
    const id = await open();
    output('alice@outer:~$ ');
    await manager.probe(id);
    manager.write(id, 'ssh bob@198.18.0.9\r');
    output('\r\nWelcome to Debian 12\r\n');
    output('Last login: Monday\r\nbob@inner:~$ ');
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
    expect(changes).toEqual([['Ubuntu', 'unknown']]);
  });

  it('does not treat the first named prompt after a command as the initial login', async () => {
    const id = await open();
    output('$ ');
    await manager.probe(id);
    manager.write(id, '\x1b[A\r');
    output('\r\nWelcome to Debian 12\r\nLast login: Monday\r\nbob@inner:~$ ');
    expect(manager.get(id)?.metadata.endpoint.chain).toHaveLength(2);
    vi.spyOn(manager, 'execViaShell').mockResolvedValue(result('hostname=inner\nuser=bob\nos=Debian 12'));
    await manager.probe(id);
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
  });

  it('ignores a nested probe that finishes after returning to the initial host', async () => {
    const id = await open();
    initialLogin();
    manager.write(id, 'ssh bob@198.18.0.9\r');
    output('\r\nbob@inner:~$ ');
    let finish!: (value: ExecResult) => void;
    vi.spyOn(manager, 'execViaShell').mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const probing = manager.probe(id);
    manager.write(id, 'exit\r');
    output('\r\nalice@outer:~$ ');
    finish(result('hostname=inner\nuser=bob\nos=Debian 12'));
    await probing;
    expect(manager.get(id)?.metadata.os.os).toBe('Ubuntu 24.04 LTS');
    expect(distributions()).toEqual(['Ubuntu', 'unknown']);
    expect(changes).toEqual([['Ubuntu', 'unknown']]);
  });

  it('can refresh the icon on a new initial login after the host is reinstalled', async () => {
    await open();
    initialLogin();
    const id = await open();
    output('alice@outer:~$ ');
    mock.exec.mockResolvedValue(result('hostname=outer\nuser=alice\nos=Debian 12'));
    await manager.probe(id);
    expect(distributions()).toEqual(['Debian', 'unknown']);
  });
});
