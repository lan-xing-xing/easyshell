import { randomUUID } from 'node:crypto';
import type { Duplex } from 'node:stream';
import type { SFTPWrapper } from 'ssh2';
import type {
  ExecResult,
  PlatformOs,
  ProbeState,
  RemoteProxyState,
  SessionEvent,
  SessionHop,
  SessionInfo,
  SessionMetadata,
  SessionSpec,
  Settings,
} from '../../shared/types';
import type { PortForwardFailure } from '../../shared/port-forwards';
import { normalizeRemoteProxy, proxyEnvCommand, resolveProxyShell } from '../../shared/proxy';
import { NestedDetector } from '../metadata/nested';
import { BANNER_HINT, LOGIN_SIGNATURE, distroName, parseLoginBanner } from '../metadata/banner';
import { isWindowsHost, readHostPlatform } from '../metadata/platform';
import {
  adoptAddress,
  adoptPrompt,
  adoptTitle,
  candidateMatches,
  commitHop,
  endpointFromChain,
  namesAgree,
  popHop,
  recordHostIdentity,
} from '../metadata/chain';
import type { NestedSignal } from '../metadata/nested';
import {
  parseProbeOutput,
  posixProbeScript,
  probeLooksValid,
  windowsProbeScript,
} from '../metadata/probe';
import {
  buildShellInjection,
  injectionTailToDisplay,
  isBarePromptRepaint,
  looksLikeCredentialPrompt,
  looksLikePromptTail,
  sessionEndOutput,
  promptIdentity,
  passwordPromptTarget,
  promptOnScreen,
  stripAnsi,
} from './injection';
import { planSession, startLocalSession } from './local';
import { startSshSession } from './ssh';
import type { KnownHostsStore } from './known-hosts';
import { withWorkingDirectory } from './types';
import { CredentialDesk } from './credentials';
import { TerminalInputActivity } from './terminal-input';
import type { SshCredential } from '../../shared/types';
import type { ExecOptions, SessionBackend } from './types';

const BUFFER_LIMIT = 256 * 1024;
const COMMAND_OUTPUT_BATCH_MS = 12;
const COMMAND_OUTPUT_BATCH_SIZE = 64 * 1024;
const SHELL_IDLE_QUIET_MS = 400;

/** Dim / reset, around the annotations the app itself writes into a terminal. */
const DISPLAY_DIM = '\x1b[2m';
const DISPLAY_RESET = '\x1b[0m';
/** How long the shell gets to repaint its prompt before the injection lets go. */
const INJECTION_DRAIN_IDLE_MS = 250;
/** Upper bound, so a slow prompt (or a slow link) cannot freeze the display. */
const INJECTION_DRAIN_MAX_MS = 2000;
/** Keep capturing a slow reply briefly after a hidden request times out. */
const HIDDEN_TIMEOUT_DRAIN_MS = 3000;

/** How long after an injection a repeated prompt repaint is still swallowed. */
const INJECTION_REPAINT_GUARD_MS = 3000;

/** How long the shell gets to settle after a nested login before it is typed to. */
const SHELL_PROBE_DELAY_MS = 400;

/**
 * How long a command typed into a nested shell may run before the app stops
 * waiting for its markers.
 *
 * The caller's own timeout wins when it has one; this is only the floor for a
 * shell that never answers at all.
 */
const SHELL_COMMAND_TIMEOUT_MS = 60_000;

/** Retry spacing when the shell was busy: 2 s, 4 s, 6 s, 8 s. */
const SHELL_PROBE_RETRY_MS = 2000;
/** After that the user is clearly using the shell; come back every half minute. */
const SHELL_PROBE_SLOW_RETRY_MS = 30_000;
const SHELL_PROBE_MAX_ATTEMPTS = 4;
/** Fast attempts plus slow ones, so an unprobeable shell is not typed to forever. */
const SHELL_PROBE_MAX_TOTAL = 12;

/**
 * Output debounce before the app types `pwd` at a fresh prompt.
 *
 * The answer is only wanted after a command finished: asking during output
 * would type into a line that is still being printed.
 */
const CWD_QUIET_MS = 600;
/**
 * Login commands: when the first line may be typed, how long each one gets to
 * finish printing, and how long the queue waits before giving up on quiet.
 *
 * The seconds here are the user's own commands, not an app probe: a `docker ps`
 * that takes three seconds must not have the next line typed into its output.
 */
const LOGIN_COMMAND_FIRST_DELAY_MS = 250;
const LOGIN_COMMAND_STEP_MS = 200;
const LOGIN_COMMAND_QUIET_MS = 350;
const LOGIN_COMMAND_QUIET_MAX_MS = 15_000;

/**
 * OSC 7 (`file://host/path`) and OSC 9;9 (`C:\path`) are the two ways a shell
 * tells its terminal where it is. Both are free to read, which is why the
 * terminal tries them before typing anything at all.
 */
const OSC_CWD =
  /\x1b\]7;file:\/\/[^/\x07\x1b]*([^\x07\x1b]*)(?:\x07|\x1b\\)|\x1b\]9;9;([^\x07\x1b]*)(?:\x07|\x1b\\)/g;

/** Percent-decoded OSC 7 payload; a path that cannot be decoded is used as is. */
function decodeCwd(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** An exec channel emits LF; a terminal needs CRLF to start a new line. */
function toDisplayLines(chunk: string): string {
  return chunk.replace(/\r?\n/g, '\r\n');
}

/**
 * A command line, made safe to put on a terminal that is *not* running it.
 *
 * The echoed line is a record the user is meant to trust, so it may not carry
 * bytes a terminal acts on: an escape sequence inside an agent's command could
 * otherwise repaint the screen and make the record say something that never
 * happened. Control characters become caret notation (`^[`), which is both
 * inert and readable. Newlines stay line breaks — a multi-line command is a
 * normal thing to run — but continuation lines are indented so the whole block
 * reads as one command rather than as a prompt followed by another.
 */
function displaySafeCommand(command: string): string {
  const escaped = command
    .replace(/\r\n/g, '\n')
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f]/g, (char) =>
      char === '\u007f' ? '^?' : `^${String.fromCharCode(char.charCodeAt(0) + 64)}`,
    );
  return escaped
    .split('\n')
    .map((line, index) => (index === 0 ? line : `  ${line}`))
    .join('\r\n');
}

/**
 * The Windows prompts that name their own directory: `PS C:\work>`, `C:\work>`,
 * and the same with a prefix in front of it (`(base) PS C:\work>`, printed by
 * every shell a conda environment has touched).
 *
 * `cmd.exe` and Windows PowerShell have no OSC 7 / OSC 9;9 without shell
 * integration, and they cannot be typed into either, so the prompt is the only
 * signal there is. It is read from the last line on screen and nothing else: a
 * line that merely contains a path is not a prompt, because a prompt ends in the
 * path and a `>`.
 */
const WINDOWS_PROMPT = /(?:^|[\s>)\]}])(?:PS\s+)?((?:[A-Za-z]:\\|\\\\)[^>\r\n]*?)\s*>\s*$/;

/** A login banner still belongs to the current hop for this long. */
const LOGIN_SIGNAL_TTL_MS = 20_000;

/**
 * One departure is printed more than once, and the reports are not always
 * together: a slow link can deliver `Connection to … closed.` seconds after the
 * typed `exit`. Inside this window every report belongs to the same departure;
 * past it, a report is still recognised by the machine it names, for as long as
 * the departure it describes can plausibly still arrive.
 */
const POP_EPISODE_MS = 5000;
const POP_REPORT_LATE_MS = 120_000;

interface PendingInjection {
  token: string;
  beginMarker: string;
  endMarker: string;
  /**
   * What the capture finds between the markers goes on screen as it arrives.
   *
   * A probe's capture is the app's own business and stays invisible unless it
   * carries something the user must see. A command an agent runs is the
   * opposite: the user is watching a machine they are responsible for.
   */
  visible: boolean;
  /** Echo before the begin marker, or bytes still being checked for the end marker. */
  buffer: string;
  started: boolean;
  captured: string[];
  recentOutput: string;
  timer: NodeJS.Timeout;
  /** Set once the end marker arrived; the promise has resolved by then. */
  settled: boolean;
  /** The caller let go, but the hidden command's output is still arriving. */
  interrupted: boolean;
  /** Everything seen after the end marker, normally the prompt repaint. */
  drained: string;
  drainTimer: NodeJS.Timeout | null;
  drainDeadline: number;
  /** The prompt that was on screen when the line was typed. */
  promptBefore: string;
  resolve: (result: ExecResult) => void;
}

interface ShellInjectionOptions {
  visible?: boolean;
  signal?: AbortSignal;
  onStart?: () => void;
  waitForProbeDrain?: boolean;
}

interface Runtime {
  info: SessionInfo;
  backend: SessionBackend | null;
  buffer: string;
  detector: NestedDetector;
  timer: NodeJS.Timeout | null;
  /** Text the current host printed about itself since the last hop change. */
  bannerText: string;
  /** `user@host` of the last prompt painted, for spotting a changed machine. */
  hasObservedPrompt: boolean;
  /** When output carried a login banner; the next changed prompt is the host. */
  loginSignalAt: number;
  /**
   * The machine the chain dropped last, and when. A departure is printed by
   * every layer that took part in it, and the late copies name the hop that is
   * already gone — never the one being stood on.
   */
  lastDeparture: { at: number; host?: string; hostname?: string } | null;
  /**
   * The place a submitted line aims at, which the chain does not know about
   * yet. It only becomes a hop once the shell on the other side answers with
   * that account and machine; until then the panel keeps describing where the
   * user still is, because that is the truth.
   */
  candidate: SessionHop | null;
  /**
   * What the line the user last submitted says the machine may ask a password
   * for: `sudo` authenticates the account already here, `su` the one it switches
   * to. `null` when that line asks for no password at all.
   */
  escalation: { via: 'sudo' | 'su'; account?: string } | null;
  /**
   * The one shell probe a hop is allowed, and how far it got. `Depth` is the
   * chain length that was answered, so a new hop always deserves a new probe.
   */
  probeRun: { controller: AbortController; promise: Promise<void> } | null;
  /** Keys the user typed on the current line and has not submitted yet. */
  pendingInput: string;
  inputActivity: TerminalInputActivity;
  /** Invalidates work scheduled against an earlier state of the input line. */
  inputVersion: number;
  /** Startup output stops being authoritative after an interactive command. */
  hasSubmittedCommand: boolean;
  /** A submitted command's echo is not a returned shell prompt. */
  awaitingLineBreak: boolean;
  probeFailures: number;
  everConnected: boolean;
  injection: PendingInjection | null;
  visibleShellWaiters: number;
  shellWaiters: Set<() => void>;
  /** Prompt to match after a watched command's exit marker. */
  promptAfterCommand: string;
  commandOutput: string;
  commandOutputTimer: NodeJS.Timeout | null;
  /** Prompt text on screen, kept by the last injection. */
  promptText: string;
  /** Until when a bare prompt repaint is swallowed instead of printed. */
  repaintGuardUntil: number;
  /** An SSH command printed its result while a hidden probe still held the prompt. */
  restorePromptAfterProbe: boolean;
  lastOutputAt: number;
  loginTail: string;
  tailText: string;
  altScreen: boolean;
  titleLocked: boolean;
  apiClients: Set<string>;
  connecting: boolean;
  initialCommandPending: string | null;
  /** Login commands still to be typed, in order; emptied as they are sent. */
  loginCommandsPending: string[];
  /** The password prompt in this tab, and what the user said about it. */
  credential: CredentialDesk;
  closed: boolean;
  /** Where the interactive shell is, once anything revealed it. */
  cwd: string | null;
  /** Input revision for which the shell already reported / was asked for cwd. */
  cwdReportedVersion: number;
  cwdQueriedVersion: number;
  cwdQueryBusy: boolean;
  cwdFollowing: boolean;
  cwdTimer: NodeJS.Timeout | null;
  /** Tail of an OSC sequence that was split across two chunks. */
  oscScan: string;
}

export interface SessionManagerOptions {
  getSettings: () => Settings;
  platform: PlatformOs;
  homeDir: string;
  knownHosts: KnownHostsStore;
  emit: (event: SessionEvent) => void;
  /**
   * Writes the whole vault back. The manager owns the decision to remember a
   * password; where it is kept, and how it is sealed, is the store's business.
   */
  replaceCredentials?: (next: SshCredential[]) => void;
}

function nowMs(): number {
  return Date.now();
}

export class SessionManager {
  private readonly runtimes = new Map<string, Runtime>();

