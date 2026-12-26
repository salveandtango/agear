import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { dirname, join, posix as posixPath, win32 as win32Path } from 'node:path';
import { loadConfig } from '../core/config.mjs';
import { createSecretStore, loadAllEnvProfiles, resolveProfilesForSkill } from '../core/env.mjs';
import { AgearError, EXIT_CODES } from '../core/errors.mjs';
import { prepareCommandSpawn } from '../core/exec.mjs';
import { samePath } from '../hosts/links.mjs';
import { defaultPromptSecret } from './env.mjs';
const FORWARDED_SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGQUIT'];

/**
 * Ensure the directory containing the active Node executable is present at the front
 * of PATH/Path so GUI hosts with stripped PATHs can still invoke sibling `npm`/`npx`/scripts.
 */
export function ensureNodeDirInPath(envObj, { nodeExecPath = process.execPath, platform = process.platform } = {}) {
  if (!envObj || typeof envObj !== 'object' || !nodeExecPath) return envObj;
  const pathMod = platform === 'win32' ? win32Path : posixPath;
  const nodeDir = pathMod.dirname(nodeExecPath);
  if (!nodeDir) return envObj;
  const sep = platform === 'win32' ? ';' : ':';
  const pathKey = Object.keys(envObj).find(k => k.toLowerCase() === 'path')
    ?? (platform === 'win32' ? 'Path' : 'PATH');
  const raw = String(envObj[pathKey] ?? '');
  const segments = raw
    ? raw.split(sep).map(s => s.trim().replace(/^"|"$/gu, '')).filter(Boolean)
    : [];
  if (segments.some(seg => samePath(seg, nodeDir, { platform }))) {
    return envObj;
  }
  envObj[pathKey] = raw ? `${nodeDir}${sep}${raw}` : nodeDir;
  return envObj;
}

/**
 * Execute a command with explicitly addressed profile/skill environment injection.
 * Never guesses profiles from `cwd` or command text, and keeps all diagnostics on `stderr`.
 */
