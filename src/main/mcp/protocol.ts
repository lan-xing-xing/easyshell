/**
 * The MCP surface: tools, and the JSON-RPC dispatch in front of them.
 *
 * Separate from `server.ts` on purpose. That file owns stdio and environment
 * and nothing else, so this one can be driven by a test with a fake bridge and
 * a captured write sink — the protocol is the part worth getting right, and it
 * should not need a child process to prove it.
 */

/** The server's name in `initialize`; an id, not display copy. */
export const SERVER_NAME = 'easyshell';
export const SERVER_VERSION = '1.0.0';

/** Protocol revisions this server answers; the newest is the fallback. */
const SUPPORTED_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const LATEST_VERSION = '2025-06-18';

/** One call to the app's bridge, already authorised by the caller. */
export type BridgeCall = (
  path: string,
  init?: { method: 'GET' | 'POST'; body?: unknown },
) => Promise<Record<string, unknown>>;

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export const TOOLS: ToolDefinition[] = [
  {
    name: 'terminal_list',
    description:
      'List the terminals the user has open in EasyShell: local shells, WSL distributions and SSH sessions. ' +
      'Each entry names the machine the tab is on, and — for an SSH tab — its hop chain: the first hop is where ' +
      "the tab's own SFTP channel ends, the last hop is the machine the shell is standing on right now. " +
      'After a nested login those are two different machines, which decides which tool can reach which. ' +
      'Call this first when you do not know which terminal to use.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'terminal_run',
    description:
      "Run a shell command inside one of the user's open terminals, as that terminal's user, on the machine that " +
      'terminal is on right now — including a machine the user reached by typing `ssh`, `su` or `sudo -i` inside it. ' +
      'The command is visible while it runs: the terminal is brought to the front, the command line is written into it, ' +
      'and its output appears there as it arrives. Returns the exit code plus stdout and stderr. ' +
      "Every command passes the user's permission mode first: in manual approval mode it waits " +
      'until the user allows it, and a refusal comes back as an error you cannot work around. ' +
      'Never start an interactive program (vim, top, less, a pager): a terminal that is still on its own machine ' +
      'runs the command without a TTY and it hangs until it is killed, and on a machine reached from inside the ' +
      'terminal the command is typed into that shell, where a full-screen program blocks everything after it. ' +
      'Use this for remote shell commands. For files use sftp_deliver (the machine the shell is on) or sftp_upload.',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description:
            'The command line to run. It is passed to the remote shell, so pipes and redirections work.',
        },
        session_id: {
          type: 'string',
          description:
            'The terminal to run in, as returned by terminal_list. Omit it to use the focused terminal.',
        },
        cwd: {
          type: 'string',
          description:
            "Absolute directory on the target machine to run from. Omit to use the shell's own directory.",
        },
        timeout_ms: {
          type: 'number',
          description: 'Give up after this many milliseconds. Defaults to the app setting.',
        },
      },
      required: ['command'],
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_focus',
    description:
      'Bring one terminal to the front so the user can watch it. Useful before a long command, ' +
      'or when you need to tell the user which terminal to look at.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'The terminal to bring to the front.' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'terminal_chain',
    description:
      'The login chain of one SSH terminal: every hop from the host the tab was opened on to the machine the ' +
      'shell is standing on, which hop the app\'s own SFTP channel ends at, and whether the app can open a file ' +
      'channel of its own on the shell\'s machine (it can when each hop in between has a saved password, because ' +
      'it dials them the way `ssh -J` does). Call this before you decide a nested machine is unreachable, and ' +
      'before placing a file on it.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: {
          type: 'string',
          description: 'The SSH terminal to describe. Omit it to use the focused terminal.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'sftp_list',
    description:
      'List files over SFTP, on one of the two machines an SSH tab carries. `target: "file"` (the default) is ' +
      'the machine the tab was opened on — what the file panel shows. `target: "terminal"` is the machine the ' +
      'shell is standing on now, which after a nested login is a different one; it is reached through the hop ' +
      'chain and needs a saved password for every hop. Returns the fileTarget that an upload must quote, and ' +
      'names both machines so you can see which one you listed.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'The SSH terminal id returned by terminal_list.' },
        target: {
          type: 'string',
          enum: ['file', 'terminal'],
          description:
            '"file" for the machine the tab was opened on, "terminal" for the machine the shell is on. Defaults to "file".',
        },
        remote_dir: { type: 'string', description: 'Absolute SFTP directory. Omit to list the SFTP home.' },
        offset: { type: 'integer', minimum: 0, description: 'Use the previous nextOffset for another page.' },
      },
      required: ['session_id'],
      additionalProperties: false,
    },
  },
  {
    name: 'sftp_upload',
    description:
      "Upload one desktop file to the machine the tab's file channel ends on — the first hop of the chain, " +
      'not the machine a nested shell is standing on. The source must be attached to the current message or be ' +
      'inside the task project directory. Keeps the source filename and creates a new file; an existing ' +
      'destination fails. Call sftp_list with target "file" first and check its fileTarget. To place a file on ' +
      'the machine the shell is on, use sftp_deliver.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'The SSH terminal id used for sftp_list.' },
        file_target: { type: 'string', description: 'The exact fileTarget returned by sftp_list.' },
        local_path: { type: 'string', description: 'Absolute source file path on the desktop.' },
        remote_dir: { type: 'string', description: 'Absolute destination directory on the SFTP target.' },
      },
      required: ['session_id', 'file_target', 'local_path', 'remote_dir'],
      additionalProperties: false,
    },
  },
  {
    name: 'sftp_deliver',
    description:
      'Upload one desktop file to the machine the shell is standing on, including a machine that is only ' +
      'reachable through a nested login behind a bastion. The app builds a connection of its own along the hop ' +
      'chain with the passwords it already keeps, so the file lands next to the shell instead of on the bastion, ' +
      'and nothing has to be moved twice. When a hop has no saved password the call fails and says which login ' +
      'is missing — do not fall back to the file panel, tell the user. The source must be attached to the current ' +
      'message or be inside the task project directory. Keeps the source filename and creates a new file.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'The SSH terminal id returned by terminal_list.' },
        file_target: {
          type: 'string',
          description: 'The fileTarget of the listed target: the shell\'s machine, as sftp_list reports it with target "terminal".',
        },
        local_path: { type: 'string', description: 'Absolute source file path on the desktop.' },
        remote_dir: {
          type: 'string',
          description: "Absolute destination directory on the machine the shell is standing on.",
        },
      },
      required: ['session_id', 'file_target', 'local_path', 'remote_dir'],
      additionalProperties: false,
    },
  },
];

