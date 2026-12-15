import { homedir } from 'node:os';
import type { UserSettings } from '../../user-settings.js';
import { hostPorts } from '../host-ports.js';
import { detectClaudeGenericHub, ensureMessaging } from '../messaging/bridge.js';
import { notifyHookRegistrations, notifyHookUrl } from '../notify/hooks.js';
import { ensureNotifyRelay } from '../notify/relay.js';
import { pulseServer, voiceReadyInSandbox } from '../voice.js';
import { copyHomeFiles, copySymlinkTargets, resolveHomeCopies } from './copy.js';
import { applyKeybindings, linkGlobalConfig, updateClaudeInSandbox } from './host-sync.js';
import { installLaunchLogPlugin, launchLogEnvArgs, pushLaunchLog, sandboxLaunchLogPaths } from './launch-log-sbx.js';
import { desiredMounts } from './mounts.js';
import { applyNetworkAllow, ensureNetworkPolicyInitialized, networkPolicyStatus } from './network-policy.js';
import { installHostPlugins } from './plugins.js';
import type { ResolvedProject } from './project.js';
import { readSandboxRecord, sbxStateDir, writeSandboxRecord } from './records.js';
import { promptRecreate } from './recreate-prompt.js';
import { sandboxHome } from './sandbox-home.js';
import { requireOk, runCommand, runInherit } from './sbx-cli.js';
import { commitSandboxSettings, emptySettingsPlan, planHostSettings, readHostSettings } from './settings-plan.js';
import { info, ok, progress, runSteps, skip, stage, warn } from './stage-log.js';
import { ensureTemplate } from './template.js';

// The built-in sbx lifecycle of sbx-claude-code, in stages:
//   probe      the reads, asked at once, and the image build when needed
//   provision  network policy, then create or recreate-if-stale
//   wake       one exec that starts a stopped sandbox and caches its $HOME
//   setup      everything that puts the sandbox in shape, at once
//   commit     the one write of the sandbox's settings.json
//   launch     `sbx run`

export interface LifecycleOptions {
  project: ResolvedProject;
  userSettings: UserSettings;
  /** Approved project symlink targets, copied to the identical absolute path. */
  symlinkTargets: string[];
  skipUpdate: boolean;
  home?: string;
}

export interface PreparedSandbox {
  sandboxName: string;
  /** `sbx run -e` arguments for this launch. */
  envArgs: string[];
}

async function sandboxExists(name: string): Promise<boolean> {
  const result = await runCommand(['sbx', 'ls', '-q']);
  requireOk(result, 'sbx ls');
  return result.stdout.split('\n').some((line) => line.trim() === name);
}

/** Why an existing sandbox no longer matches what this launch would create it from; empty when it does. */
export function staleReasons(
  record: { dockerfileHash: string; mounts: string[] } | undefined,
  dockerfileHash: string,
  mounts: readonly string[],
): string[] {
  if (!record) return ['there is no record of the image and mounts it was created with'];
  const reasons: string[] = [];
  if (record.dockerfileHash !== dockerfileHash) reasons.push('its image was built from a different Dockerfile');
  if (JSON.stringify(record.mounts) !== JSON.stringify(mounts)) {
    const added = mounts.filter((m) => !record.mounts.includes(m));
    const removed = record.mounts.filter((m) => !mounts.includes(m));
    const parts = [...added.map((m) => `+${m}`), ...removed.map((m) => `-${m}`)];
    reasons.push(`its mounts differ (${parts.length > 0 ? parts.join(', ') : 'order changed'}); sbx binds them at create time only`);
  }
  return reasons;
}

async function createSandbox(stateDir: string, project: ResolvedProject, dockerfileHash: string, mounts: string[]): Promise<void> {
  progress(`creating sandbox ${project.sandboxName} from ${project.image}`);
  requireOk(
    await runCommand([
      'sbx', 'create', '--skills', 'readwrite', '--name', project.sandboxName, '--template', project.image, 'claude', ...mounts,
    ]),
    'sbx create',
  );
  writeSandboxRecord(stateDir, project.sandboxName, { dockerfileHash, mounts });
  ok(`created sandbox ${project.sandboxName}`);
}

async function recreateIfStale(stateDir: string, project: ResolvedProject, dockerfileHash: string, mounts: string[]): Promise<void> {
  const reasons = staleReasons(readSandboxRecord(stateDir, project.sandboxName), dockerfileHash, mounts);
  if (reasons.length === 0) {
    ok(`sandbox ${project.sandboxName} is current`);
    return;
  }
  if (!process.stdin.isTTY) {
    warn(`sandbox ${project.sandboxName} is out of date (${reasons.join('; ')}); kept as it is, since no terminal can confirm a recreate`);
    return;
  }
  const choice = await promptRecreate({ sandboxName: project.sandboxName, reasons });
  if (choice === 'abort') throw new Error('aborted');
  if (choice === 'keep') {
    warn(`sandbox ${project.sandboxName} kept as it is: ${reasons.join('; ')}`);
    return;
  }
  progress(`removing sandbox ${project.sandboxName}`);
  requireOk(await runCommand(['sbx', 'rm', '--force', project.sandboxName]), 'sbx rm');
  await createSandbox(stateDir, project, dockerfileHash, mounts);
}

