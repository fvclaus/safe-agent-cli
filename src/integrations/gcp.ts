import { optional } from '@optique/core/modifiers';
import { flag, option } from '@optique/core/primitives';
import { string } from '@optique/core/valueparser';
import { $ } from 'zx';
import chalk from 'chalk';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, basename } from 'node:path';
import { spawnSync } from 'node:child_process';
import type { Log } from '../launch-log.js';

$.verbose = false;

export const gcpCliOptions = {
  gcp: optional(flag('--gcp')),
  googleCloud: optional(flag('--google-cloud')),
  project: optional(option('--project', string({ metavar: 'PROJECT_ID' }))),
  serviceAccount: optional(option('--service-account', string({ metavar: 'SA_NAME' }))),
};

export interface GcpCliArgs {
  gcp: boolean | undefined;
  googleCloud: boolean | undefined;
  project: string | undefined;
  serviceAccount: string | undefined;
}

export interface GcpSetupResult {
  credentialEnv: Record<string, string>;
  writableDirs: string[];
  cleanupDirs: string[];
  systemInstructionParts: string[];
  gcpToken?: string;
  gcpConfigDir?: string;
  gcpAdcFile?: string;
}

interface ProjectListResult {
  projects: string[];
  error?: string;
}

interface GcpPromptApi {
  selectProject: (projects: string[], initialValue: string) => Promise<string>;
  confirmAccess: (message: string) => Promise<boolean>;
}

interface GcpSetupOptions {
  args: GcpCliArgs;
  log: Log;
  abortIfSnap: (binary: string, installHint: string) => void;
  prompt: GcpPromptApi;
}

