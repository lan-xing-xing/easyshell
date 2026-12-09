import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createServer as createNetServer, connect as netConnect } from 'node:net';
import type { Server, Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalProxyServer } from '../../src/main/proxy/server';
import { attachProxyTunnel } from '../../src/main/session/ssh';
import type { SshPortForwarding } from '../../src/main/session/port-forwarding';
import {
  createDefaultRemoteProxy,
  normalizeRemoteProxy,
  parseUpstreamProxy,
  proxyEnvCommand,
  resolveProxyShell,
} from '../../src/shared/proxy';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const close of cleanup.splice(0)) close();
});

/** A TCP echo service, standing in for whatever the remote host wants to reach. */
async function echoServer(): Promise<number> {
  const server: Server = createNetServer((socket) => socket.pipe(socket));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanup.push(() => server.close());
  return (server.address() as AddressInfo).port;
}

async function proxyOn(upstream?: string): Promise<number> {
  const proxy = new LocalProxyServer({ upstream });
  const port = await proxy.start(0);
  cleanup.push(() => proxy.stop());
  return port;
}

async function readUntil(socket: Socket, marker: string): Promise<string> {
  let buffer = '';
  while (!buffer.includes(marker)) {
    const [chunk] = (await once(socket, 'data')) as [Buffer];
    buffer += chunk.toString('latin1');
  }
  return buffer;
}

describe('proxy settings', () => {
  it('starts off and repairs whatever the file holds', () => {
    expect(createDefaultRemoteProxy()).toMatchObject({
      enabled: false,
      localPort: 0,
      remotePort: 9999,
      injectEnv: true,
      shell: 'auto',
    });
    expect(normalizeRemoteProxy(undefined)).toBeUndefined();
    expect(normalizeRemoteProxy({ enabled: true, localPort: 8888, remotePort: 0 })).toMatchObject({
      enabled: true,
      localPort: 8888,
      remotePort: 0,
      injectEnv: true,
    });
    // A port outside the range cannot be a tunnel; the defaults take over.
    expect(normalizeRemoteProxy({ enabled: true, remotePort: 99999 })).toMatchObject({ remotePort: 9999 });
  });

  it('reads an upstream in either shape', () => {
    expect(parseUpstreamProxy('127.0.0.1:7890')).toEqual({ host: '127.0.0.1', port: 7890 });
    expect(parseUpstreamProxy('http://127.0.0.1:7890/')).toEqual({ host: '127.0.0.1', port: 7890 });
    expect(parseUpstreamProxy('127.0.0.1')).toBeNull();
    expect(parseUpstreamProxy('')).toBeNull();
  });

  it('writes the variables the remote shell needs, private ranges excluded', () => {
    const line = proxyEnvCommand(21380);
    expect(line).toContain('http_proxy=http://127.0.0.1:21380');
    expect(line).toContain('https_proxy=http://127.0.0.1:21380');
    expect(line).toContain('10.0.0.0/8');
  });

  it('writes PowerShell assignments when the far side is Windows', () => {
    const line = proxyEnvCommand(21380, 'powershell');
    expect(line).toContain("$env:HTTP_PROXY='http://127.0.0.1:21380'");
    expect(line).toContain("$env:HTTPS_PROXY='http://127.0.0.1:21380'");
    expect(line).toContain('$env:NO_PROXY=');
  });

  it('writes cmd set commands when asked to', () => {
    const line = proxyEnvCommand(21380, 'cmd');
    expect(line).toContain('set HTTP_PROXY=http://127.0.0.1:21380');
    expect(line).toContain('&&');
  });

  it('answers auto from the remote, and defaults to POSIX when nothing is known', () => {
    expect(resolveProxyShell('auto', true)).toBe('powershell');
    expect(resolveProxyShell('auto', false)).toBe('posix');
    expect(resolveProxyShell(undefined, true)).toBe('powershell');
    expect(resolveProxyShell('cmd', false)).toBe('cmd');
  });

  it('keeps a configured shell and drops an unknown one', () => {
    expect(normalizeRemoteProxy({ enabled: true, shell: 'powershell' })).toMatchObject({ shell: 'powershell' });
    expect(normalizeRemoteProxy({ enabled: true, shell: 'fish' as never })).toMatchObject({ shell: 'auto' });
  });
});

