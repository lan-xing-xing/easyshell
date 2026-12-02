/** Actual host identity and gateway ingress remain distinct in the session panel.
 * EASYSHELL_E2E_BROWSER_CHANNEL=msedge node tests/e2e/chain.mjs */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const server = await createServer({ configFile: 'vite.web.config.ts', server: { host: '127.0.0.1', port: 0, strictPort: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: process.env.EASYSHELL_E2E_BROWSER_CHANNEL });
  const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/src/main.tsx', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `
      import { createMockBridge } from '/src/dev/mockBridge.ts';
      window.easyshell = createMockBridge();
      const probeSession = window.easyshell.probeSession;
      window.easyshell.probeSession = async (id) => {
        if (!window.failProbe) return probeSession(id);
        const session = await window.easyshell.getSession(id);
        return { ...session.metadata, os: { ...session.metadata.os, probeError: 'session is busy' } };
      };
      await window.easyshell.updateSettings({ locale: 'zh' });
      await import('/src/main.tsx?chain-test');
    `,
  }));
  await page.goto(server.resolvedUrls.local[0]);
  await page.locator('.app-shell').waitFor();
  await page.evaluate(async () => {
    const session = (await window.easyshell.listSessions())[0];
    const at = Date.now();
    const identity = { hostname: 'prod-db-01', user: 'deploy', ips: ['10.20.30.40'], os: 'Ubuntu 24.04 LTS', source: 'shell', observedAt: at, probedAt: at };
    session.kind = 'ssh';
    session.origin = { type: 'cli', via: 'newtab', raw: '' };
    session.metadata.os = identity;
    session.metadata.endpoint = {
      displayName: 'deploy@prod-db-01', hostname: 'prod-db-01', host: 'gateway.example', username: 'deploy', port: 49321, source: 'session',
      chain: [{ label: 'deploy@prod-db-01', host: 'gateway.example', port: 49321, username: 'deploy', hostname: 'prod-db-01',
        access: { method: 'ssh', via: 'newtab', host: 'gateway.example', port: 49321, username: 'temporary-ticket-938' },
        identity, detectedBy: 'prompt', confidence: 'high', at }],
    };
    await window.easyshell.renameSession(session.id, 'deploy@prod-db-01');
  });
  await page.locator('.info-chip').nth(2).click();
  const chain = page.locator('.info-chain');
  assert.equal(await page.locator('.chain-label').innerText(), 'deploy@prod-db-01');
  for (const text of ['已登录主机', '10.20.30.40', '接入信息', 'gateway.example', '49321', 'temporary-ticket-938', '-newtab 命令唤起']) {
    assert.ok((await chain.innerText()).includes(text), `Missing ${text}`);
  }
  assert.equal(await page.locator('.chain-note').count(), 1);
  await mkdir('out/chain-checks', { recursive: true });
  await page.screenshot({ path: 'out/chain-checks/bastion-identity.png' });
  console.log('[PASS] single observed shell shows real host plus gateway ingress and launch method');

  await page.evaluate(async () => {
    const session = (await window.easyshell.listSessions())[0];
    const base = session.metadata.endpoint.chain[0];
    session.metadata.endpoint.chain.push({
      ...base, label: 'root@prod-db-01', username: 'root', sameHost: true, at: base.at + 1000,
      access: { method: 'sudo', via: 'command', username: 'root' },
      identity: { ...base.identity, user: 'root', source: 'prompt' },
    });
    await window.easyshell.renameSession(session.id, 'root@prod-db-01');
  });
  await page.locator('.chain-hop').nth(1).waitFor();
  assert.deepEqual(await page.locator('.chain-label').allTextContents(), ['deploy@prod-db-01', 'root@prod-db-01']);
  const current = page.locator('.chain-hop[data-current]');
  assert.ok((await current.innerText()).includes('sudo 用户切换'));
  assert.ok((await current.innerText()).includes('10.20.30.40'));
  assert.ok(!(await current.innerText()).includes('49321'));
  await current.scrollIntoViewIfNeeded();
  await page.screenshot({ path: 'out/chain-checks/user-switch.png' });
  console.log('[PASS] same-host user switch keeps real identity without inventing another SSH ingress');

  await page.evaluate(async () => {
    const session = (await window.easyshell.listSessions())[0];
    const current = session.metadata.endpoint.chain.at(-1);
    current.access = { method: 'unknown', via: 'observed' };
    current.sameHost = false;
    await window.easyshell.renameSession(session.id, session.title);
  });
  await page.getByText('已观察到会话变化，具体接入命令未知。').waitFor();
  assert.ok(!(await current.innerText()).includes('接入端口'));
  await page.evaluate(() => { window.failProbe = true; });
  await page.locator('.info-footer button').first().click();
  await page.getByText('会话信息刷新失败（session is busy）').waitFor();
  assert.equal(await page.getByText('会话信息已刷新', { exact: true }).count(), 0);
  await page.evaluate(() => { window.failProbe = false; });
  await page.locator('.info-footer button').first().click();
  await page.getByText('会话信息已刷新', { exact: true }).waitFor();
  await page.setViewportSize({ width: 1000, height: 760 });
  assert.ok(await chain.evaluate((element) => element.scrollWidth <= element.clientWidth));
  assert.deepEqual(errors, []);
  console.log('[PASS] unobserved access is explicit, narrow panel does not overflow, no browser errors');
} finally {
  await browser?.close();
  await server.close();
}
