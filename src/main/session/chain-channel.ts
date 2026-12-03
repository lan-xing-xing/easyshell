/**
 * A channel of the app's own on the machine the shell is standing on.
 *
 * A nested login is a connection the *user's* ssh client opened, not something
 * this app can multiplex: the tab's SFTP channel ends at the bastion, and
 * everything below it is invisible to the file panel. That does not make the
 * machine unreachable, though — the app is already inside the bastion, so the
 * next hop is one `direct-tcpip` channel away, exactly like `ssh -J`.
 *
 * Every hop between the tab's own connection and the shell is dialed here, with
 * the password the vault kept for that login, and the last connection is what
 * the caller gets: an SFTP subsystem on the machine the terminal is really on.
 * Nothing is typed into the user's shell, nothing is staged on the bastion, and
 * a hop that cannot be dialed says why instead of pretending.
 */

import type { Duplex } from 'node:stream';
import { Client } from 'ssh2';
import type { ConnectConfig, SFTPWrapper } from 'ssh2';
import { planChain } from '../../shared/chain';
import type { ChainPlan, ChainStep } from '../../shared/chain';
import type { Settings } from '../../shared/types';
import type { KnownHostsStore } from './known-hosts';
import type { SessionManager } from './manager';

/** Long enough for a slow chain, short enough to fail while someone is looking. */
const CONNECT_TIMEOUT_MS = 20_000;
/** How long an idle channel is kept: a second upload costs no round trip. */
const IDLE_MS = 5 * 60 * 1000;

export interface ChainChannelOptions {
  sessions: SessionManager;
  getSettings: () => Settings;
  /** Trust store for the hops that are not saved connections of their own. */
  knownHosts?: KnownHostsStore;
}

/** One open connection to the machine the shell is on. */
export interface ChainHandle {
  /** `user@host` of the machine the channel ends on. */
  label: string;
  /** The file subsystem of that machine, opened on first use. */
  sftp(): Promise<SFTPWrapper>;
  close(): void;
}

/** A tunnel to the next hop, asked of whichever connection stands before it. */
type Tunnel = (host: string, port: number) => Promise<Duplex>;

/** One channel, and the login path it was opened for. */
interface CachedChannel {
  ready: Promise<ChainHandle>;
  /** The logins this channel was dialed through; another path is another channel. */
  signature: string;
  lastUsedAt: number;
}

export class ChainChannel {
  private readonly channels = new Map<string, CachedChannel>();

  constructor(private readonly options: ChainChannelOptions) {}

  /** What the session's chain says, and what opening a channel would take. */
  plan(sessionId: string): ChainPlan | null {
    const session = this.options.sessions.get(sessionId);
    if (!session) return null;
    return planChain(
      session.metadata.endpoint.chain,
      this.options.getSettings().vault?.credentials ?? [],
      session.kind,
    );
  }

  /**
   * A channel on the machine the shell is standing on.
   *
   * Throws when the chain cannot be dialed: the message names the hop that
   * refused, because that is the one thing an agent (and the user reading its
   * report) cannot work out from the outside.
   */
  async connect(sessionId: string): Promise<ChainHandle> {
    const plan = this.plan(sessionId);
    if (!plan) throw new Error('this terminal is gone');
    if (plan.steps.length === 0) {
      // A chain that lost a login is a chain whose channel is no longer the
      // machine the shell is on, so nothing cached may be handed back.
      this.close(sessionId);
      throw new Error(
        plan.view.reason ?? 'the shell is on the machine the file channel is already on',
      );
    }

    const signature = signatureOf(plan);
    const cached = this.channels.get(sessionId);
    if (cached && cached.signature === signature) {
      cached.lastUsedAt = Date.now();
      try {
        return await cached.ready;
      } catch {
        // A channel that failed once is worth one more attempt: the machine may
        // have been rebooting, and the plan has not changed.
        this.close(sessionId);
      }
    } else if (cached) {
      // The chain moved: this channel ends on a machine nobody is standing on.
      this.close(sessionId);
    }

    this.sweep();
    const ready = this.dial(sessionId, plan.steps);
    this.channels.set(sessionId, { ready, signature, lastUsedAt: Date.now() });
    ready.catch(() => {
      if (this.channels.get(sessionId)?.ready === ready) this.channels.delete(sessionId);
    });
    return ready;
  }

  /** Forgets a session's channel: its tab is gone, or its chain moved. */
  close(sessionId: string): void {
    const cached = this.channels.get(sessionId);
    if (!cached) return;
    this.channels.delete(sessionId);
    void cached.ready.then((handle) => handle.close()).catch(() => undefined);
  }

  dispose(): void {
    for (const sessionId of [...this.channels.keys()]) this.close(sessionId);
  }

  /** Drops channels whose tab is gone, or that nothing has used in a while. */
  private sweep(): void {
    const live = new Set(this.options.sessions.list().map((session) => session.id));
    const deadline = Date.now() - IDLE_MS;
    for (const [sessionId, cached] of [...this.channels]) {
      if (!live.has(sessionId) || cached.lastUsedAt < deadline) this.close(sessionId);
    }
  }

