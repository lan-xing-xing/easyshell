import { describe, expect, it } from 'vitest';
import {
  NestedDetector,
  analyseCommandLine,
  parseEscalation,
  parseSshTarget,
  parseUserSwitch,
  stripInputNoise,
} from '../../src/main/metadata/nested';

describe('parseSshTarget', () => {
  it('reads user, host and port in any order', () => {
    expect(parseSshTarget('-p 2222 root@198.18.0.5')).toMatchObject({ host: '198.18.0.5', username: 'root', port: 2222 });
    expect(parseSshTarget('root@198.18.0.5 -p 2222')).toMatchObject({ host: '198.18.0.5', port: 2222 });
    expect(parseSshTarget('-l admin 198.18.0.9')).toMatchObject({ host: '198.18.0.9', username: 'admin' });
    expect(parseSshTarget('-v')).toBeNull();
  });
});

describe('analyseCommandLine', () => {
  it.each([
    'ssh.exe -p 2200 root@192.0.2.3',
    'SSH.EXE -p 2200 root@192.0.2.3',
    'C:\\Windows\\System32\\OpenSSH\\ssh.exe -p 2200 root@192.0.2.3',
    '& "C:\\Program Files\\OpenSSH\\ssh.exe" -p 2200 root@192.0.2.3',
    '/usr/bin/ssh -p 2200 root@192.0.2.3',
  ])('recognises the SSH executable in %s', (command) => {
    expect(analyseCommandLine(command)).toMatchObject({ type: 'push', hop: {
      access: { method: 'ssh', host: '192.0.2.3', username: 'root', port: 2200 },
    } });
  });
  it('ignores terminal control sequences glued to the typed line', () => {
    expect(stripInputNoise('\u001b[I')).toBe('');
    expect(stripInputNoise('\u001b[Issh root@198.18.0.9')).toBe('ssh root@198.18.0.9');
    expect(analyseCommandLine('\u001b[Issh root@198.18.0.9')).toMatchObject({ type: 'push', hop: { host: '198.18.0.9' } });
    expect(analyseCommandLine('\u001b[200~exit\u001b[201~')).toMatchObject({ type: 'pop' });
  });

  it('detects a nested ssh login', () => {
    const signal = analyseCommandLine('ssh -p 2200 root@198.18.0.9', 1000);
    expect(signal).toMatchObject({
      type: 'push',
      hop: { host: '198.18.0.9', username: 'root', port: 2200, detectedBy: 'command-line', confidence: 'high', at: 1000 },
    });
  });

  it('fills in the port ssh would use when the line names none', () => {
    expect(analyseCommandLine('ssh root@198.18.0.5')).toMatchObject({ hop: { port: 22 } });
    expect(analyseCommandLine('ssh -o StrictHostKeyChecking=no root@198.18.0.5')).toMatchObject({ hop: { port: 22 } });
    expect(analyseCommandLine('mosh -p 2222 root@198.18.0.5')).toMatchObject({ hop: { port: 2222 } });
  });

  it('detects telnet, su and wsl', () => {
    expect(analyseCommandLine('telnet 198.18.0.9 23')).toMatchObject({ type: 'push', hop: { host: '198.18.0.9' } });
    expect(analyseCommandLine('sudo -i')).toMatchObject({ type: 'push', hop: { username: 'root', sameHost: true } });
    expect(analyseCommandLine('su - postgres')).toMatchObject({ hop: { username: 'postgres', sameHost: true } });
    expect(analyseCommandLine('wsl -d Ubuntu')).toMatchObject({ type: 'push', hop: { label: 'Ubuntu' } });
  });

  it('detects leaving a nested session', () => {
    expect(analyseCommandLine('exit')).toMatchObject({ type: 'pop' });
    expect(analyseCommandLine('logout')).toMatchObject({ type: 'pop' });
  });

  it('ignores ordinary commands', () => {
    expect(analyseCommandLine('ls -la')).toBeNull();
    expect(analyseCommandLine('echo ssh')).toBeNull();
    expect(analyseCommandLine('')).toBeNull();
  });
});