async function listProjects(): Promise<ProjectListResult> {
  const which = spawnSync('which', ['gcloud'], { encoding: 'utf8' });
  if (which.status !== 0) {
    return {
      projects: [],
      error: 'gcloud CLI not found. Install the Google Cloud SDK:\n  https://cloud.google.com/sdk/docs/install',
    };
  }

  const authList = spawnSync('gcloud', ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'], { encoding: 'utf8' });
  const activeAccount = authList.stdout.trim();
  if (!activeAccount) {
    return {
      projects: [],
      error: 'No active gcloud account found. Authenticate first:\n  gcloud auth login',
    };
  }

  try {
    const out = await $`gcloud projects list --format=${'value(projectId)'}`;
    return { projects: out.stdout.trim().split('\n').filter(Boolean) };
  } catch {
    return { projects: [], error: 'Could not list projects. Run manually to see the error:\n  gcloud projects list' };
  }
}

export async function setupGcpIntegration({
  args,
  log,
  abortIfSnap,
  prompt,
}: GcpSetupOptions): Promise<GcpSetupResult> {
  if (!args.gcp && !args.googleCloud) {
    return {
      credentialEnv: {},
      writableDirs: [],
      cleanupDirs: [],
      systemInstructionParts: [],
    };
  }

  abortIfSnap('gcloud', 'https://cloud.google.com/sdk/docs/install');

  let projectId: string;
  if (args.project !== undefined) {
    projectId = args.project;
  } else {
    log('info', 'fetching the GCP project list…');
    const { projects, error: listError } = await listProjects();
    if (listError) {
      log('warning', 'Could not list projects — enter project ID manually.');
      log('warning', `reason: ${listError}`);
    }
    const folderName = basename(process.cwd()).toLowerCase();
    const initialValue = projects.find(p => p.toLowerCase().startsWith(folderName)) ?? '';
    projectId = await prompt.selectProject(projects, initialValue);
    if (!projectId) {
      log('error', 'aborted.');
      process.exit(1);
    }
  }

  const saName = args.serviceAccount ?? 'claude-code';
  const sa = `${saName}@${projectId}.iam.gserviceaccount.com`;

  log('info', `checking for service account ${chalk.bold(sa)}…`);
  try {
    await $`gcloud iam service-accounts describe ${sa} --project=${projectId}`;
  } catch {
    log('error', `Service account ${sa} not found in project ${projectId}.`);
    process.exit(1);
  }
  log('ok', 'Service account found.');

  log('info', `roles assigned to ${sa}:`);
  let roles: string[] = [];
  try {
    const filter = `bindings.members:serviceAccount:${sa}`;
    const out = await $`gcloud projects get-iam-policy ${projectId} --flatten=${'bindings[].members'} --filter=${filter} --format=${'value(bindings.role)'}`;
    roles = out.stdout.trim().split('\n').filter(Boolean);
  } catch {
    // non-fatal
  }

  if (roles.length === 0) {
    log('warning', 'No project-level roles found for this service account.');
  } else {
    for (const role of roles) {
      log('info', `  • ${role}`);
    }
  }

  if (!roles.includes('roles/run.admin')) {
    log('info', 'To deploy to Cloud Run, grant run.admin:');
    log('info', `  gcloud projects add-iam-policy-binding ${projectId} --member="serviceAccount:${sa}" --role="roles/run.admin"`);
  }

  let confirmed = false;
  confirmed = await prompt.confirmAccess('Proceed with this access level?');
  if (!confirmed) {
    log('error', 'aborted.');
    process.exit(1);
  }

  log('info', `generating an access token for ${sa}…`);
  let gcpToken: string;
  try {
    const out = await $`gcloud auth print-access-token --impersonate-service-account=${sa}`;
    gcpToken = out.stdout.trim();
  } catch {
    let currentAccount = '';
    try {
      const acc = await $`gcloud config get-value account`;
      currentAccount = acc.stdout.trim();
    } catch {
      // ignore
    }
    log('error', 'Failed to generate access token.');
    log('error', 'To grant impersonation rights, run:');
    log(
      'error',
      `  gcloud iam service-accounts add-iam-policy-binding ${sa} --member="user:${currentAccount}"` +
        ` --role="roles/iam.serviceAccountTokenCreator" --project="${projectId}" --account="${currentAccount}"`,
      { command: true },
    );
    process.exit(1);
  }

  log('info', 'enabling the required APIs…');
  let apiEnabled = false;
  try {
    const out = await $`gcloud services list --enabled --project=${projectId} --filter=${'config.name=cloudresourcemanager.googleapis.com'} --format=${'value(config.name)'}`;
    apiEnabled = out.stdout.trim() !== '';
  } catch {
    // fall through to enabling
  }
  if (!apiEnabled) {
    try {
      await $`gcloud services enable cloudresourcemanager.googleapis.com --project=${projectId}`;
    } catch {
      log('error', 'Could not enable cloudresourcemanager.googleapis.com (insufficient permissions, or the API service is unavailable).');
      process.exit(1);
    }
  }
  log('ok', 'cloudresourcemanager.googleapis.com');

  const gcpConfigDir = mkdtempSync(join(tmpdir(), 'safe-agent-cli-gcp-'));
  mkdirSync(join(gcpConfigDir, 'configurations'), { recursive: true });

  const tokenFile = join(gcpConfigDir, 'access_token');
  writeFileSync(tokenFile, gcpToken, { mode: 0o600 });
  writeFileSync(join(gcpConfigDir, 'active_config'), 'default');
  writeFileSync(
    join(gcpConfigDir, 'configurations', 'config_default'),
    [
      '[core]',
      `account = ${sa}`,
      `project = ${projectId}`,
      '',
      '[auth]',
      `access_token_file = ${tokenFile}`,
    ].join('\n'),
  );

  const tokenExpiry = new Date(Date.now() + 3_600_000)
    .toISOString()
    .replace(/\.\d{3}Z$/, '');

  const gcpAdcFile = join(gcpConfigDir, 'application_default_credentials.json');
  writeFileSync(
    gcpAdcFile,
    JSON.stringify(
      {
        type: 'authorized_user',
        client_id: 'sa-impersonation',
        client_secret: 'n/a',
        refresh_token: 'n/a',
        token: gcpToken,
        access_token: gcpToken,
        expiry: tokenExpiry,
      },
      null,
      2,
    ),
    { mode: 0o600 },
  );

  log('ok', `environment ready, gcloud config: ${gcpConfigDir}`);
  log('ok', `ADC configured via ${sa} (valid until ${tokenExpiry} UTC).`);

  return {
    credentialEnv: {
      CLOUDSDK_CONFIG: gcpConfigDir,
      GOOGLE_OAUTH_ACCESS_TOKEN: gcpToken,
      FIREBASE_TOKEN: gcpToken,
      GOOGLE_APPLICATION_CREDENTIALS: gcpAdcFile,
    },
    writableDirs: [gcpConfigDir],
    cleanupDirs: [gcpConfigDir],
    systemInstructionParts: roles.length === 0
      ? []
      : [
          `GCP credentials are available via environment variables. ` +
          `The environment variable GOOGLE_OAUTH_ACCESS_TOKEN is set to a short-lived access token, ` +
          `GOOGLE_APPLICATION_CREDENTIALS points to an Application Default Credentials file, ` +
          `and CLOUDSDK_CONFIG points to a gcloud configuration directory — all scoped to the ` +
          `service account ${sa} in project ${projectId}. ` +
          `The service account has the following IAM roles on the project: ${roles.join(', ')}.`,
        ],
    gcpToken,
    gcpConfigDir,
    gcpAdcFile,
  };
}
