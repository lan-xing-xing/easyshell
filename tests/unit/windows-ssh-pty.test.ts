import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { Server, type Connection } from 'ssh2';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SessionManager } from '../../src/main/session/manager';
import { createDefaultSettings } from '../../src/shared/defaults';

const installed = (file: string) => {
  try { execFileSync('where.exe', [file], { windowsHide: true, stdio: 'ignore' }); return true; } catch { return false; }
};
const enabled = process.platform === 'win32' && installed('ssh.exe');
const shells = enabled ? ['cmd.exe', 'powershell.exe', 'pwsh.exe', 'pwsh'].filter(installed) : ['cmd.exe'];

/** Real Windows shells, ConPTY and OpenSSH; only the remote terminal is simulated. */
describe.skipIf(!enabled)('Windows SSH metadata through ConPTY', () => {
  let server: Server;
  let port: number;
  const connections = new Set<Connection>();
  beforeAll(async () => {
    const key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
    server = new Server({ hostKeys: [key] }, (connection) => {
      connections.add(connection);
      connection.on('close', () => connections.delete(connection));
      connection.on('error', () => {});
      connection.on('authentication', (context) => context.accept());
      connection.on('session', (accept) => {
        const session = accept();
        session.on('pty', (acceptPty) => acceptPty?.());
        session.on('window-change', (acceptResize) => acceptResize?.());
        session.on('shell', (acceptShell) => {
          const channel = acceptShell();
          channel.on('error', () => {});
          let host = 'first';
          let input = '';
          let history = '';
          let escape = '';
          const prompt = () => `root@${host}:~# `;
          const welcome = () => channel.write(`\r\nWelcome to Ubuntu 24.04 LTS (GNU/Linux 6.8.0 x86_64)\r\nLast login: Monday\r\n${prompt()}`);
          welcome();
          channel.on('data', (chunk: Buffer) => {
            let display = '';
            for (const char of chunk.toString()) {
              if (escape || char === '\x1b') {
                escape += char;
                if (escape === '\x1b[A') { input = history; display += `\r${prompt()}${input}\x1b[K`; escape = ''; }
                else if (escape.length >= 3) escape = '';
                continue;
              }
              if (char === '\x03') { input = ''; display += `^C\r\n${prompt()}`; continue; }
              if (char === '\x7f' || char === '\b') { input = input.slice(0, -1); display += '\b \b'; continue; }
              if (char !== '\r' && char !== '\n') { input += char; display += char; continue; }
              const command = input;
              input = '';
              display += '\r\n';
              channel.write(display);
              display = '';
              const token = /YSHELL-ESB-(\w+)/.exec(command)?.[1];
              if (token) {
                channel.write(`EASYSHELL-ESB-${token}\r\nhostname=${host}\r\nuser=root\r\nos=Ubuntu 24.04\r\nkernel=Linux 6.8.0\r\narch=x86_64\r\nshell=/bin/bash\r\ncpuCount=4\r\nmemoryKb=2097152\r\nEASYSHELL-ESE-${token}:0\r\n${prompt()}`);
              } else if (command.startsWith('ssh ')) {
                history = command;
                if (command.endsWith('.3')) { host = 'second'; welcome(); }
              } else if (command === 'exit') {
                if (host === 'second') { host = 'first'; channel.write(`Connection to 192.0.2.3 closed.\r\n${prompt()}`); }
                else { channel.exit(0); channel.end(); }
              } else channel.write(prompt());
            }
            if (display) channel.write(display);
          });
        });
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => {
    for (const connection of connections) connection.end();
    server?.close();
  });

  it.each(shells)('follows native Windows, SSH, a corrected history command, and exit in %s', async (command) => {
    const settings = createDefaultSettings('win32');
    settings.probe.enabled = false;
    const output: string[] = [];
    const manager = new SessionManager({ getSettings: () => settings, platform: 'win32', homeDir: process.cwd(), knownHosts: {} as never, emit(event) { if (event.type === 'session-output') output.push(event.data); } });
    try {
      const args = command === 'cmd.exe' ? ['/d'] : ['-NoLogo', '-NoProfile', '-NoExit', '-Command',
        'if (Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue) { Set-PSReadLineOption -HistorySaveStyle SaveNothing }'];
      const { id } = await manager.create({ kind: 'local', profileId: command, command, args });
      await expect.poll(() => manager.attach(id)?.data, { timeout: 10000 }).toContain('>');
      await manager.probe(id);
      const local = manager.get(id)!.metadata.os;
      expect(local.os).toMatch(/Windows/);
      expect(local.cpuCount).toBeGreaterThan(0);
      expect(local.memoryMb).toBeGreaterThan(0);
      manager.write(id, `ssh.exe -F NUL -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o GlobalKnownHostsFile=NUL -p ${port} root@127.0.0.1\r`);
      await expect.poll(() => manager.get(id)?.metadata.endpoint.chain.at(-1)?.hostname, { timeout: 10000 }).toBe('first');
      await manager.probe(id);
      expect(manager.get(id)?.probe.lastError).toBeUndefined();
      expect(manager.get(id)?.metadata.os).toMatchObject({ hostname: 'first', cpuCount: 4, memoryMb: 2048 });
      await new Promise((resolve) => setTimeout(resolve, 500));
      manager.write(id, 'ssh -p 2222 root@192.0.2.203\r');
      await expect.poll(() => manager.attach(id)?.data).toContain('192.0.2.203');
      manager.write(id, '\x03');
      await new Promise((resolve) => setTimeout(resolve, 200));
      manager.write(id, '\x1b[A');
      await new Promise((resolve) => setTimeout(resolve, 200));
      manager.write(id, '\x7f\x7f\x7f3');
      await new Promise((resolve) => setTimeout(resolve, 200));
      manager.write(id, '\r');
      await expect.poll(() => manager.get(id)?.metadata.endpoint.chain.at(-1)?.hostname, { timeout: 10000 }).toBe('second');
      const chain = manager.get(id)!.metadata.endpoint.chain;
      expect(chain).toHaveLength(3);
      expect(chain[0]?.identity?.hostname).toBe(local.hostname);
      expect(chain[2]?.access).toMatchObject({ method: 'ssh', host: '192.0.2.3', port: 2222, username: 'root' });
      await manager.probe(id);
      expect(manager.get(id)?.metadata.os).toMatchObject({ hostname: 'second', cpuCount: 4 });
      expect(manager.get(id)?.probe.channel).toBe('shell');
      await new Promise((resolve) => setTimeout(resolve, 500));
      manager.write(id, 'exit\r');
      await expect.poll(() => manager.get(id)?.metadata.endpoint.chain).toHaveLength(2);
      manager.write(id, 'exit\r');
      await expect.poll(() => manager.get(id)?.metadata.endpoint.chain).toHaveLength(1);
      await manager.probe(id);
      expect(manager.get(id)?.metadata.os.hostname).toBe(local.hostname);
      expect(manager.get(id)?.probe.channel).toBe('native');
    } catch (error) {
      mkdirSync('.e2e', { recursive: true });
      writeFileSync(`.e2e/ssh-pty-${command}.json`, JSON.stringify(output));
      throw error;
    } finally { manager.shutdown(); }
  }, 30000);
});
