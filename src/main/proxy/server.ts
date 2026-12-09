/**
 * The proxy a host without internet borrows from this machine.
 *
 * It speaks plain HTTP proxy: `CONNECT host:port` for anything TLS, absolute-URI
 * requests for plain HTTP. That is what the remote shell's `http_proxy` variable
 * promises, and it is deliberately the smallest surface that promise needs — no
 * TLS interception, no certificate, no authentication on the loopback socket.
 *
 * Two properties matter more than features here:
 *
 *   - It binds `127.0.0.1` only. A proxy on `0.0.0.0` would hand this machine's
 *     network to everyone on the LAN, which is how a debugging aid becomes an
 *     open relay.
 *   - When this Mac itself needs a proxy to reach the internet (Clash without
 *     TUN), the server chains to it instead of dialling out directly, so the
 *     tunnel works on either machine setup without a second code path.
 */

import { createServer, request as httpRequest } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import { connect as netConnect } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';
import { parseUpstreamProxy } from '../../shared/proxy';

/** Long enough for a slow host, short enough that a dead one does not hang a tab. */
const CONNECT_TIMEOUT_MS = 15_000;

export interface LocalProxyServerOptions {
  /** Another proxy this one sends its traffic through (`127.0.0.1:7890`). */
  upstream?: string;
}

interface ProxyTarget {
  host: string;
  port: number;
}

/** `host:port` from a CONNECT line, or from an absolute request URI. */
function connectTarget(url: string | undefined): ProxyTarget | null {
  if (!url) return null;
  const trimmed = url.trim();
  const separator = trimmed.lastIndexOf(':');
  if (separator <= 0) return null;
  const host = trimmed.slice(0, separator).replace(/^\[|\]$/g, '');
  const port = Number(trimmed.slice(separator + 1));
  if (!host || !Number.isFinite(port) || port <= 0 || port > 65535) return null;
  return { host, port };
}

export class LocalProxyServer {
  private server: HttpServer | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly upstream: ProxyTarget | null;
  private stopped = false;

  constructor(options: LocalProxyServerOptions = {}) {
    this.upstream = parseUpstreamProxy(options.upstream);
  }

  /**
   * Starts listening; returns the port that was actually taken.
   *
   * `0` asks the OS for a free port, which is the default: the tunnel is
   * per-session, and a fixed port would collide the moment two hosts are open
   * with the feature on.
   */
  async start(port: number): Promise<number> {
    if (this.stopped) throw new Error('The proxy has already been stopped');
    const server = createServer((request, response) => this.onRequest(request, response));
    server.on('connect', (request, socket, head) => this.onConnect(request, socket as Socket, head));
    server.on('connection', (socket) => {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    });
    // A browser or a tool that opens and drops sockets is not an error worth
    // printing; the socket is simply gone.
    server.on('clientError', (_error, socket) => socket.destroy());

    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        // A port already taken must not leave a half-built server behind: the
        // caller retries on another port with the same instance.
        server.close();
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, '127.0.0.1');
    });

    this.server = server;
    return (server.address() as AddressInfo).port;
  }

  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    for (const socket of this.sockets) socket.destroy();
    this.sockets.clear();
    this.server?.close();
    this.server = null;
  }

  /** `CONNECT host:port`: open the far side, then hand the bytes over. */
  private onConnect(request: IncomingMessage, client: Socket, head: Buffer): void {
    if (this.stopped) {
      client.destroy();
      return;
    }
    const target = connectTarget(request.url);
    if (!target) {
      client.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }

    const upstream = this.upstream;
    const peer = netConnect({
      host: upstream ? upstream.host : target.host,
      port: upstream ? upstream.port : target.port,
    });
    this.track(peer);
    this.track(client);

    const timer = setTimeout(() => {
      peer.destroy();
      client.destroy();
    }, CONNECT_TIMEOUT_MS);
    peer.once('close', () => clearTimeout(timer));

    peer.once('error', () => {
      if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    });

    peer.once('connect', () => {
      if (this.stopped) {
        peer.destroy();
        client.destroy();
        return;
      }
      if (!upstream) {
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) peer.write(head);
        this.bridge(client, peer);
        return;
      }
      // Through another proxy the client's tunnel only exists once the far side
      // says 200; forwarding the request blind would hide a refusal.
      let response = '';
      const onData = (chunk: Buffer) => {
        response += chunk.toString('latin1');
        const end = response.indexOf('\r\n\r\n');
        if (end < 0) return;
        peer.off('data', onData);
        const status = /^HTTP\/1\.[01] (\d{3})/.exec(response)?.[1];
        if (status !== '200') {
          peer.destroy();
          if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
          return;
        }
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) peer.write(head);
        this.bridge(client, peer);
      };
      peer.on('data', onData);
      peer.write(
        `CONNECT ${target.host}:${target.port} HTTP/1.1\r\nHost: ${target.host}:${target.port}\r\n\r\n`,
      );
    });
  }

  /** Plain HTTP: forward the request, stream the answer back unchanged. */
  private onRequest(request: IncomingMessage, response: ServerResponse): void {
    if (this.stopped) {
      response.writeHead(503);
      response.end();
      return;
    }
    const absolute = request.url && /^https?:\/\//i.test(request.url);
    const host = request.headers.host;
    if (!absolute && !host) {
      response.writeHead(400);
      response.end();
      return;
    }

    const url = new URL(absolute ? (request.url as string) : `http://${host}${request.url ?? '/'}`);
    const port = Number(url.port) || (url.protocol === 'https:' ? 443 : 80);
    const headers = { ...request.headers, host: url.host };
    const upstream = this.upstream;

    const forwarded = httpRequest(
      {
        host: upstream ? upstream.host : url.hostname.replace(/^\[|\]$/g, ''),
        port: upstream ? upstream.port : port,
        method: request.method,
        // Through a proxy the target stays in the request line, which is how an
        // HTTP proxy knows where to go; direct requests carry only the path.
        path: upstream ? url.href : `${url.pathname}${url.search}`,
        headers,
        timeout: CONNECT_TIMEOUT_MS,
      },
      (answer) => {
        response.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(response);
      },
    );

    forwarded.on('timeout', () => forwarded.destroy(new Error('Proxy request timed out')));
    forwarded.on('error', () => {
      if (!response.headersSent) response.writeHead(502);
      response.end();
    });
    request.pipe(forwarded);
  }

  /** Relays bytes both ways and tears both sides down together. */
  private bridge(a: Socket, b: Socket): void {
    this.track(a);
    this.track(b);
    a.pipe(b);
    b.pipe(a);
    const shutdown = () => {
      a.destroy();
      b.destroy();
    };
    a.on('error', shutdown);
    b.on('error', shutdown);
    a.on('close', shutdown);
    b.on('close', shutdown);
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
  }
}
