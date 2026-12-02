import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecResult, SessionSpec, Settings } from '../../src/shared/types';

const mock = vi.hoisted(() => ({
  handlers: null as null | { onData: (data: string) => void; onStatus: (status: string) => void },
  exec: vi.fn<() => Promise<ExecResult>>(),
  write: vi.fn<(data: string) => void>(),
}));
vi.mock('../../src/main/session/ssh', () => ({
  startSshSession: async ({ handlers }: { handlers: NonNullable<typeof mock.handlers> }) => {
    mock.handlers = handlers;
    queueMicrotask(() => handlers.onStatus('connected'));
    return { kind: 'ssh', posixShell: true, write: mock.write, resize() {}, kill() {}, exec: mock.exec };
  },
}));
const { SessionManager } = await import('../../src/main/session/manager');
const { parseInvocation } = await import('../../src/main/cli/parse');
let manager: InstanceType<typeof SessionManager>;
let settings: Settings;
const output = (value: string) => mock.handlers?.onData(value);
const result = (stdout: string): ExecResult => ({ stdout, stderr: '', code: 0, timedOut: false });

beforeEach(() => {
  vi.useFakeTimers();
  settings = {
    probe: { enabled: true, nestedDetection: true, intervalMs: 60000 },
    ssh: { keepAliveSeconds: 0, profiles: [] }, appearance: {},
  } as unknown as Settings;
  mock.exec.mockReset().mockResolvedValue(result('hostname=gateway\nuser=ticket-938\nos=Linux\nips=192.0.2.10'));
  mock.write.mockReset();
  manager = new SessionManager({ getSettings: () => settings, platform: 'linux', homeDir: '/tmp', knownHosts: {} as never, emit() {} });
});
afterEach(() => { manager.shutdown(); vi.useRealTimers(); });

async function open(origin?: SessionSpec['origin']) {
  const session = await manager.create({
    kind: 'ssh', origin,
    target: { host: 'gateway.example', port: 49321, username: 'ticket-938', auth: { type: 'password', password: 'secret-temporary' }, hostKeyPolicy: 'accept-new' },
  });
  return session.id;
}

