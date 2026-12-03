/** Real ConPTY sessions and the rendered metadata panel. Run after npm run build. */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { _electron as electron } from 'playwright';

if (process.platform !== 'win32') {
  console.log('skip: Windows metadata check requires Windows');
  process.exit(0);
}
const root = process.cwd();
const artifacts = join(root, '.e2e');
mkdirSync(artifacts, { recursive: true });
const profile = mkdtempSync(join(artifacts, 'windows-metadata-'));
writeFileSync(join(profile, 'settings.json'), JSON.stringify({ locale: 'zh', api: { enabled: false }, probe: { enabled: false }, plugins: { disabled: ['sso'] } }));
const shells = ['powershell.exe', 'cmd.exe'];
try {
  execFileSync('where.exe', ['pwsh.exe'], { windowsHide: true, stdio: 'ignore' });
  shells.push('pwsh.exe', 'pwsh');
} catch { console.log('skip: PowerShell 7 is not installed'); }

console.log('[INFO] launching isolated Electron instance');
// The workspace may lack AppContainer read ACLs; disable Chromium sandboxing
// only for this isolated test process, which loads the bundled local UI.
const app = await electron.launch({ args: ['.', '--no-sandbox', `--user-data-dir=${profile}`], cwd: root, timeout: 20000 });
console.log('[INFO] Electron process connected');
try {
  const page = await app.firstWindow({ timeout: 15000 });
  console.log('[INFO] app window ready');
  page.setDefaultTimeout(15000);
  await page.waitForFunction(() => typeof window.easyshell?.bootstrap === 'function');
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  for (const command of shells) {
    const session = await page.evaluate((command) => window.easyshell.createSession({ kind: 'local', profileId: command, command, args: [], title: command }), command);
    await page.waitForFunction(async (id) => {
      const snapshot = await window.easyshell.attachSession(id);
      return snapshot.data.includes('>');
    }, session.id);
    const metadata = await page.evaluate((id) => window.easyshell.probeSession(id), session.id);
    for (const field of ['hostname', 'user', 'os', 'osVersion', 'kernel', 'arch', 'cpuCount', 'memoryMb', 'timezone', 'probedAt']) {
      assert.ok(metadata.os[field], `${command}: missing ${field}`);
    }
    assert.ok(metadata.os.uptimeSeconds >= 0);
    assert.equal(metadata.os.shell, command);
    assert.equal(metadata.os.probeError, undefined);
    assert.notEqual(metadata.os.hostname, 'C');
    assert.equal(metadata.endpoint.distribution, undefined);
    assert.equal(metadata.endpoint.chain[0].identity.hostname, metadata.os.hostname);
    assert.ok(metadata.os.fqdn || metadata.os.unavailable.fqdn);
    console.log(`[PASS] ${command}: real session, native host facts, configured shell, no probe error`);
  }
  if (await page.locator('.info-chip').count() === 0) {
    await page.getByRole('button', { name: '终端会话信息', exact: true }).click();
  }
  await page.getByRole('tab', { name: '系统', exact: true }).click();
  await page.getByText('本机系统接口', { exact: true }).waitFor();
  const rows = page.locator('.info-body .info-row');
  const rendered = await rows.evaluateAll((items) => items.map((item) => ({ key: item.querySelector('dt').textContent, value: item.querySelector('dd').textContent })));
  assert.ok(rendered.some((row) => row.key === '运行时间' && /\d/.test(row.value)));
  assert.ok(rendered.every((row) => row.value !== '—'));
  await page.screenshot({ path: join(profile, 'system.png') });
  await page.getByRole('tab', { name: '概览', exact: true }).click();
  assert.ok(await page.getByText('当前会话不适用', { exact: true }).count() >= 3);
  await page.screenshot({ path: join(profile, 'overview.png') });
  await page.getByRole('tab', { name: '跳转链路', exact: true }).click();
  await page.getByText('本地终端', { exact: true }).last().waitFor();
  await page.screenshot({ path: join(profile, 'chain.png') });
  assert.deepEqual(errors, []);
  console.log(`[PASS] rendered system, overview and chain panels; screenshots: ${profile}`);
} finally {
  await app.close();
}
