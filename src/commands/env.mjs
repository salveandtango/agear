import { readFileSync } from 'node:fs';
import { assertWorkspaceInitialized, loadConfig } from '../core/config.mjs';
import {
  buildEnvLookup,
  createSecretStore,
  ENV_KEY_RE,
  evaluateProfile,
  executeEnvProfileRemoval,
  inspectDanglingProfileSkills,
  loadAllEnvProfiles,
  planEnvProfileRemoval,
  resolveProfilesForSkill,
  secretsEnvFile,
  upsertSkillEnvProfile,
} from '../core/env.mjs';
import { AgearError, EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
import { callout, icon, kv, section, stripControlChars, style } from '../core/ui.mjs';

export async function defaultPromptSecret(promptText, { stream = process.stderr } = {}) {
  if (!process.stdin.isTTY) {
    throw new AgearError(
      'Interactive masked input requires a TTY. Run `agear env set <KEY>` or `agear env setup <profile>` in your interactive terminal.',
      { exitCode: EXIT_CODES.ERROR, code: 'TTY_REQUIRED' },
    );
  }
  return new Promise((resolvePromise, rejectPromise) => {
    const stdin = process.stdin;
    const stdout = stream;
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
          rejectPromise(new AgearError('Aborted by user.', { exitCode: EXIT_CODES.ERROR, code: 'ABORTED' }));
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
    throw new AgearError(
      '`--stdin` requires piped stdin (CI / scripts only). In an interactive terminal, run `agear env set <KEY>`.',
      { exitCode: EXIT_CODES.ERROR, code: 'STDIN_REQUIRED' },
    );
  }
  return readFileSync(0, 'utf8').replace(/\r?\n$/, '');
}

function formatDanglingLines(dangling) {
  if (!dangling?.length) return [];
  const lines = ['', section(`Dangling skill references (${dangling.length})`)];
  for (const d of dangling) {
    const cand = d.candidates?.length
      ? ` ${style.dim('-> did you mean:')} ${style.cyan(d.candidates.map(c => stripControlChars(c)).join(', '))}`
      : '';
    lines.push(`  ${icon.warn()} ${style.bold(stripControlChars(d.profile))} ${style.dim(`[${stripControlChars(d.scope)}]`)} references missing skill ${style.yellow(stripControlChars(d.skill_id))}${cand}`);
  }
  return lines;
}

function formatCheckText(report, { keyWidth: minKeyWidth = 30, statusWidth: minStatusWidth = 26 } = {}) {
  const statusBadge = report.ready
    ? style.boldGreen('READY')
    : style.boldRed('MISSING REQUIRED VARIABLES');
  const lines = [
    kv('Env profile:', `${style.bold(stripControlChars(report.profile))} ${style.dim(`(${stripControlChars(report.scope)})`)}`),
    ...(report.skills?.length ? [kv('Skills:', style.cyan(report.skills.map(s => stripControlChars(s)).join(', ')))] : []),
    ...(report.description ? [kv('Description:', style.dim(stripControlChars(report.description)))] : []),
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
    const plainKey = item.key.padEnd(keyWidth);
    const plainStatus = (item.present ? `present (${item.source})` : 'MISSING').padEnd(statusWidth);
    const statusStyled = item.present
      ? style.ok(plainStatus)
      : (item.required ? style.boldRed(plainStatus) : style.yellow(plainStatus));
    lines.push(`  ${style.bold(plainKey)} ${statusStyled} ${style.dim(`[${reqTag}]`)}`);
    if (!item.present && item.hint) {
      lines.push(`    ${icon.info()} ${style.dim(`Hint: ${stripControlChars(item.hint)}`)}`);
    }
  }
  if (!report.ready) {
    const nextLines = [
      `${style.dim('Human owner terminal setup:')} ${report.missingRequired.map(k => style.cmd(`agear env set ${k}`)).join(style.dim(' && '))}`,
      `${style.dim('Or setup whole profile:')}     ${style.cmd(report.setupCommand)}`,
    ];
    lines.push('', callout('Next step (human owner interactive terminal — never committed to Git)', nextLines, 'warn'));
  }
  return lines.join('\n');
}

export async function runEnv(args = [], options = {}) {
  const storageTag = (options.platform ?? process.platform) === 'win32'
    ? '(local-only)'
    : '(mode 0600, local-only)';
  const config = loadConfig();
  const repoPath = options.repoPath || config.repoPath;
  const profiles = loadAllEnvProfiles(repoPath);
  const lookup = buildEnvLookup(options);
  const dangling = inspectDanglingProfileSkills(repoPath, profiles);
  const warnings = [
    ...(lookup.permissions?.warning ? [lookup.permissions.warning] : []),
    ...(profiles.warnings ?? []),
  ];
  const preferredScope = options.project ? `project/${options.project}` : null;

  const knownSubs = new Set(['list', 'ls', 'check', 'setup', 'set', 'unset', 'rm', 'remove', 'add']);
  let sub = args[0];
  let subArgs = args;

  if (options.skill) {
    if (sub && sub !== 'check') {
      throw new AgearError('`--skill` can only be used with `agear env check --skill <skill-id>` (or `agear env --skill <skill-id>`).');
    }
    sub = 'check';
    subArgs = ['check'];
  } else if (!sub) {
    sub = 'list';
    subArgs = ['list'];
  } else if (!knownSubs.has(sub)) {
    if (profiles.has(sub)) {
      subArgs = ['check', sub];
      sub = 'check';
    } else {
      throw new AgearError(`Unknown env subcommand "${sub}". Use: list, check, add, setup, set, unset, remove.`);
    }
  }

  if (sub === 'add') {
    assertWorkspaceInitialized(repoPath);
    const skillId = subArgs[1];
    const keyArgs = subArgs.slice(2);
    if (!skillId || !keyArgs.length) {
      throw new AgearError('Usage: agear env add <skill-id> <KEY1> [KEY2...] [--profile <name>] [--project <name>]');
    }
    const profileOverride = Array.isArray(options.profiles) && options.profiles.length ? options.profiles[0] : null;
    const saved = upsertSkillEnvProfile(repoPath, skillId, keyArgs, {
      profileId: profileOverride,
      project: options.project || null,
    });
    if (options.json) {
      const payload = jsonEnvelope(saved, {
        ok: true,
        code: 'OK',
        nextActions: [
          { command: `agear env setup ${saved.profile}`, reason: 'Fill in secret values on this machine' },
        ],
      });
      return { text: JSON.stringify(payload, null, 2), data: saved, exitCode: EXIT_CODES.OK };
    }
    const keyNames = saved.keys.map(k => (typeof k === 'string' ? k : `${k.name}${k.required === false ? '?' : ''}`));
    return {
      text: [
        `${icon.ok()} ${style.green(`Declared env for ${saved.profile}`)} ${style.dim(`[${saved.scope}]`)}: ${style.bold(keyNames.join(', '))}`,
        `  ${kv('File:', style.path(saved.filePath))}`,
        '',
        callout('Next steps', [
          `Set values now:  ${style.cmd(`agear env setup ${saved.profile}`)}`,
          `Run skill:       ${style.cmd(`agear run --skill ${skillId} -- <command>`)}`,
        ], 'info'),
      ].join('\n'),
      data: saved,
      exitCode: EXIT_CODES.OK,
    };
  }

  if (sub === 'list' || sub === 'ls') {
    const reports = [...profiles.values()].map(p => evaluateProfile(p, lookup));
    const allReady = reports.every(r => r.ready);
    if (options.json) {
      const payload = jsonEnvelope(
        {
          ready: allReady,
          secretsFile: lookup.primaryPath,
          permissions_warning: lookup.permissions?.warning ?? null,
          dangling_skills: dangling,
          profiles: reports,
        },
        { ok: true, code: 'OK', warnings },
      );
      return { text: JSON.stringify(payload, null, 2), data: reports, exitCode: EXIT_CODES.OK };
    }
    if (reports.length === 0) {
      return {
        text: [
          `${icon.info()} ${style.dim('No env profiles declared in')} ${style.path(repoPath)} ${style.dim('(env-profiles.json / projects/*/env-profiles.json).')}`,
          kv('Local store:', style.path(lookup.primaryPath)),
        ].join('\n'),
        data: [],
        exitCode: EXIT_CODES.OK,
      };
    }
    const badgeText = r => (r.ready
      ? `ready (${r.presentRequiredCount}/${r.requiredCount})`
      : `MISSING ${r.missingRequired.length}/${r.requiredCount}`);
    const profileWidth = Math.max(20, ...reports.map(r => r.profile.length));
    const badgeWidth = Math.max(16, ...reports.map(r => badgeText(r).length));
    const lines = [
      `${section(`Env profiles (${reports.length})`)} ${style.dim('·')} ${kv('Local store:', style.path(lookup.primaryPath))}`,
      ...(lookup.permissions?.warning ? [`${icon.warn()} ${style.yellow(lookup.permissions.warning)}`] : []),
      '',
    ];
    const danglingByProfile = new Map();
    for (const d of dangling) {
      const dKey = `${d.scope}:${d.profile}`;
      if (!danglingByProfile.has(dKey)) danglingByProfile.set(dKey, []);
      danglingByProfile.get(dKey).push(d.skill_id);
    }
    for (const r of reports) {
      const plainProfile = r.profile.padEnd(profileWidth);
      const plainBadge = badgeText(r).padEnd(badgeWidth);
      const badgeStyled = r.ready ? style.ok(plainBadge) : style.boldYellow(plainBadge);
      const removedSkills = danglingByProfile.get(`${r.scope}:${r.profile}`) ?? [];
      const removedTag = removedSkills.length
        ? ` ${style.boldRed(`[skill removed: ${removedSkills.map(s => stripControlChars(s)).join(', ')}]`)}`
        : '';
      const skillsTag = r.skills?.length ? style.dim(` · skills: ${r.skills.map(s => stripControlChars(s)).join(', ')}`) : '';
      const desc = r.description ? style.dim(` · ${stripControlChars(r.description)}`) : '';
      lines.push(`  ${style.bold(plainProfile)} ${badgeStyled} ${style.cyan(`[${r.scope}]`)}${removedTag}${skillsTag}${desc}`);
    }
    lines.push(...formatDanglingLines(dangling));
    lines.push('', callout('Next steps', [
      `${style.dim('Inspect one profile:')} ${style.cmd('agear env check <profile> [-j]')}`,
      `${style.dim('Configure missing:')}   ${style.cmd('agear env setup <profile>')}`,
    ], 'info'));
    return { text: lines.join('\n'), data: reports, exitCode: EXIT_CODES.OK };
  }

  if (sub === 'check') {
    if (options.skill) {
      const matches = resolveProfilesForSkill(profiles, options.skill);
      if (matches.length === 0) {
        throw new AgearError(
          `No env profile declares skill "${options.skill}".`,
          { exitCode: EXIT_CODES.ERROR, code: 'PROFILE_NOT_FOUND', details: { skill: options.skill } },
        );
      }
      if (matches.length > 1) {
        throw new AgearError(
          `Skill "${options.skill}" matches multiple env profiles (${matches.map(m => m.id).join(', ')}). Specify a single profile explicitly.`,
          {
            exitCode: EXIT_CODES.ERROR,
            code: 'AMBIGUOUS_SKILL_PROFILE',
            details: { skill: options.skill, candidates: matches.map(m => m.id) },
          },
        );
      }
      const profile = matches[0];
      const report = evaluateProfile(profile, lookup);
      const exitCode = report.ready ? EXIT_CODES.OK : EXIT_CODES.ACTION_REQUIRED;
      const retryPrefix = report.ready ? `agear run --skill ${options.skill} --` : null;
      if (options.json) {
        const payload = jsonEnvelope(
          {
            ...report,
            skill: options.skill,
            retry_prefix: retryPrefix,
            dangling_skills: dangling,
          },
          {
            ok: report.ready,
            code: report.ready ? 'OK' : 'ENV_MISSING',
            warnings,
          },
        );
        return { text: JSON.stringify(payload, null, 2), data: report, exitCode };
      }
      const textParts = [
        ...(lookup.permissions?.warning ? [`${icon.warn()} ${style.yellow(lookup.permissions.warning)}`, ''] : []),
        formatCheckText(report),
        ...(retryPrefix ? ['', kv('Run prefix:', style.cmd(retryPrefix))] : []),
        ...formatDanglingLines(dangling),
      ];
      return { text: textParts.join('\n'), data: report, exitCode };
    }

    const profileId = subArgs[1];
    if (!profileId) {
      const reports = [...profiles.values()].map(p => evaluateProfile(p, lookup));
      const allReady = reports.every(r => r.ready);
      const exitCode = allReady ? EXIT_CODES.OK : EXIT_CODES.ACTION_REQUIRED;
      if (options.json) {
        const payload = jsonEnvelope(
          {
            ready: allReady,
            secretsFile: lookup.primaryPath,
            permissions_warning: lookup.permissions?.warning ?? null,
            dangling_skills: dangling,
            profiles: reports,
          },
          { ok: allReady, code: allReady ? 'OK' : 'ENV_MISSING', warnings },
        );
        return { text: JSON.stringify(payload, null, 2), data: reports, exitCode };
      }
      if (reports.length === 0) {
        return {
          text: `${icon.info()} ${style.dim('No env profiles declared in')} ${style.path(repoPath)}${style.dim('.')}`,
          data: [],
          exitCode: EXIT_CODES.OK,
        };
      }
      const allItems = reports.flatMap(r => r.items);
      const keyWidth = allItems.length ? Math.max(30, ...allItems.map(i => i.key.length)) : 30;
      const statusWidth = allItems.length
        ? Math.max(26, ...allItems.map(i => (i.present ? `present (${i.source})` : 'MISSING').length))
        : 26;
      const divider = `\n\n${style.dim('---')}\n\n`;
      const body = [
        ...(lookup.permissions?.warning ? [`${icon.warn()} ${style.yellow(lookup.permissions.warning)}`, ''] : []),
        reports.map(r => formatCheckText(r, { keyWidth, statusWidth })).join(divider),
        ...formatDanglingLines(dangling),
      ].join('\n');
      return { text: body, data: reports, exitCode };
    }

    const profile = profiles.resolve(profileId, preferredScope);
    if (!profile) {
      const available = profiles.availableLabels().join(', ') || '(none)';
      throw new AgearError(`Unknown env profile "${profileId}". Available profiles: ${available}`);
    }
    const report = evaluateProfile(profile, lookup);
    const profileDangling = dangling.filter(d => d.profile === profile.id && d.scope === profile.scope);
    const exitCode = report.ready ? EXIT_CODES.OK : EXIT_CODES.ACTION_REQUIRED;
    if (options.json) {
      const payload = jsonEnvelope(
        {
          ...report,
          dangling_skills: profileDangling,
        },
        { ok: report.ready, code: report.ready ? 'OK' : 'ENV_MISSING', warnings },
      );
      return { text: JSON.stringify(payload, null, 2), data: report, exitCode };
    }
    const textParts = [
      ...(lookup.permissions?.warning ? [`${icon.warn()} ${style.yellow(lookup.permissions.warning)}`, ''] : []),
      formatCheckText(report),
      ...formatDanglingLines(profileDangling),
    ];
    return { text: textParts.join('\n'), data: report, exitCode };
  }

  if (sub === 'setup') {
    const profileId = subArgs[1];
    if (!profileId) {
      const available = profiles.availableLabels().join(', ') || '(none)';
      throw new AgearError(`Usage: agear env setup <profile> [--all]\nAvailable profiles: ${available}`);
    }
    const profile = profiles.resolve(profileId, preferredScope);
    if (!profile) {
      const available = profiles.availableLabels().join(', ') || '(none)';
      throw new AgearError(`Unknown env profile "${profileId}". Available profiles: ${available}`);
    }
    if (options.json && !options.promptSecret) {
      throw new AgearError(
        'Cannot run interactive `agear env setup` with `-j/--json`. Run `agear env setup <profile>` interactively or pipe values with `agear env set <KEY> --stdin -j`.',
        { exitCode: EXIT_CODES.ERROR, code: 'INTERACTIVE_REQUIRED' },
      );
    }
    const promptSecret = options.promptSecret || defaultPromptSecret;
    const store = createSecretStore({ ...options, warnOnLoad: false });
    const report = evaluateProfile(profile, lookup);
    const targets = options.all
      ? report.items
      : report.items.filter(item => !item.present);

    if (targets.length === 0) {
      const payload = { saved: [], skipped: [], secretsFile: store.filePath };
      if (options.json) {
        return {
          text: JSON.stringify(jsonEnvelope(payload), null, 2),
          data: payload,
          exitCode: EXIT_CODES.OK,
        };
      }
      return {
        text: `${icon.ok()} ${style.green(`Profile "${profile.id}" is already fully configured`)} ${style.dim(`(${report.presentRequiredCount}/${report.requiredCount}). Pass --all to overwrite existing values.`)}`,
        data: payload,
        exitCode: EXIT_CODES.OK,
      };
    }

    const saved = [];
    const skipped = [];
    for (const item of targets) {
      const reqLabel = item.required ? 'required' : 'optional';
      const defaultHint = item.defaultValue ? ` [default: ${stripControlChars(item.defaultValue)}]` : '';
      const hintLine = item.hint ? ` (${stripControlChars(item.hint)})` : '';
      const label = `${item.key} [${reqLabel}, hidden]${defaultHint}${hintLine}: `;
      const raw = await promptSecret(label);
      const finalVal = raw || item.defaultValue || '';
      if (!finalVal) {
        skipped.push(item.key);
        continue;
      }
      store.set(item.key, finalVal);
      saved.push(item.key);
    }

    const payload = { saved, skipped, secretsFile: store.filePath };
    if (options.json) {
      return {
        text: JSON.stringify(jsonEnvelope(payload), null, 2),
        data: payload,
        exitCode: EXIT_CODES.OK,
      };
    }
    const savedList = saved.length ? style.bold(saved.join(', ')) : style.dim('(none)');
    const lines = [
      `${icon.ok()} ${style.green(`Saved ${saved.length} variable(s)`)} ${style.dim('to')} ${style.path(store.filePath)} ${style.dim(`${storageTag}:`)} ${savedList}`,
      ...(skipped.length ? [`${icon.warn()} ${style.yellow(`Skipped: ${skipped.join(', ')}`)}`] : []),
      style.dim('Pass credentials to skills via `agear run --skill <id> -- <cmd>` or `agear run -p <profile> -- <cmd>`.'),
    ];
    return { text: lines.join('\n'), data: payload, exitCode: EXIT_CODES.OK };
  }

  if (sub === 'set') {
    const rawKey = subArgs[1];
    if (!rawKey) {
      throw new AgearError('Usage: agear env set <KEY> [--stdin]');
    }
    if (rawKey.includes('=') || subArgs[2] !== undefined) {
      const cleanKey = rawKey.split('=')[0];
      throw new AgearError(
        `Refusing to accept value for "${cleanKey}" on command-line argv (avoids shell history and ps leaks). ` +
        `Ask the human owner to run \`agear env set ${cleanKey}\` in an interactive terminal, or pipe via \`--stdin\` in CI.`,
        { exitCode: EXIT_CODES.ERROR, code: 'ARGV_SECRET_FORBIDDEN' },
      );
    }
    if (!ENV_KEY_RE.test(rawKey)) {
      throw new AgearError(`Invalid environment variable name "${rawKey}". Expected uppercase identifier like MY_API_TOKEN.`);
    }

    let value;
    if (options.stdin) {
      value = readStdinValue(options.stdinText);
    } else if (options.json && !options.promptSecret) {
      throw new AgearError(
        '`agear env set <KEY> -j` requires `--stdin` (or run interactively without `-j`).',
        { exitCode: EXIT_CODES.ERROR, code: 'STDIN_REQUIRED' },
      );
    } else {
      const promptSecret = options.promptSecret || defaultPromptSecret;
      value = await promptSecret(`${rawKey} [hidden]: `);
    }

    const store = createSecretStore({ ...options, warnOnLoad: false });
    const targetFile = store.set(rawKey, value);
    const payload = { key: rawKey, secretsFile: targetFile };
    if (options.json) {
      return {
        text: JSON.stringify(jsonEnvelope(payload), null, 2),
        data: payload,
        exitCode: EXIT_CODES.OK,
      };
    }
    return {
      text: `${icon.ok()} ${style.green(`Saved ${rawKey}`)} ${style.dim('to')} ${style.path(targetFile)} ${style.dim(`${storageTag}.`)}`,
      data: payload,
      exitCode: EXIT_CODES.OK,
    };
  }

  const isProfileRemove = sub === 'remove'
    || (sub === 'rm' && subArgs.length >= 2 && (subArgs.length > 2 || profiles.has(subArgs[1]) || !ENV_KEY_RE.test(subArgs[1])));

  if (isProfileRemove) {
    assertWorkspaceInitialized(repoPath);
    const profileIds = subArgs.slice(1).filter(Boolean);
    if (!profileIds.length) {
      throw new AgearError('Usage: agear env remove <profile...> [--dry-run] [--force] [-j]');
    }
    const forceDeleteProfile = Boolean(options.force || options.overwrite);
    const targets = profileIds.map(id => ({ profile: id, forceDeleteProfile }));
    const dryRun = Boolean(options.dryRun);
    if (dryRun) {
      const plan = planEnvProfileRemoval(repoPath, targets, options);
      const data = {
        dryRun: true,
        entries: plan.entries,
        keysToUnset: plan.keysToUnset,
        sharedKeysKept: plan.sharedKeysKept,
        secretsFile: plan.secretsFile,
      };
      if (options.json) {
        return { text: JSON.stringify(jsonEnvelope(data), null, 2), data, exitCode: EXIT_CODES.OK };
      }
      return {
        text: [
          `${icon.info()} ${style.boldYellow('Dry run — would clean env profile(s):')}`,
          plan.previewText,
          ...(plan.keysToUnset.length
            ? [`  ${style.bold('secrets.env')}: unset ${plan.keysToUnset.join(', ')}`]
            : []),
          ...(plan.sharedKeysKept.length
            ? [`  ${style.dim('shared keys kept:')} ${plan.sharedKeysKept.join(', ')}`]
            : []),
        ].join('\n'),
        data,
        exitCode: EXIT_CODES.OK,
      };
    }

    const res = executeEnvProfileRemoval(repoPath, targets, options);
    const data = {
      dryRun: false,
      removedProfiles: res.removedProfiles,
      prunedProfiles: res.prunedProfiles,
      clearedProfiles: res.clearedProfiles,
      unsetKeys: res.unsetKeys,
      sharedKeysKept: res.sharedKeysKept,
      secretsFile: res.secretsFile,
      summary: res.summary,
    };
    if (options.json) {
      return { text: JSON.stringify(jsonEnvelope(data), null, 2), data, exitCode: EXIT_CODES.OK };
    }
    const lines = [
      `${icon.ok()} ${style.bold(res.summary)}`,
      ...(res.unsetKeys.length
        ? [`  ${style.bold('secrets.env')}: ${style.dim('unset')} ${res.unsetKeys.join(', ')} ${style.dim(`(${res.secretsFile})`)}`]
        : []),
      ...(res.sharedKeysKept.length
        ? [`  ${style.dim('shared keys kept:')} ${res.sharedKeysKept.join(', ')}`]
        : []),
      ...(res.removedProfiles.length || res.prunedProfiles.length
        ? ['', callout('Next steps', [`Run ${style.cmd('agear sync')} to commit and push env-profiles.json changes.`], 'info')]
        : []),
    ];
    return { text: lines.join('\n'), data, exitCode: EXIT_CODES.OK };
  }

  if (sub === 'unset' || sub === 'rm') {
    const key = subArgs[1];
    if (!key) {
      throw new AgearError('Usage: agear env unset <KEY>');
    }
    const store = createSecretStore({ ...options, warnOnLoad: false });
    const { filePath, existed } = store.unset(key);
    const payload = { key, existed, secretsFile: filePath };
    if (options.json) {
      return {
        text: JSON.stringify(jsonEnvelope(payload), null, 2),
        data: payload,
        exitCode: EXIT_CODES.OK,
      };
    }
    return {
      text: existed
        ? `${icon.ok()} ${style.green(`Removed ${key}`)} ${style.dim('from')} ${style.path(filePath)}${style.dim('.')}`
        : `${icon.info()} ${style.dim(`${key} was not present in`)} ${style.path(filePath)}${style.dim('.')}`,
      data: payload,
      exitCode: EXIT_CODES.OK,
    };
  }

  throw new AgearError(`Unknown env subcommand "${sub}". Use: list, check, add, setup, set, unset, remove.`);
}