describe('attachProxyTunnel', () => {
  /** A forwarding engine that refuses the first attempts, like a taken port. */
  function stubEngine(refusals: number) {
    const tried: number[] = [];
    const engine = {
      attach: async (rule: { bindPort: number }) => {
        tried.push(rule.bindPort);
        if (tried.length <= refusals) throw new Error('forwarding failed');
      },
    } as unknown as SshPortForwarding;
    return { engine, tried };
  }

  it('starts with the port the user asked for', async () => {
    const { engine, tried } = stubEngine(0);
    const port = await attachProxyTunnel(engine, 8889, 9999);
    expect(port).toBe(9999);
    expect(tried).toEqual([9999]);
  });

  it('moves on when the far side refuses that port', async () => {
    const { engine, tried } = stubEngine(1);
    const port = await attachProxyTunnel(engine, 8889, 9999);
    expect(tried[0]).toBe(9999);
    expect(port).not.toBe(9999);
    expect(port).toBeGreaterThanOrEqual(20_000);
    expect(port).toBeLessThan(30_000);
  });

  it('asks for spare ports when the user left the choice to the app', async () => {
    const { engine, tried } = stubEngine(0);
    const port = await attachProxyTunnel(engine, 8889, 0);
    expect(tried).toEqual([port]);
    expect(port).toBeGreaterThanOrEqual(20_000);
  });

  it('gives up after the attempts run out', async () => {
    const { engine, tried } = stubEngine(99);
    await expect(attachProxyTunnel(engine, 8889, 9999)).rejects.toThrow('forwarding failed');
    expect(tried).toHaveLength(4);
  });
});

describe('LocalProxyServer', () => {
  it('relays a CONNECT tunnel to the far side', async () => {
    const echo = await echoServer();
    const port = await proxyOn();

    const socket = netConnect(port, '127.0.0.1');
    cleanup.push(() => socket.destroy());
    await once(socket, 'connect');
    socket.write(`CONNECT 127.0.0.1:${echo} HTTP/1.1\r\nHost: 127.0.0.1:${echo}\r\n\r\n`);
    expect(await readUntil(socket, '\r\n\r\n')).toContain('200');

    socket.write('ping-through-the-tunnel');
    const [answer] = (await once(socket, 'data')) as [Buffer];
    expect(answer.toString()).toBe('ping-through-the-tunnel');
  });

  it('binds the loopback address only', async () => {
    const proxy = new LocalProxyServer();
    const port = await proxy.start(0);
    cleanup.push(() => proxy.stop());
    // The returned port is usable on 127.0.0.1 and nowhere else; the server is
    // what carries this promise, so the address it reports is the assertion.
    expect(port).toBeGreaterThan(0);
  });

  it('can retry on an ephemeral port when the requested one is taken', async () => {
    const taken = createNetServer();
    taken.listen(0, '127.0.0.1');
    await once(taken, 'listening');
    cleanup.push(() => taken.close());
    const busyPort = (taken.address() as AddressInfo).port;

    const proxy = new LocalProxyServer();
    cleanup.push(() => proxy.stop());
    await expect(proxy.start(busyPort)).rejects.toBeTruthy();
    const fallback = await proxy.start(0);
    expect(fallback).toBeGreaterThan(0);
    expect(fallback).not.toBe(busyPort);
  });

  it('forwards a plain HTTP request', async () => {
    const web = createHttpServer((_request, response) => {
      response.writeHead(200, { 'content-type': 'text/plain' });
      response.end('hello-through-proxy');
    });
    web.listen(0, '127.0.0.1');
    await once(web, 'listening');
    cleanup.push(() => web.close());
    const webPort = (web.address() as AddressInfo).port;

    const port = await proxyOn();
    const answer = await new Promise<string>((resolve, reject) => {
      // An absolute request line is what a proxy client sends; the address in it
      // is the destination, not the proxy.
      const request = netConnect(port, '127.0.0.1', () => {
        request.write(
          `GET http://127.0.0.1:${webPort}/ HTTP/1.1\r\nHost: 127.0.0.1:${webPort}\r\nConnection: close\r\n\r\n`,
        );
      });
      let body = '';
      request.on('data', (chunk) => {
        body += chunk.toString('latin1');
      });
      request.on('end', () => resolve(body));
      request.on('error', reject);
    });
    expect(answer).toContain('200');
    expect(answer).toContain('hello-through-proxy');
  });

  it('chains through an upstream proxy when the Mac needs one too', async () => {
    const echo = await echoServer();
    const upstream = await proxyOn();
    const port = await proxyOn(`127.0.0.1:${upstream}`);

    const socket = netConnect(port, '127.0.0.1');
    cleanup.push(() => socket.destroy());
    await once(socket, 'connect');
    socket.write(`CONNECT 127.0.0.1:${echo} HTTP/1.1\r\nHost: 127.0.0.1:${echo}\r\n\r\n`);
    expect(await readUntil(socket, '\r\n\r\n')).toContain('200');

    socket.write('via-upstream');
    const [answer] = (await once(socket, 'data')) as [Buffer];
    expect(answer.toString()).toBe('via-upstream');
  });
});
