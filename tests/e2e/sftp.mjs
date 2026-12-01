/**
 * SFTP panel lifecycle against a controllable browser bridge; no SSH host needed.
 * Usage: node tests/e2e/sftp.mjs
 * Set EASYSHELL_E2E_BROWSER_CHANNEL=msedge to use an installed Edge browser.
 */
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const server = await createServer({
  configFile: 'vite.web.config.ts',
  server: { host: '127.0.0.1', port: 0, strictPort: false },
});
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: process.env.EASYSHELL_E2E_BROWSER_CHANNEL });
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  await page.goto(server.resolvedUrls.local[0]);
  await page.locator('#side-panel-tab-sftp').waitFor();

  await page.evaluate(async () => {
    const { getBridge } = await import('/src/bridge.ts');
    const bridge = getBridge();
    for (const session of await bridge.listSessions()) await bridge.closeSession(session.id);
    window.sftpTest = { unavailable: false, calls: [], held: null, holdNext: false };
    window.easyshell = {
      ...bridge,
      async sftpOrigin(id) {
        const state = window.sftpTest;
        const session = await bridge.getSession(id);
        state.calls.push({ id, status: session?.status });
        if (state.holdNext) {
          state.holdNext = false;
          return new Promise((resolve) => { state.held = resolve; });
        }
        if (session?.status !== 'connected' || state.unavailable) return null;
        return bridge.sftpOrigin(id);
      },
    };
    window.openSftpTestSession = (title) => window.easyshell.createSession({
      kind: 'ssh', title,
      target: { host: 'test.invalid', port: 22, username: 'demo', auth: { type: 'agent' } },
    });
  });

  // The user's failing order: open the sheet before creating the SSH session.
  await page.locator('#side-panel-tab-sftp').click();
  const first = await page.evaluate(() => window.openSftpTestSession('early-panel'));
  await page.locator('.sftp-row').first().waitFor();
  assert.ok(await page.evaluate((id) => window.sftpTest.calls.some(
    (call) => call.id === id && call.status === 'connected',
  ), first.id));
  console.log('[PASS] a pre-opened SFTP panel loads automatically after SSH connects');

  // The opposite order continues to work.
  await page.locator('#side-panel-tab-terminal').click();
  const second = await page.evaluate(() => window.openSftpTestSession('late-panel'));
  await page.waitForFunction(async (id) =>
    (await window.easyshell.getSession(id))?.status === 'connected', second.id);
  await page.locator('#side-panel-tab-sftp').click();
  await page.locator('.sftp-row').first().waitFor();
  console.log('[PASS] SFTP loads when opened after SSH connects');

  // An unavailable channel may still need a user-initiated retry.
  await page.evaluate(() => { window.sftpTest.unavailable = true; });
  const third = await page.evaluate(() => window.openSftpTestSession('retry-channel'));
  await page.waitForFunction(async (id) =>
    (await window.easyshell.getSession(id))?.status === 'connected', third.id);
  const retry = page.locator('#side-panel-sftp .info-empty-action');
  await retry.waitFor();
  await retry.click();
  await retry.waitFor();
  await page.evaluate(() => { window.sftpTest.unavailable = false; });
  await retry.click();
  await page.locator('.sftp-row').first().waitFor();
  console.log('[PASS] retry recovers when an unavailable channel becomes ready');

  // A late retry response must not overwrite the next terminal's file sheet.
  await page.locator('#side-panel-tab-terminal').click();
  await page.evaluate(() => { window.sftpTest.unavailable = true; });
  await page.locator('#side-panel-tab-sftp').click();
  await retry.waitFor();
  await page.evaluate(() => { window.sftpTest.holdNext = true; });
  await retry.click();
  await page.waitForFunction(() => window.sftpTest.held !== null);
  await page.evaluate(async () => {
    window.sftpTest.unavailable = false;
    await window.openSftpTestSession('next-session');
  });
  await page.locator('.sftp-row').first().waitFor();
  await page.evaluate(async () => {
    window.sftpTest.held(null);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  assert.ok(await page.locator('.sftp-row').count());
  assert.equal(await retry.count(), 0);
  console.log('[PASS] a late retry response cannot replace the active session');
} finally {
  await browser?.close();
  await server.close();
}
