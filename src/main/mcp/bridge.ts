/**
 * The loopback door the MCP bridge knocks on.
 *
 * The MCP server is spawned by the *agent*, not by this app, so it cannot be
 * handed an IPC channel or a function. What it can have is a URL: this
 * listener, bound to 127.0.0.1 on a port the operating system picks, guarded by
 * a token generated for this run.
 *
 * It is deliberately separate from the control API. That one is a user-facing
 * surface behind a setting; this one has to exist whenever an agent does,
 * whether or not the user ever turned the API on.
 *
 * Terminal commands and SFTP transfers use the app's session managers and
 * consult the Agent permission gate before writing.
 */
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { matchSession } from '../../shared/agent';
import type { SessionInfo, Settings } from '../../shared/types';
import type { ChainChannel } from '../session/chain-channel';
import type { ChainView } from '../../shared/chain';
import type { SessionManager } from '../session/manager';
import type { FileTarget, SftpManager } from '../sftp/manager';
import { isAbsolute } from 'node:path';

export interface AgentUploadRequest {
  taskId: string;
  sessionId: string;
  fileTarget: string;
  localPath: string;
  destDir: string;
  /** The tool that asked, so the transcript names the row it drew. */
  tool?: string;
}

export interface AgentBridgeOptions {
  sessions: SessionManager;
  getSettings: () => Settings;
  /** The terminal the composer points at, used when a tool names none. */
  focused: () => string | null;
  sftp?: Pick<SftpManager, 'origin' | 'list' | 'uploadNewFile'>;
  /**
   * The hop chain of every terminal: which machine the file channel serves, and
   * what it takes to open one on the machine the shell is standing on.
   */
  chain?: Pick<ChainChannel, 'plan' | 'connect'>;
  authorizeUpload?: (input: AgentUploadRequest) => Promise<{ localPath?: string; reason?: string }>;
  /**
   * The permission gate, consulted before any command runs.
   *
   * An agent is told to prefer this bridge over ACP terminals, so the gate has
   * to live here too; without it the bridge is a way around the permission
   * mode. Leaving it out refuses every run: a bridge that cannot ask is a
   * bridge that may not execute.
   */
  authorize?: (input: {
    taskId: string;
    command: string;
    sessionId: string;
  }) => Promise<{ allowed: boolean; reason?: string }>;
  /**
   * How a run over this bridge ended, for the row the adapter drew.
   *
   * The output goes back to the agent over MCP and never through ACP, so this is
   * the only way the transcript can show what the command answered. Optional: a
   * bridge started without an agent task still runs commands.
   */
  onRun?: (input: {
    taskId: string;
    command: string;
    sessionId: string;
    stdout: string;
    stderr: string;
    code: number | null;
    timedOut: boolean;
  }) => void;
}

/** What an agent needs to reach the bridge. Passed to the MCP server as env. */
export interface AgentBridgeEndpoint {
  url: string;
  token: string;
}

/** One command's worth of request body; a directory listing is far smaller. */
const MAX_BODY = 1_000_000;

function reply(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

async function readJson(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    if (size > MAX_BODY) throw new Error('payload too large');
    chunks.push(buffer);
  }
  if (chunks.length === 0) return {};
  const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
}

/**
 * One hop, as a model needs it: where it is, who stands there, and what the app
 * can do with it. No command line, no password, nothing to replay.
 */
function summarizeHop(hop: ChainView['hops'][number]): Record<string, unknown> {
  return {
    index: hop.index,
    label: hop.label,
    host: hop.host,
    username: hop.username,
    port: hop.port,
    sameHost: hop.sameHost,
    method: hop.method,
    shell: hop.shell,
    fileChannel: hop.fileChannel,
    savedPassword: hop.savedPassword,
  };
}

/** The shape a model can act on: enough to pick a terminal and place a file. */
function summarize(
  session: SessionInfo,
  focused: string | null,
  chain: ChainView | null,
): Record<string, unknown> {
  return {
    id: session.id,
    kind: session.kind,
    title: session.title,
    target: session.metadata.endpoint.displayName,
    status: session.status,
    cwd: session.cwd,
    focused: session.id === focused,
    // The chain is only worth reporting when it has more than one hop: a tab
    // whose shell is still where it was dialed needs no explanation, and the
    // `target` above already says everything about it.
    ...(chain && chain.hops.length > 1
      ? {
          hops: chain.hops.map(summarizeHop),
          fileTarget: chain.fileLabel,
          shellTarget: chain.shellLabel,
          nested: chain.nested,
          // Can a file channel of the app's own be opened on the shell's machine?
          chainReachable: chain.reachable,
          chainBlockedBy: chain.reason ?? null,
        }
      : {}),
  };
}