describe('parseUserSwitch', () => {
  it('reads every shape that ends in another account shell', () => {
    expect(parseUserSwitch('su')).toEqual({ user: 'root' });
    expect(parseUserSwitch('su -')).toEqual({ user: 'root' });
    expect(parseUserSwitch('su - postgres')).toEqual({ user: 'postgres' });
    expect(parseUserSwitch('su --login app')).toEqual({ user: 'app' });
    // The shape most people type. The `-` is what makes it a login shell.
    expect(parseUserSwitch('sudo su -')).toEqual({ user: 'root' });
    expect(parseUserSwitch('sudo -i')).toEqual({ user: 'root' });
    expect(parseUserSwitch('sudo -s')).toEqual({ user: 'root' });
    expect(parseUserSwitch('sudo --login')).toEqual({ user: 'root' });
    expect(parseUserSwitch('sudo bash')).toEqual({ user: 'root' });
    expect(parseUserSwitch('sudo -u app -i')).toEqual({ user: 'app' });
    expect(parseUserSwitch('sudo -iu app')).toEqual({ user: 'app' });
    expect(parseUserSwitch('sudo -u=app -s')).toEqual({ user: 'app' });
  });

  it('ignores a switch that runs a command and comes back', () => {
    expect(parseUserSwitch('su -c "systemctl restart nginx"')).toBeNull();
    expect(parseUserSwitch('sudo bash -c "systemctl restart nginx"')).toBeNull();
    expect(parseUserSwitch('sudo systemctl restart nginx')).toBeNull();
    expect(parseUserSwitch('sudo')).toBeNull();
    expect(parseUserSwitch('ssh root@198.18.0.9')).toBeNull();
  });

  it('is what analyseCommandLine reports, as a hop on the same machine', () => {
    expect(analyseCommandLine('sudo su -')).toMatchObject({
      type: 'push',
      hop: { username: 'root', sameHost: true },
    });
  });
});

describe('parseEscalation', () => {
  it('reads sudo as the account that is already logged in', () => {
    // `sudo` authenticates the account running it, whatever it goes on to do.
    expect(parseEscalation('sudo -i')).toEqual({ via: 'sudo' });
    expect(parseEscalation('sudo -s')).toEqual({ via: 'sudo' });
    expect(parseEscalation('sudo su -')).toEqual({ via: 'sudo' });
    expect(parseEscalation('sudo systemctl restart nginx')).toEqual({ via: 'sudo' });
    expect(parseEscalation('sudo -u postgres -i')).toEqual({ via: 'sudo' });
  });

  it('reads su as the account it switches to', () => {
    expect(parseEscalation('su')).toEqual({ via: 'su', account: 'root' });
    expect(parseEscalation('su -')).toEqual({ via: 'su', account: 'root' });
    expect(parseEscalation('su - postgres')).toEqual({ via: 'su', account: 'postgres' });
    expect(parseEscalation('su --login app')).toEqual({ via: 'su', account: 'app' });
    // What follows `-c` is a command, not the account.
    expect(parseEscalation('su -c "ls"')).toEqual({ via: 'su', account: 'root' });
  });

  it('says nothing for a line that asks for no password', () => {
    expect(parseEscalation('ls -la')).toBeNull();
    expect(parseEscalation('ssh root@198.18.0.9')).toBeNull();
    expect(parseEscalation('')).toBeNull();
  });

  it('is reported by every submitted line, and taken back by the next', () => {
    const detector = new NestedDetector(true);
    // `sudo -i` asks for the login's own password…
    expect(detector.feedInput('sudo -i\r')).toContainEqual({ type: 'escalation', via: 'sudo' });
    // …and a line that asks for nothing takes that back, so a `sudo` the user
    // has moved on from cannot answer for whatever prompt comes next.
    expect(detector.feedInput('ls\r')).toContainEqual({ type: 'escalation', via: null });
  });
});