/** A tool result: text the model reads, and whether the call failed. */
export interface ToolResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

function text(value: string): ToolResult {
  return { content: [{ type: 'text', text: value }] };
}

/**
 * One hop, drawn the way the chain reads: leftmost is the host the tab dialed.
 *
 * The marks are the whole point: they say which tool operates on which machine,
 * which is the thing an agent cannot see from a bare `target=` string.
 */
function describeHop(raw: unknown): string {
  const hop = (raw ?? {}) as Record<string, unknown>;
  const label = String(hop['label'] ?? '');
  const address =
    typeof hop['host'] === 'string' && hop['host'] && hop['host'] !== label
      ? ` [${String(hop['username'] ?? '')}@${hop['host']}${
          typeof hop['port'] === 'number' ? `:${hop['port']}` : ''
        }]`
      : '';
  const marks: string[] = [];
  if (hop['sameHost'] === true) marks.push('same machine, other account');
  if (hop['fileChannel'] === true) marks.push('file channel — sftp_upload');
  if (hop['shell'] === true) marks.push('shell — terminal_run, sftp_deliver');
  if (hop['savedPassword'] === true) marks.push('password saved');
  return `- ${String(hop['index'] ?? '')}. ${label}${address}${
    marks.length > 0 ? ` (${marks.join('; ')})` : ''
  }`;
}

export function describeSessions(payload: Record<string, unknown>): string {
  const sessions = Array.isArray(payload['sessions']) ? payload['sessions'] : [];
  if (sessions.length === 0) {
    return 'No terminals are open. Ask the user to open one before running anything.';
  }
  const lines: string[] = [];
  for (const raw of sessions) {
    const session = (raw ?? {}) as Record<string, unknown>;
    const parts = [
      `id=${String(session['id'] ?? '')}`,
      `kind=${String(session['kind'] ?? '')}`,
      `target=${String(session['target'] ?? '')}`,
      `status=${String(session['status'] ?? '')}`,
    ];
    if (typeof session['cwd'] === 'string') parts.push(`cwd=${session['cwd']}`);
    if (session['focused'] === true) parts.push('focused');
    lines.push(`- ${parts.join(' ')}`);
    const hops = Array.isArray(session['hops']) ? session['hops'] : [];
    if (hops.length === 0) continue;
    lines.push(
      `  sftp_upload writes on ${String(session['fileTarget'] ?? '?')}; ` +
        `terminal_run acts on ${String(session['shellTarget'] ?? '?')}`,
    );
    for (const hop of hops) lines.push(`  ${describeHop(hop)}`);
    if (session['nested'] === true) {
      lines.push(
        session['chainReachable'] === true
          ? "  the app can open a file channel of its own on the shell's machine: sftp_deliver writes there"
          : `  no channel of the app's own to the shell's machine: ${String(
              session['chainBlockedBy'] ?? 'unknown reason',
            )}`,
      );
    }
  }
  return [`Terminals (${sessions.length}):`, ...lines].join('\n');
}

