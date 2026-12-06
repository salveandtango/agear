import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { loadConfig } from '../core/config.mjs';
import {
  buildEnvLookup,
  ENV_KEY_RE,
  evaluateProfile,
  isKeySecret,
  loadAllEnvProfiles,
  secretsEnvFile,
  setSecretVar,
  unsetSecretVar,
} from '../core/env.mjs';

async function defaultPromptVisible(promptText) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(promptText);
    return answer.trim();
  } finally {
    rl.close();
  }
}

async function defaultPromptSecret(promptText) {
  if (!process.stdin.isTTY) {
    throw new Error('Interactive masked input requires a TTY. Run `agent-sync env setup <profile>` in your terminal, or use `agent-sync env set <KEY> --stdin`.');
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    const wasRaw = Boolean(stdin.isRaw);
    let value = '';
    stdout.write(promptText);
    stdin.setRawMode(true);
    stdin.resume();

    const cleanup = () => {
      stdin.removeListener('data', onData);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // ignore
      }
      stdin.pause();
    };

    const onData = (buf) => {
      const text = buf.toString('utf8');
      for (const ch of text) {
        if (ch === '\u0003') {
          cleanup();
          stdout.write('\n');
          rejectPromise(new Error('Aborted by user.'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          stdout.write('\n');
          resolvePromise(value.trim());
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          if (value.length > 0) {
            value = value.slice(0, -1);
            stdout.write('\b \b');
          }
          continue;
        }
        if (ch >= ' ') {
          value += ch;
          stdout.write('*');
        }
      }
    };

    stdin.on('data', onData);
  });
}

function readStdinValue(overrideStdin) {
  if (typeof overrideStdin === 'string') {
    return overrideStdin.replace(/\r?\n$/, '');
  }
  if (process.stdin.isTTY) {
    throw new Error('`--stdin` requires piped stdin (e.g. `printf \'%s\' ... | agent-sync env set KEY --stdin`).');
  }
  return readFileSync(0, 'utf8').replace(/\r?\n$/, '');
}

function formatCheckText(report) {
  const lines = [
    `Env profile: ${report.profile} (${report.scope})`,
    ...(report.description ? [`Description: ${report.description}`] : []),
    `Status: ${report.ready ? 'READY' : 'MISSING REQUIRED VARIABLES'} (${report.presentRequiredCount}/${report.requiredCount} required)`,
    `Local store: ${report.secretsFile}`,
    '',
  ];
  for (const item of report.items) {
    const reqTag = item.required ? 'required' : 'optional';
    const secTag = item.secret ? 'secret' : 'config';
    const status = item.present ? `present (${item.source})` : 'MISSING';
    lines.push(`  ${item.key.padEnd(30)} ${status.padEnd(26)} [${reqTag}, ${secTag}]`);
    if (!item.present && item.hint) {
      lines.push(`    Hint: ${item.hint}`);
    }
  }
  if (!report.ready) {
    lines.push('');
    lines.push('Next step (one-time local setup, never synced to Git):');
    if (report.missingSecrets.length > 0) {
      lines.push(`  Terminal masked wizard (recommended): ${report.setupCommand}`);
    }
    if (report.missingNonSecrets.length > 0) {
      lines.push(`  Non-secret config (can set directly): ${report.missingNonSecrets.map((k) => `agent-sync env set ${k} <value>`).join(' && ')}`);
    }
  }
  return lines.join('\n');
}