export class AgentBridge {
  /** Regenerated on every start: nothing holds a token past a restart. */
  private token = '';
  private server: Server | null = null;
  private port = 0;
  private readonly runs = new Map<AbortController, string>();

  constructor(private readonly options: AgentBridgeOptions) {}

  get endpoint(): AgentBridgeEndpoint | null {
    if (!this.server) return null;
    return { url: `http://127.0.0.1:${this.port}`, token: this.token };
  }

  async start(): Promise<AgentBridgeEndpoint | null> {
    await this.stop();
    this.token = randomBytes(24).toString('hex');
    const server = createServer((req, res) => {
      void this.handle(req, res);
    });

    const ok = await new Promise<boolean>((resolve) => {
      const onError = () => {
        server.removeListener('listening', onListening);
        resolve(false);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolve(true);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      // Port 0: the OS picks a free one. A fixed port would collide with a
      // second profile, a second install, or whatever else got there first.
      server.listen(0, '127.0.0.1');
    });

    if (!ok) {
      server.close();
      return null;
    }
    const address = server.address();
    this.server = server;
    this.port = typeof address === 'object' && address ? address.port : 0;
    return this.endpoint;
  }

  async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.port = 0;
    this.token = '';
    for (const controller of this.runs.keys()) controller.abort();
    if (!server) return;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  cancelRuns(taskId: string): void {
    for (const [controller, owner] of this.runs) {
      if (owner === taskId) controller.abort();
    }
  }

  private authorized(req: IncomingMessage): boolean {
    if (!this.token) return false;
    const header = req.headers.authorization;
    return typeof header === 'string' && header === `Bearer ${this.token}`;
  }

  /**
   * Which terminal a call is about.
   *
   * A name that matches nothing resolves to nothing: running on a machine the
   * agent did not ask for is worse than refusing. With no name at all the
   * focused terminal wins, and a single tab is unambiguous by itself.
   */
  private resolve(name: unknown): SessionInfo | null {
    const sessions = this.options.sessions.list();
    if (typeof name === 'string' && name.trim()) return matchSession(sessions, name);
    const focused = this.options.focused();
    const pinned = focused ? sessions.find((session) => session.id === focused) : undefined;
    if (pinned) return pinned;
    return sessions.length === 1 ? (sessions[0] ?? null) : null;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authorized(req)) {
      reply(res, 401, { error: 'unauthorized' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method ?? 'GET';

    try {
      if (method === 'GET' && path === '/sessions') {
        const focused = this.options.focused();
        const sessions = this.options.sessions.list();
        reply(res, 200, {
          sessions: sessions.map((session) =>
            summarize(session, focused, this.planOf(session.id)),
          ),
        });
        return;
      }

      if (method === 'POST' && path === '/focus') {
        const body = await readJson(req);
        const session = this.resolve(body['sessionId']);
        if (!session) {
          reply(res, 404, { error: 'terminal not found' });
          return;
        }
        this.options.sessions.focus(session.id);
        reply(res, 200, { ok: true, sessionId: session.id });
        return;
      }

      if (method === 'POST' && path === '/run') {
        const body = await readJson(req);
        const command = typeof body['command'] === 'string' ? body['command'].trim() : '';
        if (!command) {
          reply(res, 400, { error: 'command is required' });
          return;
        }
        const session = this.resolve(body['sessionId']);
        if (!session) {
          reply(res, 409, {
            error: 'no terminal: pass session_id, or open (and focus) a terminal first',
          });
          return;
        }
        const settings = this.options.getSettings();
        const requested = Number(body['timeoutMs']);
        const timeoutMs =
          Number.isFinite(requested) && requested > 0
            ? Math.min(requested, 600_000)
            : settings.agent.commandTimeoutMs;
        // A directory the agent named has to be absolute, so it means the same
        // thing wherever the shell happens to be.
        const cwd =
          typeof body['cwd'] === 'string' && body['cwd'].trim().startsWith('/')
            ? body['cwd'].trim()
            : undefined;
        const taskId = this.taskOf(req);
        const controller = new AbortController();
        const onClose = () => controller.abort();
        this.runs.set(controller, taskId);
        res.once('close', onClose);
        try {
          const verdict = await this.authorize(taskId, command, session.id);
          if (res.destroyed) return;
          if (controller.signal.aborted) {
            reply(res, 409, { error: 'interrupted' });
            return;
          }
          if (!verdict.allowed) {
            reply(res, 403, { error: verdict.reason || 'the permission gate refused this command' });
            return;
          }
          const result = await this.options.sessions.runCommand(session.id, command, {
            timeoutMs,
            cwd,
            signal: controller.signal,
          });
          this.options.onRun?.({
            taskId,
            command,
            sessionId: session.id,
            ...result,
          });
          if (!res.destroyed) {
            reply(res, 200, { sessionId: session.id, target: session.metadata.endpoint.displayName, ...result });
          }
        } finally {
          this.runs.delete(controller);
          res.removeListener('close', onClose);
        }
        return;
      }

      if (method === 'POST' && (path === '/sftp/list' || path === '/sftp/upload')) {
        await this.handleSftp(req, res, path === '/sftp/upload');
        return;
      }

      if (method === 'POST' && path === '/sftp/deliver') {
        await this.handleDeliver(req, res);
        return;
      }

      if (method === 'GET' && path === '/chain') {
        this.handleChain(res, url.searchParams.get('sessionId') ?? '');
        return;
      }

      reply(res, 404, { error: 'not found' });
    } catch (error) {
      if (!res.destroyed) reply(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  }

  private async handleSftp(req: IncomingMessage, res: ServerResponse, upload: boolean): Promise<void> {
    const body = await readJson(req);
    const session = this.options.sessions.list().find((entry) => entry.id === body['sessionId']);
    const files = this.options.sftp;
    if (!files || session?.kind !== 'ssh' || session.status !== 'connected') {
      reply(res, 409, { error: 'select a connected SSH terminal with an SFTP file panel' });
      return;
    }
    const dir = body['remoteDir'];
    if ((upload || dir !== undefined) && (typeof dir !== 'string' || !dir.startsWith('/') || dir.includes('\0'))) {
      reply(res, 400, { error: 'remote directory must be an absolute SFTP path' });
      return;
    }
    // `terminal` asks about the machine the shell is standing on rather than the
    // one the tab was dialed on: same tool, same paths, another host.
    const target: FileTarget = body['target'] === 'terminal' ? 'terminal' : 'file';
    // Preserve remote path semantics, including .. after a symlink.
    const origin = await files.origin(session.id, target);
    if (!origin) {
      reply(res, 409, {
        error: target === 'terminal'
          ? this.unreachableReason(session.id)
          : 'this session has no SFTP file channel',
      });
      return;
    }
    if (!upload) {
      const listing = await files.list(
        session.id,
        typeof dir === 'string' ? dir : origin.home,
        target,
      );
      const offset = typeof body['offset'] === 'number' && Number.isSafeInteger(body['offset'])
        ? Math.max(0, body['offset']) : 0;
      const entries = listing.entries.slice(offset, offset + 200);
      reply(res, 200, {
        sessionId: session.id,
        target,
        fileTarget: origin.label,
        terminalTarget: session.metadata.endpoint.displayName,
        nested: origin.nested,
        path: listing.path,
        entries,
        nextOffset: offset + entries.length < listing.entries.length ? offset + entries.length : null,
      });
      return;
    }
    const localPath = body['localPath'];
    if (typeof localPath !== 'string' || !isAbsolute(localPath) || localPath.includes('\0')) {
      reply(res, 400, { error: 'source must be an absolute path on the desktop' });
      return;
    }
    if (body['fileTarget'] !== origin.label) {
      reply(res, 409, { error: 'SFTP target mismatch. Call sftp_list and use its fileTarget.' });
      return;
    }
    if (res.destroyed) return;
    const taskId = this.taskOf(req);
    const controller = new AbortController();
    const onClose = () => controller.abort();
    this.runs.set(controller, taskId);
    res.once('close', onClose);
    try {
      const destDir = dir as string;
      const verdict = await this.options.authorizeUpload?.({
        taskId, sessionId: session.id, fileTarget: origin.label, localPath, destDir, tool: 'sftp_upload',
      });
      if (res.destroyed) return;
      if (controller.signal.aborted) {
        reply(res, 409, { error: 'interrupted' });
        return;
      }
      if (!verdict?.localPath) {
        reply(res, 403, { error: verdict?.reason || 'the permission gate refused this upload' });
        return;
      }
      const path = await files.uploadNewFile(
        session.id,
        origin.label,
        destDir,
        verdict.localPath,
        controller.signal,
        target,
      );
      if (!res.destroyed) reply(res, 200, { sessionId: session.id, target, fileTarget: origin.label, path });
    } finally {
      this.runs.delete(controller);
      res.removeListener('close', onClose);
    }
  }

  /**
   * Puts one desktop file on the machine the shell is standing on.
   *
   * This is the case the file panel cannot serve: after a nested login the tab's
   * own channel ends on the bastion, so the machine behind it is reachable only
   * by dialing the hops in between. `ChainChannel` does exactly that with the
   * passwords the vault already keeps, which is why a file can land on the inner
   * host without anything being staged on the bastion first.
   */
  private async handleDeliver(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req);
    const files = this.options.sftp;
    const session = this.options.sessions.list().find((entry) => entry.id === body['sessionId']);
    if (!files || !session || session.status !== 'connected') {
      reply(res, 409, { error: 'select a connected terminal first' });
      return;
    }
    if (session.kind !== 'ssh') {
      reply(res, 409, { error: 'a chain delivery needs an SSH terminal: this one has no hop chain' });
      return;
    }
    const plan = this.planOf(session.id);
    if (!plan) {
      reply(res, 409, { error: 'this terminal reports no hop chain' });
      return;
    }
    if (!plan.nested) {
      reply(res, 409, {
        error:
          'the shell is on the machine the file channel already serves: use sftp_upload with target "file"',
      });
      return;
    }
    if (!plan.reachable) {
      reply(res, 409, { error: plan.reason ?? 'the chain cannot be dialed', missing: plan.missing });
      return;
    }
    const dir = body['remoteDir'];
    if (typeof dir !== 'string' || !dir.startsWith('/') || dir.includes('\0')) {
      reply(res, 400, { error: 'remote directory must be an absolute path on the target machine' });
      return;
    }
    const localPath = body['localPath'];
    if (typeof localPath !== 'string' || !isAbsolute(localPath) || localPath.includes('\0')) {
      reply(res, 400, { error: 'source must be an absolute path on the desktop' });
      return;
    }
    if (body['fileTarget'] !== plan.shellLabel) {
      reply(res, 409, {
        error: 'delivery target mismatch: call sftp_list with target "terminal" and use its fileTarget',
      });
      return;
    }
    if (res.destroyed) return;
    const taskId = this.taskOf(req);
    const controller = new AbortController();
    const onClose = () => controller.abort();
    this.runs.set(controller, taskId);
    res.once('close', onClose);
    try {
      const verdict = await this.options.authorizeUpload?.({
        taskId,
        sessionId: session.id,
        fileTarget: plan.shellLabel,
        localPath,
        destDir: dir,
        tool: 'sftp_deliver',
      });
      if (res.destroyed) return;
      if (controller.signal.aborted) {
        reply(res, 409, { error: 'interrupted' });
        return;
      }
      if (!verdict?.localPath) {
        reply(res, 403, { error: verdict?.reason || 'the permission gate refused this upload' });
        return;
      }
      const path = await files.uploadNewFile(
        session.id,
        plan.shellLabel,
        dir,
        verdict.localPath,
        controller.signal,
        'terminal',
      );
      if (!res.destroyed) {
        reply(res, 200, {
          sessionId: session.id,
          fileTarget: plan.shellLabel,
          path,
          via: 'chain',
          chain: plan.hops.map(summarizeHop),
        });
      }
    } finally {
      this.runs.delete(controller);
      res.removeListener('close', onClose);
    }
  }

  /** The hop chain of one terminal, and what placing a file on it would take. */
  private handleChain(res: ServerResponse, sessionId: string): void {
    const session = sessionId
      ? this.options.sessions.list().find((entry) => entry.id === sessionId) ?? null
      : this.resolve(undefined);
    if (!session) {
      reply(res, 404, { error: 'terminal not found' });
      return;
    }
    const plan = this.planOf(session.id);
    if (!plan) {
      reply(res, 404, { error: 'this terminal reports no hop chain' });
      return;
    }
    reply(res, 200, { sessionId: session.id, ...plan });
  }

  /** The chain as the app reads it; see `planChain`. */
  private planOf(sessionId: string): ChainView | null {
    try {
      return this.options.chain?.plan(sessionId)?.view ?? null;
    } catch {
      return null;
    }
  }

  /** Why the shell's machine has no channel of its own, in one sentence. */
  private unreachableReason(sessionId: string): string {
    const plan = this.planOf(sessionId);
    if (!plan) return 'this terminal reports no hop chain';
    if (!plan.nested) return 'the shell is on the machine the file channel already serves';
    return plan.reason ?? 'the machine the shell is on could not be reached';
  }

  /**
   * Asks the gate before a command touches a terminal.
   *
   * Anything the gate cannot answer is a refusal: this is the one place where
   * an error must never degrade into running the command anyway.
   */
  private async authorize(
    taskId: string,
    command: string,
    sessionId: string,
  ): Promise<{ allowed: boolean; reason?: string }> {
    const authorize = this.options.authorize;
    if (!authorize) return { allowed: false, reason: 'the permission gate is not available' };
    try {
      return await authorize({ taskId, command, sessionId });
    } catch (error) {
      return {
        allowed: false,
        reason: `the permission gate failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /** The agent task this call came from: one bridge serves every task. */
  private taskOf(req: IncomingMessage): string {
    const value = req.headers['x-easyshell-task'];
    return typeof value === 'string' ? value.trim() : '';
  }
}
