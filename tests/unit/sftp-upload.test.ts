import { promises as fsp } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionInfo, SftpConflictDecision, SftpEvent } from '../../src/shared/types';
import type { SessionManager } from '../../src/main/session/manager';
import { SftpManager } from '../../src/main/sftp/manager';
import { createLocalProvider } from '../../src/main/sftp/provider';

/**
 * The upload path, exercised on this machine's own file system.
 *
 * A local provider is the same `FileProvider` the SSH one is, so the rules that
 * matter here — the overwrite question, the temporary name, "keep both" — are
 * the rules a remote upload follows, without an SSH server to stand up.
 */

let root: string;
let dest: string;
let source: string;
const events: SftpEvent[] = [];

function managerWith(decision: SftpConflictDecision | null) {
  const session = {
    id: 'local-1',
    kind: 'local',
    title: 'local',
    status: 'connected',
    metadata: { endpoint: { chain: [{ label: 'this machine' }] } },
  } as unknown as SessionInfo;
  const sessions = { get: () => session, openSftp: vi.fn() } as unknown as SessionManager;
  const askConflict = vi.fn(async () => decision ?? 'cancel');
  const manager = new SftpManager({
    sessions,
    platform: 'linux',
    homeDir: root,
    tempDir: root,
    emit: (event) => events.push(event),
    askConflict,
  });
  return { manager, askConflict };
}

beforeEach(async () => {
  root = await fsp.mkdtemp(join(tmpdir(), 'easyshell-upload-'));
  dest = join(root, 'dest');
  await fsp.mkdir(dest);
  source = join(root, 'note.txt');
  await fsp.writeFile(source, 'new');
  events.length = 0;
});

afterEach(async () => {
  await fsp.rm(root, { recursive: true, force: true });
});

describe('uploading into a directory that already has the name', () => {
  it('asks once, then replaces the file and leaves no temporary behind', async () => {
    await fsp.writeFile(join(dest, 'note.txt'), 'old');
    const { manager, askConflict } = managerWith('overwrite');

    const report = await manager.upload('local-1', dest, [source]);

    expect(report).toEqual({ copied: 1, skipped: 0, renamed: 0, canceled: false });
    expect(askConflict).toHaveBeenCalledTimes(1);
    expect(await fsp.readFile(join(dest, 'note.txt'), 'utf8')).toBe('new');
    expect(await fsp.readdir(dest)).toEqual(['note.txt']);
    const last = events.filter((event) => event.type === 'sftp-transfer').at(-1);
    expect(last?.type === 'sftp-transfer' ? last.transfer.state : null).toBe('done');
  });

  it('keeps both by numbering the newcomer', async () => {
    await fsp.writeFile(join(dest, 'note.txt'), 'old');
    const { manager } = managerWith('keep-both');

    const report = await manager.upload('local-1', dest, [source]);

    expect(report).toMatchObject({ copied: 1, renamed: 1, canceled: false });
    expect(await fsp.readFile(join(dest, 'note (1).txt'), 'utf8')).toBe('new');
    expect(await fsp.readFile(join(dest, 'note.txt'), 'utf8')).toBe('old');
  });

  it('skips the file that is already there', async () => {
    await fsp.writeFile(join(dest, 'note.txt'), 'old');
    const { manager } = managerWith('skip');

    const report = await manager.upload('local-1', dest, [source]);

    // Nothing was written, so the sheet must not announce an upload.
    expect(report).toMatchObject({ copied: 0, skipped: 1, canceled: false });
    expect(await fsp.readFile(join(dest, 'note.txt'), 'utf8')).toBe('old');
    expect(await fsp.readdir(dest)).toEqual(['note.txt']);
  });

  it('writes nothing when the question is cancelled', async () => {
    await fsp.writeFile(join(dest, 'note.txt'), 'old');
    const { manager } = managerWith('cancel');

    const report = await manager.upload('local-1', dest, [source]);

    // Answered with "cancel": nothing happened, and the caller can tell.
    expect(report).toEqual({ copied: 0, skipped: 0, renamed: 0, canceled: true });
    expect(await fsp.readFile(join(dest, 'note.txt'), 'utf8')).toBe('old');
    expect(events).toHaveLength(0);
  });

  it('asks nobody when the directory is empty', async () => {
    const { manager, askConflict } = managerWith('cancel');

    const report = await manager.upload('local-1', dest, [source]);

    expect(report).toMatchObject({ copied: 1, canceled: false });
    expect(askConflict).not.toHaveBeenCalled();
    expect(await fsp.readFile(join(dest, 'note.txt'), 'utf8')).toBe('new');
  });
});

describe('cancelling a copy', () => {
  it('stops before writing a single byte when the signal is already aborted', async () => {
    const provider = createLocalProvider({ style: 'posix', home: root });
    const controller = new AbortController();
    controller.abort();

    await expect(
      provider.upload(
        source,
        join(dest, 'note.txt'),
        { signal: controller.signal, exclusive: true },
        () => undefined,
      ),
    ).rejects.toBeTruthy();
  });

  it('ignores a cancel for a transfer that is not running', () => {
    const { manager } = managerWith(null);
    expect(() => manager.cancel('local-1', 'missing-transfer')).not.toThrow();
  });
});
