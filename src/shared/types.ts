/**
 * Shared contract between the Electron main process (session host), the preload
 * bridge, the renderer UI and the local control API.
 *
 * Everything an agent or an external tool can observe about a session lives here.
 */

// Type-only, and one-directional at runtime: `agents.ts` owns the catalog data,
// this file owns the shapes everything else passes around.
import type { AgentCliDetection } from './agents';

export type Locale = 'zh' | 'en';
export type ThemeMode = 'system' | 'light' | 'dark';
export type PlatformOs = 'win32' | 'darwin' | 'linux';

/* ------------------------------------------------------------------ sessions */

export type SessionKind = 'local' | 'wsl' | 'ssh';
export type SessionStatus = 'connecting' | 'connected' | 'exited' | 'error';

export type HostKeyPolicy = 'accept-new' | 'strict' | 'insecure';

/** The listener is local in local mode, and on the SSH server in remote mode. */
export interface SshPortForward {
  mode: 'local' | 'remote';
  bindHost: string;
  bindPort: number;
  targetHost: string;
  targetPort: number;
}

export type SshAuth =
  | { type: 'password'; password: string }
  | { type: 'key'; privateKeyPath: string; passphrase?: string }
  | { type: 'agent' }
  | { type: 'none' };

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  auth: SshAuth;
  hostKeyPolicy: HostKeyPolicy;
}

/**
 * Letting a host without internet reach it through this machine.
 *
 * The app runs a small HTTP proxy on the Mac and asks the SSH server to listen
 * on `127.0.0.1` and hand every connection back over the session that is already
 * open. The remote shell is then told about that port with the usual `http_proxy`
 * variables, so tools that read them start working without a second login and
 * without the server itself being able to reach anything.
 */
export interface RemoteProxySettings {
  enabled: boolean;
  /** Where the built-in proxy listens on this machine; 0 lets the app pick. */
  localPort: number;
  /** Where the SSH server listens; 0 lets the app pick, 9999 is the habit. */
  remotePort: number;
  /** Upstream the built-in proxy dials, when this machine needs one too (e.g. Clash). */
  upstream?: string;
  /** Type the proxy variables into the shell once the login is up. */
  injectEnv: boolean;
  /**
   * The shell on the far side, which decides the syntax of that line: `export`
   * on Linux/macOS, `$env:` in PowerShell, `set` in cmd. `auto` reads it from
   * what the session learned about the host, and assumes POSIX when it has not
   * learned anything yet.
   */
  shell: RemoteShell;
}

/** Where the proxy variables are written. `auto` means "ask the session". */
export type RemoteShell = 'auto' | 'posix' | 'powershell' | 'cmd';

/** What the tab can say about the tunnel right now. */
export interface RemoteProxyState {
  state: 'starting' | 'on' | 'failed';
  localPort?: number;
  remotePort?: number;
  /** Why it failed, for the toast and the chip. */
  detail?: string;
}

/** How a session came into existence. Used by the UI and by the audit trail. */
export type SessionOrigin =
  | { type: 'ui' }
  | { type: 'cli'; raw: string; via: 'newtab' | 'xshell' | 'url' | 'native' }
  | { type: 'api' };

