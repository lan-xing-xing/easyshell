/**
 * Real renderer/xterm + SessionManager + ConPTY/OpenSSH, with a loopback SSH
 * fixture. Electron IPC is replaced by Playwright bindings; host facts come
 * from the fixture. Run with: node tests/e2e/windows-ssh-focus.mjs
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { build } from 'esbuild';
import { createServer } from 'vite';
import { chromium } from 'playwright';
import ssh2 from 'ssh2';
const { Server } = ssh2;

async function waitUntil(predicate, description) {
  const deadline = Date.now() + 12000;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, `Timed out waiting for ${description}`);
    await delay(30);
  }
}

if (process.platform !== 'win32') {
  console.log('skip: Windows ConPTY required');
  process.exit(0);
}
const root = process.cwd();
mkdirSync(join(root, '.e2e'), { recursive: true });
const artifacts = mkdtempSync(join(root, '.e2e', 'windows-ssh-focus-'));
await build({
  stdin: { contents: "export { SessionManager } from './src/main/session/manager'; export { createDefaultSettings } from './src/shared/defaults';", resolveDir: root },
  outfile: join(artifacts, 'manager.cjs'), bundle: true, platform: 'node', format: 'cjs', packages: 'external',
});
const { SessionManager, createDefaultSettings } = createRequire(import.meta.url)(join(artifacts, 'manager.cjs'));
const settings = createDefaultSettings('win32');
settings.locale = 'zh';
settings.probe.enabled = false;
settings.api.enabled = false;
const hostKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs1', format: 'pem' });
const connections = new Set();
const remoteInputs = [];
const ssh = new Server({ hostKeys: [hostKey] }, (connection) => {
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
      let hostname = 'first';
      let line = '';
      let escape = '';
      const prompt = () => `root@${hostname}:~# `;
      const welcome = () => channel.write(`\x1b[?1004h\r\nWelcome to Ubuntu 24.04 LTS (GNU/Linux 6.8.0 x86_64)\r\nLast login: Monday\r\n${prompt()}`);
      welcome();
      channel.on('data', (chunk) => {
        let echo = '';
        for (const key of chunk.toString()) {
          if (escape || key === '\x1b') {
            escape += key;
            if (escape.length >= 3 && /[A-Za-z~]$/.test(escape)) escape = '';
            continue;
          }
          if (key === '\x03') { line = ''; echo += `^C\r\n${prompt()}`; continue; }
          if (key !== '\r' && key !== '\n') { line += key; echo += key; continue; }
          channel.write(echo + '\r\n');
          echo = '';
          const command = line;
          line = '';
          remoteInputs.push(command);
          const token = /YSHELL-ESB-(\w+)/.exec(command)?.[1];
          if (token) {
            channel.write(`EASYSHELL-ESB-${token}\r\nhostname=${hostname}\r\nuser=root\r\nos=Ubuntu 24.04\r\nosVersion=24.04\r\nkernel=Linux 6.8.0\r\narch=x86_64\r\nshell=/bin/bash\r\nips=192.0.2.3\r\ncpuCount=4\r\nmemoryKb=2097152\r\nuptimeSeconds=1000\r\ntimezone=UTC\r\nEASYSHELL-ESE-${token}:0\r\n${prompt()}`);
          } else if (command.startsWith('ssh ')) { hostname = 'second'; welcome(); }
          else channel.write(prompt());
        }
        if (echo) channel.write(echo);
      });
    });
  });
});
ssh.listen(0, '127.0.0.1');
await once(ssh, 'listening');
const port = ssh.address().port;
let browser;
let vite;
let manager;
let page;
const events = [];
const inputs = [];
try {
  vite = await createServer({ configFile: join(root, 'vite.web.config.ts'), server: { host: '127.0.0.1', port: 0, strictPort: false } });
  await vite.listen();
  browser = await chromium.launch({ channel: process.env.EASYSHELL_E2E_BROWSER ?? 'msedge', headless: true });
  page = await browser.newPage({ viewport: { width: 1580, height: 930 } });
  page.setDefaultTimeout(12000);
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));
  manager = new SessionManager({
    getSettings: () => settings, platform: 'win32', homeDir: root, knownHosts: {},
    emit(event) {
      events.push({ at: Date.now(), ...structuredClone(event) });
      void page.evaluate((event) => window.__sessionEvent?.(event), event).catch(() => {});
    },
  });
  await page.exposeFunction('__sessionCall', async (method, ...args) => {
    switch (method) {
      case 'bootstrap': return { settings, sessions: manager.list(), pendingSpecs: [], agentTasks: [], wslDistributions: [] };
      case 'getSession': return manager.get(args[0]);
      case 'listSessions': return manager.list();
      case 'createSession': return manager.create(args[0]);
      case 'attachSession': return manager.attach(args[0]);
      case 'writeSession': inputs.push(args[1]); manager.write(args[0], args[1]); return;
      case 'resizeSession': manager.resize(...args); return;
      case 'probeSession': return manager.probe(args[0]);
      case 'respondCredential': manager.respondCredential(...args); return;
      default: throw new Error(`Unexpected bridge call: ${method}`);
    }
  });
  await page.route('**/__ssh_focus_entry.js', (route) => route.fulfill({
    contentType: 'application/javascript', body: `
      import { createMockBridge } from '/src/dev/mockBridge.ts';
      const fallback = createMockBridge();
      const listeners = new Set();
      window.__sessionEvent = event => listeners.forEach(listener => listener(event));
      window.easyshell = { ...fallback,
        bootstrap: async () => ({ ...await fallback.bootstrap(), ...await window.__sessionCall('bootstrap') }),
        onEvent: listener => { listeners.add(listener); return () => listeners.delete(listener); },
        getSettings: async () => (await window.__sessionCall('bootstrap')).settings,
        listAgentTasks: async () => [], setAgentFocus: async () => {},
      };
      for (const name of ['getSession', 'listSessions', 'createSession', 'attachSession', 'writeSession', 'resizeSession', 'probeSession', 'respondCredential']) {
        window.easyshell[name] = (...args) => window.__sessionCall(name, ...args);
      }
      await import('/src/main.tsx');
    `,
  }));
  await page.route('**/', async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, body: (await response.text()).replace('src="/src/main.tsx"', 'src="/__ssh_focus_entry.js"') });
  });
  await page.goto(`http://127.0.0.1:${vite.httpServer.address().port}/`);
  await page.waitForFunction(() => !!window.easyshell);
  for (const command of ['cmd.exe', 'powershell.exe', 'pwsh.exe', 'pwsh']) {
    try { execFileSync('where.exe', [command], { windowsHide: true, stdio: 'ignore' }); }
    catch { console.log(`[SKIP] ${command} is not installed`); continue; }
    const args = command === 'cmd.exe' ? ['/d'] : ['-NoLogo', '-NoProfile', '-NoExit', '-Command',
      'if (Get-Command Set-PSReadLineOption -ErrorAction SilentlyContinue) { Set-PSReadLineOption -HistorySaveStyle SaveNothing }'];
    const session = await page.evaluate((spec) => window.easyshell.createSession(spec), { kind: 'local', profileId: command, command, args, title: command });
    await waitUntil(() => manager.attach(session.id)?.data.includes('>'), `${command} prompt`);
    const terminal = page.locator('.xterm-helper-textarea:visible');
    await terminal.focus();
    await page.keyboard.type(`ssh.exe -F NUL -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=NUL -o GlobalKnownHostsFile=NUL -p ${port} root@127.0.0.1`);
    await page.keyboard.press('Enter');
    await waitUntil(() => manager.get(session.id)?.metadata.endpoint.chain.at(-1)?.hostname === 'first', 'first SSH prompt');
    for (const hostname of ['first', 'second']) {
      if (hostname === 'second') {
        await terminal.focus();
        await page.keyboard.type('ssh -p 2222 root@192.0.2.3');
        await page.keyboard.press('Enter');
        await waitUntil(() => manager.get(session.id)?.metadata.endpoint.chain.at(-1)?.hostname === 'second', 'second SSH prompt');
      }
      const before = inputs.length;
      await page.getByRole('tab', { name: '终端会话信息', exact: true }).click();
      await page.getByRole('tab', { name: '系统', exact: true }).click();
      await page.getByRole('button', { name: '立即刷新', exact: true }).click();
      await waitUntil(() => {
        const current = manager.get(session.id);
        return current.metadata.os.hostname === hostname && current.metadata.os.cpuCount === 4 && !current.probe.lastError;
      }, `${command} -> ${hostname} host facts`);
      assert.ok(inputs.slice(before).some((data) => data.includes('\x1b[O')), `${command}: UI click must generate focus-out`);
      const rows = page.locator('.info-body .info-row');
      await rows.filter({ has: page.locator('dt', { hasText: 'CPU 核数' }) }).locator('dd').filter({ hasText: /^4$/ }).waitFor();
      assert.equal(await rows.filter({ has: page.locator('dt', { hasText: 'CPU 核数' }) }).locator('dd').textContent(), '4');
      assert.ok((await rows.filter({ has: page.locator('dt', { hasText: '内存' }) }).locator('dd').textContent()).includes('2'));
      assert.equal(await page.getByText('session is busy', { exact: true }).count(), 0);
      await page.screenshot({ path: join(artifacts, `${command}-${hostname}.png`) });
      console.log(`[PASS] ${command} -> ${hostname}: real xterm focus-out, panel refresh, CPU and memory`);
    }
  }
  assert.deepEqual(pageErrors, []);
  assert.ok(remoteInputs.filter((line) => line.includes('YSHELL-ESB-')).length >= 4);
  console.log(`Screenshots: ${artifacts}`);
} catch (error) {
  await page?.screenshot({ path: join(artifacts, 'failure.png') }).catch(() => {});
  writeFileSync(join(artifacts, 'failure.json'), JSON.stringify({
    error: String(error), sessions: manager?.list(), events, inputs, remoteInputs,
    body: await page?.locator('body').innerText().catch(() => ''),
  }, null, 2));
  console.error(`Failure details: ${artifacts}`);
  throw error;
} finally {
  manager?.shutdown();
  await browser?.close();
  await vite?.close();
  for (const connection of connections) connection.end();
  ssh.close();
}
