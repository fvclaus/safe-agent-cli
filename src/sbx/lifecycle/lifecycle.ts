import { homedir } from 'node:os';
import { log } from '../../launch-log.js';
import { handOver, runSteps, type StageDef, stage, step, withTerminal } from '../../reporting/events.js';
import type { UserSettings } from '../../user-settings.js';
import { hostPorts } from '../../host-ports.js';
import { detectClaudeGenericHub, ensureMessaging } from '../messaging/bridge.js';
import { notifyHookRegistrations, sandboxHookUrl } from '../../notify/hooks.js';
import { ensureNotifyRelay, relayOptionsFrom } from '../../notify/relay.js';
import { localStatePath } from '../../local-state.js';
import { resolveMicrophoneConsent } from '../microphone-consent.js';
import { promptMicrophone } from '../microphone-prompt.js';
import { pulseServer, voiceReadyInSandbox } from '../voice.js';
import { shareClipboard } from './clipboard.js';
import { copyHomeFiles, copyToSamePath, type HomeCopy, resolveHomeCopies } from './copy.js';
import { applyKeybindings, linkGlobalConfig, updateClaudeInSandbox } from './host-sync.js';
import { installLaunchLogPlugin, launchLogEnvArgs, pushLaunchLog, sandboxLaunchLogPaths } from './launch-log-sbx.js';
import { type ExistingSandbox, inspectSandbox, kitFlags, KITS, missingKits, requireHostGitIdentity } from './kits.js';
import { assertLimitsFitHost, limitChanges, limitFlags } from './limits.js';
import { desiredMounts } from './mounts.js';
import { applyNetworkAllow, ensureNetworkPolicyInitialized, type NetworkPolicyStatus, networkPolicyStatus } from './network-policy.js';
import { installHostPlugins } from './plugins.js';
import { loadProjectSetup, type ProjectSetup, runProjectSetup, setupContext } from './project-setup.js';
import type { ResolvedProject } from './project.js';
import { readSandboxRecord, type SandboxSpec, sbxStateDir, writeSandboxRecord } from './records.js';
import { promptRecreate } from './recreate-prompt.js';
import { sandboxHome } from './sandbox-home.js';
import { requireOk, runCommand, runInherit, runReported } from '../../run-command.js';
import { commitSandboxSettings, emptySettingsPlan, planHostSettings, readHostSettings } from './settings-plan.js';
import { info, ok, skip, warn } from './stage-log.js';
import { ensureTemplate } from './template.js';
import { ensureLavishPort } from '../lavish-port.js';
import { verifyGithubToken } from '../github-secret.js';
import { collectRtkGain } from '../rtk-gain.js';
import { installRtkPlugin, RTK_PLUGIN_ENV, rtkHookCommand } from '../rtk-sbx.js';

// The built-in sbx lifecycle of sbx-claude-code, in stages, after the one that
// runs the host checks (../host-steps.ts):
//   probe      the reads, asked at once, and the image build when needed
//   provision  network policy, then create or recreate-if-stale
//   wake       one exec that starts a stopped sandbox and caches its $HOME, the
//              check that GitHub accepts the sandbox's token, then the question
//              whether to share the microphone, until answered once
//   setup      everything that puts the sandbox in shape, at once
//   commit     the one write of the sandbox's settings.json
//   launch     `sbx run`
//   exit       after Claude exited: its rtk statistics go to the host

export interface LifecycleOptions {
  project: ResolvedProject;
  userSettings: UserSettings;
  /** Host files copied to the identical absolute path, as the host steps list them. */
  copyPaths: string[];
  /** The host's rtk binary, when rtk goes into the sandbox — see ../rtk-sbx.ts. */
  rtkBinary?: string;
  skipUpdate: boolean;
  home?: string;
}

export interface PreparedSandbox {
  sandboxName: string;
  /** `sbx run -e` arguments for this launch. */
  envArgs: string[];
  /** Whether rtk goes into the sandbox, so that its statistics are collected. */
  hasRtk: boolean;
}

async function sandboxExists(name: string): Promise<boolean> {
  const result = await runCommand(['sbx', 'ls', '-q']);
  requireOk(result, 'sbx ls');
  return result.stdout.split('\n').some((line) => line.trim() === name);
}