export interface SessionSpecLocal {
  kind: 'local';
  profileId: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface SessionSpecWsl {
  kind: 'wsl';
  distribution: string;
  cwd?: string;
}

export interface SessionSpecSsh {
  kind: 'ssh';
  target: SshTarget;
  portForwards?: SshPortForward[];
  /** Commands typed into the shell, in order, once the login is up. */
  loginCommands?: string[];
  /** The reverse tunnel that lends this machine's network to the host. */
  remoteProxy?: RemoteProxySettings;
}

export type SessionSpecBody = SessionSpecLocal | SessionSpecWsl | SessionSpecSsh;

export type SessionSpec = SessionSpecBody & {
  /** Tab title override. Falls back to the endpoint display name. */
  title?: string;
  /** Run once the session is up (used by bastion invocations and the API). */
  initialCommand?: string;
  origin?: SessionOrigin;
};

/**
 * What came back from asking a host to open a connection and closing it again.
 * The editor's "test" button reads this and nothing else: no session, no tab.
 */
export type ConnectionTestResult = { ok: true } | { ok: false; error: string };

/* ---------------------------------------------------------------- metadata */

/**
 * One hop in the session's location chain. The first hop is the machine the
 * session was opened on; later hops are detected nested logins (`ssh inner-host`
 * typed inside the session).
 */
export interface SessionAccess {
  method: 'local' | 'wsl' | 'ssh' | 'mosh' | 'telnet' | 'su' | 'sudo' | 'unknown';
  /** Allowlisted launch mechanism, never the raw command/URL or credentials. */
  via: 'ui' | 'api' | 'newtab' | 'xshell' | 'url' | 'native' | 'command' | 'observed';
  host?: string;
  port?: number;
  username?: string;
  distribution?: string;
}

export interface SessionHostIdentity extends OsInfo {
  source: 'prompt' | 'osc-title' | 'banner' | 'probe' | 'shell';
  observedAt: number;
}

export interface SessionHop {
  /** Original ingress, retained even when a gateway maps to another user/host. */
  access?: SessionAccess;
  /** Facts reported by this hop, retained after the user moves to another hop. */
  identity?: SessionHostIdentity;
  label: string;
  /**
   * The address this hop is reached at (`198.18.0.5`, or the name typed into
   * `ssh`). A title or a prompt may reveal the name the machine calls itself,
   * but that name never replaces the address. A hop that was dialed by name
   * gets the address the machine reports about itself once the probe or the
   * login banner learns it; the name then stays in `hostname`.
   */
  host?: string;
  /** The name the machine uses for itself (`hostname`, OSC title, prompt). */
  hostname?: string;
  username?: string;
  port?: number;
  /**
   * The hop stays on the same machine and only changes the user (`su`,
   * `sudo -i`). Address, port and everything the probe learned still apply.
   */
  sameHost?: boolean;
  /** What made us believe this hop exists. */
  detectedBy: 'session' | 'osc-title' | 'command-line' | 'prompt' | 'probe';
  confidence: 'high' | 'medium' | 'low';
  at: number;
}

export interface SessionEndpoint {
  kind: SessionKind;
  /** Effective display name: `root@198.18.0.5`, `Ubuntu`, `PowerShell`. */
  displayName: string;
  host?: string;
  port?: number;
  username?: string;
  distribution?: string;
  /** Where the current top-of-chain information came from. */
  source: 'session' | 'probe' | 'nested' | 'osc-title';
  /** Name the current machine uses for itself, when something revealed it. */
  hostname?: string;
  chain: SessionHop[];
}

export type OsInfoField = 'hostname' | 'fqdn' | 'os' | 'osVersion' | 'kernel' | 'arch' |
  'user' | 'shell' | 'uptimeSeconds' | 'ips' | 'cpuCount' | 'memoryMb' | 'timezone';

export type OsInfoUnavailable = 'unavailable' | 'permission-denied' | 'external-terminal' | 'no-address';

export interface OsInfo {
  hostname?: string;
  fqdn?: string;
  os?: string;
  osVersion?: string;
  kernel?: string;
  arch?: string;
  user?: string;
  shell?: string;
  uptimeSeconds?: number;
  ips?: string[];
  cpuCount?: number;
  memoryMb?: number;
  timezone?: string;
  probedAt?: number;
  probeError?: string;
  /** Reasons for fields the latest probe could not read; never invented values. */
  unavailable?: Partial<Record<OsInfoField, OsInfoUnavailable>>;
}

export interface SessionMetadata {
  endpoint: SessionEndpoint;
  os: OsInfo;
  /** Free-form strings a probe or an agent wants to keep on the session. */
  extra: Record<string, string>;
  updatedAt: number;
}

export interface ProbeState {
  enabled: boolean;
  intervalMs: number;
  running?: boolean;
  lastAt?: number;
  lastError?: string;
  /** Native OS APIs, a side channel, or a probe in the current shell. */
  channel?: 'native' | 'exec-channel' | 'child' | 'shell';
}

export interface SessionInfo {
  id: string;
  kind: SessionKind;
  title: string;
  status: SessionStatus;
  createdAt: number;
  lastActivityAt: number;
  cols: number;
  rows: number;
  exitCode?: number | null;
  origin: SessionOrigin;
  metadata: SessionMetadata;
  probe: ProbeState;
  /**
   * The directory the interactive shell is in, when it can be known: the shell
   * reports it (OSC 7 / OSC 9;9) or answers a `pwd` typed at its prompt. The
   * file sheet starts here, which is what makes it follow the terminal.
   */
  cwd?: string;
  /** The reverse proxy tunnel, when this session lends the host its network. */
  remoteProxy?: RemoteProxyState;
  /** Clients currently attached through the control API. */
  attachedClients: number;
  /** Bytes currently buffered for late attach. */
  bufferBytes: number;
}

/* -------------------------------------------------------------------- files */

/**
 * One row of the file sheet.
 *
 * `path` is absolute and already joined with the target's own separator, so the
 * renderer never has to know whether it is talking to a POSIX host, a Windows
 * box or a WSL distribution.
 */
export interface SftpEntry {
  name: string;
  path: string;
  dir: boolean;
  size: number;
  modifiedAt: number | null;
  symlink?: boolean;
  /** Permission bits, when the target reports them. */
  mode?: number;
}

export interface SftpListing {
  path: string;
  /** `null` at the root of the tree: the up action has nowhere to go. */
  parent: string | null;
  entries: SftpEntry[];
}

export type FilePathStyle = 'posix' | 'win32';

/**
 * Where a session's file tree starts, and what it belongs to.
 *
 * The tree always belongs to the machine the session was opened on. A nested
 * login inside the tab cannot be reached over the file channel (it is another
 * SSH connection the app does not own), so `nested` says so and `canFollow` is
 * false: the panel keeps showing the original host instead of pretending to
 * follow a machine it cannot see.
 */
export interface SftpOrigin {
  kind: SessionKind;
  /** The machine the files live on, e.g. `root@198.18.0.5`. */
  label: string;
  style: FilePathStyle;
  /** Topmost reachable directory: `/`, or the drive root on Windows. */
  root: string;
  home: string;
  /** The terminal's current directory, when the shell reports one. */
  cwd: string | null;
  canFollow: boolean;
  nested: boolean;
}

/** Where a copy stands: the bar, the toast and the cancel button all read this. */
export type SftpTransferState = 'running' | 'done' | 'failed' | 'canceled';

export interface SftpTransfer {
  id: string;
  sessionId: string;
  direction: 'upload' | 'download';
  /** File or folder name being copied. */
  name: string;
  /**
   * What the file was actually called on the far side when both copies were
   * kept (`report (1).pdf`). Absent when the name did not change.
   */
  finalName?: string;
  /** Destination display path. */
  target: string;
  bytes: number;
  /** `null` while the size is still unknown. */
  total: number | null;
  state: SftpTransferState;
  /** Why it failed; only meaningful for `state: 'failed'`. */
  error?: string;
}

/** One file that is already there, waiting for the user's answer. */
export interface SftpConflictItem {
  /** Name in the destination directory. */
  name: string;
  /** Full path on the far side. */
  path: string;
  localSize: number;
  remoteSize: number;
  remoteModifiedAt: number | null;
}

export type SftpConflictDecision = 'overwrite' | 'keep-both' | 'skip' | 'cancel';

/**
 * The question a batch upload asks before it writes anything.
 *
 * One request covers the whole batch — a folder upload can conflict in a dozen
 * directories, and a dozen dialogs is not a confirmation, it is a reflex the
 * user learns to click through.
 */
export interface SftpConflictRequest {
  /** Ties the answer back to the transfer that is waiting for it. */
  requestId: string;
  sessionId: string;
  /** Root of the upload, for the dialog's subtitle. */
  targetDir: string;
  items: SftpConflictItem[];
}

export type SftpEvent =
  | { type: 'sftp-transfer'; transfer: SftpTransfer }
  | { type: 'sftp-notice'; notice: NoticePayload }
  | { type: 'sftp-conflict'; conflict: SftpConflictRequest };

/**
 * What a batch copy actually did.
 *
 * A copy can end many ways now — cancelled at the question, every file skipped,
 * some renamed — so the caller cannot assume "the promise resolved" means
 * "everything arrived". The sheet turns these counts into the one toast it shows.
 */
export interface SftpCopyReport {
  /** Entries written. */
  copied: number;
  /** Entries left alone because the destination already had the name. */
  skipped: number;
  /** Entries written under a new name because both copies were kept. */
  renamed: number;
  /** True when the batch stopped early, whether at the question or mid-copy. */
  canceled: boolean;
}

/** Where a download went, and how much of the batch survived. */
export interface SftpDownloadResult extends SftpCopyReport {
  /** null when the folder dialog was dismissed. */
  dir: string | null;
}

/* ----------------------------------------------------------------- settings */

export interface ShellProfile {
  id: string;
  label: string;
  kind: 'local';
  command: string;
  args: string[];
}

/**
 * What a session learned about the machine a saved connection points at.
 *
 * `linux` is false only when the host named itself as something else outright.
 * A host that could not be identified carries no facts at all, so its row keeps
 * the plain terminal tile instead of claiming to be Linux.
 */
export interface SshHostFacts {
  /** The host answered as Linux. */
  linux: boolean;
  /** Distribution the host printed, e.g. `Ubuntu`, `Rocky Linux`. */
  distribution?: string;
  /** When these facts were last confirmed. */
  at: number;
}

/**
 * One remembered password.
 *
 * The key is the login, not the tab: `username@host[:port]`, so the same answer
 * works for a host reached directly and for the same host reached through a
 * bastion. The password is the only secret here and it is sealed on disk.
 */
export interface SshCredential {
  id: string;
  username: string;
  host: string;
  /** Only stored when the login was not on 22. */
  port?: number;
  /** Plain in memory, `enc:v1:…` on disk. */
  password: string;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

/** One question the credential popover asks about `user@host`. */
export interface CredentialRequest {
  /** `save`: the login worked, keep the password. `fill`: a saved one is waiting. */
  kind: 'save' | 'fill';
  /** `user@host[:port]`, as the popover says it. */
  label: string;
  username: string;
  host: string;
  port?: number;
}

/**
 * A saved SSH connection.
 *
 * Secrets live in `settings.json` in the user's profile directory. A password
 * and a key passphrase are sealed by the OS key store (`src/main/secrets.ts`);
 * where the machine has no key store they are written as they are, which is
 * exactly what the editor's note under the field says. Nothing is ever sent
 * anywhere except to the SSH server itself.
 */
export interface SshProfile {
  id: string;
  /** Tab title and list label. */
  name: string;
  host: string;
  port: number;
  username: string;
  authType: 'password' | 'key' | 'agent';
  password?: string;
  privateKeyPath?: string;
  passphrase?: string;
  /** Optional per-profile host key policy override. */
  hostKeyPolicy?: HostKeyPolicy;
  portForwards?: SshPortForward[];
  /** Commands typed into the shell, in order, right after the login. */
  loginCommands?: string[];
  /** Lends this machine's network to the host through the session's own tunnel. */
  remoteProxy?: RemoteProxySettings;

