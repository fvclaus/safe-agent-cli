import { spawn } from 'node:child_process';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The sbx daemon carries the traffic of every sandbox and outlives the launch
// that started it. The first sbx command starts it with its own environment,
// where a proxy variable can name a proxy that ends with this session (e.g.
// safe-chain's, or the one of a sandboxed Claude Code). Every sandbox would
// lose its network with it. So the daemon is started here, before any other
// sbx command and without those variables. A proxy the daemon should use
// belongs into sbx's own settings (`sbx settings set proxy …`).

/** `env` without HTTP_PROXY, HTTPS_PROXY and ALL_PROXY, in any case since both spellings are in use. */
export function withoutProxyVariables(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !/^(https?|all)_proxy$/i.test(name)));
}

/** Starts the sbx daemon unless it runs already; a running one is left alone, whatever its environment. */
export async function ensureSbxDaemon(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'safe-agent-cli-daemon-'));
  const outputPath = join(dir, 'output');
  // A file rather than a pipe: the daemon may keep its starter's output open, and a pipe would then never end.
  const output = openSync(outputPath, 'w');
  try {
    const failure = await new Promise<string | undefined>((resolve) => {
      const child = spawn('sbx', ['daemon', 'start', '--detach'], {
        env: withoutProxyVariables(env),
        stdio: ['ignore', output, output],
      });
      child.on('error', (e: NodeJS.ErrnoException) =>
        resolve(
          e.code === 'ENOENT'
            ? 'sbx is not installed, see https://docs.docker.com/ai/sandboxes/get-started/'
            : `sbx could not run: ${e.message}`,
        ),
      );
      child.on('exit', (code, signal) =>
        resolve(
          code === 0
            ? undefined
            : `sbx daemon start failed: ${readFileSync(outputPath, 'utf8').trim() || (signal ?? `exit code ${code}`)}`,
        ),
      );
    });
    if (failure !== undefined) throw new Error(failure);
  } finally {
    closeSync(output);
    rmSync(dir, { recursive: true, force: true });
  }
}
