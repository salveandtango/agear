#!/usr/bin/env node
const major = Number(process.versions.node.split('.')[0]);
if (major < 20) {
  console.error(`agear requires Node.js 20 or later (found ${process.versions.node}).`);
  process.exit(1);
}

if (process.argv[2] === '__complete') {
  try {
    const { runFastComplete } = await import('../src/core/complete.mjs');
    runFastComplete(process.argv.slice(3));
  } catch {
    // Completion must never pollute stderr or return a non-zero exit code.
  }
  process.exitCode = 0;
} else if (process.argv.length === 3 && (process.argv[2] === '--version' || process.argv[2] === '-v')) {
  const { readFileSync } = await import('node:fs');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  console.log(`agear ${pkg.version}`);
  process.exitCode = 0;
} else {
  const { detectJsonMode, runCliResult, VERSION } = await import('../src/cli.mjs');
  const { SCHEMA_VERSION } = await import('../src/core/errors.mjs');
  const { style, icon } = await import('../src/core/ui.mjs');
  const { runCliUpdateCheck } = await import('../src/core/update-check.mjs');

  const argv = process.argv.slice(2);
  const { jsonMode, isRunCommand } = detectJsonMode(argv);

  try {
    const res = await runCliResult(argv);
    if (res.text) console.log(res.text);
    if (typeof res.exitCode === 'number') {
      process.exitCode = res.exitCode;
    }
    runCliUpdateCheck(argv, { currentVersion: VERSION, stderr: process.stderr });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    const exitCode = Number.isInteger(error?.exitCode) ? error.exitCode : 1;
    process.exitCode = exitCode;
    if (jsonMode && !isRunCommand) {
      console.log(JSON.stringify({
        schema_version: SCHEMA_VERSION,
        ok: false,
        code: error?.code ?? 'ERROR',
        error: msg,
        ...(error?.syncMode ? { sync_mode: error.syncMode } : {}),
        ...(error?.pullOnly ? { pull_only: true } : {}),
        ...(error?.warnings?.length ? { warnings: error.warnings } : {}),
        ...(error?.details ? { details: error.details } : {}),
        ...(error?.nextActions?.length ? { next_actions: error.nextActions } : {}),
      }, null, 2));
    } else if (error?.suppressPrefix) {
      console.error(`${icon.err()} ${msg}`);
    } else {
      console.error(`${icon.err()} ${style.boldRed('agear:')} ${msg}`);
    }
  }
}