  /**
   * What the last session on this machine reported about itself.
   *
   * Written from the initial SSH login's probe or banner, never a nested login,
   * so the sidebar can draw the right tile before the next connection exists.
   * Matched by the original connection address and port. Refreshed on every new
   * session: the same address can come back as a different system after a reinstall.
   */
  detected?: SshHostFacts;
  createdAt: number;
  updatedAt: number;
  lastUsedAt?: number;
}

export interface AppearanceSettings {
  theme: ThemeMode;
  colorScheme: string;
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  /** Extra px per cell on top of the font's own advance; xterm rounds it. */
  letterSpacing: number;
  cursorStyle: 'block' | 'bar' | 'underline';
  cursorBlink: boolean;
}

export interface ProbeSettings {
  enabled: boolean;
  intervalMs: number;
  /** Detect nested logins from typed commands and terminal titles. */
  nestedDetection: boolean;
}

export interface ApiSettings {
  enabled: boolean;
  host: '127.0.0.1';
  port: number;
  token: string;
}

/**
 * Identity metadata. This is what makes the app adressable by bastion portals
 * that only whitelist known SSH clients (MobaXterm, Xshell, ...).
 */
export interface IdentityMetadata {
  /** Executable / bundle name, e.g. `MobaXterm`. */
  alias: string;
  companyName: string;
  productName: string;
  fileDescription: string;
  internalName: string;
  originalFilename: string;
  legalCopyright: string;
  fileVersion: string;
  productVersion: string;
  macBundleIdentifier: string;
  macBundleName: string;
  linuxProcessName: string;
  /** Where the last applied artifact landed. */
  lastAppliedPath?: string;
  lastAppliedAt?: number;
}

/**
 * A named group of saved SSH connections. Workspaces are the second level of
 * the sidebar: the flat session list stays temporary, while a workspace keeps
 * the hosts you return to.
 */
export interface WorkspaceGroup {
  id: string;
  name: string;
  /** Saved SSH profile ids, in display order. */
  profileIds: string[];
}

/**
 * The shape a bastion hands its link over in.
 *
 * Vendors differ in every part of it — the URL scheme, whether the JSON sits in
 * a container, and what the host, port, user and one-time token fields are
 * called. Keeping that in settings means a new bastion is a form, not a build.
 */
export interface SsoPluginSettings {
  /** URL schemes claimed while the plugin is on; declared in the bundle at build time. */
  schemes: string[];
  /** How the part after `scheme://` is encoded. */
  format: 'base64-json' | 'json';
  /** Asset protocols accepted; empty means "do not check". */
  protocols: string[];
  /** Key the asset object sits under; empty means the JSON root. */
  container: string;
  hostField: string;
  portField: string;
  usernameField: string;
  tokenField: string;
}

/** Which optional capabilities this install runs. */
export interface PluginSettings {
  /**
   * Plugins the user turned off, by id. A deny-list, not an allow-list: a plugin
   * added in a later version starts on without a settings migration, and an id
   * left behind by a plugin that was removed is simply ignored.
   */
  disabled: string[];
  /** The `sso` plugin's own mapping; defaults match the USM shape. */
  sso: SsoPluginSettings;
}

/**
 * One plugin as the settings page sees it.
 *
 * The schemes a plugin claims are settings, not catalog data: the page renders
 * the plugin's own form for them, so this only answers "what is this".
 */
export interface PluginInfo {
  id: string;
  /** i18n keys for the row's title and explanation. */
  labelKey: string;
  descriptionKey: string;
  /** What the plugin does while `plugins.disabled` does not name it. */
  enabledByDefault: boolean;
}

export interface Settings {
  version: number;
  locale: 'auto' | Locale;
  appearance: AppearanceSettings;
  shell: {
    profiles: ShellProfile[];
    defaultProfileId: string;
    wslDefaultDistribution?: string;
  };
  ssh: {
    defaultPort: number;
    hostKeyPolicy: HostKeyPolicy;
    keepAliveSeconds: number;
    /** Saved connections, most recently used first is not enforced here. */
    profiles: SshProfile[];
  };
  /** Sidebar groups of saved connections. Empty until the user makes one. */
  workspaces: WorkspaceGroup[];
  /**
   * Passwords the app may type into a password prompt: one per `user@host` it
   * watched a login succeed on. Sealed on disk exactly like a saved host's
   * password (see `src/main/secrets.ts`).
   */
  vault: { credentials: SshCredential[] };
  /** Optional capabilities: everything the app can turn off without rebuilding. */
  plugins: PluginSettings;
  probe: ProbeSettings;
  api: ApiSettings;
  identity: IdentityMetadata;
  agent: AgentSettings;
  /** Window chrome state that the user expects to survive a restart. */
  layout: {
    sidebarCollapsed: boolean;
    /**
     * Order of the sidebar's Sessions list, as entry keys: `local:<profileId>`,
     * `wsl:<distribution>`, `ssh:<profileId>`. Keys the list does not name keep
     * their natural order after the ones it does, so a new entry lands at the
     * bottom instead of jumping into a dragged list.
     */
    sessionOrder: string[];
  };
  window: { width: number; height: number; x?: number; y?: number; maximized?: boolean };
}

export type DeepPartial<T> = T extends readonly (infer U)[]
  ? DeepPartial<U>[]
  : T extends object
    ? { [K in keyof T]?: DeepPartial<T[K]> }
    : T;

/* ---------------------------------------------------------------- app shell */

export interface PlatformInfo {
  os: PlatformOs;
  arch: string;
  isPackaged: boolean;
  appVersion: string;
  electron: string;
  node: string;
  hostname: string;
  username: string;
  homeDir: string;
  /** Effective UI locale after `auto` resolution. */
  locale: Locale;
  /** Executable that bastions should point at. */
  launchPath: string;
}

export interface ApiEndpointInfo {
  enabled: boolean;
  host: string;
  port: number;
  token: string;
  baseUrl: string;
}

export interface BootstrapPayload {
  settings: Settings;
  /** Whether this machine seals saved passwords with the OS key store. */
  secrets: { encrypted: boolean };
  sessions: SessionInfo[];
  platform: PlatformInfo;
  api: ApiEndpointInfo;
  wslDistributions: string[];
  /** Sessions requested by CLI arguments of this launch. */
  pendingSpecs: SessionSpec[];
  /** Agent tasks, oldest first. */
  agentTasks: AgentTaskInfo[];
}

/* ------------------------------------------------------------------- events */

export interface NoticePayload {
  level: 'info' | 'warn' | 'error';
  /** i18n key; the renderer resolves it, main never ships display copy. */
  key: string;
  params?: Record<string, string | number>;
}

export type SessionEvent =
  | { type: 'session-created'; session: SessionInfo }
  | { type: 'session-updated'; session: SessionInfo }
  | { type: 'session-output'; id: string; data: string }
  /**
   * Brings one terminal to the front.
   *
   * The agent runs commands *inside* the user's own tabs, so a command nobody
   * is looking at is a command nobody can check. Emitted right before an agent
   * command starts; the app answers by switching the visible tab.
   */
  | { type: 'session-focus'; id: string }
  | { type: 'session-title'; id: string; title: string }
  | { type: 'session-metadata'; id: string; metadata: SessionMetadata }
  | { type: 'session-closed'; id: string; code: number | null }
  | { type: 'settings-updated'; settings: Settings }
  | { type: 'notice'; notice: NoticePayload }
  /**
   * A credential question for one terminal: a password prompt of a login typed
   * in that shell is waiting, or a login just went through and could be
   * remembered. `request: null` retracts it — answered, dismissed, or the user
   * simply started typing.
   */
  | { type: 'session-credential'; id: string; request: CredentialRequest | null };

/* ------------------------------------------------------------------ requests */

export interface CreateSessionRequest {
  spec: SessionSpec;
}

export interface ApplyIdentityResult {
  ok: boolean;
  /** Absolute path of the produced artifact (spoofed exe / app bundle / symlink). */
  path?: string;
  /** i18n key describing the outcome. */
  messageKey: string;
  params?: Record<string, string | number>;
  /** The artifact exists but is not directly launchable (dev mode). */
  portable?: boolean;
}

/**
 * What `identity:reveal` managed to open.
 *
 * The stored artifact is a file on disk that a rebuild replaces, so a reveal can
 * legitimately find nothing. `messageKey` carries the reason in that case; a
 * reveal that worked says nothing, because a dialog for "I opened the folder you
 * asked for" is noise.
 */
export interface RevealIdentityResult {
  ok: boolean;
  messageKey?: string;
}

export interface AttachSnapshot {
  data: string;
  cols: number;
  rows: number;
}

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/* -------------------------------------------------------------------- agent */

/**
 * How much rope the agent gets.
 *
 * The app never judges a command itself: it hands the command line to the
 * connected agent CLI (a dedicated classification session) and maps the verdict
 * onto one of these four modes.
 */
export type AgentPermissionMode = 'read-only' | 'ask' | 'auto' | 'unrestricted';

/** The only three verdicts a classifier may return. */
export type AgentCommandRisk = 'read' | 'write' | 'destructive';

/** A verdict, or `unknown` while nothing has been classified yet. */
export type AgentRiskState = AgentCommandRisk | 'unknown';

export interface AgentRiskVerdict {
  risk: AgentCommandRisk;
  reason: string;
  /** The classifier could not be asked or could not be read: treat it as destructive. */
  degraded: boolean;
}

export interface AgentSettings {
  /**
   * The ACP agent CLI, e.g. `claude-agent-acp` or `opencode acp`.
   *
   * Connection settings only: the working directory belongs to a task, not to
   * the agent installation, so it is picked when a task is created.
   */
  enabled: boolean;
  command: string;
  args: string[];
  env: Record<string, string>;
  permissionMode: AgentPermissionMode;
  /** Upper bound for one command the agent runs. */
  commandTimeoutMs: number;
  /** Upper bound for one classification prompt; past it the verdict degrades. */
  classifyTimeoutMs: number;
  /** Lines of the focused terminal that ride along with every turn. */
  contextTailLines: number;
}

export type AgentTaskStatus = 'starting' | 'idle' | 'running' | 'waiting' | 'error' | 'closed';

/**
 * Where a task's agent process works.
 *
 * `temp` is the app's own scratch directory: no project context, nothing worth
 * keeping. `project` is a directory the user picked for this task, which is what
 * an agent that reads `AGENTS.md` or resolves relative paths needs.
 */
export type AgentTaskMode = 'temp' | 'project';

export interface AgentTaskOptions {
  mode?: AgentTaskMode;
  /** Only meaningful for `project`; must be an absolute path. */
  cwd?: string;
}

export interface AgentTaskInfo {
  id: string;
  title: string;
  status: AgentTaskStatus;
  createdAt: number;
  updatedAt: number;
  /** The ACP session id, once the agent accepted `session/new` or `session/load`. */
  acpSessionId?: string;
  /** Agent name reported by `initialize`, e.g. `claude-code-acp`. */
  agentName?: string;
  error?: string;
  /** Commands the gate has let through on this task. */
  commandCount: number;
  mode: AgentTaskMode;
  /** Working directory of the agent process for this task. */
  cwd: string;
  /**
   * Restored from disk after a restart: the record is back but the agent has not
   * been asked to load its session yet, so `acpSessionId` is stale until resumed.
   */
  restored?: boolean;
}

export type AgentToolCallStatus = 'pending' | 'in_progress' | 'completed' | 'failed' | 'blocked';

export interface AgentToolCallInfo {
  /** The ACP `toolCallId`, or `run:<terminalId>` for a command the gate executed. */
  id: string;
  taskId: string;
  title: string;
  /** ACP tool kind: `execute`, `read`, `edit`, ... */
  kind: string;
  status: AgentToolCallStatus;
  command?: string;
  cwd?: string;
  risk: AgentRiskState;
  reason?: string;
  /**
   * The arguments a call that runs no command was given, as text.
   *
   * A tool the agent calls inside itself (a search, a file read) has no command
   * line for the classifier to judge, so its arguments and its result are the
   * only things worth showing behind "details".
   */
  input?: string;
  /** Terminal session the command was routed into. */
  sessionId?: string;
  exitCode?: number | null;
  output?: string;
  startedAt: number;
  finishedAt?: number;
}

export interface AgentMessage {
  id: string;
  taskId: string;
  /** `thought` is the agent's reasoning stream: shown collapsed. */
  role: 'user' | 'agent' | 'thought' | 'system';
  text: string;
  at: number;
  /** True while more chunks may still arrive for this same message id. */
  streaming?: boolean;
}

export interface AgentApprovalOption {
  optionId: string;
  name: string;
  kind: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always';
}

/**
 * One command waiting for the user.
 *
 * The card has to answer the only questions that matter before a shell command
 * runs: what exactly runs, on which machine, and why the classifier flagged it.
 */
export interface AgentApprovalRequest {
  id: string;
  taskId: string;
  toolCallId: string;
  title: string;
  command?: string;
  cwd?: string;
  sessionId?: string;
  /** Endpoint label of the target terminal, for the "where" line. */
  sessionLabel?: string;
  risk: AgentRiskState;
  reason?: string;
  mode: AgentPermissionMode;
  createdAt: number;
  options: AgentApprovalOption[];
}

export interface AgentTranscript {
  messages: AgentMessage[];
  toolCalls: AgentToolCallInfo[];
}

export type AgentEvent =
  | { type: 'agent-task'; task: AgentTaskInfo }
  | { type: 'agent-task-removed'; taskId: string }
  | { type: 'agent-message'; message: AgentMessage }
  | { type: 'agent-tool-call'; toolCall: AgentToolCallInfo }
  | { type: 'agent-approval'; request: AgentApprovalRequest }
  | { type: 'agent-approval-resolved'; taskId: string; requestId: string; allowed: boolean }
  | { type: 'agent-notice'; notice: NoticePayload };

export interface WindowBridgeState {
  maximized: boolean;
  fullscreen: boolean;
  platform: PlatformOs;
}

/** Injected by the preload script as `window.easyshell`. */
export interface EasyShellBridge {
  bootstrap(): Promise<BootstrapPayload>;
  listSessions(): Promise<SessionInfo[]>;
  getSession(id: string): Promise<SessionInfo | null>;
  createSession(spec: SessionSpec): Promise<SessionInfo>;
  closeSession(id: string): Promise<void>;
  renameSession(id: string, title: string): Promise<void>;
  writeSession(id: string, data: string): Promise<void>;
  resizeSession(id: string, cols: number, rows: number): Promise<void>;
  attachSession(id: string): Promise<AttachSnapshot>;
  detachSession(id: string): Promise<void>;
  probeSession(id: string): Promise<SessionMetadata | null>;
  execInSession(id: string, command: string, timeoutMs?: number): Promise<ExecResult>;
  /**
   * Answers the credential question in a terminal: `accept` saves the password
   * the user just typed, or types the saved one into the waiting prompt;
   * `dismiss` means "not now" and the terminal is left to the user.
   */
  respondCredential(id: string, decision: 'accept' | 'dismiss'): Promise<void>;
  /**
   * Opens a connection to the host, then hangs up. Nothing is saved and no tab
   * is created - it answers one question: would this host let us in?
   */
  testConnection(spec: SessionSpecSsh): Promise<ConnectionTestResult>;