describe('NestedDetector', () => {
  it.each(['root@first:~# ', '[root@first ~]$ ', 'PS C:\\Users\\alice> ', 'C:\\Users\\alice> '])(
    'reads a recalled command from its edited echo after %s', (prompt) => {
      const detector = new NestedDetector();
      detector.feedOutput(prompt);
      detector.feedInput('\x1b[A');
      detector.feedOutput('\x1b[32mssh -p 2200 root@192.0.2.203\x1b[0m');
      detector.feedInput('\x7f\x7f\x7f3');
      detector.feedOutput('\b\b\b3\x1b[K');
      expect(detector.feedInput('\r')).toEqual([]);
      expect(detector.feedOutput('\r\nLast login: Monday\r\nroot@second:~# ')).toContainEqual(expect.objectContaining({ type: 'push', hop: expect.objectContaining({
        access: { method: 'ssh', via: 'command', host: '192.0.2.3', username: 'root', port: 2200 },
      }) }));
      expect(detector.feedOutput('\r\nroot@second:~# ')).not.toContainEqual(expect.objectContaining({ type: 'push' }));
    },
  );

  it('reads an SSH echo arriving after Enter but ignores unsubmitted or ordinary output', () => {
    const detector = new NestedDetector();
    detector.feedOutput('root@first:~# ');
    expect(detector.feedOutput('ssh root@192.0.2.3')).toEqual([]);
    detector.feedInput('\x1b[A\r');
    detector.feedOutput('\r\nroot@second:~# ');
    detector.feedInput('\x1b[A\r');
    expect(detector.feedOutput('ssh -p 2222 bob@192.0.2.4\r\nLast login: today\r\n')).toContainEqual(expect.objectContaining({
      type: 'push', hop: expect.objectContaining({ host: '192.0.2.4', username: 'bob', port: 2222 }),
    }));
    detector.feedInput('\x1b[A\r');
    expect(detector.feedOutput('documentation\r\nroot@other:~# ssh root@bad\r\n')).toEqual([]);
  });

  it('discards echo recovery after cancellation and never reuses a stale command', () => {
    const detector = new NestedDetector();
    detector.feedOutput('root@first:~# ssh root@192.0.2.203');
    detector.feedInput('\x1b[A\x03');
    detector.feedOutput('^C\r\nroot@first:~# ');
    expect(detector.feedInput('\x1b[A\r')).toEqual([]);
    expect(detector.feedOutput('\r\nssh root@bad\r\n')).toEqual([]);
  });

  it('reads history edits which ConPTY paints with absolute cursor positioning', () => {
    const detector = new NestedDetector();
    detector.feedOutput('\r\nroot@first:~#\x1b[1C');
    detector.feedInput('\x1b[A');
    detector.feedOutput('\rroot@first:~# ssh -p 2222 root@192.0.2.203\x1b[K');
    detector.feedInput('\x7f\x7f\x7f3');
    detector.feedOutput('\x1b[?25l\x1b[24;40H3  \x1b[24;41H\x1b[?25h');
    expect(detector.feedInput('\r')).toEqual([]);
    expect(detector.feedOutput('\r\n')).toContainEqual(expect.objectContaining({
      type: 'push', hop: expect.objectContaining({ host: '192.0.2.3', port: 2222 }),
    }));
  });

  it('waits for delayed edits instead of adopting the previous history destination', () => {
    const detector = new NestedDetector();
    detector.feedOutput('root@first:~# ');
    detector.feedInput('\x1b[A');
    detector.feedOutput('ssh root@192.0.2.203');
    expect(detector.feedInput('\x7f\x7f\x7f3\r')).toEqual([]);
    expect(detector.feedOutput('\b\b\b3\x1b[K\r\n')).toContainEqual(expect.objectContaining({
      type: 'push', hop: expect.objectContaining({ host: '192.0.2.3' }),
    }));
  });
  it('emits one push per completed typed line', () => {
    const detector = new NestedDetector(true);
    // The line arrives in two chunks: the address is split mid-octet.
    const signals = [...detector.feedInput('ssh root@198.18.'), ...detector.feedInput('0.9\r')];
    // Every submitted line also says what password it may lead to; the move is
    // the push.
    const moves = signals.filter((signal) => signal.type === 'push');
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ type: 'push', hop: { host: '198.18.0.9' } });
  });

  it('reads the line the shell would have run, not the keys that built it', () => {
    const detector = new NestedDetector(true);
    const signals = [
      ...detector.feedInput('ssh root@203.0.113.3'),
      // Backspace over the `3`, then a `4`: `.34` was never typed by anybody.
      ...detector.feedInput('\x7f4'),
      ...detector.feedInput('\r'),
    ];
    const moves = signals.filter((signal) => signal.type === 'push');
    expect(moves).toHaveLength(1);
    expect(moves[0]).toMatchObject({ type: 'push', hop: { host: '203.0.113.4' } });
  });

  it('never moves before the line was submitted', () => {
    const detector = new NestedDetector(true);
    expect(detector.feedInput('ssh root@203.0.113.4')).toEqual([]);
    expect(detector.feedInput('\r').filter((signal) => signal.type === 'push')).toHaveLength(1);
  });

  it('drops the line on Ctrl-C, and stops trusting one the shell edited', () => {
    const detector = new NestedDetector(true);
    detector.feedInput('ssh root@203.0.113.3');
    expect(detector.feedInput('\x03')).toEqual([{ type: 'cancelled', reason: 'interrupted' }]);
    expect(detector.feedInput('\r')).toEqual([]);

    // Tab completion rewrites the word from the shell's side.
    expect([...detector.feedInput('ssh root@203.0.113.\t'), ...detector.feedInput('\r')]).toEqual([]);
  });
  it('reads the host out of an OSC title once', () => {
    const detector = new NestedDetector(true);
    const title = '\x1b]2;root@inner-01: ~\x07';
    const first = detector.feedOutput(title);
    const second = detector.feedOutput(title);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({ type: 'title', host: 'inner-01', username: 'root' });
    expect(second).toHaveLength(0);
  });

  it.each([
    'C:\\Users\\demo', 'D:/work', 'PowerShell 7', 'Windows PowerShell',
    'Administrator: Windows PowerShell', '管理员: 命令提示符', 'cmd.exe - npm test',
    '\\\\server\\share',
  ])('does not read the Windows title %s as a hostname', (title) => {
    const detector = new NestedDetector(true);
    expect(detector.feedOutput(`\x1b]0;${title}\x07`)).toEqual([]);
  });

  it('still recognizes a domain account and a single-letter host', () => {
    const detector = new NestedDetector(true);
    expect(detector.feedOutput('\x1b]2;DOMAIN\\alice@C:~\x07')).toEqual([
      { type: 'title', host: 'C', username: 'DOMAIN\\alice', label: 'DOMAIN\\alice@C' },
    ]);
  });

  it('pops the chain when the connection reports closed', () => {
    const detector = new NestedDetector(true);
    const signals = detector.feedOutput('Shared connection to 198.18.0.9 closed.\r\n');
    expect(signals.some((signal) => signal.type === 'pop')).toBe(true);
  });

  it('stays silent when detection is disabled', () => {
    const detector = new NestedDetector(false);
    expect(detector.feedInput('ssh root@198.18.0.9\r')).toEqual([]);
    expect(detector.feedOutput('\x1b]2;root@h: ~\x07')).toEqual([]);
  });

  it('counts one logout once, not once per layer that reports it', () => {
    const detector = new NestedDetector(true);
    const at = 1_000_000;
    const signals = [
      ...detector.feedInput('exit\r', at),
      ...detector.feedOutput('\r\nlogout\r\n', at + 12),
      ...detector.feedOutput('Connection to 203.0.113.4 closed.\r\n', at + 20),
      ...detector.feedOutput('root@203.0.113.3:~# ', at + 40),
    ];
    expect(signals.filter((signal) => signal.type === 'pop')).toHaveLength(1);
  });

  it('lets a second exit the user typed end a second hop', () => {
    const detector = new NestedDetector(true);
    const at = 2_000_000;
    detector.feedInput('exit\r', at);
    detector.feedOutput('\r\nlogout\r\n', at + 10);
    detector.feedOutput('Connection to 203.0.113.4 closed.\r\n', at + 20);
    const next = [
      ...detector.feedInput('exit\r', at + 900),
      ...detector.feedOutput('\r\nlogout\r\n', at + 910),
    ];
    expect(next.filter((signal) => signal.type === 'pop')).toHaveLength(1);
  });

  it('pops once when the connection drops without a typed exit', () => {
    const detector = new NestedDetector(true);
    const at = 3_000_000;
    const signals = [
      ...detector.feedOutput('\r\nlogout\r\n', at),
      ...detector.feedOutput('Connection to 198.18.0.9 closed.\r\n', at + 8),
    ];
    expect(signals.filter((signal) => signal.type === 'pop')).toHaveLength(1);
  });

  it('reads a closed line split across two chunks exactly once', () => {
    const detector = new NestedDetector(true);
    const at = 4_000_000;
    const signals = [
      ...detector.feedOutput('Connection to 198.18.0.9 clo', at),
      ...detector.feedOutput('sed.\r\n', at + 5),
      ...detector.feedOutput('user@jump:~$ ', at + 40),
    ];
    expect(signals.filter((signal) => signal.type === 'pop')).toHaveLength(1);
  });
});