/** Whether the sandbox exists and holds a clone of the repository. */
export async function isCloneSandbox(name: string): Promise<boolean> {
  return (await sandboxExists(name)) && (await inspectSandbox(name)).clone;
}

/** Why an existing sandbox no longer matches what this launch would create it from; empty when it does. `kits` are the ones it has. */
export function staleReasons(
  record: SandboxSpec | undefined,
  { dockerfileHash, mounts, ...limits }: SandboxSpec,
  kits: readonly string[],
): string[] {
  const reasons = missingKits(kits).map((kit) => `it was created without the kit ${kit.ref}, which ${kit.purpose}`);
  if (!record) return [...reasons, 'there is no record of the image, mounts and limits it was created with'];
  if (record.dockerfileHash !== dockerfileHash) reasons.push('its image was built from a different Dockerfile or base image');
  if (JSON.stringify(record.mounts) !== JSON.stringify(mounts)) {
    const added = mounts.filter((m) => !record.mounts.includes(m));
    const removed = record.mounts.filter((m) => !mounts.includes(m));
    const parts = [...added.map((m) => `+${m}`), ...removed.map((m) => `-${m}`)];
    reasons.push(`its mounts differ (${parts.length > 0 ? parts.join(', ') : 'order changed'}); sbx binds them at create time only`);
  }
  const changes = limitChanges(record, limits);
  if (changes.length > 0) reasons.push(`its limits differ (${changes.join(', ')}); sbx sets them at create time only`);
  return reasons;
}

async function createSandbox(stateDir: string, project: ResolvedProject, spec: SandboxSpec): Promise<void> {
  const limits = limitFlags(spec);
  info(
    `creating sandbox ${project.sandboxName} from ${project.image} with ${[...KITS.map((kit) => kit.ref), ...limits].join(' ')} ` +
      '(sbx assembles an image from it first, which can take a minute or more)',
  );
  await step('sbx create', () =>
    runReported(
      [
        'sbx', 'create', '--skills', 'readwrite', '--name', project.sandboxName, '--template', project.image, ...limits,
        ...(project.clone ? ['--clone'] : []), 'claude', ...kitFlags(), ...spec.mounts,
      ],
      'sbx create',
    ),
  );
  writeSandboxRecord(stateDir, project.sandboxName, spec);
  ok(`created sandbox ${project.sandboxName}`);
}

async function recreateIfStale(
  stateDir: string,
  project: ResolvedProject,
  spec: SandboxSpec,
  existing: ExistingSandbox,
): Promise<void> {
  // Asked to work on a clone, Claude must never start on the mounted checkout instead.
  const canKeep = existing.clone || !project.clone;
  const reasons = [
    ...(canKeep ? [] : ['it was created without --clone; sbx can clone the repository at create time only']),
    ...staleReasons(readSandboxRecord(stateDir, project.sandboxName), spec, existing.kits),
  ];
  if (reasons.length === 0) {
    ok(`sandbox ${project.sandboxName} is current`);
    return;
  }
  if (!process.stdin.isTTY) {
    if (!canKeep) {
      throw new Error(`sandbox ${project.sandboxName} can't be used with --clone (${reasons.join('; ')}); launch from a terminal to recreate it`);
    }
    warn(`sandbox ${project.sandboxName} is out of date (${reasons.join('; ')}); kept as it is, since no terminal can confirm a recreate`);
    return;
  }
  const choice = await withTerminal(() =>
    promptRecreate({ sandboxName: project.sandboxName, reasons, holdsClone: existing.clone, canKeep }),
  );
  if (choice === 'abort') throw new Error('aborted');
  if (choice === 'keep') {
    warn(`sandbox ${project.sandboxName} kept as it is: ${reasons.join('; ')}`);
    return;
  }
  await requireHostGitIdentity();
  info(`removing sandbox ${project.sandboxName}`);
  requireOk(await runCommand(['sbx', 'rm', '--force', project.sandboxName]), 'sbx rm');
  await createSandbox(stateDir, project, spec);
}

/** What the stages work from, checked before anything starts: a bad entry is the user's to fix. */
export interface LaunchInputs extends LifecycleOptions {
  home: string;
  homeCopies: HomeCopy[];
  limits: Pick<SandboxSpec, 'memory' | 'cpus'>;
  mounts: string[];
  projectSetup: ProjectSetup;
}

