/** A Claude session: `location` is "host" or a sandbox name, `path` its socket's path there, `info` its registry entry (see msgSessionInfo). */
interface MsgSession {
  location: string;
  path: string;
  info?: Record<string, unknown>;
}

export interface MsgNodeOptions {
  role: 'hub' | 'spoke';
  service: string;
  version: string;
  /** "host" for the hub, the sandbox name for a spoke. */
  location: string;
  listenHost: string;
  listenPort: number;
  /** Where a spoke reaches the hub. */
  hubHost: string;
  hubPort: number;
  /** Hub only: one <sandbox>.json ({ hostPort }) per registered sandbox. */
  registryDir: string;
  /** Lists this node's stand-in sockets and registry entries, so a successor can remove those of a crashed one. */
  mirrorsFile: string;
  pollMs: number;
  staleMs: number;
  /** Hub only: exit after this long without a reachable sandbox. */
  idleExitMs: number;
}

/** In-process callbacks, for the hub only: a spoke is started from its serialized source, which carries nothing but MsgNodeOptions. */
export interface MsgNodeHooks {
  /** Runs before the process exits (idle exit, SHUTDOWN, SIGTERM, SIGINT). */
  onExit?: () => Promise<void>;
}

// The msg* helpers and messagingNode run in two places: on the host (the hub,
// in-process under Bun) and, serialized by msgNodeSource, under the sandbox's
// Node (the spoke). They may only use each other and Node built-ins, loaded
// with require.

/** The stand-in socket directory of the current user on this side. */
export function msgMirrorDir(uid: number): string {
  return `/tmp/safe-agent-cli-msg-${uid}`;
}

/** Splits a connection's first line off the bytes received so far; null until the newline has arrived. */
export function msgSplitHeader(received: Uint8Array): { line: string; rest: Uint8Array } | null {
  const end = received.indexOf(10);
  if (end < 0) return null;
  return { line: new TextDecoder().decode(received.subarray(0, end)).trim(), rest: received.subarray(end + 1) };
}

/** A registry entry without what ties it to its process and socket: the part a stand-in's entry copies. */
export function msgSessionInfo(entry: Record<string, unknown>): Record<string, unknown> {
  const info: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(entry)) {
    if (key !== 'pid' && key !== 'procStart' && key !== 'pidDomain' && key !== 'messagingSocketPath') info[key] = value;
  }
  return info;
}

/** The stand-in socket for `session` in `mirrorDir`, prefixed with its location so sessions from different sides never collide. */
export function msgMirrorPath(mirrorDir: string, session: { location: string; path: string }): string {
  const name = session.path.slice(session.path.lastIndexOf('/') + 1);
  return `${mirrorDir}/${session.location.replace(/[^A-Za-z0-9_.-]/g, '_')}-${name.endsWith('.sock') ? name : `${name}.sock`}`;
}

/** Replaces every reply address `uds:<from>` in `text` with `uds:<to>`. Claude writes JSON lines, so the JSON-escaped form of a path is replaced first, then any raw form that differs from it. */
export function msgRewriteAddresses(text: string, pairs: ReadonlyArray<readonly [string, string]>): string {
  const escaped = (path: string) => JSON.stringify(path).slice(1, -1);
  let result = text;
  for (const [from, to] of pairs) {
    result = result.split(`uds:${escaped(from)}`).join(`uds:${escaped(to)}`);
    if (escaped(from) !== from) result = result.split(`uds:${from}`).join(`uds:${to}`);
  }
  return result;
}

