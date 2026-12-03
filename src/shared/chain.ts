/**
 * The login chain of one terminal, read as a plan.
 *
 * A tab is not one machine. It starts on the host it was dialed on and then
 * walks: a bastion first, the machine behind it second, another `ssh` behind
 * that, a `su` that only changes the account. The app owns exactly one SSH
 * connection per tab — the one it dialed itself — so the file channel and the
 * shell can end up on different hosts, and nothing that only knows
 * `endpoint.host` can tell which is which.
 *
 * This module turns the hop list into the answer an agent actually needs:
 * which hop the app's own connection terminates on, where the shell is standing
 * now, and whether the app can build a channel of its own to that machine — a
 * tunnel through the connections it already holds plus a saved password for
 * every machine in between. Nothing here touches the network, so the same
 * answer is available to the prompt builder, the MCP tools and the tests.
 */

import { findCredential } from './credentials';
import type { SessionHop, SessionKind, SshCredential } from './types';

const SSH_PORT = 22;

/** One hop as the tools and the prompt talk about it. */
export interface ChainHopView {
  /** 1-based: a person counts hops from one. */
  index: number;
  /** `user@name` as the panel shows it. */
  label: string;
  /** The address this hop is reached at, when anything learned one. */
  host?: string;
  /** The name the machine calls itself, when anything revealed it. */
  hostname?: string;
  username?: string;
  port?: number;
  /** The hop only changed the account on the machine below it (`su`, `sudo -i`). */
  sameHost: boolean;
  /** Allowlisted login mechanism, never the raw command. */
  method: string;
  /** The shell in the tab is standing here. */
  shell: boolean;
  /** The app's own connection — and so its SFTP channel — ends here. */
  fileChannel: boolean;
  /** A password for this login is in the vault. */
  savedPassword: boolean;
}

/** What the app can and cannot do with a session's chain. */
export interface ChainView {
  hops: ChainHopView[];
  /** The shell is not on the machine the tab was opened on. */
  nested: boolean;
  /** Index into `hops` of the hop holding the file channel. */
  fileHop: number;
  /** Index into `hops` of the hop the shell is standing on. */
  shellHop: number;
  fileLabel: string;
  shellLabel: string;
  /**
   * True when a file channel can be opened on the shell's own machine: every
   * machine in between is reachable from the one before it, the connection
   * holding them can carry a tunnel, and every login along the way is in the
   * vault. Nothing has been dialed to answer this — it is a plan, not a probe.
   */
  reachable: boolean;
  /** Why it cannot, in one clause, when `reachable` is false. */
  reason?: string;
  /** Logins a channel would need that the vault does not have. */
  missing: string[];
}

/** A hop a channel has to be built for, between the file channel and the shell. */
export interface ChainStep {
  /** Hop this step stands on. */
  hop: ChainHopView;
  host: string;
  port: number;
  username: string;
  password: string;
}

export interface ChainPlan {
  view: ChainView;
  /** What `open()` has to dial, in order. Empty when nothing is nested. */
  steps: ChainStep[];
}

/** Which session kinds can carry a tunnel to another machine. */
const TUNNEL_KINDS: SessionKind[] = ['ssh', 'local'];

function addressOf(hop: SessionHop): string | undefined {
  return hop.host ?? hop.hostname;
}

/**
 * The password for one login, allowing for the two names a machine has.
 *
 * A hop dialed by address learns the name it calls itself later, and the entry
 * may have been keyed on either: the login, not the spelling, is what the vault
 * is about.
 */
function passwordFor(
  credentials: readonly SshCredential[],
  target: { username: string; host: string; hostname?: string; port?: number },
): SshCredential | undefined {
  return (
    findCredential(credentials, target) ??
    (target.hostname && target.hostname !== target.host
      ? findCredential(credentials, { username: target.username, host: target.hostname, port: target.port })
      : undefined)
  );
}

/**
 * Reads a chain into a plan.
 *
 * `kind` is the session's own kind: a local shell can open a plain TCP
 * connection to whatever it reached, an SSH connection can open a channel
 * through itself, and a WSL distribution can do neither without the app being
 * able to run something inside it that the agent did not ask for.
 */
export function planChain(
  chain: readonly SessionHop[],
  credentials: readonly SshCredential[],
  kind: SessionKind = 'ssh',
): ChainPlan {
  const hops: ChainHopView[] = [];
  const steps: ChainStep[] = [];
  const missing: string[] = [];
  let blocked = '';

  for (const [index, hop] of chain.entries()) {
    const previous = hops[hops.length - 1];
    const sameHost = hop.sameHost === true;
    // A `su` keeps the machine it happens on, so the account to try is the last
    // one that had to log in anywhere, not the one on top of it.
    const username = hop.username ?? (sameHost ? previous?.username : undefined);
    const host = sameHost ? previous?.host : addressOf(hop);
    const hostname = hop.hostname ?? (sameHost ? previous?.hostname : undefined);
    const port = hop.port ?? (sameHost ? previous?.port : undefined) ?? SSH_PORT;
    const saved = username && host ? passwordFor(credentials, { username, host, hostname, port }) : undefined;

    hops.push({
      index: index + 1,
      label: hop.label,
      host,
      hostname,
      username,
      // A hop with no address at all has nothing to dial, so its port would be
      // a number nobody could use.
      port: host || hostname ? port : undefined,
      sameHost,
      method: hop.access?.method ?? 'unknown',
      shell: index === chain.length - 1,
      fileChannel: index === 0,
      savedPassword: Boolean(saved),
    });

    if (index === 0 || sameHost) continue;

    // Everything below describes a machine the app has to dial itself.
    if (!TUNNEL_KINDS.includes(kind) && !blocked) {
      blocked = `the tab's own ${kind} connection cannot carry a channel to another machine`;
      continue;
    }
    if (!host) {
      blocked ||= `${hop.label} was reached without an address this app can dial`;
      continue;
    }
    if (!username) {
      blocked ||= `${hop.label} logged in without a visible account name`;
      continue;
    }
    if (!saved) {
      missing.push(`${username}@${host}${port === SSH_PORT ? '' : `:${port}`}`);
      continue;
    }
    steps.push({ hop: hops[index] as ChainHopView, host, port, username, password: saved.password });
  }

  const fileHop = 0;
  const shellHop = Math.max(0, hops.length - 1);
  const view: ChainView = {
    hops,
    nested: hops.length > 1 && !hops.slice(1).every((hop) => hop.sameHost),
    fileHop,
    shellHop,
    fileLabel: hops[fileHop]?.label ?? '',
    shellLabel: hops[shellHop]?.label ?? '',
    reachable: !blocked && missing.length === 0 && steps.length > 0,
    reason: blocked || (missing.length > 0
      ? `no saved password for ${missing.join(', ')}`
      : undefined),
    missing,
  };
  return { view, steps };
}

/**
 * The chain as one line: `user@bastion (file channel) -> user@inner (shell)`.
 *
 * Short on purpose — it goes into a tool result and into the prompt context on
 * every turn, and the long form is what `terminal_chain` is for.
 */
export function chainSummary(view: ChainView): string {
  return view.hops
    .map((hop) => {
      const marks = [hop.fileChannel ? 'file channel' : '', hop.shell ? 'shell' : ''].filter(Boolean);
      return marks.length > 0 ? `${hop.label} (${marks.join(', ')})` : hop.label;
    })
    .join(' -> ');
}
