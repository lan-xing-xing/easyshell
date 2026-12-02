/** Loading lifecycle checks with held/rejected bridge calls, no remote host needed.
 * EASYSHELL_E2E_BROWSER_CHANNEL=msedge node tests/e2e/loading.mjs */
import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import { chromium } from 'playwright';
import { createServer } from 'vite';

const server = await createServer({ configFile: 'vite.web.config.ts', server: { host: '127.0.0.1', port: 0, strictPort: false } });
let browser;
try {
  await server.listen();
  browser = await chromium.launch({ channel: process.env.EASYSHELL_E2E_BROWSER_CHANNEL });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => {
    localStorage.setItem('easyshell.appearance', JSON.stringify({ theme: 'system', colorScheme: 'easyshell', motion: 'reduced' }));
  });
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/src/main.tsx', (route) => route.fulfill({
    contentType: 'application/javascript',
    body: `
      import { createMockBridge } from '/src/dev/mockBridge.ts';
      const bridge = createMockBridge();
      window.baseBridge = bridge;
      const state = window.loadingTest = { held: { bootstrap: true }, pending: {}, fail: {}, empty: false };
      window.easyshell = { ...bridge };
      window.easyshell.onAgentEvent = (listener) => {
        window.emitTestAgentEvent = listener;
        return bridge.onAgentEvent(listener);
      };
      for (const method of ['bootstrap', 'sftpOrigin', 'sftpList', 'attachSession', 'listPlugins', 'detectAgentClis', 'getAgentTranscript', 'resumeAgentTask', 'createSession', 'probeSession']) {
        window.easyshell[method] = async (...args) => {
          if (state.held[method]) await new Promise((resolve) => (state.pending[method] ??= []).push(resolve));
          if (state.fail[method]) throw new Error('Controlled ' + method + ' failure');
          const result = await bridge[method](...args);
          if (method === 'sftpList' && state.empty) return { ...result, entries: [] };
          return result;
        };
      }
      window.releaseLoad = (method) => {
        state.held[method] = false;
        for (const resolve of state.pending[method] ?? []) resolve();
        state.pending[method] = [];
      };
      await import('/src/main.tsx?loading-test');
    `,
  }));
  const hold = (method) => page.evaluate((method) => { window.loadingTest.held[method] = true; }, method);
  const release = (method) => page.evaluate((method) => window.releaseLoad(method), method);
  const pending = (method) => page.waitForFunction((method) => window.loadingTest.pending[method]?.length > 0, method);
  const checkLoadingRing = async (selector) => {
    const ring = page.locator(selector);
    await ring.waitFor();
    const angles = await ring.evaluate(async (node) => {
      const transforms = new Set();
      for (let index = 0; index < 12; index++) {
        await new Promise(requestAnimationFrame);
        const { transform } = getComputedStyle(node);
        if (transform !== 'none') transforms.add(transform);
      }
      return transforms.size;
    });
    assert.ok(angles >= 8, `${selector} had only ${angles} distinct rotation angles over 12 frames`);
  };
  await page.goto(server.resolvedUrls.local[0]);
  await page.locator('.startup-screen').waitFor();
  assert.equal(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches), true);
  await checkLoadingRing('.startup-screen .loading-spinner');
  assert.equal(await page.locator('.welcome, .app-shell').count(), 0);
  await pending('bootstrap');
  await page.evaluate(() => { window.loadingTest.fail.bootstrap = true; });
  await release('bootstrap');
  await page.locator('.startup-screen [role="alert"]').waitFor();
  await page.evaluate(() => { window.loadingTest.fail.bootstrap = false; });
  await hold('attachSession');
  await page.locator('.startup-screen button').click();
  await page.locator('.app-shell').waitFor();
  await pending('attachSession');
  assert.ok(await page.locator('.terminal-slot[data-active] .terminal-loading').count());
  await release('attachSession');
  await page.locator('.terminal-slot[data-active] .terminal-loading').waitFor({ state: 'detached' });
  console.log('[PASS] startup/terminal restore placeholders and bootstrap failure retry');

  await hold('sftpOrigin');
  await page.locator('#side-panel-tab-sftp').click();
  await pending('sftpOrigin');
  await page.locator('#side-panel-sftp .loading-skeleton-files').waitFor();
  assert.equal(await page.locator('#side-panel-sftp .sftp-empty, #side-panel-sftp .info-empty-card').count(), 0);
  await hold('sftpList');
  await release('sftpOrigin');
  await pending('sftpList');
  assert.equal(await page.locator('.sftp-empty').count(), 0);
  await page.locator('.sftp-list .loading-skeleton').waitFor();
  await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.sftp-list .loading-skeleton-content')).opacity) > .95);
  await mkdir('out/loading-checks', { recursive: true });
  await page.screenshot({ path: 'out/loading-checks/files-loading.png' });
  for (const reducedMotion of ['no-preference', 'reduce']) {
    await page.emulateMedia({ reducedMotion });
    await Promise.all([
      checkLoadingRing('.sftp-foot button .loading-spinner'),
      checkLoadingRing('.sftp-foot-status .loading-spinner'),
    ]);
  }
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await release('sftpList');
  await page.locator('.sftp-row').first().waitFor();
  const names = await page.locator('.sftp-row-name').allTextContents();
  await hold('sftpList');
  await page.locator('.sftp-foot button').first().click();
  await pending('sftpList');
  assert.deepEqual(await page.locator('.sftp-row-name').allTextContents(), names);
  assert.equal(await page.locator('.sftp-list .loading-skeleton').count(), 0);
  assert.equal(await page.locator('.sftp-list').getAttribute('aria-busy'), 'true');
  await page.waitForFunction(() => Number(getComputedStyle(document.querySelector('.sftp-foot .loading-status')).opacity) > .95);
  await page.screenshot({ path: 'out/loading-checks/files-refresh.png' });
  await release('sftpList');
  await page.waitForFunction(() => !document.querySelector('.sftp-list[aria-busy="true"]'));
  console.log('[PASS] origin/list requests suppress empty states; refresh preserves rows');

  await page.locator('#side-panel-tab-terminal').click();
  await page.evaluate(() => { window.loadingTest.fail.sftpList = true; });
  await page.locator('#side-panel-tab-sftp').click();
  await page.locator('.sftp-error').waitFor();
  assert.equal(await page.locator('.sftp-empty').count(), 0);
  await page.evaluate(() => { window.loadingTest.fail.sftpList = false; window.loadingTest.empty = true; });
  await page.locator('.sftp-error button').click();
  await page.locator('.sftp-empty').waitFor();
  assert.equal(await page.locator('.sftp-error').count(), 0);
  console.log('[PASS] first-list failure retries the requested path; empty only follows success');

  await page.locator('#side-panel-tab-terminal').click();
  await page.locator('.info-chip').nth(1).click();
  await hold('probeSession');
  const info = await page.locator('.info-body').innerText();
  await page.locator('.info-footer button').first().click();
  await pending('probeSession');
  assert.equal(await page.locator('.info-body').innerText(), info);
  assert.ok(await page.locator('.info-footer .loading-spinner').count());
  await release('probeSession');
  await page.locator('.info-footer .loading-spinner').waitFor({ state: 'detached' });
  console.log('[PASS] system refresh keeps existing metadata');

  // The bridge event is captured so initial probing can be held independently of connection.
  await page.evaluate(async () => {
    const session = (await window.baseBridge.listSessions())[0];
    session.metadata.os = {};
    session.probe = { enabled: true, intervalMs: 30000 };
    // renameSession emits the full updated session.
    await window.baseBridge.renameSession(session.id, session.title);
  });
  await page.locator('.info-body .loading-skeleton').waitFor();
  assert.equal(await page.locator('.info-body .info-empty').count(), 0);
  await page.evaluate(async () => window.baseBridge.probeSession((await window.baseBridge.listSessions())[0].id));
  await page.locator('.info-body .loading-skeleton').waitFor({ state: 'detached' });
  console.log('[PASS] initial system probe never shows its default empty page');

  await page.keyboard.press('Control+,');
  await page.locator('.settings-page').waitFor();
  await page.locator('#set-theme').waitFor();
  assert.equal(await page.locator('#set-motion').count(), 0);
  await hold('listPlugins');
  await page.locator('.settings-nav-item').nth(4).click();
  await pending('listPlugins');
  await page.locator('.settings-content .loading-skeleton').waitFor();
  await page.evaluate(() => { window.loadingTest.fail.listPlugins = true; });
  await release('listPlugins');
  await page.locator('.settings-content .loading-error').waitFor();
  await page.evaluate(() => { window.loadingTest.fail.listPlugins = false; });
  await page.locator('.settings-content .loading-error button').click();
  await page.locator('.settings-plugin-row').first().waitFor();
  await hold('detectAgentClis');
  await page.locator('.settings-nav-item').nth(3).click();
  await pending('detectAgentClis');
  await page.locator('.loading-skeleton-cards').waitFor();
  await release('detectAgentClis');
  await page.locator('.settings-cli-card').first().waitFor();
  await hold('detectAgentClis');
  const cards = await page.locator('.settings-cli-card').count();
  await page.locator('.settings-cli-head button').click();
  await pending('detectAgentClis');
  assert.equal(await page.locator('.settings-cli-card').count(), cards);
  await page.evaluate(() => { window.loadingTest.fail.detectAgentClis = true; });
  await release('detectAgentClis');
  await page.locator('.settings-cli .loading-error').waitFor();
  assert.equal(await page.locator('.settings-cli-card').count(), cards);
  console.log('[PASS] plugin/tool detection has skeletons, retry, and preserves previous results on failure');

  await page.locator('.settings-page-head .icon-button').click();
  await page.locator('#side-panel-tab-tasks').click();
  await hold('getAgentTranscript');
  await page.locator('.agent-new').click();
  await pending('getAgentTranscript');
  await page.locator('.agent-skeleton').waitFor();
  assert.equal(await page.locator('.agent-scroll .agent-note').count(), 0);
  await page.evaluate(() => { window.loadingTest.fail.getAgentTranscript = true; });
  await release('getAgentTranscript');
  await page.locator('.agent-scroll .loading-error').waitFor();
  assert.equal(await page.locator('.agent-scroll .agent-note').count(), 0);
  await page.evaluate(() => { window.loadingTest.fail.getAgentTranscript = false; });
  await page.locator('.agent-scroll .loading-error button').click();
  await page.locator('.agent-scroll .agent-note').waitFor();
  console.log('[PASS] unread AI transcript has a skeleton and failure offers retry, not empty conversation');

  const task = await page.evaluate(async () => (await window.baseBridge.listAgentTasks())[0]);
  await page.evaluate((task) => {
    window.emitTestAgentEvent({ type: 'agent-task', task: { ...task, status: 'running' } });
  }, task);
  const toolCall = {
    id: 'queued-tool', taskId: task.id, title: 'Queued tool', kind: 'read',
    status: 'pending', risk: 'unknown', startedAt: Date.now(),
  };
  const emitToolCall = (call) => page.evaluate((toolCall) => {
    window.emitTestAgentEvent({ type: 'agent-tool-call', toolCall });
  }, call);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await emitToolCall(toolCall);
  const dots = page.locator('.agent-call-status[data-status="pending"] .agent-call-dots');
  const secondDot = await dots.locator('circle').nth(1).elementHandle();
  await emitToolCall({ ...toolCall, title: 'Updated queued tool' });
  await page.getByText('Updated queued tool', { exact: true }).waitFor();
  assert.ok(await secondDot.evaluate((node) => node.isConnected), 'Tool updates must keep the animated SVG children');

  for (const reducedMotion of ['no-preference', 'reduce']) {
    await page.emulateMedia({ reducedMotion });
    await checkLoadingRing('.agent-conv-meta .loading-spinner');
    for (const index of [0, 1, 2]) {
      await page.waitForFunction((index) => {
        const dots = document.querySelectorAll('.agent-call-dots circle');
        const opacity = [...dots].map((node) => Number(getComputedStyle(node).opacity));
        return opacity.length === 3 && opacity.every((value, i) => i === index || opacity[index] - value > .15);
      }, index);
    }
  }
  await emitToolCall({ ...toolCall, status: 'completed' });
  await page.locator('.agent-call-status[data-status="completed"] svg').waitFor();
  assert.equal(await dots.count(), 0);
  console.log('[PASS] conversation dots survive live updates, animate in reduced motion, and leave when the tool completes');

  await page.evaluate(async () => {
    for (const session of await window.baseBridge.listSessions()) await window.baseBridge.closeSession(session.id);
  });
  await hold('createSession');
  await page.locator('#side-panel-tab-sftp').click();
  await page.locator('[data-testid="new-tab"]').click();
  await pending('createSession');
  assert.equal(await page.locator('.welcome, #side-panel-sftp .info-empty-card').count(), 0);
  await page.locator('#side-panel-sftp .loading-skeleton').waitFor();
  assert.equal(await page.locator('.loading-block').first().evaluate((node) => getComputedStyle(node).animationName), 'loading-pulse');
  await checkLoadingRing('.terminal-loading .loading-spinner');
  await release('createSession');
  await page.locator('.terminal-slot').waitFor();
  await hold('createSession');
  await page.locator('[data-testid="new-tab"]').click();
  await pending('createSession');
  await checkLoadingRing('.terminal-opening .loading-spinner');
  await release('createSession');
  await page.locator('.terminal-opening').waitFor({ state: 'detached' });
  console.log('[PASS] loading rings rotate and skeletons pulse with reduced motion enabled in the OS');

  await page.evaluate(() => {
    document.addEventListener('transitionrun', (event) => {
      if (event.propertyName === 'opacity' && event.target.matches('.popover-new[data-shown="false"]')) {
        window.menuExitStarted = true;
      }
    });
  });
  for (const reducedMotion of ['reduce', 'no-preference']) {
    await page.emulateMedia({ reducedMotion });
    await page.evaluate(() => { window.menuExitStarted = false; });
    await page.locator('[data-testid="new-tab-menu"]').click();
    await page.waitForFunction(() => {
      const menu = document.querySelector('.popover-new[data-shown="true"]');
      return menu && getComputedStyle(menu).opacity === '1';
    });
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => window.menuExitStarted);
    await page.locator('.popover-new').waitFor({ state: 'detached' });
  }
  console.log('[PASS] menus fade out before unmounting in both motion modes');
  assert.deepEqual(errors, []);
} finally {
  await browser?.close();
  await server.close();
}
