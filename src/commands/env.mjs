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
import { callout, icon, kv, section, style } from '../core/ui.mjs';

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
    throw new Error('Interactive masked input requires a TTY. Run `agear env setup <profile>` in your terminal, or use `agear env set <KEY> --stdin`.');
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
    throw new Error('`--stdin` requires piped stdin (e.g. `printf \'%s\' ... | agear env set KEY --stdin`).');
  }
  return readFileSync(0, 'utf8').replace(/\r?\n$/, '');
}

function formatCheckText(report, { keyWidth: minKeyWidth = 30, statusWidth: minStatusWidth = 26 } = {}) {
  const statusBadge = report.ready
    ? style.boldGreen('READY')
    : style.boldRed('MISSING REQUIRED VARIABLES');
  const lines = [
    kv('Env profile:', `${style.bold(report.profile)} ${style.dim(`(${report.scope})`)}`),
    ...(report.description ? [kv('Description:', style.dim(report.description))] : []),
    kv('Status:', `${statusBadge} ${style.dim(`(${report.presentRequiredCount}/${report.requiredCount} required)`)}`),
    kv('Local store:', style.path(report.secretsFile)),
    '',
  ];

  const keyWidth = Math.max(minKeyWidth, ...report.items.map(i => i.key.length));
  const statusWidth = Math.max(
    minStatusWidth,
    ...report.items.map(i => (i.present ? `present (${i.source})` : 'MISSING').length),
  );

  for (const item of report.items) {
    const reqTag = item.required ? 'required' : 'optional';
    const secTag = item.secret ? 'secret' : 'config';
    const plainKey = item.key.padEnd(keyWidth);
    const plainStatus = (item.present ? `present (${item.source})` : 'MISSING').padEnd(statusWidth);
    const statusStyled = item.present
      ? style.ok(plainStatus)
      : (item.required ? style.boldRed(plainStatus) : style.yellow(plainStatus));
    lines.push(`  ${style.bold(plainKey)} ${statusStyled} ${style.dim(`[${reqTag}, ${secTag}]`)}`);
    if (!item.present && item.hint) {
      lines.push(`    ${icon.info()} ${style.dim(`Hint: ${item.hint}`)}`);
    }
  }
  if (!report.ready) {
    const nextLines = [];
    if (report.missingSecrets.length > 0) {
      nextLines.push(`${style.dim('Terminal masked wizard (recommended):')} ${style.cmd(report.setupCommand)}`);
    }
    if (report.missingNonSecrets.length > 0) {
      const cmds = report.missingNonSecrets
        .map(k => style.cmd(`agear env set ${k} <value>`))
        .join(style.dim(' && '));
      nextLines.push(`${style.dim('Non-secret config (can set directly):')} ${cmds}`);
    }
    lines.push('', callout('Next step (one-time local setup, never synced to Git)', nextLines, 'warn'));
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
        text: [
          `${icon.info()} ${style.dim('No env profiles declared in')} ${style.path(repoPath)} ${style.dim('(env-profiles.json / projects/*/env-profiles.json).')}`,
          kv('Local store:', style.path(lookup.primaryPath)),
        ].join('\n'),
        data: [],
      };
    }
    const badgeText = r => (r.ready
      ? `ready (${r.presentRequiredCount}/${r.requiredCount})`
      : `MISSING ${r.missingRequired.length}/${r.requiredCount}`);
    const profileWidth = Math.max(20, ...reports.map(r => r.profile.length));
    const badgeWidth = Math.max(16, ...reports.map(r => badgeText(r).length));
    const lines = [
      `${section(`Env profiles (${reports.length})`)} ${style.dim('·')} ${kv('Local store:', style.path(lookup.primaryPath))}`,
      '',
    ];
    for (const r of reports) {
      const plainProfile = r.profile.padEnd(profileWidth);
      const plainBadge = badgeText(r).padEnd(badgeWidth);
      const badgeStyled = r.ready ? style.ok(plainBadge) : style.boldYellow(plainBadge);
      const desc = r.description ? style.dim(` · ${r.description}`) : '';
      lines.push(`  ${style.bold(plainProfile)} ${badgeStyled} ${style.cyan(`[${r.scope}]`)}${desc}`);
    }
    lines.push('', callout('Next steps', [
      `${style.dim('Inspect one profile:')} ${style.cmd('agear env check <profile> [--json]')}`,
      `${style.dim('Configure missing:')}   ${style.cmd('agear env setup <profile>')}`,
    ], 'info'));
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
      if (reports.length === 0) {
        return {
          text: `${icon.info()} ${style.dim('No env profiles declared in')} ${style.path(repoPath)}${style.dim('.')}`,
          data: [],
        };
      }
      const allItems = reports.flatMap(r => r.items);
      const keyWidth = Math.max(30, ...allItems.map(i => i.key.length));
      const statusWidth = Math.max(26, ...allItems.map(i => (i.present ? `present (${i.source})` : 'MISSING').length));
      const divider = `\n\n${style.dim('---')}\n\n`;
      return { text: reports.map(r => formatCheckText(r, { keyWidth, statusWidth })).join(divider), data: reports };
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
      throw new Error(`Usage: agear env setup <profile> [--all]\nAvailable profiles: ${available}`);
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
        text: `${icon.ok()} ${style.green(`Profile "${profile.id}" is already fully configured`)} ${style.dim(`(${report.presentRequiredCount}/${report.requiredCount}). Pass --all to overwrite existing values.`)}`,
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

    const savedList = saved.length ? style.bold(saved.join(', ')) : style.dim('(none)');
    const lines = [
      `${icon.ok()} ${style.green(`Saved ${saved.length} variable(s)`)} ${style.dim('to')} ${style.path(targetFile)} ${style.dim('(mode 0600, local-only):')} ${savedList}`,
      ...(skipped.length ? [`${icon.warn()} ${style.yellow(`Skipped: ${skipped.join(', ')}`)}`] : []),
      style.dim('Scripts auto-load this file; no shell restart needed.'),
    ];
    return { text: lines.join('\n'), data: { saved, skipped, secretsFile: targetFile } };
  }

  if (sub === 'set') {
    const key = args[1];
    if (!key) {
      throw new Error('Usage: agear env set <KEY> <VALUE> (non-secret) or agear env set <KEY> --stdin (secret)');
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
          `Run \`agear env setup ${matchingProfile}\` in your terminal, or pipe via \`agear env set ${key} --stdin\`.`
        );
      }
      value = args.slice(2).join(' ');
      if (!value) {
        throw new Error(`Missing value for "${key}". Usage: agear env set ${key} <value>`);
      }
    }
    const targetFile = setSecretVar(key, value, options.secretsFile || secretsEnvFile());
    return {
      text: `${icon.ok()} ${style.green(`Saved ${key}`)} ${style.dim('to')} ${style.path(targetFile)} ${style.dim('(mode 0600, local-only). Scripts auto-load this file; no shell restart needed.')}`,
      data: { key, secretsFile: targetFile, secret },
    };
  }

  if (sub === 'unset' || sub === 'rm') {
    const key = args[1];
    if (!key) {
      throw new Error('Usage: agear env unset <KEY>');
    }
    const { filePath, existed } = unsetSecretVar(key, options.secretsFile || secretsEnvFile());
    return {
      text: existed
        ? `${icon.ok()} ${style.green(`Removed ${key}`)} ${style.dim('from')} ${style.path(filePath)}${style.dim('.')}`
        : `${icon.info()} ${style.dim(`${key} was not present in`)} ${style.path(filePath)}${style.dim('.')}`,
      data: { key, existed, secretsFile: filePath },
    };
  }

  throw new Error(`Unknown env subcommand "${sub}". Use: list, check, setup, set, unset.`);
}