export async function checkLaunchInputs(options: LifecycleOptions): Promise<LaunchInputs> {
  const { project, userSettings } = options;
  const home = options.home ?? homedir();
  const homeCopies = resolveHomeCopies(userSettings.sbxCopyFiles ?? [], home);
  const limits = { memory: userSettings.sbxMemory, cpus: userSettings.sbxCpus };
  assertLimitsFitHost(limits);
  const { mounts, warnings } = desiredMounts(project.projectRoot, home);
  for (const w of warnings) warn(w);
  return { ...options, home, homeCopies, limits, mounts, projectSetup: await loadProjectSetup(project.projectRoot) };
}

/**
 * The stages up to the launch, which leave a running sandbox ready for `sbx run` or `sbx exec` and hand it to
 * `onPrepared`. `inputs` is called once the first of them runs, since an earlier stage collects them.
 */
export function sandboxStages(inputs: () => LaunchInputs, onPrepared: (prepared: PreparedSandbox) => void): StageDef[] {
  const stateDir = sbxStateDir();
  const ports = hostPorts();
  const plan = emptySettingsPlan(sandboxHookUrl(ports.relay));
  let probed!: { policy: NetworkPolicyStatus; sandbox: ExistingSandbox | undefined; dockerfileHash: string };
  let microphone = false;
  let voice = false;
  let rtkPluginDir: string | undefined;
  let lavish: Record<string, string> = {};

  const probe = async () => {
    const { project } = inputs();
    info("asking at once: claude-generic hub, network policy, sandbox list (then what the sandbox was created with)");
    const [claudeGenericHub, policy, sandbox] = await Promise.all([
      detectClaudeGenericHub(),
      networkPolicyStatus(),
      sandboxExists(project.sandboxName).then(async (exists) => (exists ? inspectSandbox(project.sandboxName) : undefined)),
    ]);
    if (claudeGenericHub) {
      info(
        "claude-generic's messaging hub runs on this account too (127.0.0.1:8766): its sandboxes' sessions reach " +
          "this sandbox as host sessions, through its stand-ins in Claude's session registry",
      );
    }
    probed = { policy, sandbox, dockerfileHash: await ensureTemplate(stateDir, project) };
  };

  const provision = async () => {
    const { project, userSettings, projectSetup, mounts, limits } = inputs();
    await ensureNetworkPolicyInitialized(probed.policy);
    await applyNetworkAllow([...(userSettings.sbxNetworkAllow ?? []), ...((await projectSetup.networkAllow?.()) ?? [])]);
    const spec: SandboxSpec = { dockerfileHash: probed.dockerfileHash, mounts, ...limits };
    if (probed.sandbox) {
      await recreateIfStale(stateDir, project, spec, probed.sandbox);
    } else {
      await requireHostGitIdentity();
      await createSandbox(stateDir, project, spec);
    }
  };

  const wake = async () => {
    const name = inputs().project.sandboxName;
    info(`resolving $HOME in sandbox ${name} (starts it when stopped)`);
    info(`sandbox home: ${await sandboxHome(name)}`);
    await step('github token', () => verifyGithubToken(name, log));
    microphone = await resolveMicrophoneConsent({
      statePath: localStatePath(),
      interactive: Boolean(process.stdin.isTTY),
      voiceAvailable: () => voiceReadyInSandbox(name),
      prompt: () => withTerminal(promptMicrophone),
      log,
    });
  };

  const setup = async () => {
    const { project, userSettings, projectSetup, home, homeCopies, copyPaths, rtkBinary, skipUpdate } = inputs();
    const name = project.sandboxName;
    const hostSettings = readHostSettings(home);
    await runSteps([
      ['notifications', async () => {
        const relaying = await ensureNotifyRelay(ports.relay, relayOptionsFrom(userSettings), log);
        plan.hooks = relaying ? notifyHookRegistrations(plan.hookUrl, userSettings.notifyImmediate) : [];
      }],
      ['messaging', () => ensureMessaging(name, microphone)],
      ['lavish', async () => {
        lavish = await ensureLavishPort(name, log, stateDir);
      }],
      ['voice', async () => {
        voice = microphone && (await voiceReadyInSandbox(name));
        if (voice) ok(`voice: PULSE_SERVER=${pulseServer(ports.voice)}`);
      }],
      ['clipboard', () => shareClipboard(userSettings.sbxClipboard)],
      ['claude update', async () => {
        if (skipUpdate) skip('claude update (--skip-update)');
        else await updateClaudeInSandbox(stateDir, name);
      }],
      ['copies', async () => {
        if (copyPaths.length > 0) await copyToSamePath(name, copyPaths);
        if (homeCopies.length > 0) await copyHomeFiles(name, homeCopies);
      }],
      ['host settings', async () => planHostSettings(plan, hostSettings)],
      ['plugins', () => installHostPlugins(name, hostSettings)],
      ['global config links', () => linkGlobalConfig(name, home)],
      ['keybindings', () => applyKeybindings(name, home)],
      ['launch log', () => installLaunchLogPlugin(name)],
      ['rtk', async () => {
        if (rtkBinary === undefined) skip('rtk: not going into the sandbox');
        else rtkPluginDir = await installRtkPlugin(name, await sandboxHome(name), rtkBinary, log);
        if (rtkPluginDir !== undefined) plan.rtkHookCommand = rtkHookCommand(rtkPluginDir);
      }],
      ['rtk gain', async () => {
        if (rtkBinary !== undefined) await collectRtkGain(name, 'launch', log);
      }],
      ...(projectSetup.sandboxSetup
        ? [['project setup', () => runProjectSetup(projectSetup, setupContext(project))] as const]
        : []),
    ]);
  };

  const commit = async () => {
    const { project, rtkBinary } = inputs();
    const name = project.sandboxName;
    await commitSandboxSettings(name, plan);
    const envArgs = [...launchLogEnvArgs(await sandboxLaunchLogPaths(name), rtkPluginDir === undefined ? [] : [rtkPluginDir])];
    if (voice) envArgs.push('-e', `PULSE_SERVER=${pulseServer(ports.voice)}`);
    const env = { ...lavish, ...(rtkPluginDir !== undefined && RTK_PLUGIN_ENV) };
    for (const [key, value] of Object.entries(env)) envArgs.push('-e', `${key}=${value}`);
    onPrepared({ sandboxName: name, envArgs, hasRtk: rtkBinary !== undefined });
  };

  return [
    { name: 'probe', run: probe },
    { name: 'provision', run: provision },
    { name: 'wake', run: wake },
    { name: 'setup', run: setup },
    { name: 'commit', run: commit },
  ];
}

