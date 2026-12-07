#!/usr/bin/env node
const major = Number(process.versions.node.split('.')[0]);
if (major < 24) {
  console.error(`agent-sync requires Node.js 24 or later (found ${process.versions.node}).`);
  process.exit(1);
}

const { runCli } = await import('../src/cli.mjs');
const { style, icon } = await import('../src/core/ui.mjs');

try {
  const output = await runCli(process.argv.slice(2));
  if (output) console.log(output);
} catch (error) {
  const msg = error instanceof Error ? error.message : String(error);
  console.error(`${icon.err()} ${style.boldRed('agent-sync:')} ${msg}`);
  process.exitCode = 1;
}