  private async dial(sessionId: string, steps: ChainStep[]): Promise<ChainHandle> {
    const opened: Client[] = [];
    const first = steps[0] as ChainStep;
    let tunnel: Tunnel = (host, port) => this.options.sessions.tunnel(sessionId, host, port);
    let client: Client | null = null;
    try {
      for (const step of steps) {
        let socket: Duplex;
        try {
          // The first hop is never dialed: that connection already exists, it is
          // the tab itself, and a bastion ticket is often good for exactly one
          // login. A channel through it costs no new authentication — which is
          // the whole reason the chain can be followed at all.
          socket = await tunnel(step.host, step.port);
        } catch (error) {
          throw new Error(this.channelRefused(step, first, error));
        }
        const next = new Client();
        await this.handshake(next, socket, step);
        opened.push(next);
        client = next;
        // The hop just reached is the one that can see the next one.
        const previous = next;
        tunnel = (host, port) =>
          new Promise<Duplex>((resolve, reject) => {
            previous.forwardOut('127.0.0.1', 0, host, port, (error, channel) =>
              error ? reject(error) : resolve(channel),
            );
          });
      }
    } catch (error) {
      for (const item of opened) {
        try {
          item.end();
        } catch {
          // Already gone; the error below is the one worth reporting.
        }
      }
      throw error instanceof Error ? error : new Error(String(error));
    }
    if (!client) throw new Error('the chain names no machine to open a channel on');
    return handleOf(client, steps[steps.length - 1] as ChainStep);
  }

  /**
   * Why a channel could not be opened, in the terms the fallback needs.
   *
   * A bastion that hands out a one-shot ticket very often allows only its own
   * `session` and `sftp` channels and refuses `direct-tcpip`. That is the one
   * case where the machine behind it really is out of reach for this app, so it
   * is worth saying which connection refused and what to do instead.
   */
  private channelRefused(step: ChainStep, first: ChainStep, error: unknown): string {
    const detail = error instanceof Error ? error.message : String(error);
    const target = `${step.host}:${step.port}`;
    if (step === first) {
      return (
        `the tab's own connection refused a channel to ${target} (${detail}); ` +
        'the bastion may allow only its session and SFTP channels, so upload there with sftp_upload and move the file with a terminal_run command'
      );
    }
    return `the connection in front of ${target} refused a channel to it (${detail})`;
  }

  /** Runs the SSH handshake over a socket this app already provides. */
  private handshake(client: Client, socket: Duplex, step: ChainStep): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          try {
            client.end();
          } catch {
            // The transport is already down.
          }
          reject(error);
        } else {
          resolve();
        }
      };
      const timer = setTimeout(
        () => finish(new Error(`timed out reaching ${step.host}:${step.port}`)),
        CONNECT_TIMEOUT_MS,
      );
      // A bastion hands out SSO tickets as keyboard-interactive answers, not as
      // passwords; the vault holds one secret either way.
      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, done) => {
        done(prompts.map(() => step.password));
      });
      client.on('ready', () => finish());
      client.on('error', (error: Error) => finish(error));
      client.on('close', () => finish(new Error(`the connection to ${step.host}:${step.port} closed`)));

      const knownHosts = this.options.knownHosts;
      const config: ConnectConfig = {
        sock: socket,
        username: step.username,
        password: step.password,
        tryKeyboard: true,
        readyTimeout: CONNECT_TIMEOUT_MS,
        keepaliveInterval: 15_000,
        keepaliveCountMax: 3,
      };
      if (knownHosts) {
        // A nested login has no saved connection to carry a policy, so the hop
        // is trusted the way a first login is: recorded, then checked.
        config.hostVerifier = (key: Buffer | string) =>
          knownHosts.verify(step.host, step.port, key, 'accept-new').ok;
      }
      try {
        client.connect(config);
      } catch (error) {
        finish(error as Error);
      }
    });
  }
}

/** One signature per login path: a chain that moved is a different channel. */
function signatureOf(plan: ChainPlan): string {
  return plan.steps.map((step) => `${step.username}@${step.host}:${step.port}`).join('|');
}

function handleOf(client: Client, step: ChainStep): ChainHandle {
  let sftp: Promise<SFTPWrapper> | null = null;
  return {
    label: `${step.username}@${step.host}`,
    sftp() {
      if (!sftp) {
        const opened = new Promise<SFTPWrapper>((resolve, reject) => {
          client.sftp((error, channel) => (error ? reject(error) : resolve(channel)));
        });
        opened.catch(() => {
          if (sftp === opened) sftp = null;
        });
        sftp = opened;
      }
      return sftp;
    },
    close() {
      try {
        client.end();
      } catch {
        // The transport may already be closed by the far side.
      }
    },
  };
}