export async function runRun(opts = {}) {
  const cfg = loadConfig();
  if (!existsSync(join(cfg.repoPath, '.git'))) {
    throw new AgearError(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`, {
      exitCode: EXIT_CODES.NOT_INITIALIZED,
      code: 'NOT_INITIALIZED',
    });
  }

  const profiles = Array.isArray(opts.profiles) ? opts.profiles.filter(Boolean) : [];
  const skill = opts.skill ? String(opts.skill) : '';
  const preDash = Array.isArray(opts.preDashPositionals) ? opts.preDashPositionals : [];
  const afterDash = Array.isArray(opts.afterDash) ? opts.afterDash : [];
  const hasDoubleDash = Boolean(opts.hasDoubleDash);
  const stderr = opts.stderr ?? process.stderr;

  if (preDash.length > 0) {
    throw new AgearError(
      `Unexpected positional argument(s) before \`--\`: ${preDash.join(', ')}. Use \`-p <profile>\` or \`--skill <skill-id>\`.`,
    );
  }
  if (profiles.length > 0 && skill) {
    throw new AgearError('Cannot combine `-p/--profile` and `--skill`. Choose one explicit selector.');
  }
  if (profiles.length === 0 && !skill) {
    throw new AgearError('Usage: agear run -p <profile> [-p <profile2> ...] -- <cmd...> | agear run --skill <skill-id> -- <cmd...>');
  }
  if (!hasDoubleDash || afterDash.length === 0) {
    throw new AgearError('Missing `-- <cmd...>` separator and command. Usage: agear run -p <profile> -- <cmd...>');
  }

  const allProfiles = loadAllEnvProfiles(cfg.repoPath);
  let selectedProfiles = [];

  if (skill) {
    const matches = resolveProfilesForSkill(allProfiles, skill);
    if (matches.length === 0) {
      const available = [...allProfiles.keys()].join(', ') || '(none)';
      throw new AgearError(
        `No env profile declares skill "${skill}". Available profiles: ${available}`,
        { exitCode: EXIT_CODES.ERROR, code: 'PROFILE_NOT_FOUND', details: { skill } },
      );
    }
    if (matches.length > 1) {
      throw new AgearError(
        `Skill "${skill}" matches multiple env profiles (${matches.map(m => m.id).join(', ')}). Specify \`-p <profile>\` explicitly.`,
        {
          exitCode: EXIT_CODES.ERROR,
          code: 'AMBIGUOUS_SKILL_PROFILE',
          details: { skill, candidates: matches.map(m => m.id) },
        },
      );
    }
    selectedProfiles = [matches[0]];
  } else {
    const uniqueNames = [...new Set(profiles)];
    for (const pName of uniqueNames) {
      const prof = allProfiles.get(pName);
      if (!prof) {
        const available = [...allProfiles.keys()].join(', ') || '(none)';
        throw new AgearError(
          `Unknown env profile "${pName}". Available profiles: ${available}`,
          { exitCode: EXIT_CODES.ERROR, code: 'PROFILE_NOT_FOUND', details: { profile: pName } },
        );
      }
      selectedProfiles.push(prof);
    }

    const seenKeys = new Map();
    for (const prof of selectedProfiles) {
      for (const kSpec of prof.keys) {
        if (seenKeys.has(kSpec.name)) {
          throw new AgearError(
            `Duplicate key "${kSpec.name}" declared by multiple selected profiles (${seenKeys.get(kSpec.name)}, ${prof.id}).`,
            {
              exitCode: EXIT_CODES.ERROR,
              code: 'DUPLICATE_ENV_KEY',
              details: { key: kSpec.name, profiles: [seenKeys.get(kSpec.name), prof.id] },
            },
          );
        }
        seenKeys.set(kSpec.name, prof.id);
      }
    }
  }

  const parentEnv = opts.env ?? process.env;
  const store = createSecretStore({
    secretsFile: opts.secretsFile,
    store: opts.store,
    stderr,
    platform: opts.platform,
    warnOnLoad: true,
  });
  const storeValues = store.getAll();

  const childEnv = { ...parentEnv };
  const missingSpecs = [];
  const seenMissing = new Set();
  const inheritedRequired = [];

  for (const prof of selectedProfiles) {
    for (const kSpec of prof.keys) {
      const keyName = kSpec.name;
      const hasStore = Object.hasOwn(storeValues, keyName) && String(storeValues[keyName]).trim().length > 0;
      const hasParent = parentEnv[keyName] !== undefined && String(parentEnv[keyName]).trim().length > 0;

      if (hasStore) {
        // Tier 1: configured SecretStore value overrides parent environment
        childEnv[keyName] = String(storeValues[keyName]);
      } else if (kSpec.required && hasParent) {
        // Tier 2: required key missing in store, present in parent env -> inherit with stderr warning
        inheritedRequired.push(keyName);
      } else if (kSpec.required && !seenMissing.has(keyName)) {
        // Tier 3: required key missing in both -> prompt in TTY or fail-fast (deduplicated across profiles)
        seenMissing.add(keyName);
        missingSpecs.push(kSpec);
      }
      // Tier 4: optional key missing in store -> keep parent env untouched
    }
  }

  let stillMissing = missingSpecs.map(s => s.name);
  const errStream = stderr ?? process.stderr;
  const canPrompt = missingSpecs.length > 0 && !opts.noPrompt && (
    typeof opts.promptSecret === 'function'
    || Boolean(process.stdin.isTTY && errStream?.isTTY)
  );
  if (canPrompt) {
    const promptFn = opts.promptSecret
      ?? ((text) => defaultPromptSecret(text, { stream: stderr ?? process.stderr }));
    stderr?.write?.(`\nMissing required secret(s) for ${skill ? `skill "${skill}"` : `profile "${profiles.join(', ')}"`}. Enter values (saved locally to ${store.filePath}, never committed):\n`);
    const remaining = [];
    for (const kSpec of missingSpecs) {
      const hint = kSpec.hint ? ` (${kSpec.hint})` : '';
      const entered = await promptFn(`  ${kSpec.name}${hint}: `, kSpec);
      const trimmed = String(entered ?? '').trim();
      if (trimmed) {
        store.set(kSpec.name, trimmed);
        childEnv[kSpec.name] = trimmed;
      } else {
        remaining.push(kSpec.name);
      }
    }
    stillMissing = remaining;
  }

  if (stillMissing.length > 0) {
    const cmdHint = stillMissing.map(k => `\`agear env set ${k}\``).join(', ');
    throw new AgearError(
      `Missing required env variable(s): ${stillMissing.join(', ')}. Ask the human owner to run ${cmdHint} in an interactive terminal.`,
      {
        exitCode: EXIT_CODES.ACTION_REQUIRED,
        code: 'ENV_MISSING',
        details: { missing: stillMissing },
      },
    );
  }
  if (inheritedRequired.length > 0) {
    stderr?.write?.(
      `Warning: inherited required key(s) from parent environment (not in secrets.env): ${inheritedRequired.join(', ')}\n`,
    );
  }

  const [cmd, ...cmdArgs] = afterDash;
  ensureNodeDirInPath(childEnv, {
    nodeExecPath: opts.nodeExecPath ?? process.execPath,
    platform: opts.platform ?? process.platform,
  });
  const spec = prepareCommandSpawn(cmd, cmdArgs, { env: childEnv, platform: opts.platform });
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(spec.command, spec.args, {
        stdio: opts.stdio ?? 'inherit',
        env: childEnv,
        shell: false,
        cwd: opts.cwd,
        ...spec.options,
      });
    } catch (error) {
      stderr?.write?.(`agear run: failed to execute "${cmd}": ${error.message}\n`);
      resolvePromise({ text: '', exitCode: 1 });
      return;
    }

    const listeners = new Map();
    for (const sig of FORWARDED_SIGNALS) {
      const handler = () => {
        try {
          child.kill(sig);
        } catch {
          // ignore if child already exited
        }
      };
      listeners.set(sig, handler);
      process.on(sig, handler);
    }

    const cleanup = () => {
      for (const [sig, handler] of listeners.entries()) {
        process.removeListener(sig, handler);
      }
      listeners.clear();
    };

    let settled = false;
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      cleanup();
      stderr?.write?.(`agear run: failed to execute "${cmd}": ${error.message}\n`);
      resolvePromise({ text: '', exitCode: error.code === 'ENOENT' ? 127 : 1 });
    });

    child.once('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal) {
        const sigNum = osConstants.signals[signal] ?? 1;
        resolvePromise({ text: '', exitCode: 128 + sigNum, signal });
      } else {
        resolvePromise({ text: '', exitCode: code ?? 0 });
      }
    });
  });
}