/** What `terminal_chain` answers: the chain, and what it can carry. */
export function describeChain(payload: Record<string, unknown>): string {
  const hops = Array.isArray(payload['hops']) ? payload['hops'] : [];
  const nested = payload['nested'] === true;
  const reachable = payload['reachable'] === true;
  const lines = [
    `terminal: ${String(payload['sessionId'] ?? '')}`,
    `login chain (${hops.length} hop${hops.length === 1 ? '' : 's'}):`,
  ];
  for (const hop of hops) lines.push(`  ${describeHop(hop)}`);
  lines.push('');
  lines.push(`sftp_upload writes on: ${String(payload['fileLabel'] ?? '')}`);
  lines.push(`terminal_run and sftp_deliver act on: ${String(payload['shellLabel'] ?? '')}`);
  if (!nested) {
    lines.push('The shell is on the first hop: sftp_upload and terminal_run reach the same machine.');
    return lines.join('\n');
  }
  lines.push(
    reachable
      ? 'The app can open its own file channel on the shell\'s machine: use sftp_deliver, or sftp_list with target "terminal".'
      : `The app cannot open a channel to the shell's machine: ${String(payload['reason'] ?? 'unknown reason')}.`,
  );
  const missing = Array.isArray(payload['missing']) ? payload['missing'].map(String) : [];
  if (missing.length > 0) {
    lines.push(
      `Missing saved password for: ${missing.join(', ')}. Once the user logs in to that host in this terminal and keeps the password, the delivery needs no further steps. Until then the fallback is two moves: sftp_upload to the first hop, then terminal_run a scp from that machine to the shell's machine.`,
    );
  }
  return lines.join('\n');
}

/** What `sftp_deliver` answers: where the file landed, and how it got there. */
export function describeDeliver(payload: Record<string, unknown>): string {
  const chain = Array.isArray(payload['chain']) ? payload['chain'] : [];
  const route = chain
    .map((hop) => String((hop as Record<string, unknown>)['label'] ?? ''))
    .filter(Boolean)
    .join(' -> ');
  return [
    `delivered: ${String(payload['path'] ?? '')}`,
    `machine: ${String(payload['fileTarget'] ?? '')}`,
    `via: a channel of the app's own${route ? `, dialed ${route}` : ''}`,
  ].join('\n');
}

export function describeRun(payload: Record<string, unknown>): ToolResult {
  const code = payload['code'];
  const timedOut = payload['timedOut'] === true;
  const stdout = typeof payload['stdout'] === 'string' ? payload['stdout'] : '';
  const stderr = typeof payload['stderr'] === 'string' ? payload['stderr'] : '';
  const header = [
    `terminal: ${String(payload['target'] ?? payload['sessionId'] ?? '')}`,
    `exit code: ${code === null || code === undefined ? 'none' : String(code)}${
      timedOut ? ' (timed out)' : ''
    }`,
  ];
  const body = ['stdout:', stdout.trimEnd() || '(empty)'];
  if (stderr.trim()) body.push('stderr:', stderr.trimEnd());
  // A non-zero exit is information, not a protocol failure: the tool ran, and
  // the model has to read the code rather than an error object. Marking it as an
  // error made every adapter paint the row "failed", including a command that
  // ended on a deliberate `ls` of a path that no longer exists. Only a run that
  // never finished is a failed call.
  const failed = timedOut || code === null || code === undefined;
  return { content: [{ type: 'text', text: [...header, ...body].join('\n') }], isError: failed };
}