/** Runs every stage up to the launch, leaving a running sandbox ready for `sbx run` or `sbx exec`. */
export async function prepareSandbox(options: LifecycleOptions): Promise<PreparedSandbox> {
  const { project, userSettings } = options;
  const home = options.home ?? homedir();
  const stateDir = sbxStateDir();
  const ports = hostPorts();
  const name = project.sandboxName;

  // Checked before anything starts: a bad entry is the user's to fix.
  const homeCopies = resolveHomeCopies(userSettings.sbxCopyFiles ?? [], home);
  const { mounts, warnings: mountWarnings } = desiredMounts(project.projectRoot, home);

  const probe = await stage('probe', async () => {
    progress('asking at once: claude-generic hub, network policy, sandbox list, image store');
    const started = {
      claudeGenericHub: detectClaudeGenericHub(),
      policy: networkPolicyStatus(),
      exists: sandboxExists(name),
    };
    for (const w of mountWarnings) warn(w);
    if (await started.claudeGenericHub) {
      throw new Error(
        "claude-generic's messaging hub runs on this account (127.0.0.1:8766); sbx-claude-code and claude-generic " +
          'must not run side by side. Quit its sandboxes (the hub exits 10 minutes after the last one) and launch again.',
      );
    }
    const dockerfileHash = await ensureTemplate(stateDir, project);
    return { ...started, dockerfileHash };
  });

  await stage('provision', async () => {
    await ensureNetworkPolicyInitialized(await probe.policy);
    await applyNetworkAllow(userSettings.sbxNetworkAllow ?? []);
    if (await probe.exists) await recreateIfStale(stateDir, project, probe.dockerfileHash, mounts);
    else await createSandbox(stateDir, project, probe.dockerfileHash, mounts);
  });

  await stage('wake', async () => {
    progress(`resolving $HOME in sandbox ${name} (starts it when stopped)`);
    info(`sandbox home: ${await sandboxHome(name)}`);
  });

  const hostSettings = readHostSettings(home);
  const plan = emptySettingsPlan(notifyHookUrl(ports.relay));
  let voice = false;
  await stage('setup', () =>
    runSteps([
      ['notifications', async () => {
        const relaying = await ensureNotifyRelay(ports.relay, userSettings.sbxNotifyCommand);
        if (!relaying) skip('desktop notifications (sbxNotifyCommand is not set)');
        plan.hooks = relaying ? notifyHookRegistrations(ports.relay) : [];
      }],
      ['messaging', () => ensureMessaging(name)],
      ['voice', async () => {
        voice = await voiceReadyInSandbox(name);
        if (voice) ok(`voice: PULSE_SERVER=${pulseServer(ports.voice)}`);
      }],
      ['claude update', async () => {
        if (options.skipUpdate) skip('claude update (--skip-update)');
        else await updateClaudeInSandbox(stateDir, name);
      }],
      ['copies', async () => {
        if (options.symlinkTargets.length > 0) await copySymlinkTargets(name, options.symlinkTargets);
        if (homeCopies.length > 0) await copyHomeFiles(name, homeCopies);
      }],
      ['host settings', async () => planHostSettings(plan, hostSettings)],
      ['plugins', () => installHostPlugins(name, hostSettings)],
      ['global config links', () => linkGlobalConfig(name, home)],
      ['keybindings', () => applyKeybindings(name, home)],
      ['launch log', () => installLaunchLogPlugin(name)],
    ]),
  );

  await stage('commit', () => commitSandboxSettings(name, plan));

  const envArgs = [...launchLogEnvArgs(await sandboxLaunchLogPaths(name))];
  if (voice) envArgs.push('-e', `PULSE_SERVER=${pulseServer(ports.voice)}`);
  return { sandboxName: name, envArgs };
}

/** Starts Claude in the prepared sandbox, in the launch folder, and returns its exit code. */
export async function launchClaude(prepared: PreparedSandbox, project: ResolvedProject, claudeArgs: readonly string[]): Promise<number> {
  return stage(
    'launch',
    async () => {
      const cmd = [
        'sbx', 'run', '--name', prepared.sandboxName, '-w', project.launchDir, ...prepared.envArgs, 'claude',
        ...(claudeArgs.length > 0 ? ['--', ...claudeArgs] : []),
      ];
      progress(cmd.join(' '));
      await pushLaunchLog(prepared.sandboxName);
      return runInherit(cmd);
    },
    { close: false },
  );
}

/** Opens an interactive bash in the prepared sandbox and returns its exit code. */
export function openShell(prepared: PreparedSandbox): number {
  return runInherit(['sbx', 'exec', '-it', prepared.sandboxName, 'bash']);
}