  getSettings(): Promise<Settings>;
  updateSettings(patch: DeepPartial<Settings>): Promise<Settings>;
  /** The plugins this build ships, with the state the settings give them. */
  listPlugins(): Promise<PluginInfo[]>;
  applyIdentity(): Promise<ApplyIdentityResult>;
  revealIdentity(): Promise<RevealIdentityResult>;
  listWslDistributions(): Promise<string[]>;
  /** Native open dialog filtered to private keys; null when cancelled. */
  pickPrivateKeyFile(): Promise<string | null>;
  /** Native directory picker for a project task; null when cancelled. */
  pickProjectDirectory(): Promise<string | null>;
  /**
   * The system clipboard as text. The terminal's right-click paste reads it
   * here: `navigator.clipboard` needs a permission grant the renderer does not
   * ask for, and a paste that silently does nothing is worse than no paste.
   */
  readClipboardText(): Promise<string>;

  getWindowState(): Promise<WindowBridgeState>;
  windowMinimize(): Promise<void>;
  windowToggleMaximize(): Promise<boolean>;
  windowClose(): Promise<void>;

  listAgentTasks(): Promise<AgentTaskInfo[]>;
  /** Probes PATH for the known ACP agent CLIs; never spawns anything. */
  detectAgentClis(): Promise<AgentCliDetection[]>;
  /** `options.mode` defaults to `temp`; `project` requires `options.cwd`. */
  createAgentTask(title?: string, options?: AgentTaskOptions): Promise<AgentTaskInfo>;
  closeAgentTask(id: string): Promise<void>;
  /**
   * Brings a restored task's agent session back (`session/load`) without sending
   * a prompt. A no-op for tasks that were never persisted.
   */
  resumeAgentTask(id: string): Promise<void>;
  promptAgent(taskId: string, text: string, attachments?: string[]): Promise<void>;
  cancelAgent(taskId: string): Promise<void>;
  getAgentTranscript(taskId: string): Promise<AgentTranscript>;
  respondAgentApproval(requestId: string, optionId: string | null): Promise<void>;
  /** Tells main which terminal tab is in front, so the agent has a default target. */
  setAgentFocus(sessionId: string | null): Promise<void>;

