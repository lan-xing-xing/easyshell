import { describe, expect, it } from 'vitest';
import { chainSummary, planChain } from '../../src/shared/chain';
import type { SessionHop, SshCredential } from '../../src/shared/types';

/**
 * The chain, read as a plan.
 *
 * What matters here is the difference between "the file channel is on the
 * bastion" and "the machine behind the bastion can be reached anyway": the app
 * can build its own channel along the hops, and the only thing that can stop it
 * is a login whose password is not in the vault.
 */
function hop(overrides: Partial<SessionHop> & { label: string }): SessionHop {
  return { detectedBy: 'session', confidence: 'high', at: 0, ...overrides };
}

function credential(username: string, host: string, port?: number): SshCredential {
  return {
    id: `${username}@${host}`,
    username,
    host,
    port,
    password: 'secret',
    createdAt: 0,
    updatedAt: 0,
  };
}

const bastion = hop({
  label: 'ops@172.20.20.2',
  host: '172.20.20.2',
  username: 'ops',
  port: 22,
  access: { method: 'ssh', via: 'ui', host: '172.20.20.2', username: 'ops' },
});

const inner = hop({
  label: 'root@172.20.20.5',
  host: '172.20.20.5',
  username: 'root',
  port: 22,
  detectedBy: 'prompt',
  access: { method: 'ssh', via: 'observed', host: '172.20.20.5', username: 'root' },
});

describe('planChain', () => {
  it('says nothing is nested when the shell is still on the first machine', () => {
    const plan = planChain([bastion], [credential('ops', '172.20.20.2')], 'ssh');
    expect(plan.view.nested).toBe(false);
    expect(plan.view.reachable).toBe(false);
    expect(plan.steps).toEqual([]);
    expect(plan.view.shellHop).toBe(0);
    expect(plan.view.fileHop).toBe(0);
  });

  it('plans one dial for a machine behind a bastion that has a saved password', () => {
    const plan = planChain(
      [bastion, inner],
      [credential('ops', '172.20.20.2'), credential('root', '172.20.20.5')],
      'ssh',
    );
    expect(plan.view.nested).toBe(true);
    expect(plan.view.reachable).toBe(true);
    expect(plan.view.reason).toBeUndefined();
    expect(plan.view.missing).toEqual([]);
    expect(plan.view.fileLabel).toBe('ops@172.20.20.2');
    expect(plan.view.shellLabel).toBe('root@172.20.20.5');
    expect(plan.steps).toEqual([
      { hop: expect.objectContaining({ label: 'root@172.20.20.5' }), host: '172.20.20.5', port: 22, username: 'root', password: 'secret' },
    ]);
    expect(plan.view.hops.map((item) => [item.index, item.fileChannel, item.shell])).toEqual([
      [1, true, false],
      [2, false, true],
    ]);
  });

  it('names the login whose password is missing instead of pretending it can dial', () => {
    const plan = planChain([bastion, inner], [credential('ops', '172.20.20.2')], 'ssh');
    expect(plan.view.nested).toBe(true);
    expect(plan.view.reachable).toBe(false);
    expect(plan.view.missing).toEqual(['root@172.20.20.5']);
    expect(plan.view.reason).toContain('root@172.20.20.5');
    expect(plan.steps).toEqual([]);
  });

  it('plans every hop of a three-machine chain, in order', () => {
    const middle = hop({
      label: 'app@172.20.20.5',
      host: '172.20.20.5',
      username: 'app',
      access: { method: 'ssh', via: 'observed', host: '172.20.20.5', username: 'app' },
    });
    const deep = hop({
      label: 'db@10.0.0.9',
      host: '10.0.0.9',
      username: 'db',
      access: { method: 'ssh', via: 'observed', host: '10.0.0.9', username: 'db' },
    });
    const plan = planChain(
      [bastion, middle, deep],
      [credential('ops', '172.20.20.2'), credential('app', '172.20.20.5'), credential('db', '10.0.0.9')],
      'ssh',
    );
    expect(plan.steps.map((step) => step.host)).toEqual(['172.20.20.5', '10.0.0.9']);
    expect(plan.view.shellLabel).toBe('db@10.0.0.9');
    expect(plan.view.reachable).toBe(true);
  });

  it('does not dial again for a su, which only changes the account', () => {
    const root = hop({
      label: 'root@172.20.20.2',
      username: 'root',
      sameHost: true,
      access: { method: 'su', via: 'observed', username: 'root' },
    });
    const plan = planChain([bastion, root], [credential('ops', '172.20.20.2')], 'ssh');
    // Same machine, so nothing moved and there is nothing to dial.
    expect(plan.view.nested).toBe(false);
    expect(plan.steps).toEqual([]);
    expect(plan.view.hops[1]).toMatchObject({ sameHost: true, shell: true, host: '172.20.20.2', username: 'root' });
  });

  it('finds a password that was keyed on the name the machine calls itself', () => {
    const byName = hop({
      label: 'root@node-05',
      hostname: 'node-05',
      username: 'root',
      detectedBy: 'prompt',
      access: { method: 'ssh', via: 'observed', username: 'root' },
    });
    const plan = planChain(
      [bastion, byName],
      [credential('ops', '172.20.20.2'), credential('root', 'node-05')],
      'ssh',
    );
    expect(plan.view.reachable).toBe(true);
    expect(plan.steps[0]).toMatchObject({ host: 'node-05', username: 'root' });
  });

  it('refuses a hop that names no address this app can dial', () => {
    const nameless = hop({
      label: 'root@mystery',
      username: 'root',
      detectedBy: 'prompt',
      access: { method: 'ssh', via: 'observed', username: 'root' },
    });
    const plan = planChain([bastion, nameless], [credential('root', 'mystery')], 'ssh');
    expect(plan.view.reachable).toBe(false);
    expect(plan.view.reason).toContain('address');
    expect(plan.view.missing).toEqual([]);
  });

  it('refuses a chain a distribution cannot carry a channel for', () => {
    const plan = planChain(
      [bastion, inner],
      [credential('ops', '172.20.20.2'), credential('root', '172.20.20.5')],
      'wsl',
    );
    expect(plan.view.reachable).toBe(false);
    expect(plan.view.reason).toContain('wsl');
  });

  it('keeps a login on another port apart from the same login on 22', () => {
    const otherPort = hop({
      label: 'root@172.20.20.5:2222',
      host: '172.20.20.5',
      username: 'root',
      port: 2222,
      access: { method: 'ssh', via: 'observed', host: '172.20.20.5', username: 'root', port: 2222 },
    });
    const plan = planChain([bastion, otherPort], [credential('root', '172.20.20.5')], 'ssh');
    expect(plan.view.reachable).toBe(false);
    expect(plan.view.missing).toEqual(['root@172.20.20.5:2222']);
  });

  it('summarises the chain with the two ends marked', () => {
    const plan = planChain(
      [bastion, inner],
      [credential('ops', '172.20.20.2'), credential('root', '172.20.20.5')],
      'ssh',
    );
    expect(chainSummary(plan.view)).toBe(
      'ops@172.20.20.2 (file channel) -> root@172.20.20.5 (shell)',
    );
  });
});