  constructor(private readonly options: SessionManagerOptions) {}

  list(): SessionInfo[] {
    return [...this.runtimes.values()]
      .map((runtime) => this.snapshot(runtime))
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  get(id: string): SessionInfo | null {
    const runtime = this.runtimes.get(id);
    return runtime ? this.snapshot(runtime) : null;
  }

  async create(spec: SessionSpec): Promise<SessionInfo> {
    const settings = this.options.getSettings();
    const id = randomUUID();
    const cols = 80;
    const rows = 24;
    const title = spec.title ?? this.defaultTitle(spec);
    const chain: SessionHop[] = [this.initialHop(spec)];
    /** The egress tunnel the shell will be told about, once it is up. */
    const proxyConfig = spec.kind === 'ssh' ? (normalizeRemoteProxy(spec.remoteProxy) ?? null) : null;

    const info: SessionInfo = {
      id,
      kind: spec.kind,
      title,
      status: 'connecting',
      createdAt: nowMs(),
      lastActivityAt: nowMs(),
      cols,
      rows,
      origin: spec.origin ?? { type: 'ui' },
      metadata: {
        endpoint: {
          kind: spec.kind,
          displayName: chain[0]?.label ?? title,
          host: chain[0]?.host,
          port: chain[0]?.port,
          username: chain[0]?.username,
          distribution: spec.kind === 'wsl' ? spec.distribution : undefined,
          source: 'session',
          chain,
        },
        os: {},
        extra: {},
        updatedAt: nowMs(),
      },
      probe: this.probeState(settings),
      attachedClients: 0,
      bufferBytes: 0,
    };

    // The desk reads the session lazily — it only looks at the chain and the
    // screen when a prompt is on it, never before the session exists.
    let runtime: Runtime;
    const credential = new CredentialDesk({
      candidate: () => runtime.candidate,
      landed: () => runtime.info.metadata.endpoint.chain.at(-1) ?? null,
      depth: () => runtime.info.metadata.endpoint.chain.length,
      // The password a `sudo` / `su` asks for belongs to an account rather than
      // to a login that will show up next: `sudo` wants the one running it, `su`
      // the one it switches to. The hop on top knows the account and both names
      // of the machine it stands on.
      login: () => {
        const chain = runtime.info.metadata.endpoint.chain;
        const top = chain[chain.length - 1];
        if (!top?.username) return null;
        return { username: top.username, host: top.host, hostname: top.hostname, port: top.port };
      },
      escalation: () => runtime.escalation,
      tail: () => runtime.tailText,
      // `vault` is always set by the settings store; a caller that hands the
      // manager a partial settings object still gets an empty vault.
      credentials: () => this.options.getSettings().vault?.credentials ?? [],
      replaceCredentials: (next) => this.options.replaceCredentials?.(next),
      typeSecret: (password) => {
        runtime.info.lastActivityAt = nowMs();
        runtime.backend?.write(`${password}\r`);
      },
      ask: (request) =>
        this.options.emit({ type: 'session-credential', id: runtime.info.id, request }),
      saved: (label) =>
        this.options.emit({
          type: 'notice',
          notice: { level: 'info', key: 'notice.credentialSaved', params: { label } },
        }),
    });
    runtime = {
      info,
      backend: null,
      buffer: '',
      detector: new NestedDetector(settings.probe.nestedDetection),
      timer: null,
      bannerText: '',
      hasObservedPrompt: false,
      loginSignalAt: 0,
      lastDeparture: null,
      probeRun: null,
      candidate: null,
      escalation: null,
      credential,
      pendingInput: '',
      inputActivity: new TerminalInputActivity(),
      inputVersion: 0,
      hasSubmittedCommand: false,
      awaitingLineBreak: false,
      probeFailures: 0,
      everConnected: false,
      injection: null,
      visibleShellWaiters: 0,
      shellWaiters: new Set(),
      promptAfterCommand: '',
      commandOutput: '',
      commandOutputTimer: null,
      promptText: '',
      repaintGuardUntil: 0,
      restorePromptAfterProbe: false,
      lastOutputAt: nowMs(),
      loginTail: '',
      tailText: '',
      altScreen: false,
      titleLocked: Boolean(spec.title),
      apiClients: new Set<string>(),
      connecting: true,
      initialCommandPending: spec.initialCommand ?? null,
      // The spec only carries them for SSH, where "after login" is a moment the
      // user cannot be sitting at the keyboard for.
      loginCommandsPending: spec.kind === 'ssh' ? [...(spec.loginCommands ?? [])] : [],
      closed: false,
      cwd: null,
      cwdReportedVersion: -1,
      cwdQueriedVersion: -1,
      cwdQueryBusy: false,
      cwdFollowing: false,
      cwdTimer: null,
      oscScan: '',
    };

    const handlers = {
      onData: (chunk: string) => this.handleData(runtime, chunk),
      onExit: (code: number | null, error?: Error) => this.handleExit(runtime, code, error),
      onStatus: (status: 'connecting' | 'connected') => {
        runtime.connecting = status === 'connecting';
        runtime.info.status = status === 'connecting' ? 'connecting' : 'connected';
        if (status === 'connected') {
          runtime.everConnected = true;
          this.flushInitialCommand(runtime);
          this.flushLoginCommands(runtime);
          // ConPTY can swallow the first prompt when the renderer fits the pane
          // right after spawn. A resize wiggle forces a repaint (SIGWINCH).
          this.nudgeRepaint(runtime, 600, true);
          this.scheduleProbe(runtime, 1200);
        }
        this.emitUpdate(runtime);
      },
      onError: (message: string) => this.handleError(runtime, message),
      /**
       * A tunnel is not the tab.
       *
       * The login succeeded and the shell is about to open, so nothing about the
       * session's state changes here: the user gets a toast naming the tunnel
       * that did not come up and keeps working in a tab that is genuinely
       * connected.
       */
      onForwardError: (failure: PortForwardFailure) =>
        this.options.emit({
          type: 'notice',
          notice: {
            level: 'error',
            key: failure.rule ? 'notice.portForwardFailed' : 'notice.portForwardFailedGeneric',
            params: { rule: failure.rule, detail: failure.detail },
          },
        }),
      /**
       * The egress tunnel is on: tell the tab, and put the proxy variables in
       * front of everything else the login will type.
       *
       * The queue is flushed once the shell paints its prompt, so leading with
       * the variables is what makes the user's own `loginCommands` — and the
       * command they type by hand — run through the tunnel from the first line.
       */
      onProxyState: (state: RemoteProxyState) => {
        runtime.info.remoteProxy = state;
        if (state.state === 'on' && state.remotePort && proxyConfig?.injectEnv) {
          // The syntax follows the *remote* shell, not the client's operating
          // system: a Windows machine here can perfectly well be logging into a
          // Linux server that wants `export`.
          const windows = runtime.info.metadata.os ? isWindowsHost(runtime.info.metadata.os) : false;
          const shell = resolveProxyShell(proxyConfig.shell, windows);
          runtime.loginCommandsPending.unshift(proxyEnvCommand(state.remotePort, shell));
        }
        if (state.state === 'failed') {
          this.options.emit({
            type: 'notice',
            notice: {
              level: 'warn',
              key: 'notice.proxyFailed',
              params: { detail: state.detail ?? '' },
            },
          });
        }
        this.emitUpdate(runtime);
      },
    };

    this.runtimes.set(id, runtime);
    this.options.emit({ type: 'session-created', session: this.snapshot(runtime) });

    try {
      if (spec.kind === 'ssh') {
        runtime.backend = await startSshSession({
          spec,
          settings,
          knownHosts: this.options.knownHosts,
          handlers,
          cols,
          rows,
          onHostKeyChanged: (host) => {
            this.options.emit({ type: 'notice', notice: { level: 'warn', key: 'notice.hostKeyChanged', params: { host } } });
          },
        });
      } else {
        const plan = planSession(spec, this.options.platform, this.options.homeDir, id);
        runtime.info.metadata.endpoint.distribution = spec.kind === 'wsl' ? spec.distribution : undefined;
        runtime.backend = await startLocalSession(plan, handlers, cols, rows);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      runtime.info.status = 'error';
      runtime.info.metadata.os.probeError = message;
      this.handleError(runtime, message);
    }

    return this.snapshot(runtime);
  }

  write(id: string, data: string): void {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.closed || !data) return;
    const input = runtime.inputActivity.userInput(data);
    if (!input) {
      runtime.backend?.write(data);
      return;
    }
    runtime.info.lastActivityAt = nowMs();
    runtime.inputVersion += 1;
    runtime.promptAfterCommand = '';
    this.wakeShellWaiters(runtime);
    this.cancelCwdRefresh(runtime);
    // What is on the user's line right now. The shell probe must never type on
    // top of it, and this is how the probe knows.
    const submitted = Math.max(input.lastIndexOf('\r'), input.lastIndexOf('\n'));
    if (submitted >= 0) runtime.hasSubmittedCommand = true;
    if (submitted >= 0) runtime.pendingInput = input.slice(submitted + 1).slice(-256);
    else if (input.includes('\x03')) runtime.pendingInput = '';
    else runtime.pendingInput = `${runtime.pendingInput}${input}`.slice(-256);
    // A password typed at a prompt is the same keystrokes as any other line: the
    // desk sees them before the shell does and decides what they were.
    runtime.credential.onInput(input);
    // Read the typed line first, whatever else is going on: a probe in flight
    // lasts a second or two, and a nested login typed in that window is still a
    // nested login. Dropping it here is what turns a whole hop into a guess.
    if (this.options.getSettings().probe.nestedDetection) {
      const signals = runtime.detector.feedInput(input);
      if (signals.length > 0) this.applySignals(runtime, signals);
    }

    const injection = runtime.injection;
    if (injection) {
      // Forward keys immediately. A hidden command may still be echoing or
      // sending results, so keep its capture after releasing its caller.
      if (injection.settled) this.finishInjection(runtime, injection);
      else if (!injection.visible) this.interruptHiddenInjection(injection, 'interrupted by user input', true);
      else this.abortInjection(runtime, 'interrupted by user input');
    }
    // Invalidate after finishing the drain: it may restore the previous prompt.
    // No amount of silence after Enter can make that old prompt current again.
    if (submitted >= 0 || /[\x03\x04]/.test(input)) {
      runtime.tailText = '';
      runtime.oscScan = '';
      runtime.awaitingLineBreak = submitted >= 0;
    }
    runtime.repaintGuardUntil = 0;
    runtime.restorePromptAfterProbe = false;
    this.cancelCwdRefresh(runtime);
    runtime.backend?.write(data);
  }

  resize(id: string, cols: number, rows: number): void {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.closed) return;
    runtime.info.cols = Math.max(2, Math.floor(cols));
    runtime.info.rows = Math.max(2, Math.floor(rows));
    runtime.backend?.resize(runtime.info.cols, runtime.info.rows);
    this.emitUpdate(runtime);
  }

  rename(id: string, title: string): void {
    const runtime = this.runtimes.get(id);
    if (!runtime) return;
    runtime.titleLocked = true;
    runtime.info.title = title;
    this.emitUpdate(runtime);
  }

  attach(id: string): { data: string; cols: number; rows: number } | null {
    const runtime = this.runtimes.get(id);
    if (!runtime) return null;
    return { data: runtime.buffer, cols: runtime.info.cols, rows: runtime.info.rows };
  }

  addClient(id: string, clientId: string): boolean {
    const runtime = this.runtimes.get(id);
    if (!runtime) return false;
    runtime.apiClients.add(clientId);
    runtime.info.attachedClients = runtime.apiClients.size;
    this.emitUpdate(runtime);
    return true;
  }

  removeClient(id: string, clientId: string): void {
    const runtime = this.runtimes.get(id);
    if (!runtime) return;
    if (!runtime.apiClients.delete(clientId)) return;
    runtime.info.attachedClients = runtime.apiClients.size;
    this.emitUpdate(runtime);
  }

  close(id: string): void {
    const runtime = this.runtimes.get(id);
    if (!runtime) return;
    runtime.backend?.kill();
    if (runtime.closed) {
      // A session that failed before it connected stays readable until the user
      // closes its tab; closing the tab is what removes it.
      this.runtimes.delete(id);
      this.options.emit({ type: 'session-closed', id, code: runtime.info.exitCode ?? null });
      return;
    }
    this.finalize(runtime, null, true);
  }

