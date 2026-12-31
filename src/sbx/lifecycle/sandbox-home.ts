import { requireOk, runCommand } from '../../run-command.js';

const homes = new Map<string, Promise<string>>();

/** `$HOME` inside the sandbox, which `sbx cp` destinations need. Asked once per sandbox: it is also the first exec of a launch, which starts a stopped sandbox before anything runs against it at once. */
export function sandboxHome(sandboxName: string): Promise<string> {
  let home = homes.get(sandboxName);
  if (!home) {
    home = (async () => {
      const result = await runCommand(['sbx', 'exec', sandboxName, 'bash', '-c', 'printf %s "$HOME"']);
      requireOk(result, `resolving $HOME in sandbox '${sandboxName}'`);
      const value = result.stdout.trim();
      if (!value) throw new Error(`sandbox '${sandboxName}' returned an empty $HOME`);
      return value;
    })();
    homes.set(sandboxName, home);
  }
  return home;
}
