/**
 * The reverse proxy tunnel's rules, shared by the form, the session and the
 * tests.
 *
 * A host that cannot reach the internet gets this machine's: a small HTTP proxy
 * runs here, the SSH server listens on `127.0.0.1:<remotePort>` and hands every
 * connection back through the session, and the shell is told the address with
 * the variables its tools already read. Everything that can be decided without
 * the network lives here, so the same rules apply in every process.
 */

import type { RemoteProxySettings, RemoteShell } from './types';

/** The port the ssh command line in the README uses; kept for muscle memory. */
export const DEFAULT_REMOTE_PORT = 9999;

/** How many ports to try before giving up on the remote side. */
export const PROXY_PORT_ATTEMPTS = 3;

const MAX_PORT = 65535;

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** A port the tunnel can use: 0 means "let the app pick", anything else is real. */
function proxyPort(value: unknown, fallback: number): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_PORT) return fallback;
  return Math.floor(parsed);
}

export function createDefaultRemoteProxy(): RemoteProxySettings {
  return {
    enabled: false,
    localPort: 0,
    remotePort: DEFAULT_REMOTE_PORT,
    upstream: undefined,
    injectEnv: true,
    shell: 'auto',
  };
}

const SHELLS: readonly RemoteShell[] = ['auto', 'posix', 'powershell', 'cmd'];

/** What the shell actually is, once `auto` has been answered by the session. */
export type ConcreteShell = Exclude<RemoteShell, 'auto'>;

/**
 * Which syntax the injection uses.
 *
 * `auto` follows what the session learned about the host: a Windows login gets
 * PowerShell, everything else POSIX. The probe has not necessarily run when the
 * line is queued, which is why POSIX is the answer for an unknown host — it is
 * what an SSH server almost always is, and picking it wrong for Windows is a
 * visibly failed command rather than a silent misconfiguration.
 */
export function resolveProxyShell(preference: RemoteShell | undefined, windows: boolean): ConcreteShell {
  if (preference === 'posix' || preference === 'powershell' || preference === 'cmd') return preference;
  return windows ? 'powershell' : 'posix';
}

/** Repairs what the settings file (or a form draft) holds. */
export function normalizeRemoteProxy(input: unknown): RemoteProxySettings | undefined {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return undefined;
  const raw = input as Partial<RemoteProxySettings>;
  return {
    enabled: Boolean(raw.enabled),
    localPort: proxyPort(raw.localPort, 0),
    remotePort: proxyPort(raw.remotePort, DEFAULT_REMOTE_PORT),
    upstream: text(raw.upstream) || undefined,
    // Injection is the point of the feature, so it stays on unless the user
    // explicitly turned it off.
    injectEnv: raw.injectEnv !== false,
    shell: SHELLS.includes(raw.shell as RemoteShell) ? (raw.shell as RemoteShell) : 'auto',
  };
}

/** `http://127.0.0.1:7890`, `127.0.0.1:7890`, `http://host:8080/`. */
export function parseUpstreamProxy(value: string | undefined): { host: string; port: number } | null {
  const raw = text(value).replace(/^[a-z]+:\/\//i, '');
  if (!raw) return null;
  const trimmed = raw.replace(/\/.*$/, '');
  const match = /^(.+):(\d{1,5})$/.exec(trimmed);
  if (!match) return null;
  const host = (match[1] as string).replace(/^\[|\]$/g, '');
  const port = Number(match[2]);
  if (!host || !Number.isFinite(port) || port <= 0 || port > MAX_PORT) return null;
  return { host, port };
}

/**
 * The line typed into the remote shell.
 *
 * `no_proxy` matters as much as the proxy itself: without it a host going
 * through the tunnel would also send its own internal traffic to this machine,
 * which is both slower and, for the private ranges, simply wrong.
 */
export function proxyEnvCommand(remotePort: number, shell: ConcreteShell = 'posix'): string {
  const url = `http://127.0.0.1:${remotePort}`;
  const bypass = 'localhost,127.0.0.1,::1,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16,.local,.internal';

  if (shell === 'powershell') {
    return [
      `$env:HTTP_PROXY='${url}'`,
      `$env:HTTPS_PROXY='${url}'`,
      `$env:NO_PROXY='${bypass}'`,
    ].join('; ');
  }
  if (shell === 'cmd') {
    return [
      `set HTTP_PROXY=${url}`,
      `set HTTPS_PROXY=${url}`,
      `set NO_PROXY=${bypass}`,
    ].join(' && ');
  }
  return `export http_proxy=${url} https_proxy=${url} no_proxy=${bypass}`;
}