  shutdown(): void {
    for (const runtime of this.runtimes.values()) {
      this.flushCommandOutput(runtime);
      runtime.closed = true;
      this.wakeShellWaiters(runtime);
      if (runtime.timer) clearTimeout(runtime.timer);
      this.cancelCwdRefresh(runtime);
      this.invalidateProbe(runtime);
      this.abortInjection(runtime, 'the session ended', false);
      runtime.backend?.kill();
    }
    this.runtimes.clear();
  }

  exec(id: string, command: string, options?: ExecOptions): Promise<ExecResult> {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.closed) {
      return Promise.resolve({ code: null, stdout: '', stderr: 'session not found', timedOut: false });
    }
    if (!runtime.backend) {
      return Promise.resolve({ code: null, stdout: '', stderr: 'session not found', timedOut: false });
    }
    return runtime.backend.exec(command, options);
  }

  /**
   * Runs a command the user is meant to watch.
   *
   * An agent's command is not the app's own probe: it changes a machine the
   * user is responsible for, so it has to be visible while it happens, not
   * summarised afterwards. Three things make that true, in this order: the tab
   * comes to the front, the command line is written into the terminal, and
   * every chunk of output is forwarded as it arrives.
   *
   * *Where* it runs is decided by the chain, not by the tab. A nested login
   * (`ssh`, `su`, `sudo -i`) replaces the machine the interactive shell answers
   * for an SSH exec channel is tied to the original connection. Nested and
   * mapped identities run in the shell on screen (`runCommandOnCurrentHop()`).
   * A tab with its original identity can use the out-of-band channel.
   *
   * A local session keeps it too. Nothing an agent does on the desktop needs
   * watching — the user is already there — and typing into a PowerShell prompt
   * that may be mid-line would be worse than silence. The exception is the same
   * one an SSH tab has: `ssh` typed inside a local shell puts the user elsewhere,
   * and a command run "locally" would then land on the desktop instead.
   */
  async runCommand(id: string, command: string, options?: ExecOptions): Promise<ExecResult> {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.closed || !runtime.backend) {
      return { code: null, stdout: '', stderr: 'session not found', timedOut: false };
    }
    // Where the user is standing decides where the command goes — never the kind
    // of tab it happens to be. A login that was typed here and has not answered
    // yet counts as "not where the tab was opened" too: which machine is on
    // screen is already ambiguous, and the tab's own host would be a guess.
    const useShell = runtime.info.metadata.endpoint.chain.length > 1 ||
      runtime.candidate !== null || this.hasMismatchedExecIdentity(runtime);
    if (runtime.info.kind !== 'ssh' && !useShell) return this.exec(id, command, options);
    const inputVersion = runtime.inputVersion;

    this.options.emit({ type: 'session-focus', id });
    const showCommand = () => this.pushDisplay(runtime, `\r\n${DISPLAY_DIM}$ ${displaySafeCommand(command)}${DISPLAY_RESET}\r\n`);
    if (!useShell) showCommand();

    let streamed = false;
    const result = useShell
      ? await this.runCommandOnCurrentHop(runtime, command, showCommand, options)
      : await this.exec(id, command, {
          ...options,
          onData: (chunk) => {
            options?.onData?.(chunk);
            if (chunk) streamed = true;
            this.streamCommandOutput(runtime, chunk);
          },
        });
    if (runtime.closed) return result;
    this.flushCommandOutput(runtime);
    // A channel that never opened has nothing on screen yet: the reason it
    // failed is the only thing worth showing. A command that ran in the shell
    // streamed its own output; what is left in `stderr` there is the answer to
    // why it did *not* run.
    if (!streamed && result.stderr.trim()) this.pushDisplay(runtime, toDisplayLines(result.stderr.trimEnd()) + '\r\n');
    this.pushDisplay(runtime, `${DISPLAY_DIM}[exit ${result.code ?? '?'}]${DISPLAY_RESET}\r\n`);
    if (!useShell && runtime.inputVersion === inputVersion && !runtime.candidate &&
        !runtime.altScreen && !runtime.pendingInput && !runtime.awaitingLineBreak &&
        !looksLikeCredentialPrompt(runtime.tailText)) {
      runtime.repaintGuardUntil = 0;
      // The exec channel leaves the interactive shell at its original prompt.
      // Put the prompt back under the command's output without writing to the PTY.
      if (runtime.injection && !runtime.injection.visible) {
        runtime.restorePromptAfterProbe = true;
      } else if (this.injectionSafe(runtime)) {
        const prompt = stripAnsi(runtime.tailText).split(/[\r\n]/).at(-1) ?? '';
        this.pushDisplay(runtime, displaySafeCommand(prompt));
      } else if (!runtime.injection && !runtime.tailText.trim()) {
        this.nudgeRepaint(runtime, 40);
      }
    }
    this.emitUpdate(runtime);
    return result;
  }

  /**
   * Runs a command on the machine the user is standing on, by typing it into
   * that shell.
   *
   * After a nested login the side channel still answers for the outer host.
   * Using it would change a machine the user is not looking at while the panel
   * names the other one — the worst answer this app can give. The shell on
   * screen is the only channel that reaches the hop on top of the chain, so the
   * command goes in the same way the metadata probe does: one line, invisible
   * markers around the output, and the captured middle of it streamed to the
   * display (`visible`).
   *
   * When the shell cannot be typed into, nothing runs anywhere. A missing exit
   * code is a bug; a destructive command on the wrong machine is not.
   */
  private async runCommandOnCurrentHop(
    runtime: Runtime,
    command: string,
    onStart: () => void,
    options?: ExecOptions,
  ): Promise<ExecResult> {
    const target = runtime.info.metadata.endpoint.displayName;
    // A login that was typed here and has not answered yet: the shell may be
    // reading a password right now, and which machine it is on is not known. A
    // line typed into that is worse than a refusal — it is a password nobody
    // typed, sent to a host nobody chose.
    if (runtime.candidate) {
      return {
        code: null,
        stdout: '',
        stderr: 'not run: a login typed in this terminal has not answered yet',
        timedOut: false,
      };
    }
    const reason = this.shellRefusal(runtime);
    if (reason) {
      return { code: null, stdout: '', stderr: `not run on ${target}: ${reason}`, timedOut: false };
    }

    const result = await this.execViaShell(
      runtime.info.id,
      // The directory has to travel with the line: the shell it is typed into
      // is wherever the user left it, which is not the caller's business.
      withWorkingDirectory(command, options?.cwd, 'posix'),
      options?.timeoutMs ?? SHELL_COMMAND_TIMEOUT_MS,
      { visible: true, signal: options?.signal, onStart },
    );
    if (result.stderr.startsWith('session is busy')) {
      return {
        ...result,
        stderr: `not run on ${target}: ${result.stderr || 'the shell did not answer'}`,
      };
    }
    return result;
  }

  /** Why a command cannot be typed into this shell, or `undefined` when it can. */
  private shellRefusal(runtime: Runtime): string | undefined {
    if (!this.currentShellIsPosix(runtime)) return 'its shell is not a POSIX shell, so no line can be typed into it';
    if (runtime.altScreen) return 'a full-screen program is running in it';
    return undefined;
  }

  /** The PTY transport stays Windows even when SSH has opened a POSIX shell. */
  private currentShellIsPosix(runtime: Runtime): boolean {
    const chain = runtime.info.metadata.endpoint.chain;
    const current = chain.at(-1);
    const info = current?.identity ?? runtime.info.metadata.os;
    if (/windows|powershell|pwsh|cmd\.exe/i.test(`${info.os ?? ''} ${info.kernel ?? ''} ${info.shell ?? ''}`)) return false;
    if (runtime.backend?.posixShell) return true;
    if (chain.length <= 1) return false;
    if (readHostPlatform(info)?.linux || /darwin|bsd|sunos|aix/i.test(`${info.os ?? ''} ${info.kernel ?? ''}`) ||
        current?.access?.method === 'wsl' || /(?:^|\/)(?:ba|z|da|k)?sh$/.test(info.shell ?? '')) return true;
    // Confirmed remote prompts also cover hosts without a MOTD, including
    // minimal PS1 values. Windows prompts end in >.
    const prompt = promptOnScreen(runtime.tailText);
    return /[$#%]\s*$/.test(prompt) && (!!promptIdentity(prompt) || /^[$#%]$/.test(prompt));
  }

  /** Brings a terminal to the front, for callers outside the renderer. */
  focus(id: string): boolean {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.closed) return false;
    this.options.emit({ type: 'session-focus', id });
    return true;
  }

  /**
   * Types a command into the interactive shell and captures its output between
   * two invisible markers. This is the only way to reach the *current* machine
   * after a nested login, because the side channel still points at the outer
   * host.
   *
   * The metadata probe is not supposed to be noticed: the line keeps itself out
   * of the shell history and the prompt repaint that follows it is drained
   * instead of printed. See `buildShellInjection()` / `finishInjection()`.
   *
   * A command an agent runs is the opposite — `visible` — and its output is
   * shown as it arrives: the user is watching a
   * machine they are responsible for.
   */
  async execViaShell(
    id: string,
    command: string,
    timeoutMs = 8000,
    options: ShellInjectionOptions = {},
  ): Promise<ExecResult> {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.closed) {
      return { code: null, stdout: '', stderr: 'session not found', timedOut: false };
    }
    if (options.signal?.aborted) {
      return { code: null, stdout: '', stderr: 'interrupted', timedOut: false };
    }
    if (!this.currentShellIsPosix(runtime)) {
      return { code: null, stdout: '', stderr: 'shell injection is only supported for POSIX shells', timedOut: false };
    }
    if (!options.visible && (runtime.visibleShellWaiters || (runtime.injection && !options.waitForProbeDrain))) {
      return { code: null, stdout: '', stderr: 'another probe is in flight', timedOut: false };
    }
    const inputVersion = runtime.inputVersion;
    const hop = runtime.info.metadata.endpoint.chain.at(-1);
    if (options.visible) runtime.visibleShellWaiters += 1;
    const deadline = nowMs() + 3000;
    let idle: boolean;
    try {
      do {
        idle = await this.waitForIdle(runtime, deadline, inputVersion, hop, options);
        // Another command can claim the prompt before this continuation runs.
      } while (idle && (options.visible || options.waitForProbeDrain) && runtime.injection);
    } finally {
      if (options.visible) runtime.visibleShellWaiters -= 1;
    }
    if (options.signal?.aborted) return { code: null, stdout: '', stderr: 'interrupted', timedOut: false };
    if (!idle || inputVersion !== runtime.inputVersion || !this.injectionSafe(runtime) || runtime.candidate ||
        (!options.visible && runtime.visibleShellWaiters > 0) ||
        runtime.info.metadata.endpoint.chain.at(-1) !== hop) {
      // Another waiter can claim the shell before this continuation resumes.
      const stderr = options.visible
        ? 'session is busy: the terminal has not returned to an idle shell prompt'
        : 'session is busy';
      return { code: null, stdout: '', stderr, timedOut: !options.visible };
    }

    const token = randomUUID().replace(/-/g, '').slice(0, 10);
    const { line, beginMarker, endMarker } = buildShellInjection(token, command, options.visible);

    return new Promise<ExecResult>((resolve) => {
      const cancel = (reason: string, timedOut: boolean) => {
        const pending = runtime.injection;
        if (!pending || pending.token !== token || pending.settled) return;
        if (!pending.visible) {
          this.interruptHiddenInjection(pending, reason, timedOut);
          if (timedOut) {
            pending.timer = setTimeout(() => this.abortInjection(runtime, reason), HIDDEN_TIMEOUT_DRAIN_MS);
          }
          return;
        }
        const running = pending.visible && pending.started && !pending.buffer.includes(endMarker);
        this.abortInjection(runtime, reason, timedOut);
        if (running) {
          try {
            runtime.backend?.write('\x03');
          } catch {
            // The transport may have closed while the command was running.
          }
        }
      };
      const timer = setTimeout(() => cancel('timeout', true), timeoutMs);
      const onAbort = () => cancel('interrupted', false);

      runtime.injection = {
        token,
        beginMarker,
        endMarker,
        visible: options.visible === true,
        buffer: '',
        started: false,
        captured: [],
        recentOutput: '',
        timer,
        settled: false,
        interrupted: false,
        drained: '',
        drainTimer: null,
        drainDeadline: 0,
        // What the user is looking at: the prompt the shell is about to paint
        // again. Recorded here, before the line is typed, so a repaint can be
        // recognised even when it carries no prompt-shaped punctuation.
        promptBefore: promptOnScreen(runtime.tailText),
        resolve: (result) => {
          options.signal?.removeEventListener('abort', onAbort);
          resolve(result);
        },
      };
      runtime.tailText = '';
      runtime.promptAfterCommand = '';
      runtime.repaintGuardUntil = 0;
      options.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        options.onStart?.();
        if (options.visible) runtime.hasSubmittedCommand = true;
        runtime.backend?.write(`${line}\r`);
      } catch (error) {
        this.abortInjection(runtime, error instanceof Error ? error.message : String(error), false);
      }
    });
  }

  async probe(id: string): Promise<SessionMetadata | null> {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.closed) return null;
    const hop = runtime.info.metadata.endpoint.chain.at(-1);
    await this.refreshProbe(runtime);
    if (runtime.closed) return null;
    if (runtime.info.metadata.endpoint.chain.at(-1) !== hop) {
      return { ...runtime.info.metadata, os: { ...runtime.info.metadata.os, probeError: 'sessionInfo.reason.locationChanged' } };
    }
    return this.snapshot(runtime).metadata;
  }

  /**
   * The directory the interactive shell is in.
   *
   * Three sources, cheapest first: the shell names it (OSC 7 / OSC 9;9), a
   * `pwd` typed at its prompt answers it, or it stays unknown. The typed line
   * only happens once per prompt, only while the shell is idle, and only for a
   * shell whose line can be hidden — the machinery the nested-login probe
   * already uses. Nothing is typed into a nested login: that tab's files belong
   * to the host it was opened on, so following would point at another machine.
   */
  async refreshCwd(id: string): Promise<string | null> {
    const runtime = this.runtimes.get(id);
    if (!runtime) return null;
    if (!this.canQueryCwd(runtime)) return runtime.cwd;
    if (runtime.cwdQueryBusy) return runtime.cwd;
    // The shell named its directory for this very prompt: nothing to type.
    if (runtime.cwdReportedVersion === runtime.inputVersion) return runtime.cwd;
    if (runtime.cwdQueriedVersion === runtime.inputVersion) return runtime.cwd;
    if (nowMs() - runtime.lastOutputAt < CWD_QUIET_MS) return runtime.cwd;
    if (!this.injectionSafe(runtime)) return runtime.cwd;

    const inputVersion = runtime.inputVersion;
    runtime.cwdQueryBusy = true;
    runtime.cwdQueriedVersion = inputVersion;
    let retry = false;
    try {
      const result = await this.execViaShell(id, 'pwd', 4000);
      // Another probe can acquire the shell during execViaShell's idle check.
      // Nothing was written in that case; this prompt still deserves its query.
      retry = result.stderr === 'session is busy' || result.stderr === 'another probe is in flight';
      if (retry && runtime.cwdQueriedVersion === inputVersion) runtime.cwdQueriedVersion = -1;
      const answer = stripAnsi(result.stdout)
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .pop();
      if (runtime.closed || inputVersion !== runtime.inputVersion ||
          !this.canQueryCwd(runtime) || result.code !== 0 || result.timedOut ||
          !answer || !answer.startsWith('/')) return runtime.cwd;
      if (answer !== runtime.cwd) {
        runtime.cwd = answer;
        this.emitUpdate(runtime);
      }
      return answer;
    } finally {
      runtime.cwdQueryBusy = false;
      // A new prompt may have arrived while the previous query was interrupted.
      if (retry || inputVersion !== runtime.inputVersion) this.scheduleCwdRefresh(runtime);
    }
  }

  /** Follow only while the file sheet needs it; subsequent output drives queries. */
  followCwd(id: string, follow: boolean): void {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.closed) return;
    runtime.cwdFollowing = follow;
    this.cancelCwdRefresh(runtime);
    if (follow) this.scheduleCwdRefresh(runtime);
  }

  private canQueryCwd(runtime: Runtime): boolean {
    return !runtime.closed && runtime.backend?.posixShell === true &&
      runtime.info.metadata.endpoint.chain.length === 1 && !runtime.candidate && !runtime.altScreen;
  }

  private cancelCwdRefresh(runtime: Runtime): void {
    if (runtime.cwdTimer) clearTimeout(runtime.cwdTimer);
    runtime.cwdTimer = null;
  }

  /** Coalesces split prompt output once, without a renderer or main-process poll. */
  private scheduleCwdRefresh(runtime: Runtime): void {
    this.cancelCwdRefresh(runtime);
    if (!runtime.cwdFollowing || !this.canQueryCwd(runtime) || runtime.cwdQueryBusy ||
        runtime.cwdReportedVersion === runtime.inputVersion ||
        runtime.cwdQueriedVersion === runtime.inputVersion || !this.injectionSafe(runtime)) return;
    const inputVersion = runtime.inputVersion;
    const delay = Math.max(0, CWD_QUIET_MS - (nowMs() - runtime.lastOutputAt));
    runtime.cwdTimer = setTimeout(() => {
      runtime.cwdTimer = null;
      if (!runtime.cwdFollowing || inputVersion !== runtime.inputVersion) return;
      void this.refreshCwd(runtime.info.id).catch(() => undefined);
    }, delay);
  }

  /** The session's own SFTP channel, multiplexed over its SSH connection. */
  /**
   * Answers the credential popover of one terminal.
   *
   * Two answers are possible because two questions are: `accept` types a saved
   * password into the prompt that is waiting, or keeps the one just typed; and
   * `dismiss` means "not now" — the password is neither used nor stored, and
   * the tab is not asked again about that login.
   */
  respondCredential(id: string, decision: 'accept' | 'dismiss'): void {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.closed) return;
    runtime.credential.respond(decision);
  }

  openSftp(id: string): Promise<SFTPWrapper | null> {
    const runtime = this.runtimes.get(id);
    if (!runtime || runtime.closed || !runtime.backend?.sftp) return Promise.resolve(null);
    return runtime.backend.sftp().catch(() => null);
  }

  /**
   * A channel through this terminal's own connection to another machine.
   *
   * A nested login lives on the far side of a connection the tab already holds,
   * so a second hop is one tunnel away - no new route, no new port on the
   * desktop. Refusing here rather than guessing is deliberate: a session that
   * cannot carry a channel is a session whose nested machine stays out of reach.
   */
  tunnel(id: string, host: string, port: number): Promise<Duplex> {
    const runtime = this.runtimes.get(id);
    const backend = runtime?.backend;
    if (!runtime || runtime.closed || !backend?.tunnel) {
      return Promise.reject(new Error('this terminal cannot carry a channel to another machine'));
    }
    return backend.tunnel(host, port);
  }

  setProbeEnabled(id: string, enabled: boolean): void {
    const runtime = this.runtimes.get(id);
    if (!runtime) return;
    runtime.info.probe.enabled = enabled;
    if (!enabled && runtime.timer) {
      clearTimeout(runtime.timer);
      runtime.timer = null;
    }
    if (enabled) this.scheduleProbe(runtime, 200);
    this.emitUpdate(runtime);
  }

  /* ------------------------------------------------------------- internals */

  private defaultTitle(spec: SessionSpec): string {
    if (spec.kind === 'ssh') return `${spec.target.username}@${spec.target.host}`;
    if (spec.kind === 'wsl') return spec.distribution || 'WSL';
    return spec.args.length > 0 ? `${spec.command} ${spec.args.join(' ')}` : spec.command;
  }

  private initialHop(spec: SessionSpec): SessionHop {
    const origin = spec.origin ?? { type: 'ui' as const };
    const via = origin.type === 'cli' ? origin.via : origin.type;
    if (spec.kind === 'ssh') {
      return {
        access: { method: 'ssh', via, host: spec.target.host, port: spec.target.port, username: spec.target.username },
        label: `${spec.target.username}@${spec.target.host}`,
        host: spec.target.host,
        port: spec.target.port,
        username: spec.target.username,
        detectedBy: 'session',
        confidence: 'high',
        at: nowMs(),
      };
    }
    if (spec.kind === 'wsl') {
      return {
        access: { method: 'wsl', via, distribution: spec.distribution },
        label: spec.distribution || 'WSL',
        detectedBy: 'session',
        confidence: 'high',
        at: nowMs(),
      };
    }
    return {
      access: { method: 'local', via },
      label: spec.command,
      detectedBy: 'session',
      confidence: 'high',
      at: nowMs(),
    };
  }

  private probeState(settings: Settings): ProbeState {
    return {
      enabled: settings.probe.enabled,
      intervalMs: settings.probe.intervalMs,
      channel: undefined,
    };
  }

  private snapshot(runtime: Runtime): SessionInfo {
    const { endpoint, os } = runtime.info.metadata;
    return {
      ...runtime.info,
      metadata: {
        ...runtime.info.metadata,
        endpoint: {
          ...endpoint,
          // WSL sessions know their distribution from the spec; everywhere else
          // it comes from what the probe or the login banner read about the host.
          distribution: endpoint.distribution ?? (readHostPlatform(os)?.linux ? distroName(os.os) : undefined),
          chain: endpoint.chain.map((hop) => ({
            ...hop,
            access: hop.access ? { ...hop.access } : undefined,
            identity: hop.identity ? { ...hop.identity, ips: hop.identity.ips?.slice(), unavailable: { ...hop.identity.unavailable } } : undefined,
          })),
        },
        os: { ...os, ips: os.ips?.slice(), unavailable: { ...os.unavailable } },
        extra: { ...runtime.info.metadata.extra },
      },
      probe: { ...runtime.info.probe },
      cwd: runtime.cwd ?? undefined,
      attachedClients: runtime.apiClients.size,
      bufferBytes: runtime.buffer.length,
    };
  }

  private emitUpdate(runtime: Runtime): void {
    // A probe or metadata timer can finish after the tab was closed. A snapshot
    // for a session the renderer already dropped must never reach it again, or
    // the tab comes back from the dead.
    if (!this.runtimes.has(runtime.info.id)) return;
    this.options.emit({ type: 'session-updated', session: this.snapshot(runtime) });
  }

  private emitMetadata(runtime: Runtime): void {
    runtime.info.metadata.updatedAt = nowMs();
    this.options.emit({
      type: 'session-metadata',
      id: runtime.info.id,
      metadata: this.snapshot(runtime).metadata,
    });
    this.emitUpdate(runtime);
  }

  private handleData(runtime: Runtime, chunk: string): void {
    runtime.info.lastActivityAt = nowMs();
    runtime.lastOutputAt = nowMs();

    if (runtime.injection) {
      this.handleInjectionData(runtime, chunk);
      return;
    }

    // A slow link or a slow prompt can paint the prompt again *after* the
    // injection stopped looking. It is the prompt that is already on screen, so
    // it is swallowed here instead of turning one prompt into two.
    if (runtime.repaintGuardUntil > nowMs() && isBarePromptRepaint(chunk, runtime.promptText)) {
      runtime.tailText = `${runtime.tailText}${chunk}`.slice(-400);
      this.wakeShellWaiters(runtime);
      return;
    }

    this.flushCommandOutput(runtime);
    this.appendBuffer(runtime, chunk);
    runtime.inputActivity.observeOutput(chunk);
    this.options.emit({ type: 'session-output', id: runtime.info.id, data: chunk });
    this.trackTerminalOutput(runtime, chunk);
  }

  private trackTerminalOutput(runtime: Runtime, chunk: string): void {
    if (chunk.includes('\x1b[?1049h')) runtime.altScreen = true;
    if (chunk.includes('\x1b[?1049l')) runtime.altScreen = false;
    runtime.tailText = `${runtime.tailText}${chunk}`.slice(-400);
    const signals = this.options.getSettings().probe.nestedDetection ? runtime.detector.feedOutput(chunk) : [];
    // A recalled command's echo can share a packet with the login banner and
    // prompt. Recover its destination before deciding where that prompt landed.
    const recovered = signals.filter((signal) => signal.type === 'push');
    if (!runtime.altScreen && recovered.length > 0) this.applySignals(runtime, recovered);
    // The submitted line's echo (which can itself end in '$' or '#') must end
    // before a prompt can be considered fresh. Bracketed-paste enable also
    // identifies readline returning to its prompt, including with echo off.
    if (chunk.includes('\n') || chunk.includes('\x1b[?2004h')) runtime.awaitingLineBreak = false;
    // The banner and prompt may share a packet, or the banner's keyword may
    // be split across packets.
    const loginText = runtime.loginTail + chunk;
    const login = LOGIN_SIGNATURE.exec(loginText);
    if (login && login.index + login[0].length > runtime.loginTail.length) runtime.loginSignalAt = nowMs();
    runtime.loginTail = loginText.slice(-64);
    if (this.options.getSettings().probe.nestedDetection && !runtime.altScreen && !runtime.candidate) {
      // History recall and shell completion can hide the submitted command.
      // OpenSSH still names its destination while asking for authentication.
      // This remains only a candidate until the remote shell confirms arrival.
      const target = passwordPromptTarget(runtime.tailText);
      if (target) this.applySignals(runtime, [{ type: 'push', hop: {
        access: { method: 'ssh', via: 'observed', ...target },
        ...target, label: `${target.username}@${target.host}`,
        detectedBy: 'prompt', confidence: 'medium', at: nowMs(),
      } }]);
    }
    const readsPrompt = !runtime.awaitingLineBreak && !runtime.altScreen;
    const prompt = readsPrompt ? promptIdentity(runtime.tailText) : null;
    if (readsPrompt) this.trackPrompt(runtime, prompt);
    // The prompt on screen may be a password prompt: noticed before anything
    // else reads the output, so a saved answer can be offered while it waits.
    runtime.credential.onOutput();
    this.trackCwd(runtime, chunk);
    // The banner last: a hop the prompt just confirmed is on the chain by now,
    // so the addresses the banner reports land on the hop they describe.
    this.collectBanner(runtime, chunk);

    const observations = signals.filter((signal) => signal.type !== 'push');
    if (observations.length > 0) this.applySignals(runtime, observations, prompt);
    this.scheduleCwdRefresh(runtime);
    this.wakeShellWaiters(runtime);
  }

  private handleInjectionData(runtime: Runtime, chunk: string): void {
    const pending = runtime.injection;
    if (!pending) return;

    if (pending.settled) {
      pending.drained += chunk;
      if (!pending.visible) {
        this.armInjectionDrain(runtime, pending);
        return;
      }
      // A command the user is watching: the prompt the shell paints after it is
      // the thing they need back, and they never saw this line's echo, so there
      // is no duplicate to protect them from.
      this.armVisibleFinish(runtime, pending);
      return;
    }

    const recentOutput = pending.recentOutput + chunk;
    pending.recentOutput = recentOutput.slice(-512);
    pending.buffer += chunk;
    if (!pending.started) {
      const begin = pending.buffer.indexOf(pending.beginMarker);
      if (begin >= 0) {
        pending.started = true;
        pending.buffer = pending.buffer.slice(begin + pending.beginMarker.length);
      }
    }
    const endIndex = pending.started ? pending.buffer.indexOf(pending.endMarker) : -1;
    // The shell under the line is going away — `exit` from a nested login, a
    // dropped connection. The markers will never arrive, and waiting for the
    // timeout would freeze the terminal and then throw this output away.
    const departure = endIndex < 0 ? sessionEndOutput(recentOutput) : undefined;
    if (departure) {
      this.abortInjection(runtime, 'the session ended');
      this.handleData(runtime, /^[\r\n]/.test(departure) ? departure : '\r\n' + departure);
      return;
    }
    if (endIndex < 0) {
      const lastLineBreak = Math.max(recentOutput.lastIndexOf('\r'), recentOutput.lastIndexOf('\n'));
      const lastLine = recentOutput.slice(lastLineBreak + 1);
      // The line landed on a prompt that reads its answer from this tty — an
      // `ssh` password, a host-key confirmation, a passphrase. The markers are
      // never going to come, and a retry would answer that prompt again, so the
      // probe lets go at once and forgets what it thought was on screen.
      if (looksLikeCredentialPrompt(recentOutput)) {
        this.abortInjection(runtime, 'the line was read by a login prompt');
        this.handleData(runtime, '\r\n' + lastLine);
      } else if (!pending.visible && pending.interrupted && lastLineBreak >= 0 &&
          (promptIdentity(lastLine) || (pending.promptBefore && promptOnScreen(lastLine) === pending.promptBefore))) {
        // Ctrl-C can return a prompt without running the rest of the wrapper.
        this.abortInjection(runtime, 'interrupted');
        this.handleData(runtime, '\r\n' + lastLine);
      } else if (pending.started) {
        // Keep only enough bytes to recognise a marker split across packets.
        const searchFrom = Math.max(0, pending.buffer.length - pending.endMarker.length + 1);
        const possibleMarker = pending.buffer.indexOf(pending.endMarker[0]!, searchFrom);
        this.captureInjectionOutput(runtime, pending, possibleMarker < 0 ? pending.buffer.length : possibleMarker);
      }
      return;
    }
    const separator = endIndex + pending.endMarker.length;
    if (pending.buffer[separator] !== ':') return;
    const codeStart = separator + 1;
    const codeEnd = pending.buffer.indexOf('\n', codeStart);
    if (codeEnd < 0) return;
    const rawCode = pending.buffer.slice(codeStart, codeEnd);
    const captured = pending.captured.join('') + pending.buffer.slice(0, endIndex);
    const code = Number.parseInt(rawCode.trim(), 10);
    const remainder = pending.buffer.slice(codeEnd + 1);

    this.captureInjectionOutput(runtime, pending, endIndex);
    clearTimeout(pending.timer);
    pending.settled = true;
    pending.buffer = '';
    pending.captured = [];
    pending.drained = remainder;
    pending.drainDeadline = nowMs() + INJECTION_DRAIN_MAX_MS;
    pending.resolve({
      code: Number.isFinite(code) ? code : null,
      stdout: captured.replace(/\r\n/g, '\n'),
      stderr: '',
      timedOut: false,
    });
    // The answer is in, but the display stays quiet for a moment: what follows
    // the end marker is the shell repainting the prompt that is already there.
    if (pending.interrupted) this.finishInjection(runtime, pending);
    else if (pending.visible) this.armVisibleFinish(runtime, pending);
    else this.armInjectionDrain(runtime, pending);
  }

  /**
   * Ends a visible injection on the next tick.
   *
   * The prompt the shell paints after the markers belongs to whatever the
   * caller that typed the line does next: it prints its own closing line
   * (`[exit 0]`) the moment the promise resolves, and a prompt that arrived in
   * the same chunk as the marker must land after that line, not before it and
   * never inside the block.
   */
  private armVisibleFinish(runtime: Runtime, pending: PendingInjection): void {
    if (pending.drainTimer) return;
    pending.drainTimer = setTimeout(() => this.finishInjection(runtime, pending), 0);
  }

  /**
   * Collects complete output chunks without rescanning earlier output on
   * every SSH packet.
   */
  private captureInjectionOutput(runtime: Runtime, pending: PendingInjection, length: number): void {
    if (length <= 0) return;
    const output = pending.buffer.slice(0, length);
    pending.buffer = pending.buffer.slice(length);
    pending.captured.push(output);
    if (pending.visible) this.streamCommandOutput(runtime, output);
  }

  /**
   * Keeps swallowing output until the prompt repaint looks complete.
   *
   * A repaint that already ends in something prompt-shaped is done: a short
   * quiet window means the shell has nothing more to say. Anything else — an
   * empty tail because the repaint is still in flight, or real output — waits
   * for the deadline instead. Ending early there would let the rest of the
   * prompt escape the drain, and a prompt flushed in two chunks (ConPTY, a slow
   * SSH link) would print a second time after all.
   */
  private armInjectionDrain(runtime: Runtime, pending: PendingInjection): void {
    if (pending.drainTimer) clearTimeout(pending.drainTimer);
    const remaining = pending.drainDeadline - nowMs();
    if (remaining <= 0) {
      this.finishInjection(runtime, pending);
      return;
    }
    const complete =
      pending.drained.length > 0 &&
      (looksLikePromptTail(promptOnScreen(pending.drained)) ||
        promptOnScreen(pending.drained) === pending.promptBefore);
    const delay = Math.min(complete ? INJECTION_DRAIN_IDLE_MS : remaining, remaining);
    pending.drainTimer = setTimeout(() => this.finishInjection(runtime, pending), Math.max(60, delay));
  }

  /**
   * Ends an injection.
   *
   * Everything after the end marker is normally the shell repainting its
   * prompt — the same prompt the user is already looking at, sometimes painted
   * more than once. Printing it again is what made a prompt appear two or three
   * times on one line after a nested login, so a block that is nothing but
   * repaints is dropped. A block a repaint cannot explain is still shown,
   * because dropping it would swallow real output.
   */
  private finishInjection(runtime: Runtime, pending: PendingInjection): void {
    if (pending.drainTimer) {
      clearTimeout(pending.drainTimer);
      pending.drainTimer = null;
    }
    if (runtime.injection !== pending) return;

    runtime.injection = null;
    const drained = pending.drained;
    pending.drained = '';
    const restorePrompt = runtime.restorePromptAfterProbe;
    runtime.restorePromptAfterProbe = false;
    if (pending.visible || pending.interrupted || restorePrompt) {
      // The first prompt after a watched command is new output. Pass it through
      // the normal terminal path, including when it arrives in a later packet.
      if (pending.visible) runtime.promptAfterCommand = pending.promptBefore;
      if (drained) this.handleData(runtime, drained);
      else this.wakeShellWaiters(runtime);
      if (restorePrompt && drained && looksLikePromptTail(runtime.tailText)) {
        runtime.promptText = promptOnScreen(runtime.tailText);
        runtime.repaintGuardUntil = nowMs() + INJECTION_REPAINT_GUARD_MS;
      }
      this.emitUpdate(runtime);
      return;
    }
    if (drained) {
      const text = injectionTailToDisplay(drained, pending.promptBefore);
      if (text) {
        this.appendBuffer(runtime, text);
        this.options.emit({ type: 'session-output', id: runtime.info.id, data: text });
        if (sessionEndOutput(drained)) {
          this.trackTerminalOutput(runtime, drained);
          this.emitUpdate(runtime);
          return;
        }
      }
      runtime.tailText = drained.slice(-400);
    }
    // Keep watching for a while: a shell that is slow to paint its prompt can
    // still repaint the one that is already there.
    runtime.promptText = pending.promptBefore;
    runtime.repaintGuardUntil = nowMs() + INJECTION_REPAINT_GUARD_MS;
    this.emitUpdate(runtime);
    // A metadata probe may have held the shell when the cwd timer fired.
    // The input revision keeps a cwd probe from scheduling another copy of itself.
    this.scheduleCwdRefresh(runtime);
    this.wakeShellWaiters(runtime);
  }

  private interruptHiddenInjection(pending: PendingInjection, reason: string, timedOut: boolean): void {
    if (pending.interrupted) return;
    pending.interrupted = true;
    pending.resolve({ code: null, stdout: '', stderr: reason, timedOut });
  }

  /**
   * Throws an injection away, without showing anything it captured.
   *
   * Used when the typed line can no longer be trusted to be answered by a
   * shell: the user took the line over, or the line itself was read by a login
   * prompt. The captured text is the app's own noise and is dropped — but the
   * tail goes with it. A prompt the app saw *before* it typed may not be on
   * screen any more, and judging the shell idle from that is exactly what makes
   * the next attempt type into a password prompt.
   */
  private abortInjection(runtime: Runtime, reason: string, timedOut = true): void {
    const pending = runtime.injection;
    if (!pending) return;
    runtime.injection = null;
    clearTimeout(pending.timer);
    if (pending.drainTimer) clearTimeout(pending.drainTimer);
    pending.drainTimer = null;
    pending.settled = true;
    runtime.tailText = '';
    runtime.promptText = '';
    runtime.repaintGuardUntil = 0;
    runtime.restorePromptAfterProbe = false;
    runtime.promptAfterCommand = '';

    const end = pending.started ? pending.buffer.indexOf(pending.endMarker) : -1;
    const tail = end < 0 ? pending.buffer : pending.buffer.slice(0, end);
    if (pending.visible && pending.started) {
      this.streamCommandOutput(runtime, tail);
    }

    pending.resolve({
      code: null,
      stdout: pending.started ? stripAnsi(pending.captured.join('') + tail) : '',
      stderr: reason,
      timedOut,
    });
    if (!runtime.closed) this.emitUpdate(runtime);
    this.wakeShellWaiters(runtime);
  }

  /**
   * Writes text the app authored into one terminal.
   *
   * It travels the same two paths as real output — the rollback buffer and the
   * `session-output` event — so a command the agent ran is still on screen
   * after the tab is reopened. The prompt tracker is deliberately left alone:
   * `tailText` is what the probes judge the shell by, and an annotation the app
   * wrote itself is not something a shell said.
   */
  private pushDisplay(runtime: Runtime, text: string): void {
    if (!text) return;
    this.appendBuffer(runtime, text);
    this.options.emit({ type: 'session-output', id: runtime.info.id, data: text });
  }

  /** Coalesce bursts before sending them to the renderer and WebSocket clients. */
  private streamCommandOutput(runtime: Runtime, chunk: string): void {
    if (!chunk || runtime.closed) return;
    runtime.commandOutput += chunk;
    if (runtime.commandOutput.length >= COMMAND_OUTPUT_BATCH_SIZE) {
      this.flushCommandOutput(runtime);
    } else {
      runtime.commandOutputTimer ??= setTimeout(() => this.flushCommandOutput(runtime), COMMAND_OUTPUT_BATCH_MS);
    }
  }

  private flushCommandOutput(runtime: Runtime): void {
    if (runtime.commandOutputTimer) clearTimeout(runtime.commandOutputTimer);
    runtime.commandOutputTimer = null;
    const output = runtime.commandOutput;
    runtime.commandOutput = '';
    const start = output.startsWith('\n') && runtime.buffer.endsWith('\r') ? 1 : 0;
    this.pushDisplay(runtime, output.slice(0, start) + toDisplayLines(output.slice(start)));
  }

  private appendBuffer(runtime: Runtime, chunk: string): void {
    runtime.buffer += chunk;
    if (runtime.buffer.length > BUFFER_LIMIT) {
      runtime.buffer = runtime.buffer.slice(runtime.buffer.length - BUFFER_LIMIT);
    }
  }

  private handleExit(runtime: Runtime, code: number | null, error?: Error): void {
    if (error) runtime.info.metadata.os.probeError = error.message;
    this.finalize(runtime, code);
  }

  private finalize(runtime: Runtime, code: number | null, explicit = false): void {
    if (runtime.closed) {
      if (!explicit) return;
      this.runtimes.delete(runtime.info.id);
      this.options.emit({ type: 'session-closed', id: runtime.info.id, code: runtime.info.exitCode ?? null });
      return;
    }

    this.flushCommandOutput(runtime);
    runtime.closed = true;
    this.wakeShellWaiters(runtime);
    this.cancelCwdRefresh(runtime);
    runtime.info.status = code === 0 || code === null ? 'exited' : 'error';
    runtime.info.exitCode = code;
    // Nothing is typed into a tab that is gone.
    runtime.loginCommandsPending.length = 0;
    runtime.credential.reset();
    if (runtime.timer) clearTimeout(runtime.timer);
    this.invalidateProbe(runtime);
    this.abortInjection(runtime, 'the session ended', false);

    // A session that never connected (bad credentials, unreachable host, bad
    // key file) keeps its tab open so the reason stays visible in the UI and in
    // Session info, instead of vanishing after a toast.
    if (!runtime.everConnected && !explicit) {
      runtime.info.status = 'error';
      this.emitUpdate(runtime);
      return;
    }

    this.emitUpdate(runtime);
    this.options.emit({ type: 'session-closed', id: runtime.info.id, code });
    this.runtimes.delete(runtime.info.id);
  }

  private handleError(runtime: Runtime, message: string): void {
    runtime.info.status = 'error';
    runtime.info.metadata.os.probeError = message;
    this.options.emit({
      type: 'notice',
      notice: { level: 'error', key: 'error.connect', params: { message } },
    });
    this.emitUpdate(runtime);
  }

  /**
   * Applies what the terminal said to the chain.
   *
   * A typed line only *proposes* a move: it becomes `runtime.candidate`, and the
   * chain is not touched until the shell confirms it (see `trackPrompt`). Every
   * way an attempt can end without arriving — a refused password, a connection
   * that never opened, `Ctrl-C` — drops the candidate and leaves the chain
   * describing the place the user is still standing on.
   */
  private applySignals(
    runtime: Runtime,
    signals: NestedSignal[],
    prompt: ReturnType<typeof promptIdentity> = null,
  ): void {
    const chain = runtime.info.metadata.endpoint.chain;
    const previousHop = chain.at(-1);
    let changed = false;
    let machineChanged = false;
    let arrivingBanner = '';

    for (const signal of signals) {
      if (signal.type === 'push') {
        // Not a hop yet: the line was submitted, the login has not answered.
        runtime.candidate = signal.hop;
        runtime.bannerText = '';
        runtime.loginSignalAt = 0;
        runtime.loginTail = '';
      } else if (signal.type === 'escalation') {
        // What the machine may want a password for next: `sudo` asks about the
        // account already here, `su` about the one it switches to. Every
        // submitted line replaces this, so a `sudo` the user has moved on from
        // stops answering for whatever prompt turns up later.
        runtime.escalation = signal.via ? { via: signal.via, account: signal.account } : null;
      } else if (signal.type === 'failed' || signal.type === 'cancelled') {
        this.dropCandidate(runtime);
        runtime.escalation = null;
        // The login this password was typed for did not happen after all.
        runtime.credential.onAttemptFailed();
      } else if (signal.type === 'pop') {
        // An `exit` (or a closed connection) while a move is still in flight
        // means the move is what is being abandoned.
        if (runtime.candidate) {
          this.dropCandidate(runtime);
          continue;
        }
        // One departure is printed by every layer that took part in it, and the
        // copies land seconds apart on a slow link. Only the first may take a
        // hop; the rest describe the hop that is already gone.
        if (this.reportIsCounted(runtime, signal)) continue;
        const leaving = chain[chain.length - 1];
        if (signal.host && leaving) {
          const host = signal.host;
          const names = [leaving.access?.host, leaving.host, leaving.hostname, ...(leaving.identity?.ips ?? [])];
          if (names.some(Boolean) && !names.some((name) => name && namesAgree(name, host))) continue;
        }
        const update = popHop(chain);
        if (!update.changed) continue;
        this.noteDeparture(runtime, leaving);
        changed = true;
        if (update.machineChanged) machineChanged = true;
        runtime.info.metadata.endpoint.source = chain.length > 1 ? 'nested' : 'session';
      } else if (signal.type === 'title') {
        runtime.info.metadata.extra['terminal.title'] = signal.label;
        if (runtime.altScreen || (prompt && (!signal.host || !namesAgree(prompt.hostname, signal.host) ||
            (signal.username && prompt.username !== signal.username)))) continue;
        // The shell of the machine that was dialed is painting a title: the
        // candidate is where the user is.
        if (runtime.candidate && this.titleConfirms(runtime, signal)) {
          arrivingBanner = runtime.bannerText;
          const update = commitHop(chain, runtime.candidate, {
            source: 'osc-title',
            hostname: signal.host,
            username: signal.username,
          });
          this.dropCandidate(runtime);
          this.noteEntry(runtime);
          runtime.credential.onLanded();
          changed = changed || update.changed;
          if (update.machineChanged) machineChanged = true;
          runtime.info.metadata.endpoint.source = 'nested';
          runtime.info.metadata.extra['nested.at'] = String(nowMs());
          continue;
        }
        // An unrelated title is not permission to relabel the parent while a
        // login is still waiting for confirmation.
        if (runtime.candidate) continue;
        const current = chain.at(-1);
        const hostname = current?.hostname;
        if (signal.username && signal.host && hostname &&
            (namesAgree(hostname, signal.host)
              ? current?.identity?.user && current.identity.user !== signal.username
              : this.recentLogin(runtime))) {
          this.applyPromptIdentity(runtime, signal.username, signal.host, 'osc-title');
          continue;
        }
        const update = adoptTitle(chain, signal);
        changed = changed || update.changed;
        // A shell paints its title when it is ready for input, and a login is the
        // one moment another machine's own name appears there. The line that got
        // the user in may have been recalled from history or completed by the
        // line editor, leaving the app with nothing to read — and a `PS1` without
        // `\u@\h` paints no prompt the chain could follow either. The title names
        // the account, which is all the desk needs to know a login landed.
        if (signal.username) {
          runtime.credential.onLanded({ username: signal.username, host: signal.host ?? '' });
        }
      }
    }

    if (!changed) {
      this.emitUpdate(runtime);
      return;
    }
    const moved = chain.at(-1) !== previousHop;
    if (machineChanged || moved) this.forgetHostData(runtime);
    this.recomputeEndpoint(runtime);
    if (arrivingBanner) this.collectBanner(runtime, arrivingBanner);
    this.emitMetadata(runtime);
    // A nested login means the side channel no longer describes where the user
    // is: ask the shell itself, once, without them noticing.
    if (machineChanged || moved) this.scheduleProbe(runtime, SHELL_PROBE_DELAY_MS);
  }

  /**
   * True when a title names the machine the typed line was aiming at.
   *
   * The shell repaints its title after a login, and a machine that never
   * answered never gets that far — which is exactly what makes this evidence.
   */
  private titleConfirms(runtime: Runtime, signal: { host?: string; username?: string }): boolean {
    if (!runtime.candidate || !signal.host) return false;
    const current = runtime.info.metadata.endpoint.chain.at(-1);
    if (runtime.candidate.sameHost &&
        (!signal.username || (current?.hostname && !namesAgree(current.hostname, signal.host)))) {
      return false;
    }
    const mappedLogin = this.recentLogin(runtime) &&
      !runtime.candidate.sameHost && signal.username &&
      (!current?.hostname || !namesAgree(current.hostname, signal.host)) &&
      ['ssh', 'mosh', 'telnet'].includes(runtime.candidate.access?.method ?? '');
    if (mappedLogin) return true;
    if (!runtime.candidate.sameHost && current?.hostname && namesAgree(current.hostname, signal.host)) return false;
    return candidateMatches(runtime.candidate, {
      username: signal.username ?? runtime.candidate.username ?? '',
      hostname: signal.host,
    });
  }

  /** True when a printed report describes a departure that is already counted. */
  private reportIsCounted(runtime: Runtime, signal: { origin: 'typed' | 'printed'; host?: string }): boolean {
    if (signal.origin !== 'printed') return false;
    const last = runtime.lastDeparture;
    if (!last) return false;
    const since = nowMs() - last.at;
    if (!signal.host) return since < POP_EPISODE_MS;
    // A late copy names the machine the user just left; the hop being stood on
    // now is described by other reports, if there is one.
    const names = [last.host, last.hostname].filter((name): name is string => Boolean(name));
    return since < POP_REPORT_LATE_MS && names.some((name) => namesAgree(name, signal.host as string));
  }

  /** Remembers the hop that was just dropped, so its late reports are recognised. */
  private noteDeparture(runtime: Runtime, hop: SessionHop | undefined): void {
    if (!hop) return;
    runtime.lastDeparture = { at: nowMs(), host: hop.host, hostname: hop.hostname };
    runtime.detector.leftHop();
  }

  private noteEntry(runtime: Runtime): void {
    runtime.lastDeparture = null;
    runtime.detector.enteredHop();
  }

  /**
   * Forgets a move that was typed but never confirmed.
   *
   * Nothing about the chain changes: it never held that hop.
   */
  private dropCandidate(runtime: Runtime): void {
    runtime.candidate = null;
    runtime.loginSignalAt = 0;
    runtime.loginTail = '';
  }

  private recentLogin(runtime: Runtime): boolean {
    return runtime.loginSignalAt > 0 && nowMs() - runtime.loginSignalAt < LOGIN_SIGNAL_TTL_MS;
  }

  /**
   * Invalidates the previous shell's probe and banner. Each hop keeps its own
   * identity so returning to an earlier shell can restore its known facts.
   */
  private forgetHostData(runtime: Runtime): void {
    runtime.info.metadata.os = {};
    runtime.info.probe.lastAt = undefined;
    runtime.info.probe.lastError = undefined;
    runtime.info.probe.channel = undefined;
    delete runtime.info.metadata.extra['probe.via'];
    runtime.bannerText = '';
    for (const key of Object.keys(runtime.info.metadata.extra)) {
      if (key.startsWith('banner.')) delete runtime.info.metadata.extra[key];
    }
    this.invalidateProbe(runtime);
  }

  /** Mirrors the top of the chain onto the endpoint the panel reads. */
  private recomputeEndpoint(runtime: Runtime): void {
    const endpoint = runtime.info.metadata.endpoint;
    const next = endpointFromChain(endpoint.chain);
    if (!next) return;
    endpoint.displayName = next.displayName;
    endpoint.host = next.host;
    endpoint.hostname = next.hostname;
    endpoint.port = next.port;
    endpoint.username = next.username;
    const identity = endpoint.chain.at(-1)?.identity;
    if (identity) {
      const { source, observedAt: _observedAt, ...facts } = identity;
      runtime.info.metadata.os = { ...facts, ips: facts.ips?.slice() };
      runtime.info.probe.lastAt = facts.probedAt;
      if (source === 'shell') runtime.info.probe.channel = 'shell';
    } else if (endpoint.chain.length > 1) {
      runtime.info.metadata.os = {};
    }
    endpoint.source = endpoint.chain.length > 1 ? 'nested' :
      identity?.source === 'probe' || identity?.source === 'shell' ? 'probe' :
      identity?.source === 'osc-title' ? 'osc-title' : 'session';
    if (!runtime.titleLocked) runtime.info.title = next.displayName;
  }

  /**
   * Gives the hop the user is on the address the machine reported about itself.
   *
   * Nothing else would ever fill it in: a nested login `ssh node-01` names
   * no address, and the probe that learns one describes the machine the user is
   * standing on right now — the moment to write it down is before the chain
   * moves on and that data is dropped.
   */
  private adoptCurrentAddress(runtime: Runtime, source: 'shell' | 'banner'): void {
    const hop = runtime.info.metadata.endpoint.chain.at(-1);
    if (hop) recordHostIdentity(hop, runtime.info.metadata.os, source);
    const update = adoptAddress(runtime.info.metadata.endpoint.chain, runtime.info.metadata.os);
    if (update.changed || hop?.identity) this.recomputeEndpoint(runtime);
  }

  /**
   * Follows the `user@host` of the prompt that is on screen.
   *
   * This is where a typed move becomes real, and where it stops being real:
   *
   *   - the same prompt painting again means the shell is still where it was, so
   *     a move that has not been confirmed by now never happened (`Ctrl-C` at a
   *     password, a login that was refused, a connection that dropped);
   *   - a different prompt is read by `adoptPrompt()`: it confirms the typed
   *     move, steps back out of a hop, or names a machine a banner announced.
   *
   * A nested login the typed line never reported — a command the app typed
   * itself, a paste the detector split, a keystroke lost in an injection — still
   * shows up through the second rule.
   */
  private trackPrompt(runtime: Runtime, identity: ReturnType<typeof promptIdentity>): void {
    if (!identity) {
      const candidate = runtime.candidate;
      if (candidate && /^(?:PS\s+)?[a-z]:[\\/][^>\r\n]*>\s*$/i.test(promptOnScreen(runtime.tailText))) {
        this.dropCandidate(runtime);
        runtime.credential.onAttemptFailed();
        return;
      }
      if (candidate && !candidate.sameHost && this.recentLogin(runtime) &&
          /^[$#%>]$/.test(promptOnScreen(runtime.tailText))) {
        const banner = runtime.bannerText;
        commitHop(runtime.info.metadata.endpoint.chain, candidate, { source: 'prompt' });
        this.dropCandidate(runtime);
        this.noteEntry(runtime);
        this.forgetHostData(runtime);
        this.recomputeEndpoint(runtime);
        this.collectBanner(runtime, banner);
        runtime.credential.onLanded();
        this.emitMetadata(runtime);
        this.scheduleProbe(runtime, SHELL_PROBE_DELAY_MS);
      }
      return;
    }
    const chain = runtime.info.metadata.endpoint.chain;
    const hop = chain.at(-1);
    const firstPrompt = !runtime.hasObservedPrompt;
    runtime.hasObservedPrompt = true;
    // A generic parent prompt may have followed a logout. Compare with the
    // active hop rather than the last prompt that happened to name an account.
    if (!firstPrompt && hop?.hostname && namesAgree(hop.hostname, identity.hostname) &&
        hop.username === identity.username) {
      if (runtime.candidate) this.dropCandidate(runtime);
      return;
    }

    const localWindowsLogin = runtime.info.kind === 'local' && !runtime.backend?.posixShell && runtime.hasSubmittedCommand;
    if (firstPrompt && chain.length === 1 && !localWindowsLogin &&
        (runtime.info.kind !== 'ssh' || !runtime.hasSubmittedCommand)) {
      if (runtime.candidate) {
        this.applyPromptIdentity(runtime, identity.username, identity.hostname);
      } else {
        if (hop) {
          // The first prompt can name the asset behind an SSO gateway. It is
          // the first observed shell before any command was submitted.
          const old = runtime.info.metadata.os;
          if ((old.hostname && !namesAgree(old.hostname, identity.hostname)) ||
              (old.user && old.user !== identity.username)) this.forgetHostData(runtime);
          recordHostIdentity(hop, { hostname: identity.hostname, user: identity.username }, 'prompt');
          this.recomputeEndpoint(runtime);
          this.emitMetadata(runtime);
          if (this.needsShellProbe(runtime)) this.scheduleProbe(runtime, SHELL_PROBE_DELAY_MS);
        }
      }
      runtime.loginSignalAt = 0;
      // The chain has nothing to follow: a local tab's own prompt names no
      // account, so the first `user@host` prompt painted in one is the login
      // that was just typed, and a session that opened on a machine has told the
      // chain about it already. Either way the login did happen, and a password
      // typed at the prompt it asked is worth offering to keep — the desk holds
      // it until a prompt says somebody got in, and this is that prompt.
      runtime.credential.onLanded({ username: identity.username, host: identity.hostname });
      return;
    }
    // Another shell is painting its prompt: whatever was typed at the prompt
    // that just went away was answered by a login that got through. The chain
    // may not follow it — a command recalled from history leaves nothing for the
    // detector to read — but the login happened, so the password is worth
    // offering to keep.
    runtime.credential.onLanded({ username: identity.username, host: identity.hostname });
    this.applyPromptIdentity(runtime, identity.username, identity.hostname);
  }

  /**
   * Applies the `user@host` of the prompt on screen to the chain.
   *
   * The decision itself is `adoptPrompt()`; what happens here is only the
   * consequence: a move that changes machine throws away what the probe learned
   * about the one just left and asks the new one, once, in the background.
   */
  private applyPromptIdentity(
    runtime: Runtime, username: string, hostname: string, source: 'prompt' | 'osc-title' = 'prompt',
  ): void {
    if (!this.options.getSettings().probe.nestedDetection) return;
    const loggedIn = this.recentLogin(runtime);
    const arrivingBanner = runtime.candidate || loggedIn ? runtime.bannerText : '';
    const chain = runtime.info.metadata.endpoint.chain;
    const previousHop = chain.at(-1);
    const update = adoptPrompt(
      chain,
      { username, hostname, at: nowMs(), ttlMs: LOGIN_SIGNAL_TTL_MS },
      { loggedIn, candidate: runtime.candidate, source },
    );
    if (update.move === 'none') return;
    if (update.move === 'back') this.noteDeparture(runtime, previousHop);
    if (update.move === 'entered' || update.move === 'switched' || update.move === 'moved') this.noteEntry(runtime);
    if (update.move === 'entered' || update.move === 'cancelled') this.dropCandidate(runtime);
    if (loggedIn) runtime.loginSignalAt = 0;
    if (update.machineChanged || update.move === 'entered' || update.move === 'switched' || update.move === 'back') {
      this.forgetHostData(runtime);
      runtime.info.metadata.endpoint.source = 'nested';
      runtime.info.metadata.extra['nested.at'] = String(nowMs());
    }
    this.recomputeEndpoint(runtime);
    if ((update.move === 'entered' || update.move === 'moved') && arrivingBanner) this.collectBanner(runtime, arrivingBanner);
    // A login that just landed is the one moment a typed password can be known
    // to be the right one: this is where keeping it gets asked.
    runtime.credential.onLanded();
    this.emitMetadata(runtime);
    if (update.machineChanged || update.move === 'entered' || update.move === 'switched' || update.move === 'back') {
      this.scheduleProbe(runtime, SHELL_PROBE_DELAY_MS);
    }
  }

  /**
   * Collects what the current host printed about itself.
   *
   * The shell probe answers precisely, but it needs a quiet shell that can be
   * typed into. This path costs nothing at all and covers the rest: a host with
   * `Banner none`, a session that cannot be typed into, a probe that never got
   * its moment — and it is what notices a login banner at all.
   */
  private collectBanner(runtime: Runtime, chunk: string): void {
    runtime.bannerText = `${runtime.bannerText}${chunk}`.slice(-8000);
    // Only startup output can identify the initial host. After input, a banner
    // may come from an alias, a recalled SSH command, or a login whose prompt
    // has not arrived yet, even when nested detection is disabled. Keep the
    // text for a confirmed nested hop, but never apply it to the initial hop.
    if ((runtime.info.kind === 'ssh' || !runtime.backend?.posixShell) && runtime.info.metadata.endpoint.chain.length === 1 &&
        runtime.hasSubmittedCommand) return;
    // Until the login lands, its MOTD belongs to the candidate, not the parent.
    if (runtime.candidate) return;
    if (this.recentLogin(runtime) && runtime.hasObservedPrompt && !promptIdentity(runtime.tailText)) return;
    if (!BANNER_HINT.test(chunk)) return;

    const facts = parseLoginBanner(runtime.bannerText);
    const known = Object.keys(facts.os).length > 0 || Object.keys(facts.extra).length > 0;
    if (!known) return;

    const hop = runtime.info.metadata.endpoint.chain.at(-1);
    if (!hop || !recordHostIdentity(hop, facts.os, 'banner')) return;
    runtime.info.metadata.os = { ...runtime.info.metadata.os, ...facts.os };
    runtime.info.metadata.extra = { ...runtime.info.metadata.extra, ...facts.extra };
    this.adoptCurrentAddress(runtime, 'banner');
    if (runtime.info.metadata.extra['probe.via'] !== 'shell') {
      runtime.info.metadata.extra['probe.via'] = 'banner';
    }
    this.emitMetadata(runtime);
  }

  /** Invalidate results before a different shell can become active. */
  private invalidateProbe(runtime: Runtime): void {
    if (runtime.timer) clearTimeout(runtime.timer);
    runtime.timer = null;
    const previous = runtime.probeRun;
    runtime.probeRun = null;
    previous?.controller.abort();
    runtime.info.probe.running = false;
    runtime.probeFailures = 0;
  }

  private scheduleProbe(runtime: Runtime, delayMs: number): void {
    if (runtime.timer) clearTimeout(runtime.timer);
    if (runtime.closed || !runtime.info.probe.enabled) return;
    runtime.timer = setTimeout(() => {
      runtime.timer = null;
      void this.refreshProbe(runtime);
    }, Math.max(200, delayMs));
  }

  /** Manual and automatic refreshes join the same request for the active hop. */
  private refreshProbe(runtime: Runtime): Promise<void> {
    if (runtime.probeRun) return runtime.probeRun.promise;
    if (runtime.timer) clearTimeout(runtime.timer);
    runtime.timer = null;
    const hop = runtime.info.metadata.endpoint.chain.at(-1);
    const controller = new AbortController();
    const isCurrent = () => !runtime.closed && !controller.signal.aborted &&
      runtime.info.metadata.endpoint.chain.at(-1) === hop;
    runtime.info.probe.running = true;
    const promise = this.runProbe(runtime, hop, controller.signal, isCurrent).catch((error: unknown) => {
      if (isCurrent()) this.probeFailed(runtime, error instanceof Error ? error.message : String(error));
    }).finally(() => {
      if (!isCurrent() || runtime.probeRun?.controller !== controller) return;
      runtime.probeRun = null;
      runtime.info.probe.running = false;
      this.emitMetadata(runtime);
      if (!runtime.info.probe.enabled) return;
      if (this.needsShellProbe(runtime)) {
        if (runtime.probeFailures > 0 && runtime.probeFailures <= SHELL_PROBE_MAX_TOTAL) {
          const delay = runtime.probeFailures <= SHELL_PROBE_MAX_ATTEMPTS
            ? SHELL_PROBE_RETRY_MS * runtime.probeFailures : SHELL_PROBE_SLOW_RETRY_MS;
          this.scheduleProbe(runtime, delay);
        }
      } else {
        const delay = runtime.probeFailures > 0 && runtime.probeFailures < 4
          ? 2000 * runtime.probeFailures : runtime.info.probe.intervalMs;
        this.scheduleProbe(runtime, delay);
      }
    });
    runtime.probeRun = { controller, promise };
    this.emitUpdate(runtime);
    return promise;
  }

  private async runProbe(
    runtime: Runtime,
    hop: SessionHop | undefined,
    signal: AbortSignal,
    isCurrent: () => boolean,
  ): Promise<void> {
    const backend = runtime.backend;
    if (!backend || runtime.info.status !== 'connected') {
      this.probeFailed(runtime, 'sessionInfo.reason.notConnected');
      return;
    }
    if (runtime.candidate) {
      this.probeFailed(runtime, 'sessionInfo.reason.loginPending');
      return;
    }

    if (!this.needsShellProbe(runtime)) {
      if (runtime.info.kind === 'local' && this.options.platform === 'win32' && backend.probe) {
        const info = await backend.probe();
        if (!isCurrent() || runtime.candidate || this.needsShellProbe(runtime)) return;
        if (!probeLooksValid(info)) {
          this.probeFailed(runtime, 'sessionInfo.reason.noNativeData');
          return;
        }
        // Local OS APIs are authoritative; a title like C:\\Users is not.
        if (hop) {
          hop.identity = undefined;
          hop.hostname = undefined;
        }
        runtime.info.metadata.os = info;
        runtime.info.probe.channel = 'native';
        this.updateEndpointFromProbe(runtime);
        this.probeSucceeded(runtime);
        return;
      }
      let error = 'sessionInfo.reason.noProbeData';
      for (const shell of this.probeAttempts(runtime)) {
        const result = await backend.exec(shell === 'posix' ? posixProbeScript() : windowsProbeScript(), {
          shell, timeoutMs: 15_000, signal,
        });
        if (!isCurrent()) return;
        if (runtime.candidate || this.needsShellProbe(runtime)) break;
        const info = parseProbeOutput(result.stdout);
        if (result.timedOut || !probeLooksValid(info)) {
          error = result.stderr || error;
          continue;
        }
        // A gateway can send exec requests to a different machine than the PTY.
        if (runtime.info.kind === 'ssh' && hop?.identity && (
          (hop.identity.hostname && info.hostname && !namesAgree(hop.identity.hostname, info.hostname)) ||
          (hop.identity.user && info.user && hop.identity.user !== info.user)
        )) {
          runtime.info.metadata.extra['probe.sideChannelMismatch'] = 'true';
          break;
        }
        runtime.info.metadata.os = { ...runtime.info.metadata.os, ...info, probeError: undefined };
        runtime.info.probe.channel = runtime.info.kind === 'ssh' ? 'exec-channel' : 'child';
        this.updateEndpointFromProbe(runtime);
        this.probeSucceeded(runtime);
        return;
      }
      if (!this.needsShellProbe(runtime)) {
        this.probeFailed(runtime, runtime.candidate ? 'sessionInfo.reason.loginInProgress' : error);
        return;
      }
    }

    if (!this.currentShellIsPosix(runtime) || runtime.candidate) {
      this.probeFailed(runtime, 'sessionInfo.reason.shellNotProbed');
      return;
    }
    const result = await this.execViaShell(runtime.info.id, posixProbeScript(), 8000, {
      signal, waitForProbeDrain: true,
    });
    if (!isCurrent()) return;
    if (runtime.candidate) {
      this.probeFailed(runtime, 'sessionInfo.reason.terminalChanged');
      return;
    }
    const info = parseProbeOutput(result.stdout);
    if (result.timedOut || result.code !== 0 || !probeLooksValid(info)) {
      this.probeFailed(runtime, result.stderr || 'sessionInfo.reason.noProbeData');
      return;
    }
    runtime.info.metadata.os = { ...info };
    this.adoptCurrentAddress(runtime, 'shell');
    runtime.info.metadata.extra['probe.via'] = 'shell';
    runtime.info.probe.channel = 'shell';
    this.probeSucceeded(runtime);
  }

  private probeSucceeded(runtime: Runtime): void {
    delete runtime.info.metadata.os.probeError;
    runtime.info.probe.lastAt = runtime.info.metadata.os.probedAt;
    runtime.info.probe.lastError = undefined;
    runtime.probeFailures = 0;
  }

  private probeFailed(runtime: Runtime, reason: string): void {
    runtime.info.probe.lastError = reason;
    runtime.info.metadata.os.probeError = reason;
    runtime.probeFailures += 1;
  }

  /**
   * Which interpreters may run the probe for this session.
   *
   * A WSL or SSH session must never fall back to the host's PowerShell: that
   * would label a Linux box with the Windows machine's metadata.
   */
  private probeAttempts(runtime: Runtime): Array<'posix' | 'powershell'> {
    if (runtime.info.kind === 'wsl') return ['posix'];
    if (runtime.info.kind === 'ssh') return ['posix', 'powershell'];
    const knownWindows =
      runtime.info.metadata.os.os?.toLowerCase().includes('windows') === true ||
      runtime.info.metadata.os.kernel?.toLowerCase().includes('windows') === true;
    if (this.options.platform === 'win32' || knownWindows) return ['powershell', 'posix'];
    return ['posix'];
  }

  /** Forces a full repaint of the terminal, which re-draws the shell prompt. */
  private nudgeRepaint(runtime: Runtime, delayMs: number, startup = false): void {
    setTimeout(() => {
      // This is only for a missing startup prompt. Resizing after the user has
      // started SSH can replay a whole ConPTY screen, including hidden probes.
      if (runtime.closed || (startup && (runtime.hasSubmittedCommand || runtime.pendingInput || runtime.injection ||
          looksLikePromptTail(runtime.tailText)))) return;
      const { cols, rows } = runtime.info;
      try {
        runtime.backend?.resize(Math.max(2, cols - 1), rows);
        setTimeout(() => {
          if (!runtime.closed) runtime.backend?.resize(cols, rows);
        }, 120);
      } catch {
        // A pty that refuses a resize has nothing to repaint.
      }
    }, delayMs);
  }

  /**
   * Names the first hop with what the probe learned.
   *
   * The observed host names the session, including SSH sessions whose ingress
   * is an SSO gateway. The dialed tuple is retained separately in `access`.
   */
  private updateEndpointFromProbe(runtime: Runtime): void {
    const { os } = runtime.info.metadata;
    const { chain } = runtime.info.metadata.endpoint;
    const base = chain[0];
    if (!base || chain.length > 1) return;
    recordHostIdentity(base, os, 'probe');
    adoptAddress(chain, os);
    base.detectedBy = 'probe';
    this.recomputeEndpoint(runtime);
  }

  /** External SSH launchers and mapped accounts may expose a gateway exec channel. */
  private needsShellProbe(runtime: Runtime): boolean {
    const chain = runtime.info.metadata.endpoint.chain;
    if (chain.length > 1) return true;
    const hop = chain[0];
    if (runtime.info.kind !== 'ssh' || !hop) return false;
    return this.hasMismatchedExecIdentity(runtime) || (hop.access?.via !== 'ui' && hop.access?.via !== undefined);
  }

  private hasMismatchedExecIdentity(runtime: Runtime): boolean {
    const hop = runtime.info.metadata.endpoint.chain[0];
    return runtime.info.kind === 'ssh' && !!hop &&
      (runtime.info.metadata.extra['probe.sideChannelMismatch'] === 'true' ||
      (!!hop.identity?.user && !!hop.access?.username && hop.identity.user !== hop.access.username));
  }

  private flushInitialCommand(runtime: Runtime): void {
    const command = runtime.initialCommandPending;
    if (!command) return;
    runtime.initialCommandPending = null;
    setTimeout(() => {
      if (runtime.closed) return;
      // Route it like a typed line: a bastion `-newtab "ssh …"` command can move
      // the session, and the detector has to see it.
      this.write(runtime.info.id, `${command}\r`);
    }, 400);
  }

  /**
   * Types the saved login commands into the shell, one line at a time.
   *
   * A login command is the user's own instruction for a machine they just
   * reached, so each line travels the path a typed line travels — `write()`,
   * the nested-login detector, the display — and only the timing is the app's
   * idea: a line waits for the previous one to stop printing, because a command
   * that is still running has not finished with the shell yet.
   *
   * Two things stop the queue: the tab going away, and a shell that is asking a
   * question (`password:`, `[y/n]`). The next line typed into one of those would
   * answer it with a command, which is the one thing an app must never do.
   */
  private flushLoginCommands(runtime: Runtime, index = 0): void {
    if (runtime.closed || index >= runtime.loginCommandsPending.length) return;
    const startedAt = nowMs();
    const send = () => {
      const queue = runtime.loginCommandsPending;
      if (runtime.closed || index >= queue.length) return;
      if (looksLikeCredentialPrompt(runtime.tailText)) {
        queue.length = 0;
        return;
      }
      const quietFor = nowMs() - runtime.lastOutputAt;
      if (quietFor < LOGIN_COMMAND_QUIET_MS && nowMs() - startedAt < LOGIN_COMMAND_QUIET_MAX_MS) {
        setTimeout(send, 100);
        return;
      }
      this.write(runtime.info.id, `${queue[index]}\r`);
      setTimeout(() => this.flushLoginCommands(runtime, index + 1), LOGIN_COMMAND_STEP_MS);
    };
    // The shell paints its prompt before anything may be typed over it.
    setTimeout(send, index === 0 ? LOGIN_COMMAND_FIRST_DELAY_MS : 0);
  }

  /**
   * True when a line may be typed into the shell without answering anything.
   *
   * Four ways for it to be false, and every one of them has been the difference
   * between a probe and a password:
   *
   *  - a full-screen program owns the screen;
   *  - the user has a half-typed line in front of the cursor;
   *  - the shell is waiting for an answer (`password:`, `(yes/no/…)`), which
   *    nothing echoes and which the app must never supply;
   *  - a submitted line has not yet returned fresh prompt output.
   *
   * The tail has to be prompt-shaped and non-empty, which is also what a stale
   * tail cannot be: `abortInjection()` clears it on purpose.
   */
  private injectionSafe(runtime: Runtime): boolean {
    if (runtime.closed) return false;
    if (runtime.altScreen) return false;
    if (runtime.pendingInput.length > 0) return false;
    if (runtime.injection) return false;
    if (runtime.awaitingLineBreak) return false;
    if (!looksLikePromptTail(runtime.tailText)) return false;
    if (looksLikeCredentialPrompt(runtime.tailText)) return false;
    return true;
  }

  private wakeShellWaiters(runtime: Runtime): void {
    for (const wake of runtime.shellWaiters) wake();
  }

  private waitForIdle(
    runtime: Runtime,
    deadline: number,
    inputVersion: number,
    hop: SessionHop | undefined,
    { signal, visible }: ShellInjectionOptions,
  ): Promise<boolean> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout;
      const finish = (ready: boolean) => {
        clearTimeout(timer);
        runtime.shellWaiters.delete(check);
        signal?.removeEventListener('abort', check);
        resolve(ready);
      };
      const check = () => {
        clearTimeout(timer);
        const now = nowMs();
        if (now >= deadline || signal?.aborted || runtime.closed || runtime.inputVersion !== inputVersion ||
            runtime.candidate || runtime.info.metadata.endpoint.chain.at(-1) !== hop ||
            (!visible && runtime.visibleShellWaiters > 0)) {
          finish(false);
          return;
        }
        let nextCheck = deadline;
        if (this.injectionSafe(runtime)) {
          const confirmedPrompt = visible && runtime.promptAfterCommand &&
            promptOnScreen(runtime.tailText) === runtime.promptAfterCommand;
          const quietAt = runtime.lastOutputAt + SHELL_IDLE_QUIET_MS;
          if (confirmedPrompt || now >= quietAt) {
            finish(true);
            return;
          }
          nextCheck = Math.min(nextCheck, quietAt);
        }
        timer = setTimeout(check, nextCheck - now);
      };
      runtime.shellWaiters.add(check);
      signal?.addEventListener('abort', check, { once: true });
      check();
    });
  }

  /**
   * Reads the directory the shell prints about itself.
   *
   * A sequence split across two chunks is kept as a tail and looked at again
   * with the next one, because a lost OSC 7 is a panel that silently stops
   * following. Only a change is announced: `cd` inside a loop must not turn
   * into a flood of session updates.
   */
  private trackCwd(runtime: Runtime, chunk: string): void {
    const combined = `${runtime.oscScan}${chunk}`;
    const start = combined.lastIndexOf('\x1b]');
    const end = Math.max(combined.lastIndexOf('\x07'), combined.lastIndexOf('\x1b\\'));
    runtime.oscScan = start > end && combined.length - start < 2048 ? combined.slice(start) : '';

    // A nested shell's paths belong to another machine, not this file channel.
    if (runtime.info.metadata.endpoint.chain.length > 1 || runtime.candidate) return;

    let next: string | null = null;
    for (const match of combined.matchAll(OSC_CWD)) {
      const raw = match[1] ?? match[2];
      if (!raw) continue;
      const value = match[1] === undefined ? raw.trim() : decodeCwd(raw);
      if (value) next = value;
    }
    if (!next) {
      // No shell integration: a Windows prompt still names its directory.
      next = WINDOWS_PROMPT.exec(promptOnScreen(runtime.tailText))?.[1]?.trim() ?? null;
    }
    if (!next) return;
    runtime.cwdReportedVersion = runtime.inputVersion;
    if (next === runtime.cwd) return;
    runtime.cwd = next;
    this.emitUpdate(runtime);
  }
}