/** The hub (role "hub", on the host) or a spoke (role "spoke", in a sandbox): one program, two roles. */
export function messagingNode(opts: MsgNodeOptions, hooks: MsgNodeHooks = {}): void {
  const net: typeof import('node:net') = require('node:net');
  const fs: typeof import('node:fs') = require('node:fs');
  const os: typeof import('node:os') = require('node:os');
  const childProcess: typeof import('node:child_process') = require('node:child_process');
  type Socket = import('node:net').Socket;
  interface Mirror {
    server: import('node:net').Server;
    target: MsgSession;
    placeholder: import('node:child_process').ChildProcess | null;
    entryPath: string | null;
    entryText: string;
  }
  interface SandboxState {
    hostPort: number;
    sessions: MsgSession[];
    mirrorDir: string | null;
    error: string | null;
    lastOkAt: number;
    version?: string;
  }

  // The last lines are also kept in memory for the LOG command: a spoke's log file lives inside its sandbox.
  const recentLog: string[] = [];
  const log = (message: string) => {
    const line = `${new Date().toISOString()} ${message}`;
    console.log(line);
    recentLog.push(line);
    if (recentLog.length > 500) recentLog.shift();
  };
  // The hub re-evaluates everything every poll: log each distinct problem once.
  const logged = new Set<string>();
  const logOnce = (message: string) => {
    if (logged.has(message)) return;
    logged.add(message);
    log(message);
  };
  const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
  const label = (session: MsgSession) => `${session.location}:${session.path}`;
  const nameOf = (session: MsgSession) => String(session.info?.['name'] ?? '?');
  const reply = (socket: Socket, value: unknown) => socket.end(`${JSON.stringify(value)}\n`);

  const mirrorDir = msgMirrorDir(process.getuid?.() ?? 0);
  const sessionsDir = `${process.env['CLAUDE_CONFIG_DIR'] || `${os.homedir()}/.claude`}/sessions`;
  let sessions: MsgSession[] = [];
  const mirrors = new Map<string, Mirror>();
  const sandboxes = new Map<string, SandboxState>();
  let lastSyncAt = 0;

  // --- this side's sessions ---

  const canConnect = (path: string) =>
    new Promise<boolean>((resolve) => {
      const socket = net.connect({ path });
      const settle = (ok: boolean) => {
        socket.destroy();
        resolve(ok);
      };
      socket.setTimeout(500, () => settle(false));
      socket.once('connect', () => settle(true));
      socket.once('error', () => settle(false));
    });

  // A session removes its socket when it exits; only a crashed one leaves a
  // socket nothing answers on. So a socket that answered once is only re-probed
  // every 30 s instead of being connected to on every poll.
  const answeredAt = new Map<string, number>();
  const isLive = async (path: string) => {
    const at = answeredAt.get(path);
    if (at !== undefined && Date.now() - at < 30_000) return true;
    if (await canConnect(path)) {
      answeredAt.set(path, Date.now());
      return true;
    }
    answeredAt.delete(path);
    return false;
  };

  /** Our own stand-ins and those a crashed predecessor recorded. */
  const ownStandIns = () => {
    const paths = new Set(mirrors.keys());
    try {
      const recorded: unknown = JSON.parse(fs.readFileSync(opts.mirrorsFile, 'utf8'));
      if (Array.isArray(recorded)) for (const path of recorded) if (typeof path === 'string') paths.add(path);
    } catch {
      // none recorded
    }
    return paths;
  };

  /** This side's live Claude sessions: the registry entries whose socket answers, except stand-ins. */
  const scanLocal = async (): Promise<MsgSession[]> => {
    let files: string[];
    try {
      files = fs.readdirSync(sessionsDir).filter((file) => file.endsWith('.json'));
    } catch {
      return [];
    }
    const standIns = ownStandIns();
    const found: MsgSession[] = [];
    for (const file of files.sort()) {
      let entry: unknown;
      try {
        entry = JSON.parse(fs.readFileSync(`${sessionsDir}/${file}`, 'utf8'));
      } catch {
        continue; // being rewritten by its session; the next poll reads it
      }
      if (typeof entry !== 'object' || entry === null) continue;
      const path = (entry as Record<string, unknown>)['messagingSocketPath'];
      if (typeof path !== 'string' || path.startsWith(`${mirrorDir}/`) || standIns.has(path) || !(await isLive(path))) continue;
      found.push({ location: opts.location, path, info: msgSessionInfo(entry as Record<string, unknown>) });
    }
    for (const path of [...answeredAt.keys()]) if (!found.some((session) => session.path === path)) answeredAt.delete(path);
    return found;
  };

  const describe = (list: MsgSession[]) => (list.length > 0 ? list.map((s) => `${nameOf(s)} (${s.path})`).join(', ') : 'none');
  const updateSessions = (next: MsgSession[]) => {
    if (describe(next) !== describe(sessions)) log(`${opts.location} sessions: ${describe(next)}`);
    sessions = next;
  };

  // --- stand-ins ---

  const pidDomain = (() => {
    try {
      return `linux:${fs.readFileSync('/etc/machine-id', 'utf8').trim()}:${fs.readlinkSync('/proc/self/ns/pid')}`;
    } catch {
      return null;
    }
  })();

  /** Field 22 of /proc/<pid>/stat; the fields after the ")" that ends the command name start at field 3. */
  const procStart = (pid: number): string | undefined => {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  };

  const isAlive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      return (e as { code?: string }).code === 'EPERM';
    }
  };

  /**
   * A process for a stand-in's registry entry to name: Claude checks the pid against a live process. A `cat` reading a
   * pipe from this node ends with this node. The stand-in's socket is listened on by this node, not by the placeholder,
   * so a Claude may refuse a `notify_when_idle` subscription to a stand-in.
   */
  const spawnPlaceholder = () => {
    const child = childProcess.spawn('cat', [], { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', (e) => logOnce(`cannot start a placeholder process: ${e.message}`));
    return child.pid === undefined ? null : child;
  };

  /** Registers the stand-in at `path` the way its session registered itself, under the placeholder's pid. Rewritten whenever the session's entry changes. */
  const writeEntry = (path: string, mirror: Mirror) => {
    const pid = mirror.placeholder?.pid;
    if (!mirror.target.info || pid === undefined) return;
    if (!pidDomain) {
      logOnce("cannot determine this machine's pid domain: stand-ins are not registered");
      return;
    }
    let start: string | undefined;
    try {
      start = procStart(pid);
    } catch {
      logOnce(`placeholder ${pid} for ${label(mirror.target)} is gone: not registered`);
      return;
    }
    if (start === undefined) {
      logOnce(`no start time for placeholder ${pid} (${label(mirror.target)}): not registered`);
      return;
    }
    const text = `${JSON.stringify({ ...mirror.target.info, pid, procStart: start, pidDomain, messagingSocketPath: path })}\n`;
    if (text === mirror.entryText) return;
    const entryPath = `${sessionsDir}/${pid}.json`;
    try {
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.writeFileSync(`${entryPath}.tmp`, text);
      fs.renameSync(`${entryPath}.tmp`, entryPath);
    } catch (e) {
      logOnce(`cannot register ${path}: ${errorText(e)}`);
      return;
    }
    mirror.entryPath = entryPath;
    mirror.entryText = text;
  };

  const recordMirrors = () => {
    const paths = [...mirrors].flatMap(([path, mirror]) => (mirror.entryPath ? [path, mirror.entryPath] : [path]));
    try {
      fs.writeFileSync(opts.mirrorsFile, `${JSON.stringify(paths)}\n`);
    } catch (e) {
      logOnce(`cannot record stand-ins in ${opts.mirrorsFile}: ${errorText(e)}`);
    }
  };

  /** Removes what a crashed predecessor left behind: sockets nothing answers on, registry entries whose placeholder is gone. */
  const removeLeftovers = async () => {
    let paths: unknown;
    try {
      paths = JSON.parse(fs.readFileSync(opts.mirrorsFile, 'utf8'));
    } catch {
      return;
    }
    if (!Array.isArray(paths)) return;
    for (const path of paths) {
      if (typeof path !== 'string') continue;
      try {
        if (path.endsWith('.json')) {
          const pid = (JSON.parse(fs.readFileSync(path, 'utf8')) as { pid?: unknown }).pid;
          if (typeof pid === 'number' && isAlive(pid)) continue;
        } else if (await canConnect(path)) continue;
        fs.unlinkSync(path);
      } catch {
        // already gone
      }
    }
  };

  const openMirror = (path: string, target: MsgSession) =>
    new Promise<void>((resolve) => {
      try {
        fs.unlinkSync(path); // a crashed predecessor's: the mirror directory is ours alone
      } catch {
        // not there
      }
      const server = net.createServer({ allowHalfOpen: true }, (socket) => onMirrorConnection(socket, target));
      server.once('error', (e) => {
        logOnce(`cannot listen on ${path}: ${errorText(e)}`);
        resolve();
      });
      server.listen(path, () => {
        try {
          fs.chmodSync(path, 0o600);
        } catch {
          // best effort; the directory is 0700
        }
        mirrors.set(path, { server, target, placeholder: spawnPlaceholder(), entryPath: null, entryText: '' });
        resolve();
      });
    });

  const closeMirror = (path: string) => {
    const mirror = mirrors.get(path);
    if (!mirror) return;
    mirrors.delete(path);
    mirror.server.close();
    mirror.placeholder?.kill();
    for (const file of [path, mirror.entryPath]) {
      if (!file) continue;
      try {
        fs.unlinkSync(file);
      } catch {
        // already gone
      }
    }
  };

  /** Makes this side's stand-ins match `remotes`. */
  const syncMirrors = async (remotes: MsgSession[]) => {
    try {
      fs.mkdirSync(mirrorDir, { recursive: true, mode: 0o700 });
    } catch (e) {
      logOnce(`cannot create ${mirrorDir}: ${errorText(e)}`);
      return;
    }
    const wanted = new Map(remotes.map((remote) => [msgMirrorPath(mirrorDir, remote), remote]));
    for (const [path, mirror] of mirrors) {
      const target = wanted.get(path);
      if (!target || label(target) !== label(mirror.target)) closeMirror(path);
    }
    for (const [path, target] of wanted) {
      const mirror = mirrors.get(path);
      if (!mirror) await openMirror(path, target);
      else mirror.target = target; // its status may have changed
    }
    for (const [path, mirror] of mirrors) writeEntry(path, mirror);
    recordMirrors();
  };

  const closeAllMirrors = () => {
    for (const path of [...mirrors.keys()]) closeMirror(path);
    recordMirrors();
  };

  // --- connections ---
  //
  // Forwarding uses plain data/end listeners and our own buffer instead of pause() and pipe(), so nothing a
  // sender writes before the destination is connected can be lost: SendMessage writes and closes at once.

  interface Channel {
    /** Applied line by line to what passes through (the hub's address rewrite). */
    rewrite: ((text: string) => string) | null;
    forward: (chunk: Uint8Array) => void;
    end: () => void;
    /** Starts delivering to `dest`: everything held so far, then whatever follows, including the end of the sender's side. */
    to: (dest: Socket) => void;
  }

  /** What `socket` sends, held until a destination is attached. */
  const channel = (socket: Socket): Channel => {
    const held: Uint8Array[] = [];
    let ended = false;
    let dest: Socket | null = null;
    let partial = Buffer.alloc(0);
    const deliver = (chunk: Uint8Array) => {
      if (chunk.length === 0) return;
      if (!dest) {
        held.push(chunk);
        return;
      }
      if (!dest.write(chunk)) {
        socket.pause();
        dest.once('drain', () => socket.resume());
      }
    };
    const self: Channel = {
      rewrite: null,
      forward(chunk) {
        if (!self.rewrite) {
          deliver(chunk);
          return;
        }
        // Claude writes one JSON message per line: rewrite whole lines, so an address split across chunks is still found.
        partial = Buffer.concat([partial, chunk]);
        const end = partial.lastIndexOf(10);
        if (end < 0) {
          if (partial.length > 4 << 20) {
            deliver(partial);
            partial = Buffer.alloc(0);
          }
          return;
        }
        const lines = partial.subarray(0, end + 1).toString('utf8');
        partial = partial.subarray(end + 1);
        deliver(Buffer.from(self.rewrite(lines)));
      },
      end() {
        if (self.rewrite && partial.length > 0) deliver(Buffer.from(self.rewrite(partial.toString('utf8'))));
        partial = Buffer.alloc(0);
        if (dest) dest.end();
        else ended = true;
      },
      to(target) {
        dest = target;
        for (const chunk of held.splice(0)) target.write(chunk);
        if (ended) target.end();
      },
    };
    return self;
  };

  const listen = (socket: Socket): Channel => {
    const result = channel(socket);
    socket.on('data', (chunk: Uint8Array) => result.forward(chunk));
    socket.once('end', () => result.end());
    return result;
  };

  /** Hub only: the address rewrite for data travelling from side `from` to side `to`: each of `from`'s sessions becomes its stand-in on `to`. */
  const rewriteFor = (from: string | undefined, to: string | undefined): ((text: string) => string) | null => {
    if (opts.role !== 'hub' || from === undefined || to === undefined || from === to) return null;
    const fromSessions = from === opts.location ? sessions : (sandboxes.get(from)?.sessions ?? []);
    const toMirrorDir = to === opts.location ? mirrorDir : (sandboxes.get(to)?.mirrorDir ?? null);
    if (!toMirrorDir) return null;
    const pairs = fromSessions.map((session) => [session.path, msgMirrorPath(toMirrorDir, session)] as const);
    return (text) => msgRewriteAddresses(text, pairs);
  };

  /** Connects two sockets whose channels are already listening. Half-closes pass through: a client may end its side and still read the answer. */
  const join = (a: Socket, fromA: Channel, b: Socket, fromB: Channel) => {
    fromA.to(b);
    fromB.to(a);
    const fail = () => {
      a.destroy();
      b.destroy();
    };
    a.on('error', fail);
    b.on('error', fail);
  };

  /** Opens `upstream`, sends `header` first, then joins it with `socket`. Until it is connected, `fromSocket` holds what arrives. */
  const connectUpstream = (
    socket: Socket,
    fromSocket: Channel,
    upstream: Socket,
    header: string,
    backRewrite: ((text: string) => string) | null,
    onUnreachable: (e: Error) => void,
  ) => {
    const fromUpstream = listen(upstream);
    fromUpstream.rewrite = backRewrite;
    let connected = false;
    upstream.on('error', (e) => {
      if (connected) return;
      onUnreachable(e);
      socket.destroy();
    });
    upstream.once('connect', () => {
      connected = true;
      if (header) upstream.write(header);
      join(socket, fromSocket, upstream, fromUpstream);
    });
  };

  /** A local Claude session connected to a stand-in: carry the connection to the side `target` lives on. */
  const onMirrorConnection = (local: Socket, target: MsgSession) => {
    local.on('error', () => local.destroy());
    const fromLocal = listen(local);
    fromLocal.rewrite = rewriteFor(opts.location, target.location);
    const host = opts.role === 'hub' ? '127.0.0.1' : opts.hubHost;
    const port = opts.role === 'hub' ? sandboxes.get(target.location)?.hostPort : opts.hubPort;
    if (port === undefined) {
      log(`no route to ${target.location} for ${label(target)}`);
      local.destroy();
      return;
    }
    const header = `CONNECT ${JSON.stringify(opts.role === 'hub' ? { path: target.path } : { location: target.location, path: target.path, from: opts.location })}\n`;
    connectUpstream(
      local,
      fromLocal,
      net.connect({ host, port, allowHalfOpen: true }),
      header,
      rewriteFor(target.location, opts.location),
      (e) => log(`cannot reach ${host}:${port} for ${label(target)}: ${e.message}`),
    );
  };

  /** A remote side wants one of our sessions, or (hub only) a session in another sandbox. `from` is the side it comes from, sent by spokes. */
  const onConnect = (
    socket: Socket,
    target: { location?: string; path?: string; from?: string },
    fromRemote: Channel,
    rest: Uint8Array,
  ) => {
    const location = target.location ?? opts.location;
    const path = target.path ?? '';
    let upstream: Socket;
    let header = '';
    if (location === opts.location) {
      if (!sessions.some((session) => session.path === path)) {
        log(`refused CONNECT to ${location}:${path}: not a live session here`);
        socket.destroy();
        return;
      }
      upstream = net.connect({ path, allowHalfOpen: true });
    } else {
      const port = opts.role === 'hub' ? sandboxes.get(location)?.hostPort : undefined;
      if (port === undefined) {
        log(`refused CONNECT to ${location}:${path}: unknown sandbox`);
        socket.destroy();
        return;
      }
      upstream = net.connect({ host: '127.0.0.1', port, allowHalfOpen: true });
      header = `CONNECT ${JSON.stringify({ path })}\n`;
    }
    fromRemote.rewrite = rewriteFor(target.from, location);
    fromRemote.forward(rest);
    connectUpstream(socket, fromRemote, upstream, header, rewriteFor(location, target.from), (e) =>
      log(`cannot connect to ${location}:${path}: ${e.message}`),
    );
  };

  const status = () => ({
    service: opts.service,
    role: opts.role,
    version: opts.version,
    pid: process.pid,
    uid: process.getuid?.(),
    location: opts.location,
    mirrorDir,
    sessionsDir,
    sessions: sessions.map((session) => ({ name: nameOf(session), status: session.info?.['status'], path: session.path })),
    mirrors: [...mirrors].map(([path, mirror]) => ({
      path,
      name: nameOf(mirror.target),
      target: label(mirror.target),
      entry: mirror.entryPath,
    })),
    ...(opts.role === 'hub'
      ? {
          sandboxes: Object.fromEntries(
            [...sandboxes].map(([name, sandbox]) => [
              name,
              { ...sandbox, sessions: sandbox.sessions.map((session) => ({ name: nameOf(session), path: session.path })) },
            ]),
          ),
        }
      : { lastSyncAt }),
  });

  const onSync = async (body: { remotes?: MsgSession[] }) => {
    lastSyncAt = Date.now();
    updateSessions(await scanLocal());
    await syncMirrors(body.remotes ?? []);
    return { service: opts.service, version: opts.version, location: opts.location, mirrorDir, sessions };
  };

  const onCommand = async (socket: Socket, line: string, fromRemote: Channel, rest: Uint8Array) => {
    const space = line.indexOf(' ');
    const verb = space < 0 ? line : line.slice(0, space);
    const body: unknown = space < 0 ? {} : JSON.parse(line.slice(space + 1));
    switch (verb) {
      case 'CONNECT':
        onConnect(socket, body as { location?: string; path?: string; from?: string }, fromRemote, rest);
        return;
      case 'SYNC':
        if (opts.role === 'spoke') {
          reply(socket, await onSync(body as { remotes?: MsgSession[] }));
          return;
        }
        break;
      case 'STATUS':
        reply(socket, status());
        return;
      case 'LOG':
        reply(socket, { service: opts.service, lines: recentLog });
        return;
      case 'SHUTDOWN':
        log(`SHUTDOWN from ${socket.remoteAddress}:${socket.remotePort}`);
        reply(socket, { ok: true });
        setTimeout(shutdown, 100);
        return;
    }
    log(`unknown command '${verb}' from ${socket.remoteAddress}:${socket.remotePort}`);
    reply(socket, { error: `unknown command '${verb}'` });
  };

  /** Every connection to our port starts with one command line; whatever follows it belongs to a CONNECT. */
  const readHeader = (socket: Socket) => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(10_000, () => socket.destroy());
    const fromRemote = channel(socket);
    let received: Buffer | null = Buffer.alloc(0);
    socket.on('data', (chunk: Buffer) => {
      if (!received) {
        fromRemote.forward(chunk);
        return;
      }
      received = Buffer.concat([received, chunk]);
      const header = msgSplitHeader(received);
      if (!header) {
        if (received.length > 1 << 20) socket.destroy();
        return;
      }
      received = null;
      socket.setTimeout(0);
      onCommand(socket, header.line, fromRemote, header.rest).catch((e) => reply(socket, { error: errorText(e) }));
    });
    socket.once('end', () => fromRemote.end());
  };

  // --- hub: poll the spokes ---

  const readRegistry = () => {
    const ports = new Map<string, number>();
    let files: string[] = [];
    try {
      files = fs.readdirSync(opts.registryDir).filter((file) => file.endsWith('.json'));
    } catch {
      return ports;
    }
    for (const file of files) {
      try {
        const entry: unknown = JSON.parse(fs.readFileSync(`${opts.registryDir}/${file}`, 'utf8'));
        const hostPort = (entry as { hostPort?: unknown }).hostPort;
        if (typeof hostPort === 'number') ports.set(file.slice(0, -'.json'.length), hostPort);
      } catch {
        logOnce(`ignoring unreadable registry entry ${opts.registryDir}/${file}`);
      }
    }
    return ports;
  };

  const request = (port: number, line: string) =>
    new Promise<string>((resolve, reject) => {
      const socket = net.connect({ host: '127.0.0.1', port });
      let data = '';
      socket.setEncoding('utf8');
      socket.setTimeout(2000, () => {
        socket.destroy();
        reject(new Error('no answer within 2s'));
      });
      socket.on('data', (chunk: string) => {
        data += chunk;
      });
      socket.once('end', () => (data ? resolve(data) : reject(new Error('connection closed without an answer (spoke not running?)'))));
      socket.once('error', reject);
      socket.once('connect', () => socket.write(`${line}\n`));
    });

  const everySession = (): MsgSession[] => [...sessions, ...[...sandboxes.values()].flatMap((sandbox) => sandbox.sessions)];

  let reachableAt = Date.now();
  const poll = async () => {
    const registry = readRegistry();
    for (const name of [...sandboxes.keys()]) if (!registry.has(name)) sandboxes.delete(name);
    updateSessions(await scanLocal());
    for (const [name, hostPort] of [...registry].sort(([a], [b]) => a.localeCompare(b))) {
      const sandbox = sandboxes.get(name) ?? { hostPort, sessions: [], mirrorDir: null, error: null, lastOkAt: 0 };
      sandbox.hostPort = hostPort;
      sandboxes.set(name, sandbox);
      const before = describe(sandbox.sessions);
      try {
        const remotes = everySession().filter((session) => session.location !== name);
        const answer = JSON.parse(await request(hostPort, `SYNC ${JSON.stringify({ remotes })}`)) as Record<string, unknown>;
        if (typeof answer['error'] === 'string') throw new Error(answer['error']);
        sandbox.sessions = (Array.isArray(answer['sessions']) ? (answer['sessions'] as MsgSession[]) : []).map((session) => ({
          ...session,
          location: name,
        }));
        sandbox.mirrorDir = typeof answer['mirrorDir'] === 'string' ? answer['mirrorDir'] : null;
        if (typeof answer['version'] === 'string') sandbox.version = answer['version'];
        if (sandbox.error) log(`sandbox ${name} answers again`);
        sandbox.error = null;
        sandbox.lastOkAt = Date.now();
      } catch (e) {
        const message = errorText(e);
        if (sandbox.error !== message) log(`sandbox ${name} (127.0.0.1:${hostPort}): ${message}`);
        sandbox.error = message;
        if (Date.now() - sandbox.lastOkAt > opts.staleMs) sandbox.sessions = [];
      }
      if (describe(sandbox.sessions) !== before) log(`sandbox ${name} sessions: ${describe(sandbox.sessions)}`);
    }
    await syncMirrors(everySession().filter((session) => session.location !== opts.location));
    if ([...sandboxes.values()].some((sandbox) => sandbox.error === null)) reachableAt = Date.now();
    else if (Date.now() - reachableAt > opts.idleExitMs) {
      log(`no sandbox reachable for ${Math.round(opts.idleExitMs / 60_000)} min`);
      shutdown();
    }
  };

  const pollForever = async () => {
    try {
      await poll();
    } catch (e) {
      log(`poll failed: ${errorText(e)}`);
    }
    setTimeout(pollForever, opts.pollMs);
  };

  // --- spoke: drop stand-ins when the hub goes quiet ---

  const watchHub = () => {
    if (mirrors.size === 0 || Date.now() - lastSyncAt <= opts.staleMs) return;
    log(`no SYNC from the hub for ${Math.round((Date.now() - lastSyncAt) / 1000)}s: removing all stand-ins`);
    closeAllMirrors();
  };

  // --- lifecycle ---

  const server = net.createServer({ allowHalfOpen: true }, readHeader);
  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    closeAllMirrors();
    server.close();
    const onExit = hooks.onExit ?? (() => Promise.resolve());
    onExit()
      .catch((e: unknown) => log(`exit cleanup failed: ${errorText(e)}`))
      .finally(() => {
        log('stopped');
        process.exit(0);
      });
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  process.on('uncaughtException', (e) => log(`unexpected error: ${e.stack ?? e.message}`));
  server.on('error', (e) => {
    log(`cannot listen on ${opts.listenHost}:${opts.listenPort}: ${e.message}`);
    process.exit(1);
  });

  void removeLeftovers().then(() =>
    server.listen(opts.listenPort, opts.listenHost, () => {
      log(
        `${opts.role} ${process.pid} for ${opts.location} (version ${opts.version}) on ${opts.listenHost}:${opts.listenPort}; sessions from ${sessionsDir}, stand-ins in ${mirrorDir}`,
      );
      if (opts.role === 'hub') void pollForever();
      else setInterval(watchHub, opts.pollMs);
    }),
  );
}

/** messagingNode with everything it calls, as plain JS: what a spoke runs, and what its version is derived from. */
export function msgNodeSource(): string {
  return [msgMirrorDir, msgSplitHeader, msgSessionInfo, msgMirrorPath, msgRewriteAddresses, messagingNode]
    .map((part) => part.toString())
    .join('\n\n');
}