/**
 * A shell that takes itself away because nobody typed anything.
 *
 * `readonly TMOUT=600` in `/etc/profile` is how most servers enforce an idle
 * logout, and bash leaves with `timed out waiting for input: auto-logout` —
 * never with `logout`, which it only prints when an interactive login shell is
 * left by something the user did. So the typed-line and `logout` reports both
 * stay silent, and the only other evidence would be a prompt that names nothing.
 */
describe('a shell that timed itself out', () => {
  it('reports the departure the shell prints on its way out', () => {
    const detector = new NestedDetector(true);
    // What bash 5 actually writes: the bracketed-paste mode switched off, a CR,
    // then the BEL it rings before the message.
    const signals = detector.feedOutput('\x1b[?2004l\r\x07timed out waiting for input: auto-logout\r');
    expect(signals.filter((signal) => signal.type === 'pop')).toEqual([
      { type: 'pop', origin: 'printed', reason: 'timeout' },
    ]);
  });

  it('reads the message once when it arrives in two chunks', () => {
    const detector = new NestedDetector(true);
    const at = 5_000_000;
    const signals = [
      ...detector.feedOutput('timed out waiting for in', at),
      ...detector.feedOutput('put: auto-logout\r\n', at + 10),
    ];
    expect(signals.filter((signal) => signal.type === 'pop')).toHaveLength(1);
  });

  it('counts one departure, not a second one for the closed connection', () => {
    const detector = new NestedDetector(true);
    const at = 6_000_000;
    const signals = [
      ...detector.feedOutput('\r\x07timed out waiting for input: auto-logout\r', at),
      ...detector.feedOutput('Connection to 203.0.113.4 closed.\r\n', at + 30),
      ...detector.feedOutput('alice@203.0.113.2:~$ ', at + 60),
    ];
    expect(signals.filter((signal) => signal.type === 'pop')).toHaveLength(1);
  });

  it('does not read the words out of ordinary output', () => {
    const detector = new NestedDetector(true);
    // A file being printed, and a line that merely mentions the message.
    expect(detector.feedOutput('grep: timed out waiting for input: auto-logout\r\n')).toEqual([]);
    expect(detector.feedOutput('readonly TMOUT=600; export TMOUT\r\n')).toEqual([]);
  });
});
