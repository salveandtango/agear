#!/usr/bin/env node
const major = Number(process.versions.node.split('.')[0]);
if (major < 24) {
  console.error(`agent-sync requires Node.js 24 or later (found ${process.versions.node}).`);
  process.exit(1);
}

const { runCli } = await import('../src/cli.mjs');

try {
  const output = await runCli(process.argv.slice(2));
  if (output) console.log(output);
} catch (error) {
  console.error(`agent-sync: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
