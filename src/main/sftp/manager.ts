/**
 * The file sheet, backed by a session.
 *
 * One instance owns every panel that is open: the providers are cached per
 * session, because opening an SFTP channel costs a round trip and every row
 * click would otherwise pay it again. A cached provider is dropped as soon as
 * its session disappears, and the tree it points at goes with it.
 *
 * Uploads and downloads are reported as transfer events instead of a return
 * value: they outlive the click that started them, and a folder copy has many
 * files but only one progress bar the user cares about.
 */

import { randomUUID } from 'node:crypto';
import { promises as fsp, rmSync } from 'node:fs';
import { basename, join, posix, win32 } from 'node:path';
import type {
  FilePathStyle,
  PlatformOs,
  SessionInfo,
  SftpConflictDecision,
  SftpConflictItem,
  SftpConflictRequest,
  SftpCopyReport,
  SftpEntry,
  SftpEvent,
  SftpListing,
  SftpOrigin,
  SftpTransfer,
  SftpTransferState,
} from '../../shared/types';
import { isTransferTemp, keepBothName } from '../../shared/file-names';
import type { SessionManager } from '../session/manager';
import type { ChainChannel } from '../session/chain-channel';
import {
  createLocalProvider,
  createSftpProvider,
  joinPath,
  parentPath,
  resolveWslHome,
  resolveWslPrefix,
  type FileProvider,
} from './provider';

/** Progress is a progress bar, not a log: four updates a second is plenty. */
const PROGRESS_INTERVAL_MS = 120;

/**
 * How long a staged copy may sit in the temporary folder.
 *
 * A native drag is a copy: the target duplicates the file it was handed, and the
 * original stays where it is. Nothing tells us the drop happened, and deleting
 * right after `startDrag` would race the copy, so the folder is swept by age
 * instead — an hour is far longer than any drag can last.
 */
const STAGE_TTL_MS = 60 * 60 * 1000;

export interface SftpManagerOptions {
  sessions: SessionManager;
  platform: PlatformOs;
  /** Home directory of this machine, for local and failed-to-resolve cases. */
  homeDir: string;
  /** Where a drag out stages its copies before the OS takes them. */
  tempDir: string;
  emit: (event: SftpEvent) => void;
  /**
   * The channel to a machine behind a nested login. Without it the sheet still
   * works, it just cannot reach past the host the tab was opened on.
   */
  chain?: ChainChannel;
  /**
   * Asks the user what to do about files that are already there.
   *
   * A batch asks once, before a single byte is written; `cancel` is the answer
   * when nobody is listening (closed panel, dead window), because overwriting on
   * an unanswered question is the one outcome that cannot be undone.
   */
  askConflict?: (request: SftpConflictRequest) => Promise<SftpConflictDecision>;
}

/**
 * Which machine a file operation is about.
 *
 * `file` is the machine the tab was dialed on: the one the panel shows, and the
 * one the app's own SFTP channel ends at. `terminal` is the machine the *shell*
 * is standing on, which is a different one after a nested login and is reached
 * through the hop chain instead of the tab's own connection.
 */
export type FileTarget = 'file' | 'terminal';