describe('gateway ingress and actual shell identity', () => {
  it('uses the first prompt and MOTD for the asset, while retaining the temporary ingress tuple', async () => {
    settings.probe.enabled = false;
    const id = await open({ type: 'cli', via: 'url', raw: 'protocol://redacted' });
    output('Welcome to Ubuntu 24.04 LTS\r\nIPv4 address for eth0: 10.20.30.40\r\nroot@prod-db:~# ');
    const info = manager.get(id)!;
    expect(info.metadata.endpoint.chain).toHaveLength(1);
    expect(info.title).toBe('root@prod-db');
    expect(info.metadata.endpoint.chain[0]).toMatchObject({
      access: { method: 'ssh', via: 'url', host: 'gateway.example', port: 49321, username: 'ticket-938' },
      identity: { hostname: 'prod-db', user: 'root', ips: ['10.20.30.40'], os: 'Ubuntu 24.04 LTS' },
    });
    expect(JSON.stringify(info.metadata.endpoint.chain)).not.toContain('secret-temporary');
    expect(JSON.stringify(info.metadata.endpoint.chain)).not.toContain('protocol://');
  });

  it('retains each hop identity and access method across SSH, sudo, and exit', async () => {
    settings.probe.enabled = false;
    const id = await open();
    output('alice@jump-01:~$ ');
    manager.write(id, 'ssh -p 49222 temp-27@relay.example\r');
    output('\r\nLast login: Monday\r\nIPv4 address for eth0: 10.0.0.9\r\nbob@asset-02:~$ ');
    manager.write(id, 'sudo -i\r');
    output('\r\nroot@asset-02:~# ');
    let chain = manager.get(id)!.metadata.endpoint.chain;
    expect(chain).toHaveLength(3);
    expect(chain[0]?.identity).toMatchObject({ hostname: 'jump-01', user: 'alice' });
    expect(chain[1]).toMatchObject({ access: { method: 'ssh', host: 'relay.example', port: 49222, username: 'temp-27' }, identity: { hostname: 'asset-02', user: 'bob', ips: ['10.0.0.9'] } });
    expect(chain[2]).toMatchObject({ sameHost: true, access: { method: 'sudo' }, identity: { user: 'root', ips: ['10.0.0.9'] } });
    manager.write(id, 'exit\r');
    output('\r\nbob@asset-02:~$ ');
    chain = manager.get(id)!.metadata.endpoint.chain;
    expect(chain).toHaveLength(2);
    expect(chain[1]?.identity?.user).toBe('bob');
    expect(manager.get(id)!.metadata.os).toMatchObject({ hostname: 'asset-02', user: 'bob', ips: ['10.0.0.9'] });
    // The underlying prompt may be the only report of an automatic disconnect.
    output('\r\nalice@jump-01:~$ ');
    expect(manager.get(id)!.metadata.endpoint.chain).toHaveLength(1);
    expect(manager.get(id)!.metadata.os).toMatchObject({ hostname: 'jump-01', user: 'alice' });
    expect(manager.get(id)!.metadata.os.ips).toBeUndefined();
  });

  it('updates the title of a real newtab invocation after the gateway maps its account', async () => {
    settings.probe.enabled = false;
    const parsed = parseInvocation(['-newtab', 'sshpass -p temporary ssh -p 49321 ticket-938@gateway.example'], {
      defaultSshPort: 22, hostKeyPolicy: 'accept-new', defaultUsername: 'user', profiles: [], defaultProfileId: '',
    });
    if (parsed.type !== 'spawn') throw new Error('Expected an SSH session');
    const session = await manager.create(parsed.specs[0]!);
    output('root@asset-01:~# ');
    expect(manager.get(session.id)!.title).toBe('root@asset-01');
    expect(manager.get(session.id)!.metadata.endpoint.chain[0]?.access).toMatchObject({ via: 'newtab', username: 'ticket-938', port: 49321 });
  });

  it('keeps a split login banner with its arriving host, without modifying its parent', async () => {
    settings.probe.enabled = false;
    const id = await open();
    output('alice@jump:~$ ');
    manager.write(id, 'ssh temp-27@relay.example\r');
    output('\r\nLast login: Monday\r\nWelcome to Ubuntu 24.04 LTS\r\nIPv4 address for eth0: 10.0.0.9\r\n');
    expect(manager.get(id)!.metadata.endpoint.chain[0]?.identity?.ips).toBeUndefined();
    output('bob@asset:~$ ');
    expect(manager.get(id)!.metadata.endpoint.chain.at(-1)?.identity).toMatchObject({ hostname: 'asset', user: 'bob', ips: ['10.0.0.9'] });
  });

  it('confirms a mapped account from its terminal title when the prompt is plain', async () => {
    settings.probe.enabled = false;
    const id = await open();
    output('alice@jump:~$ ');
    manager.write(id, 'ssh temp-27@relay.example\r');
    output('\r\nLast login: Monday\r\nIPv4 address for eth0: 10.0.0.9\r\n');
    output('\x1b]0;bob@asset: ~\x07$ ');
    const chain = manager.get(id)!.metadata.endpoint.chain;
    expect(chain).toHaveLength(2);
    expect(chain[1]).toMatchObject({ access: { method: 'ssh', username: 'temp-27' }, identity: { hostname: 'asset', user: 'bob', ips: ['10.0.0.9'] } });
  });

  it('never labels the asset using conflicting gateway exec results', async () => {
    const id = await open();
    // Same account so an ordinary side-channel probe is initially eligible.
    output('ticket-938@prod-db:~$ ');
    const shell = vi.spyOn(manager, 'execViaShell').mockResolvedValue(result('hostname=prod-db\nuser=ticket-938\nos=Ubuntu\nips=10.0.0.9'));
    await manager.probe(id);
    expect(mock.exec).toHaveBeenCalledTimes(1);
    expect(manager.get(id)!.metadata.os.hostname).not.toBe('gateway');
    await vi.advanceTimersByTimeAsync(550);
    expect(shell).toHaveBeenCalled();
    expect(manager.get(id)!.metadata.endpoint.chain[0]?.identity).toMatchObject({ hostname: 'prod-db', ips: ['10.0.0.9'], source: 'shell' });
  });

  it('external command launches probe the current terminal, even with a plain prompt', async () => {
    const id = await open({ type: 'cli', via: 'xshell', raw: '-ssh gateway.example' });
    output('$ ');
    const shell = vi.spyOn(manager, 'execViaShell').mockResolvedValue(result('hostname=asset\nuser=root\nos=Linux\nips=10.0.0.8'));
    await manager.probe(id);
    expect(mock.exec).not.toHaveBeenCalled();
    expect(shell).toHaveBeenCalled();
    expect(manager.get(id)!.title).toBe('root@asset');
  });

  it('joins a manual refresh with the probe already running for a hop', async () => {
    const id = await open();
    output('ticket-938@gateway:~$ ');
    manager.write(id, 'ssh bob@asset\r');
    output('\r\nbob@asset:~$ ');
    let finish!: (value: ExecResult) => void;
    const shell = vi.spyOn(manager, 'execViaShell').mockImplementation(() =>
      new Promise((resolve) => { finish = resolve; }),
    );
    await vi.advanceTimersByTimeAsync(450);
    const refresh = manager.probe(id);
    expect(manager.get(id)!.probe.running).toBe(true);
    expect(shell).toHaveBeenCalledTimes(1);
    finish(result('hostname=asset\nuser=bob\nos=Ubuntu\nips=10.0.0.8'));
    expect((await refresh)?.os).toMatchObject({ hostname: 'asset', os: 'Ubuntu' });
    expect(manager.get(id)!.probe.running).toBe(false);
    expect(manager.get(id)!.metadata.endpoint.chain.at(-1)?.identity?.ips).toEqual(['10.0.0.8']);
  });

  it('reports a failed nested refresh and can refresh again with automatic probing off', async () => {
    settings.probe.enabled = false;
    const id = await open();
    output('alice@gateway:~$ ');
    manager.write(id, 'ssh bob@asset\r');
    output('\r\nbob@asset:~$ ');
    const shell = vi.spyOn(manager, 'execViaShell').mockResolvedValueOnce({
      code: null, stdout: '', stderr: 'session is busy', timedOut: true,
    }).mockResolvedValueOnce(result('hostname=asset\nuser=bob\nos=Ubuntu'));
    expect((await manager.probe(id))?.os.probeError).toBe('session is busy');
    expect(manager.get(id)!.probe.lastError).toBe('session is busy');
    expect((await manager.probe(id))?.os.probeError).toBeUndefined();
    expect(manager.get(id)!.metadata.os.os).toBe('Ubuntu');
    expect(shell).toHaveBeenCalledTimes(2);
  });

  it('recognizes a mapped host from a split title after a split login banner', async () => {
    const id = await open();
    output('alice@gateway:~$ ');
    manager.write(id, 'ssh -J relay.example -p2222 ticket@entry\r');
    output('\r\nLast lo');
    output('gin: Monday\r\nIPv4 address for eth0: 10.0.0.8\r\n\x1b]0;root@as');
    output('set: ~\x07$ ');
    expect(manager.get(id)!.metadata.endpoint.chain.at(-1)).toMatchObject({
      access: { host: 'entry', username: 'ticket', port: 2222 },
      identity: { hostname: 'asset', user: 'root', ips: ['10.0.0.8'] },
    });
    expect(manager.get(id)!.metadata.endpoint.chain[0]?.identity?.ips).toBeUndefined();
  });

  it('uses a login banner and a plain prompt to identify a hop for manual refresh', async () => {
    settings.probe.enabled = false;
    const id = await open();
    output('alice@gateway:~$ ');
    manager.write(id, 'ssh asset\r');
    output('\r\nLast login: Monday\r\n$ ');
    const refresh = manager.probe(id);
    await vi.advanceTimersByTimeAsync(420);
    const token = /YSHELL-ESB-(\w+)/.exec(mock.write.mock.lastCall?.[0] ?? '')?.[1];
    expect(token).toBeDefined();
    output('\r\nEASYSHELL-ESB-' + token + '\r\nhostname=asset\r\nuser=bob\r\nos=Debian\r\n');
    output('EASYSHELL-ESE-' + token + ':0\r\n$ ');
    expect((await refresh)?.os).toMatchObject({ hostname: 'asset', os: 'Debian' });
    expect(mock.exec).not.toHaveBeenCalled();
    expect(manager.get(id)!.metadata.endpoint.chain).toHaveLength(2);
    expect(manager.get(id)!.metadata.endpoint.chain.at(-1)?.identity).toMatchObject({ hostname: 'asset', user: 'bob' });
  });

  it('counts distinct hosts closing in rapid succession with a plain prompt', async () => {
    settings.probe.enabled = false;
    const id = await open();
    output('alice@gateway:~$ ');
    manager.write(id, 'ssh bob@middle\r');
    output('\r\nbob@middle:~$ ');
    manager.write(id, 'ssh root@leaf\r');
    output('\r\nroot@leaf:~# ');

    output('\r\nConnection to leaf closed.\r\n$ ');
    expect(manager.get(id)!.metadata.endpoint.displayName).toBe('bob@middle');
    output('\r\nConnection to middle closed.\r\n$ ');
    expect(manager.get(id)!.metadata.endpoint.displayName).toBe('alice@gateway');
  });

  it('ignores an exec probe that finishes after the shell enters another host', async () => {
    const id = await open();
    output('ticket-938@gateway:~$ ');
    let release!: (value: ExecResult) => void;
    mock.exec.mockImplementation(() => new Promise((resolve) => { release = resolve; }));
    const probing = manager.probe(id);
    manager.write(id, 'ssh bob@10.0.0.9\r');
    output('\r\nLast login: Monday\r\nbob@asset:~$ ');
    release(result('hostname=gateway\nuser=ticket-938\nos=Linux'));
    await probing;
    expect(manager.get(id)!.metadata.endpoint.chain.at(-1)?.identity?.hostname).toBe('asset');
    expect(manager.get(id)!.metadata.os.hostname).not.toBe('gateway');
  });

  it('does not invent a nested hop when the mapped account login fails', async () => {
    settings.probe.enabled = false;
    const id = await open();
    output('alice@jump:~$ ');
    manager.write(id, 'ssh temp-27@relay.example\r');
    output('\r\nPermission denied (publickey,password).\r\nalice@jump:~$ ');
    expect(manager.get(id)!.metadata.endpoint.chain).toHaveLength(1);
  });
});