  /* ----------------------------------------------------------------- files */

  /**
   * Where this session's file tree starts. `null` when the session has no file
   * channel yet (an SSH tab that is still connecting, or one that failed).
   */
  sftpOrigin(sessionId: string): Promise<SftpOrigin | null>;
  sftpList(sessionId: string, path: string): Promise<SftpListing>;
  sftpMkdir(sessionId: string, path: string): Promise<void>;
  /** Creates an empty file. Existing files are left alone. */
  sftpCreateFile(sessionId: string, path: string): Promise<void>;
  sftpRename(sessionId: string, from: string, to: string): Promise<void>;
  sftpRemove(sessionId: string, paths: string[]): Promise<void>;
  /** Copies local files or folders into `destDir`; progress arrives as events. */
  sftpUpload(sessionId: string, destDir: string, localPaths: string[]): Promise<SftpCopyReport>;
  /** Stops the copy behind one progress row (and the rest of its batch). */
  sftpCancelTransfer(sessionId: string, transferId: string): Promise<void>;
  /** Answers the conflict dialog `sftp-conflict` asked for. */
  sftpResolveConflict(requestId: string, decision: SftpConflictDecision): Promise<void>;
  /**
   * Asks where to put the downloaded entries, then copies them there. Returns
   * the chosen directory, or `null` when the dialog was cancelled.
   */
  sftpDownload(sessionId: string, paths: string[]): Promise<SftpDownloadResult>;
  /** Native multi-file picker for the upload action; empty when cancelled. */
  sftpPickFiles(): Promise<string[]>;
  /**
   * Copies remote entries into the app's temporary folder and returns the local
   * paths, so a drag out of the panel can hand real files to the OS.
   */
  sftpStage(sessionId: string, paths: string[]): Promise<string[]>;
  /** Starts a native drag with staged files: the other half of a drag out. */
  sftpStartDrag(paths: string[]): void;
  /** Asks the shell where it is; the resolved directory, or `null`. */
  sftpRefreshCwd(sessionId: string): Promise<string | null>;
  /** Enables directory queries on terminal output while the file sheet follows. */
  sftpFollowCwd(sessionId: string, follow: boolean): Promise<void>;
  /** Absolute path of a dropped `File`, for drag-and-drop upload. */
  pathForFile(file: File): string;

  onEvent(listener: (event: SessionEvent) => void): () => void;
  /** Agent traffic has its own channel; the session event stream stays as it was. */
  onAgentEvent(listener: (event: AgentEvent) => void): () => void;
  /** SFTP progress and failures keep their own channel, like agent traffic. */
  onSftpEvent(listener: (event: SftpEvent) => void): () => void;
}
