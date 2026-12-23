#!/usr/bin/env node
import { commandHelp, optional, parseCommandLine, type Args } from './args.js';
import { manual } from './help.js';
import { applyLoopbackNoProxy } from './net.js';
import { publicErrorMessage } from './security.js';

const VERSION = '0.8.0';

async function renderPrompt(args: Args): Promise<void> {
  const { renderAgentPrompt } = await import('./agent-prompt.js');
  const keys = [['project', 'project'], ['artifact', 'artifact'], ['resources', 'resources'], ['item-id', 'itemId'], ['language', 'language'], ['endpoint', 'endpoint']] as const;
  const values = Object.fromEntries(keys
    .map(([flag, key]) => [key, optional(args, flag)] as const)
    .filter((entry): entry is readonly [typeof entry[0], string] => entry[1] !== undefined));
  const prompt = renderAgentPrompt(values);
  const output = optional(args, 'output');
  if (output) {
    const [{ writeFile }, { resolve }] = await Promise.all([import('node:fs/promises'), import('node:path')]);
    await writeFile(resolve(output), `${prompt}\n`, { mode: 0o600 });
  }
  console.log(prompt);
}

async function main() {
  applyLoopbackNoProxy();
  const { command, args, help, version } = parseCommandLine(process.argv.slice(2));
  if (version) { console.log(VERSION); return; }
  if (help) { console.log(command ? commandHelp(command) : manual()); return; }
  if (command === 'init' && args.prompt === true) { await renderPrompt(args); return; }
  if (!command) {
    const { discoverConfig } = await import('./workspace.js');
    if (!await discoverConfig() && process.stdin.isTTY) {
      const { initialize } = await import('./init.js');
      await initialize({ nonInteractive: false, overwrite: false });
      return;
    }
    console.log(manual());
    return;
  }
  const { runCommand } = await import('./cli-commands.js');
  await runCommand(command, args);
}

main().then(
  () => process.stdout.write('', () => process.exit(0)),
  error => {
    console.error(publicErrorMessage(error));
    process.stderr.write('', () => process.exit(1));
  },
);