/** Starts Claude in the prepared sandbox, in the launch folder, and returns its exit code. */
export async function launchClaude(prepared: PreparedSandbox, project: ResolvedProject, claudeArgs: readonly string[]): Promise<number> {
  const cmd = [
    // sbx refuses --clone for a sandbox that is not a clone.
    'sbx', 'run', ...(project.clone ? ['--clone'] : []), '--name', prepared.sandboxName, '-w', project.launchDir, ...prepared.envArgs, 'claude',
    ...(claudeArgs.length > 0 ? ['--', ...claudeArgs] : []),
  ];
  info(cmd.join(' '));
  // The live progress leaves the last line on screen.
  if (project.clone) info(`clone: to get the agent's commits, run on the host: git fetch sandbox-${prepared.sandboxName}`);
  else info(`starting Claude in sandbox ${prepared.sandboxName}`);
  await pushLaunchLog(prepared.sandboxName);
  return handOver(() => runInherit(cmd));
}

/** What is left to do once Claude has exited. Never throws, so Claude's exit code stays the launcher's. */
export async function afterClaude(prepared: PreparedSandbox): Promise<void> {
  if (prepared.hasRtk) await stage('exit', () => collectRtkGain(prepared.sandboxName, 'exit', log), { close: false });
}

/** Opens an interactive bash in the prepared sandbox and returns its exit code. */
export function openShell(prepared: PreparedSandbox): Promise<number> {
  info(`opening bash in sandbox ${prepared.sandboxName}`);
  return handOver(() => runInherit(['sbx', 'exec', '-it', prepared.sandboxName, 'bash']));
}