export async function runEnv(args = [], options = {}) {
  const config = loadConfig();
  const repoPath = options.repoPath || config.repoPath;
  const profiles = loadAllEnvProfiles(repoPath);
  const lookup = buildEnvLookup(options);
  const sub = args[0] || 'list';

  if (sub === 'list' || sub === 'ls') {
    const reports = [...profiles.values()].map((p) => evaluateProfile(p, lookup));
    if (options.json) {
      return { text: JSON.stringify({ secretsFile: lookup.primaryPath, profiles: reports }, null, 2), data: reports };
    }
    if (reports.length === 0) {
      return {
        text: `No env profiles declared in ${repoPath} (env-profiles.json / projects/*/env-profiles.json).\nLocal store: ${lookup.primaryPath}`,
        data: [],
      };
    }
    const lines = [
      `Env profiles (${reports.length}) · Local store: ${lookup.primaryPath}`,
      '',
    ];
    for (const r of reports) {
      const badge = r.ready ? `ready (${r.presentRequiredCount}/${r.requiredCount})` : `MISSING ${r.missingRequired.length}/${r.requiredCount}`;
      const desc = r.description ? ` · ${r.description}` : '';
      lines.push(`  ${r.profile.padEnd(20)} ${badge.padEnd(16)} [${r.scope}]${desc}`);
    }
    lines.push('');
    lines.push('Inspect one profile: agent-sync env check <profile> [--json]');
    lines.push('Configure missing:   agent-sync env setup <profile>');
    return { text: lines.join('\n'), data: reports };
  }

  if (sub === 'check') {
    const profileId = args[1];
    if (!profileId) {
      const reports = [...profiles.values()].map((p) => evaluateProfile(p, lookup));
      const allReady = reports.every((r) => r.ready);
      if (!allReady && !options.noExitCode) process.exitCode = 1;
      if (options.json) {
        return { text: JSON.stringify({ ready: allReady, secretsFile: lookup.primaryPath, profiles: reports }, null, 2), data: reports };
      }
      return { text: reports.map(formatCheckText).join('\n\n---\n\n'), data: reports };
    }
    const profile = profiles.get(profileId);
    if (!profile) {
      const available = [...profiles.keys()].join(', ') || '(none)';
      throw new Error(`Unknown env profile "${profileId}". Available profiles: ${available}`);
    }
    const report = evaluateProfile(profile, lookup);
    if (!report.ready && !options.noExitCode) {
      process.exitCode = 1;
    }
    if (options.json) {
      return { text: JSON.stringify(report, null, 2), data: report };
    }
    return { text: formatCheckText(report), data: report };
  }

  if (sub === 'setup') {
    const profileId = args[1];
    if (!profileId) {
      const available = [...profiles.keys()].join(', ') || '(none)';
      throw new Error(`Usage: agent-sync env setup <profile> [--all]\nAvailable profiles: ${available}`);
    }
    const profile = profiles.get(profileId);
    if (!profile) {
      const available = [...profiles.keys()].join(', ') || '(none)';
      throw new Error(`Unknown env profile "${profileId}". Available profiles: ${available}`);
    }
    const promptVisible = options.promptVisible || defaultPromptVisible;
    const promptSecret = options.promptSecret || defaultPromptSecret;
    const targetFile = options.secretsFile || secretsEnvFile();
    const report = evaluateProfile(profile, lookup);
    const targets = options.all
      ? report.items
      : report.items.filter((item) => !item.present);

    if (targets.length === 0) {
      return {
        text: `Profile "${profile.id}" is already fully configured (${report.presentRequiredCount}/${report.requiredCount}). Pass --all to overwrite existing values.`,
        data: { saved: [], skipped: [] },
      };
    }

    const saved = [];
    const skipped = [];
    for (const item of targets) {
      const reqLabel = item.required ? 'required' : 'optional';
      const defaultHint = item.defaultValue ? ` [default: ${item.defaultValue}]` : '';
      const hintLine = item.hint ? ` (${item.hint})` : '';
      const label = `${item.key} [${reqLabel}${item.secret ? ', hidden' : ''}]${defaultHint}${hintLine}: `;
      const raw = item.secret ? await promptSecret(label) : await promptVisible(label);
      const finalVal = raw || item.defaultValue || '';
      if (!finalVal) {
        skipped.push(item.key);
        continue;
      }
      setSecretVar(item.key, finalVal, targetFile);
      saved.push(item.key);
    }

    const lines = [
      `Saved ${saved.length} variable(s) to ${targetFile} (mode 0600, local-only): ${saved.join(', ') || '(none)'}`,
      ...(skipped.length ? [`Skipped: ${skipped.join(', ')}`] : []),
      'Scripts auto-load this file; no shell restart needed.',
    ];
    return { text: lines.join('\n'), data: { saved, skipped, secretsFile: targetFile } };
  }

  if (sub === 'set') {
    const key = args[1];
    if (!key) {
      throw new Error('Usage: agent-sync env set <KEY> <VALUE> (non-secret) or agent-sync env set <KEY> --stdin (secret)');
    }
    if (!ENV_KEY_RE.test(key)) {
      throw new Error(`Invalid environment variable name "${key}". Expected uppercase identifier like MY_API_TOKEN.`);
    }
    const secret = isKeySecret(profiles, key);
    let value;
    if (options.stdin) {
      if (args[2] !== undefined) {
        throw new Error(`Do not pass a positional value alongside --stdin for "${key}".`);
      }
      value = readStdinValue(options.stdinText);
    } else {
      if (secret) {
        const matchingProfile = [...profiles.values()].find((p) => p.vars.some((v) => v.key === key))?.id || '<profile>';
        throw new Error(
          `Refusing to accept secret "${key}" on command-line argv (avoids shell history / ps leaks). ` +
          `Run \`agent-sync env setup ${matchingProfile}\` in your terminal, or pipe via \`agent-sync env set ${key} --stdin\`.`
        );
      }
      value = args.slice(2).join(' ');
      if (!value) {
        throw new Error(`Missing value for "${key}". Usage: agent-sync env set ${key} <value>`);
      }
    }
    const targetFile = setSecretVar(key, value, options.secretsFile || secretsEnvFile());
    return {
      text: `Saved ${key} to ${targetFile} (mode 0600, local-only). Scripts auto-load this file; no shell restart needed.`,
      data: { key, secretsFile: targetFile, secret },
    };
  }

  if (sub === 'unset' || sub === 'rm') {
    const key = args[1];
    if (!key) {
      throw new Error('Usage: agent-sync env unset <KEY>');
    }
    const { filePath, existed } = unsetSecretVar(key, options.secretsFile || secretsEnvFile());
    return {
      text: existed
        ? `Removed ${key} from ${filePath}.`
        : `${key} was not present in ${filePath}.`,
      data: { key, existed, secretsFile: filePath },
    };
  }

  throw new Error(`Unknown env subcommand "${sub}". Use: list, check, setup, set, unset.`);
}