export async function callTool(
  call: BridgeCall,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolResult> {
  if (name === 'terminal_list') {
    return text(describeSessions(await call('/sessions')));
  }
  if (name === 'terminal_focus') {
    const payload = await call('/focus', { method: 'POST', body: { sessionId: args['session_id'] } });
    return text(`brought terminal ${String(payload['sessionId'] ?? '')} to the front`);
  }
  if (name === 'terminal_run') {
    const command = typeof args['command'] === 'string' ? args['command'].trim() : '';
    if (!command) return { ...text('command is required'), isError: true };
    const payload = await call('/run', {
      method: 'POST',
      body: {
        command,
        sessionId: args['session_id'],
        cwd: args['cwd'],
        timeoutMs: args['timeout_ms'],
      },
    });
    return describeRun(payload);
  }
  if (name === 'terminal_chain') {
    const sessionId = typeof args['session_id'] === 'string' ? args['session_id'].trim() : '';
    const payload = await call(
      `/chain${sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : ''}`,
    );
    return text(describeChain(payload));
  }
  if (name === 'sftp_list' || name === 'sftp_upload' || name === 'sftp_deliver') {
    const path =
      name === 'sftp_list' ? '/sftp/list' : name === 'sftp_upload' ? '/sftp/upload' : '/sftp/deliver';
    const payload = await call(path, {
      method: 'POST',
      body: {
        sessionId: args['session_id'],
        target: args['target'],
        fileTarget: args['file_target'],
        localPath: args['local_path'],
        remoteDir: args['remote_dir'],
        offset: args['offset'],
      },
    });
    if (name === 'sftp_deliver') return text(describeDeliver(payload));
    if (name === 'sftp_list') {
      // A listing of the first hop is the common answer to a nested question, and
      // saying so here is what stops an agent from reporting the inner machine as
      // unreachable when it merely asked the wrong machine.
      const note =
        payload['nested'] === true && payload['target'] !== 'terminal'
          ? `\nnote: this is the machine the tab was opened on. The shell is on ${String(
              payload['terminalTarget'] ?? '',
            )}; list it with target "terminal", and write there with sftp_deliver.`
          : '';
      return text(JSON.stringify(payload) + note);
    }
    return text(JSON.stringify(payload));
  }
  return { ...text(`unknown tool: ${name}`), isError: true };
}

/* --------------------------------------------------------------- dispatch */

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
}

export interface McpHandlerOptions {
  call: BridgeCall;
  /** Writes one message. The stdio transport owns the trailing newline. */
  write(message: Record<string, unknown>): void;
}

/**
 * Builds the line handler for MCP's stdio transport.
 *
 * Two rules the protocol is unforgiving about: a notification carries no id and
 * must never be answered, and a failed *tool call* is a result (`isError`) while
 * a failed *request* is a JSON-RPC error. Getting either wrong hangs or
 * confuses a client, so both are decided here rather than by the caller.
 */
export function createMcpHandler(options: McpHandlerOptions): (line: string) => Promise<void> {
  const { call, write } = options;

  const respond = (id: number | string, result: unknown): void => {
    write({ jsonrpc: '2.0', id, result });
  };

  const dispatch = async (message: JsonRpcMessage): Promise<void> => {
    const { id, method, params } = message;
    const notification = id === undefined || id === null;

    switch (method) {
      case 'initialize': {
        const requested =
          typeof params?.['protocolVersion'] === 'string' ? params['protocolVersion'] : '';
        if (notification) return;
        respond(id, {
          protocolVersion: SUPPORTED_VERSIONS.has(requested) ? requested : LATEST_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        });
        return;
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
      case 'initialized':
        return;
      case 'ping':
        if (!notification) respond(id, {});
        return;
      case 'tools/list':
        if (!notification) respond(id, { tools: TOOLS });
        return;
      case 'tools/call': {
        const name = typeof params?.['name'] === 'string' ? params['name'] : '';
        const args =
          params?.['arguments'] && typeof params['arguments'] === 'object'
            ? (params['arguments'] as Record<string, unknown>)
            : {};
        try {
          const result = await callTool(call, name, args);
          if (!notification) respond(id, result);
        } catch (error) {
          // The model has to be able to read what went wrong and try something
          // else, which is only possible if this arrives as a result.
          const message = error instanceof Error ? error.message : String(error);
          if (!notification) {
            respond(id, { content: [{ type: 'text', text: message }], isError: true });
          }
        }
        return;
      }
      default:
        if (!notification) {
          write({
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `method not found: ${String(method ?? '')}` },
          });
        }
    }
  };

  return async (line: string): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      // A client that logs to the same pipe is not protocol traffic.
      return;
    }
    if (!parsed || typeof parsed !== 'object') return;
    await dispatch(parsed as JsonRpcMessage);
  };
}