function messageOf(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

export class SftpManager {
  private readonly providers = new Map<string, Promise<FileProvider | null>>();
  private readonly transfers = new Map<string, SftpTransfer>();
  /** One abort handle per running transfer, so a row's ✕ can stop the bytes. */
  private readonly aborts = new Map<string, AbortController>();

  constructor(private readonly options: SftpManagerOptions) {}

  /* ------------------------------------------------------------- the tree */

  async origin(sessionId: string, target: FileTarget = 'file'): Promise<SftpOrigin | null> {
    const session = this.options.sessions.get(sessionId);
    if (!session) return null;
    if (target === 'terminal') return this.terminalOrigin(session);
    const provider = await this.provider(sessionId).catch(() => null);
    if (!provider) return null;
    const home = await provider.home().catch(() => null);
    if (!home) return null;
    const chain = session.metadata.endpoint.chain;
    const nested = chain.length > 1;
    return {
      kind: session.kind,
      label: chain[0]?.label ?? session.title,
      style: provider.style,
      root: provider.root,
      home,
      // A nested login lives on another connection the app does not own, so the
      // tree stays on the host the tab was opened on and stops following.
      cwd: nested ? null : session.cwd ?? null,
      canFollow: !nested,
      nested,
    };
  }

  /**
   * Where the shell itself stands, when the app can open a channel there.
   *
   * This is the difference between "the file panel cannot see your machine" and
   * "your machine cannot be reached": the chain names every hop, and the channel
   * dials them, so the second answer is the only one worth giving.
   */
  private async terminalOrigin(session: SessionInfo): Promise<SftpOrigin | null> {
    const plan = this.options.chain?.plan(session.id);
    if (!plan || plan.steps.length === 0) return null;
    const provider = await this.terminalProvider(session.id).catch(() => null);
    if (!provider) return null;
    const home = await provider.home().catch(() => null);
    if (!home) return null;
    return {
      kind: session.kind,
      label: plan.view.shellLabel,
      style: provider.style,
      root: provider.root,
      home,
      cwd: session.cwd ?? null,
      // Nothing to follow: this tree is asked for, not drawn next to the shell.
      canFollow: false,
      nested: true,
    };
  }

  async list(sessionId: string, path: string, target: FileTarget = 'file'): Promise<SftpListing> {
    const provider = await this.require(sessionId, target);
    const entries = await provider.list(path);
    // A half-written upload is this app's own temporary file; showing it would
    // make a refresh in the middle of a copy look like a stray dotfile.
    return {
      path,
      parent: parentPath(provider.style, path),
      entries: entries.filter((entry) => !isTransferTemp(entry.name)),
    };
  }

  async mkdir(sessionId: string, path: string): Promise<void> {
    const provider = await this.require(sessionId);
    await provider.mkdir(path);
  }

  async createFile(sessionId: string, path: string): Promise<void> {
    const provider = await this.require(sessionId);
    await provider.createFile(path);
  }

  async rename(sessionId: string, from: string, to: string): Promise<void> {
    const provider = await this.require(sessionId);
    await provider.rename(from, to);
  }

  async remove(sessionId: string, paths: string[]): Promise<void> {
    const provider = await this.require(sessionId);
    for (const path of paths) {
      const dir = await this.isDirectory(provider, path);
      await provider.remove(path, dir);
    }
  }

  /* ---------------------------------------------------------- transferring */

  /**
   * Copies local paths into `destDir`, asking once about names that are taken.
   *
   * The whole plan is made before the first byte: walking the local tree,
   * listing the destination directories and comparing names is the only moment
   * one question can cover the batch. Writes land on a temporary name and are
   * renamed into place, so a cancelled or failed copy never truncates the file
   * that was there before.
   */
  async upload(
    sessionId: string,
    destDir: string,
    localPaths: string[],
  ): Promise<SftpCopyReport> {
    const provider = await this.require(sessionId);
    const plan = await this.planUpload(provider, destDir, localPaths);
    const remote = await this.remoteNames(provider, plan.files);

    const conflicts: SftpConflictItem[] = [];
    for (const file of plan.files) {
      const entry = remote.get(dirOf(provider.style, file.target))?.get(foldName(provider.style, baseName(provider.style, file.target)));
      if (!entry) continue;
      conflicts.push({
        name: baseName(provider.style, file.target),
        path: file.target,
        localSize: file.size,
        remoteSize: entry.size,
        remoteModifiedAt: entry.modifiedAt,
      });
    }

    let decision: SftpConflictDecision = 'overwrite';
    if (conflicts.length > 0) {
      decision =
        (await this.options.askConflict?.({
          requestId: randomUUID(),
          sessionId,
          targetDir: destDir,
          items: conflicts,
        })) ?? 'cancel';
    }
    if (decision === 'cancel') {
      return { copied: 0, skipped: 0, renamed: 0, canceled: true };
    }

    const skip = new Set<string>();
    const rename = new Map<string, string>();
    this.decideTargets(provider, plan.files, remote, decision, skip, rename);

    // A folder arrives as a folder; every level is created before its children
    // so an empty directory is part of the copy too.
    for (const dir of plan.dirs) await provider.mkdir(dir).catch(() => undefined);

    const report: SftpCopyReport = { copied: 0, skipped: 0, renamed: 0, canceled: false };
    for (const file of plan.files) {
      if (skip.has(file.target)) {
        report.skipped += 1;
        continue;
      }
      const target = rename.get(file.target) ?? file.target;
      if (!(await this.copyFileIn(provider, sessionId, file, target))) {
        report.canceled = true;
        return report;
      }
      report.copied += 1;
      if (rename.has(file.target)) report.renamed += 1;
    }
    return report;
  }

  /** Stops the transfer behind one row; the rest of its batch does not start. */
  cancel(sessionId: string, transferId: string): void {
    const transfer = this.transfers.get(transferId);
    if (!transfer || transfer.sessionId !== sessionId) return;
    this.aborts.get(transferId)?.abort();
  }

  /**
   * An Agent upload creates one file on the same channel the panel uses.
   *
   * `target` decides which channel that is: the tab's own (the machine it was
   * dialed on) or the chain's (the machine the shell is standing on). Both write
   * a new file and never overwrite one, and both read the same vault.
   */
  async uploadNewFile(
    sessionId: string,
    fileTarget: string,
    destDir: string,
    localPath: string,
    signal: AbortSignal,
    target: FileTarget = 'file',
  ): Promise<string> {
    const session = this.options.sessions.get(sessionId);
    const current = target === 'terminal'
      ? this.options.chain?.plan(sessionId)?.view.shellLabel ?? ''
      : session?.metadata.endpoint.chain[0]?.label ?? session?.title ?? '';
    if (!session || session.status !== 'connected' || current !== fileTarget) {
      throw new Error('the SFTP target changed, list it again before uploading');
    }
    const provider = await this.require(sessionId, target);
    const source = await fsp.stat(localPath);
    if (!source.isFile()) throw new Error('the upload source must be a regular file');
    if (!provider.uploadNew) throw new Error('this session has no SSH file channel');
    const name = basename(localPath);
    const path = destDir.replace(/\/+$/, '') + '/' + name;
    signal.throwIfAborted();
    const transfer = this.begin(sessionId, 'upload', name, path, source.size);
    try {
      await provider.uploadNew(localPath, path, signal, (bytes) => this.report(transfer, bytes));
      this.settle(transfer);
      return path;
    } catch (error) {
      this.settle(transfer, messageOf(error));
      throw error;
    }
  }

  async download(
    sessionId: string,
    paths: string[],
    destDir: string,
  ): Promise<SftpCopyReport> {
    const provider = await this.require(sessionId);
    const report: SftpCopyReport = { copied: 0, skipped: 0, renamed: 0, canceled: false };
    for (const path of paths) {
      if (!(await this.copyOut(provider, sessionId, path, destDir))) {
        report.canceled = true;
        return report;
      }
      report.copied += 1;
    }
    return report;
  }

  /**
   * The local paths a native drag should carry.
   *
   * The OS is never handed the only copy of anything: a drop is a copy at best
   * and a *move* at worst, and the target decides which. So every entry — local
   * or remote, file or folder — is copied into the app's own folder first, where
   * losing it costs nothing, and that folder is swept by age, by a closing tab
   * and by quitting.
   */
  async stage(sessionId: string, paths: string[]): Promise<string[]> {
    const provider = await this.require(sessionId);
    await this.sweepStage();
    const stageDir = this.stageDirOf(sessionId);
    await fsp.mkdir(stageDir, { recursive: true });
    await this.download(sessionId, paths, stageDir);
    return paths.map((path) => join(stageDir, this.nameOf(provider, path)));
  }

  private stageRoot(): string {
    return join(this.options.tempDir, 'sftp-drag');
  }

  private stageDirOf(sessionId: string): string {
    return join(this.stageRoot(), sessionId);
  }

  /** Removes staged copies no drop can still be reading. See `STAGE_TTL_MS`. */
  private async sweepStage(): Promise<void> {
    const root = this.stageRoot();
    const deadline = Date.now() - STAGE_TTL_MS;
    let sessions: string[];
    try {
      sessions = await fsp.readdir(root);
    } catch {
      return;
    }
    for (const session of sessions) {
      const dir = join(root, session);
      let names: string[];
      try {
        names = await fsp.readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const entry = join(dir, name);
        try {
          const info = await fsp.stat(entry);
          if (info.mtimeMs < deadline) await fsp.rm(entry, { recursive: true, force: true });
        } catch {
          // Already gone: another sweep or the user got there first.
        }
      }
      // Succeeds only when this session's folder is empty again.
      await fsp.rmdir(dir).catch(() => undefined);
    }
  }

  /* ------------------------------------------------------------- internals */

  dispose(): void {
    // A copy in flight has no tab left to report to; stopping it also stops the
    // bytes, which is what keeps a half-written temporary file from surviving.
    for (const controller of this.aborts.values()) controller.abort();
    this.aborts.clear();
    for (const pending of this.providers.values()) {
      void pending.then((provider) => provider?.dispose()).catch(() => undefined);
    }
    this.providers.clear();
    this.transfers.clear();
    // Staged copies exist only for a drag that is still going on; after a quit
    // no drag can continue, so the whole folder goes. Synchronous on purpose:
    // this runs inside `before-quit`, where nothing would wait for a promise.
    try {
      rmSync(this.stageRoot(), { recursive: true, force: true });
    } catch {
      // A file the OS still holds lands here; the age sweep catches it later.
    }
  }

  private nameOf(provider: FileProvider, path: string): string {
    if (provider.style === 'win32') return path.split('\\').filter(Boolean).pop() ?? path;
    return path.split('/').filter(Boolean).pop() ?? path;
  }

  private async require(sessionId: string, target: FileTarget = 'file'): Promise<FileProvider> {
    if (target === 'terminal') return this.terminalProvider(sessionId);
    const provider = await this.provider(sessionId);
    if (!provider) throw new Error('this session has no file channel');
    return provider;
  }

  /**
   * A provider on the machine the shell is standing on.
   *
   * The channel itself is what is cached (inside `ChainChannel`), not this
   * object: a second call costs no round trip, and a channel that was dropped
   * for being idle is dialed again instead of handing back a dead handle.
   */
  private async terminalProvider(sessionId: string): Promise<FileProvider> {
    const chain = this.options.chain;
    if (!chain) throw new Error('nested file channels are not available');
    const plan = chain.plan(sessionId);
    if (!plan) throw new Error('this terminal is gone');
    if (plan.steps.length === 0) {
      throw new Error(
        plan.view.reason ?? 'the shell is on the machine the file channel is already on',
      );
    }
    const handle = await chain.connect(sessionId);
    return createSftpProvider(await handle.sftp());
  }

  /**
   * The provider for a session, created once.
   *
   * A failed creation is not cached: an SSH tab that was still connecting when
   * the sheet opened must be able to answer on the next look.
   */
  private provider(sessionId: string): Promise<FileProvider | null> {
    this.prune();
    const cached = this.providers.get(sessionId);
    if (cached) return cached;
    const created = this.createProvider(sessionId);
    this.providers.set(sessionId, created);
    const forget = () => {
      if (this.providers.get(sessionId) === created) this.providers.delete(sessionId);
    };
    void created.then((provider) => {
      // A connecting session resolves without a channel; it does not reject.
      if (!provider) forget();
    }, forget);
    return created;
  }

  private async createProvider(sessionId: string): Promise<FileProvider | null> {
    const session = this.options.sessions.get(sessionId);
    if (!session) return null;

    if (session.kind === 'ssh') {
      const channel = await this.options.sessions.openSftp(sessionId);
      return channel ? createSftpProvider(channel) : null;
    }

    if (session.kind === 'wsl') {
      const distro = session.metadata.endpoint.distribution ?? '';
      if (this.options.platform !== 'win32' || !distro) return null;
      const prefix = await resolveWslPrefix(distro);
      if (!prefix) return null;
      const home = (await resolveWslHome(distro)) ?? '/';
      return createLocalProvider({ style: 'posix', prefix, home });
    }

    return createLocalProvider({
      style: this.options.platform === 'win32' ? 'win32' : 'posix',
      home: this.options.homeDir,
    });
  }

  /** Forgets providers whose session is gone: their channel died with it. */
  private prune(): void {
    for (const [sessionId, pending] of this.providers) {
      if (this.options.sessions.get(sessionId)) continue;
      this.providers.delete(sessionId);
      void pending.then((provider) => provider?.dispose()).catch(() => undefined);
      // A closed tab cannot drag anything out again, so its staged copies go too.
      void fsp.rm(this.stageDirOf(sessionId), { recursive: true, force: true }).catch(() => undefined);
    }
  }

  private async isDirectory(provider: FileProvider, path: string): Promise<boolean> {
    try {
      await provider.list(path);
      return true;
    } catch {
      return false;
    }
  }

  /** Every file and directory a batch will write, in the order they go. */
  private async planUpload(
    provider: FileProvider,
    destDir: string,
    localPaths: string[],
  ): Promise<UploadPlan> {
    const dirs = new Set<string>();
    const files: PlannedFile[] = [];

    const walk = async (localPath: string, dir: string): Promise<void> => {
      const info = await fsp.stat(localPath);
      const target = joinPath(provider.style, dir, basename(localPath));
      if (!info.isDirectory()) {
        files.push({ localPath, target, size: info.size });
        return;
      }
      if (!dirs.has(target)) dirs.add(target);
      for (const child of await fsp.readdir(localPath)) {
        await walk(join(localPath, child), target);
      }
    };

    for (const localPath of localPaths) await walk(localPath, destDir);
    return { dirs: [...dirs], files };
  }

  /** What the destination directories hold now, one listing per directory. */
  private async remoteNames(
    provider: FileProvider,
    files: readonly PlannedFile[],
  ): Promise<Map<string, Map<string, SftpEntry>>> {
    const listings = new Map<string, Map<string, SftpEntry>>();
    for (const file of files) {
      const dir = dirOf(provider.style, file.target);
      if (listings.has(dir)) continue;
      const entries = await provider.list(dir).catch(() => [] as SftpEntry[]);
      listings.set(
        dir,
        new Map(entries.map((entry) => [foldName(provider.style, entry.name), entry])),
      );
    }
    return listings;
  }

  /**
   * Turns the answer into per-file instructions.
   *
   * Two different things look the same here and are handled differently: a name
   * the far side already has follows the user's decision, while two files of
   * this batch landing on the same name are always separated — one upload
   * silently overwriting another is not something "overwrite" ever meant.
   */
  private decideTargets(
    provider: FileProvider,
    files: readonly PlannedFile[],
    remote: Map<string, Map<string, SftpEntry>>,
    decision: SftpConflictDecision,
    skip: Set<string>,
    rename: Map<string, string>,
  ): void {
    const planned = new Map<string, Set<string>>();

    for (const file of files) {
      const dir = dirOf(provider.style, file.target);
      const name = baseName(provider.style, file.target);
      const key = foldName(provider.style, name);
      const exists = remote.get(dir)?.has(key) ?? false;
      const reserved = planned.get(dir) ?? new Set<string>();
      if (!planned.has(dir)) planned.set(dir, reserved);

      if (!exists && !reserved.has(key)) {
        reserved.add(key);
        continue;
      }
      if (decision === 'skip') {
        skip.add(file.target);
        continue;
      }
      if (decision === 'overwrite' && exists && !reserved.has(key)) {
        reserved.add(key);
        continue;
      }

      // Keep both: the far side's names and the ones this batch already claimed
      // are one set, so the numbering never lands on either.
      const taken = new Set<string>([...(remote.get(dir)?.keys() ?? []), ...reserved]);
      const chosen = keepBothName(name, taken, provider.style === 'win32');
      reserved.add(foldName(provider.style, chosen));
      rename.set(file.target, joinPath(provider.style, dir, chosen));
    }
  }

  /**
   * Writes one planned file, returning false when the user stopped the batch.
   *
   * The temporary name is the whole point: the bytes never touch the file the
   * user already has until they are all there, so "cancel" and "the connection
   * dropped" leave the destination exactly as it was.
   */
  private async copyFileIn(
    provider: FileProvider,
    sessionId: string,
    file: PlannedFile,
    target: string,
  ): Promise<boolean> {
    const name = baseName(provider.style, file.target);
    const finalName = baseName(provider.style, target);
    const controller = new AbortController();
    const transfer = this.begin(
      sessionId,
      'upload',
      name,
      target,
      file.size,
      finalName === name ? undefined : finalName,
    );
    this.aborts.set(transfer.id, controller);
    const temp = tempPath(provider.style, target);

    try {
      await provider.upload(
        file.localPath,
        temp,
        { signal: controller.signal, exclusive: true },
        (bytes) => this.report(transfer, bytes),
      );
      controller.signal.throwIfAborted();
      await provider.rename(temp, target);
      this.settle(transfer);
      return true;
    } catch (error) {
      await provider.remove(temp, false).catch(() => undefined);
      if (controller.signal.aborted) {
        this.settle(transfer, undefined, 'canceled');
        return false;
      }
      this.settle(transfer, messageOf(error), 'failed');
      throw error;
    } finally {
      this.aborts.delete(transfer.id);
    }
  }

  private async copyOut(
    provider: FileProvider,
    sessionId: string,
    sourcePath: string,
    destDir: string,
  ): Promise<boolean> {
    const name = this.nameOf(provider, sourcePath);
    const localPath = join(destDir, name);

    if (await this.isDirectory(provider, sourcePath)) {
      await fsp.mkdir(localPath, { recursive: true });
      for (const child of await provider.list(sourcePath)) {
        if (!(await this.copyOut(provider, sessionId, child.path, localPath))) return false;
      }
      return true;
    }

    const controller = new AbortController();
    const transfer = this.begin(sessionId, 'download', name, destDir, null);
    this.aborts.set(transfer.id, controller);
    // The local file appears only once it is whole; a cancelled download leaves
    // no half-written entry in the user's folder.
    const temp = `${localPath}.easyshell-part`;

    try {
      await provider.download(
        sourcePath,
        temp,
        { signal: controller.signal },
        (bytes) => this.report(transfer, bytes),
      );
      controller.signal.throwIfAborted();
      await fsp.rename(temp, localPath);
      this.settle(transfer);
      return true;
    } catch (error) {
      await fsp.rm(temp, { force: true }).catch(() => undefined);
      if (controller.signal.aborted) {
        this.settle(transfer, undefined, 'canceled');
        return false;
      }
      this.settle(transfer, messageOf(error), 'failed');
      throw error;
    } finally {
      this.aborts.delete(transfer.id);
    }
  }

  private begin(
    sessionId: string,
    direction: SftpTransfer['direction'],
    name: string,
    target: string,
    total: number | null,
    finalName?: string,
  ): SftpTransfer {
    const transfer: SftpTransfer = {
      id: randomUUID(),
      sessionId,
      direction,
      name,
      ...(finalName ? { finalName } : {}),
      target,
      bytes: 0,
      total,
      state: 'running',
    };
    this.transfers.set(transfer.id, transfer);
    this.options.emit({ type: 'sftp-transfer', transfer: { ...transfer } });
    return transfer;
  }

  private report(transfer: SftpTransfer, bytes: number): void {
    const now = Date.now();
    const last = progressAt.get(transfer.id) ?? 0;
    transfer.bytes = bytes;
    if (now - last < PROGRESS_INTERVAL_MS) return;
    progressAt.set(transfer.id, now);
    this.options.emit({ type: 'sftp-transfer', transfer: { ...transfer } });
  }

  private settle(transfer: SftpTransfer, error?: string, state: SftpTransferState = 'done'): void {
    progressAt.delete(transfer.id);
    transfer.state = state;
    if (error !== undefined) transfer.error = error;
    this.options.emit({ type: 'sftp-transfer', transfer: { ...transfer } });
    // A finished transfer stays in the map for a moment so a second click on
    // the same row cannot resurrect a stale id, then it is forgotten.
    setTimeout(() => this.transfers.delete(transfer.id), 30_000);
  }
}

/* ------------------------------------------------------------------ planning */

/** One file a batch will write, with the destination settled before it starts. */
interface PlannedFile {
  localPath: string;
  target: string;
  size: number;
}

interface UploadPlan {
  /** Directories to create, parents before children. */
  dirs: string[];
  files: PlannedFile[];
}

function dirOf(style: FilePathStyle, path: string): string {
  return style === 'win32' ? win32.dirname(path) : posix.dirname(path);
}

function baseName(style: FilePathStyle, path: string): string {
  return style === 'win32' ? win32.basename(path) : posix.basename(path);
}

/** How the target compares names: Windows folds case, everything else does not. */
function foldName(style: FilePathStyle, name: string): string {
  return style === 'win32' ? name.toLowerCase() : name;
}

/** A name no user ever sees, next to the file it is becoming. */
function tempPath(style: FilePathStyle, target: string): string {
  const token = Math.random().toString(36).slice(2, 8);
  return joinPath(style, dirOf(style, target), `.${baseName(style, target)}.easyshell-${token}.part`);
}

/** Per-transfer clock for the progress throttle. */
const progressAt = new Map<string, number>();

/** Re-exported so the IPC layer can describe a row without importing the provider. */
export type { SftpEntry };
