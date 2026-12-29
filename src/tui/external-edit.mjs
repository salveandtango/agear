import { spawn, spawnSync } from 'node:child_process';
import { accessSync, constants as fsConstants, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve, win32 as win32Path } from 'node:path';
import { getPathEnvValue, getPathextList } from '../core/exec.mjs';
import { icon } from '../core/ui.mjs';
import { divider } from './terminal.mjs';
import { t } from './theme.mjs';

const GUI_EDITOR_CANDIDATES = Object.freeze([
  { bin: 'code', args: ['--wait'] },
  { bin: 'cursor', args: ['--wait'] },
  { bin: 'zed', args: ['--wait'] },
]);

const POSIX_FALLBACK_EDITORS = Object.freeze(['nano', 'vim']);

export function splitCommandLine(input, { platform = process.platform } = {}) {
  const windows = platform === 'win32';
  const parts = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === '\\' && quote === '"' && input[i + 1] === '"') {
        i += 1;
        current += '"';
      } else if (!windows && ch === '\\' && quote === '"' && i + 1 < input.length) {
        i += 1;
        current += input[i];
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || (!windows && ch === "'")) {
      quote = ch;
      continue;
    }
    if (/\s/u.test(ch)) {
      if (current) {
        parts.push(current);
        current = '';
      }
      continue;
    }
    if (!windows && ch === '\\' && i + 1 < input.length) {
      i += 1;
      current += input[i];
      continue;
    }
    current += ch;
  }
  if (current) parts.push(current);
  return parts;
}

function assertNoCmdControlChars(value, label = 'Editor command') {
  if (/[\r\n\0]/u.test(String(value ?? ''))) {
    throw new TypeError(`${label} cannot contain control characters (CR, LF, or NUL).`);
  }
}

export function quoteCmdArgument(token) {
  const value = String(token ?? '');
  if (!value) return '""';
  if (!/[\s"&()<>^|;,=%!]/u.test(value)) return value;
  // Quote for cmd.exe with doubled embedded quotes (MS C runtime backslash rules),
  // then neutralize %VAR% expansion using an empty %cd% substring.
  let quoted = '"';
  let backslashes = 0;
  for (const char of value) {
    if (char === '\\') {
      backslashes += 1;
      continue;
    }
    if (char === '"') {
      quoted += `${'\\'.repeat(backslashes * 2)}""`;
    } else {
      quoted += `${'\\'.repeat(backslashes)}${char}`;
    }
    backslashes = 0;
  }
  quoted += `${'\\'.repeat(backslashes * 2)}"`;
  return quoted.replace(/%/gu, '%%cd:~,%');
}

function buildCmdInvocation(commandParts, filePath, env) {
  const comspec = env.ComSpec || env.COMSPEC || env.comspec || 'cmd.exe';
  const tokens = [...commandParts, filePath];
  for (const token of tokens) assertNoCmdControlChars(token);
  const line = tokens.map(quoteCmdArgument).join(' ');
  return {
    command: comspec,
    args: ['/d', '/v:off', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

function windowsJoin(dir, name) {
  if (!dir) return name;
  return /[\\/]$/u.test(dir) ? `${dir}${name}` : `${dir}\\${name}`;
}

/**
 * Check whether an executable name exists on PATH (cross-platform, respecting PATHEXT on Windows).
 */
export function commandExistsOnPath(bin, {
  env = process.env,
  platform = process.platform,
  exists = existsSync,
} = {}) {
  const target = String(bin ?? '').trim();
  if (!target) return false;
  const pathVar = getPathEnvValue(env);
  if (!pathVar) return false;
  const sep = platform === 'win32' ? ';' : delimiter;
  const dirs = pathVar.split(sep).map(d => d.trim().replace(/^"|"$/gu, '')).filter(Boolean);
  const joinFn = platform === 'win32' ? windowsJoin : join;
  const pathext = platform === 'win32' ? getPathextList(env) : [''];

  for (const dir of dirs) {
    if (platform === 'win32') {
      for (const ext of pathext) {
        const candidates = [
          joinFn(dir, `${target}${ext.toLowerCase()}`),
          joinFn(dir, `${target}${ext}`),
        ];
        if (candidates.some(c => exists(c))) return true;
      }
      if (exists(joinFn(dir, target))) return true;
    } else {
      const candidate = joinFn(dir, target);
      if (!exists(candidate)) continue;
      if (exists === existsSync) {
        try {
          accessSync(candidate, fsConstants.X_OK);
          return true;
        } catch {
          continue;
        }
      }
      return true;
    }
  }
  return false;
}

/**
 * Zero-config smart editor resolution:
 * 1. `$VISUAL` / `$EDITOR` when explicitly configured.
 * 2. GUI editors on PATH (`code --wait`, `cursor --wait`, `zed --wait`).
 * 3. Platform fallback: POSIX `nano` -> `vim`; Windows `notepad.exe`.
 */
export function resolveSmartEditor({
  env = process.env,
  platform = process.platform,
  exists = existsSync,
  commandExists = null,
} = {}) {
  const envVars = env ?? {};
  const explicit = String(envVars.VISUAL || envVars.EDITOR || '').trim();
  if (explicit) {
    return { command: explicit, source: envVars.VISUAL ? 'VISUAL' : 'EDITOR' };
  }
  const hasBin = commandExists ?? (bin => commandExistsOnPath(bin, { env: envVars, platform, exists }));
  for (const candidate of GUI_EDITOR_CANDIDATES) {
    if (hasBin(candidate.bin)) {
      return {
        command: [candidate.bin, ...candidate.args].join(' '),
        source: `auto:${candidate.bin}`,
      };
    }
  }
  if (platform === 'win32') {
    return { command: 'notepad.exe', source: 'auto:notepad' };
  }
  for (const bin of POSIX_FALLBACK_EDITORS) {
    if (hasBin(bin)) {
      return { command: bin, source: `auto:${bin}` };
    }
  }
  return null;
}

/**
 * Resolve the executable/args used to launch an external editor. On Windows,
 * `.cmd` / `.bat` scripts (or PATHEXT-resolved scripts) are launched through
 * `cmd.exe`; `.exe` and POSIX commands stay direct argv spawns.
 */
export function resolveEditorInvocation(editorRaw, filePath, {
  platform = process.platform,
  env = process.env,
  exists = existsSync,
} = {}) {
  const rawEditor = String(editorRaw ?? '');
  const envVars = env ?? {};
  const pathext = getPathextList(envVars);
  let parts;
  if (platform === 'win32') {
    assertNoCmdControlChars(rawEditor);
    const trimmed = rawEditor.trim();
    let matchedWholePath = false;
    if (trimmed && !trimmed.includes('"') && /\s/u.test(trimmed)) {
      if (exists(trimmed)) {
        matchedWholePath = true;
      } else if (/[\\/]/u.test(trimmed)) {
        const base = trimmed.split(/[\\/]/u).pop() || trimmed;
        if (base.lastIndexOf('.') <= 0) {
          matchedWholePath = pathext.some(
            ext => exists(`${trimmed}${ext.toLowerCase()}`) || exists(`${trimmed}${ext}`),
          );
        }
      }
    }
    parts = matchedWholePath ? [trimmed] : splitCommandLine(rawEditor, { platform });
  } else {
    parts = splitCommandLine(rawEditor, { platform });
  }
  if (!parts.length) return { command: '', args: [], windowsVerbatimArguments: false };
  if (platform === 'win32') {
    for (const part of parts) assertNoCmdControlChars(part);
  }
  if (platform !== 'win32') {
    return { command: parts[0], args: [...parts.slice(1), filePath], windowsVerbatimArguments: false };
  }
  const baseName = parts[0].split(/[\\/]/u).pop() || parts[0];
  const dotIndex = baseName.lastIndexOf('.');
  const directExt = dotIndex > 0 ? baseName.slice(dotIndex).toLowerCase() : '';
  const isCmdScript = ext => ext === '.cmd' || ext === '.bat';
  let resolvedCommand = parts[0];
  let resolvedExt = directExt;

  if (!directExt) {
    const pathVar = getPathEnvValue(envVars);
    const dirs = String(pathVar).split(';').filter(Boolean);
    const hasPathSeparator = /[\\/]/u.test(parts[0]);
    let found = null;
    if (hasPathSeparator) {
      for (const ext of pathext) {
        const candidates = [`${parts[0]}${ext.toLowerCase()}`, `${parts[0]}${ext}`];
        for (const candidate of candidates) {
          if (exists(candidate)) {
            found = { path: candidate, ext: ext.toLowerCase() };
            break;
          }
        }
        if (found) break;
      }
    } else {
      for (const dir of dirs) {
        for (const ext of pathext) {
          const candidates = [
            windowsJoin(dir, `${parts[0]}${ext.toLowerCase()}`),
            windowsJoin(dir, `${parts[0]}${ext}`),
          ];
          for (const candidate of candidates) {
            if (exists(candidate)) {
              found = { path: candidate, ext: ext.toLowerCase() };
              break;
            }
          }
          if (found) break;
        }
        if (found) break;
      }
    }
    if (found) {
      resolvedCommand = found.path;
      resolvedExt = found.ext;
    } else {
      const pathextHasCmd = pathext.some(ext => isCmdScript(ext.toLowerCase()));
      if (pathextHasCmd) {
        return buildCmdInvocation([resolvedCommand, ...parts.slice(1)], filePath, envVars);
      }
    }
  }

  if (isCmdScript(resolvedExt)) {
    return buildCmdInvocation([resolvedCommand, ...parts.slice(1)], filePath, envVars);
  }
  return { command: resolvedCommand, args: [...parts.slice(1), filePath], windowsVerbatimArguments: false };
}

function quoteAlwaysForCmd(token) {
  const value = String(token ?? '');
  let quoted = '"';
  let backslashes = 0;
  for (const char of value) {
    if (char === '\\') {
      backslashes += 1;
      continue;
    }
    if (char === '"') {
      quoted += `${'\\'.repeat(backslashes * 2)}""`;
    } else {
      quoted += `${'\\'.repeat(backslashes)}${char}`;
    }
    backslashes = 0;
  }
  quoted += `${'\\'.repeat(backslashes * 2)}"`;
  return quoted.replace(/%/gu, '%%cd:~,%');
}

/**
 * Build a safe, shell-free OS default-app open invocation (`shell: false`).
 */
export function buildDefaultAppOpenInvocation(filePath, {
  platform = process.platform,
  env = process.env,
} = {}) {
  const target = String(filePath ?? '');
  if (!target) {
    throw new TypeError('File path is required to open in default app.');
  }
  assertNoCmdControlChars(target, 'File path');
  if (platform === 'win32') {
    const absWinPath = win32Path.resolve(target);
    const comspec = env?.ComSpec || env?.COMSPEC || env?.comspec || 'cmd.exe';
    const quoted = quoteAlwaysForCmd(absWinPath);
    return {
      command: comspec,
      args: ['/d', '/v:off', '/s', '/c', `"start "" ${quoted}"`],
      options: { shell: false, windowsVerbatimArguments: true },
    };
  }
  const absPath = target.startsWith('/') ? target : resolve(target);
  if (platform === 'darwin') {
    return { command: 'open', args: [absPath], options: { shell: false } };
  }
  return { command: 'xdg-open', args: [absPath], options: { shell: false } };
}

/**
 * Cleanly suspend TTY raw mode around a synchronous/blocking child process and
 * always restore raw mode in `finally`, even if the child exits non-zero or throws.
 */
export async function suspendRawForSubprocess(io, fn) {
  let exitedRaw = false;
  try {
    if (io && typeof io.exitRaw === 'function') {
      io.exitRaw();
      exitedRaw = true;
    }
    return await fn();
  } finally {
    if (exitedRaw && typeof io?.enterRaw === 'function') {
      try {
        io.enterRaw();
      } catch {
        // Restoring raw mode must never crash the caller.
      }
    }
  }
}

function formatErrorFallback(err) {
  const code = err?.code ? `${err.code}: ` : '';
  const msg = String(err?.message ?? err ?? 'Validation failed').split('\n')[0];
  return `${code}${msg}`;
}

function launchEditorOnPath(io, filePath, {
  env = undefined,
  platform = process.platform,
  exists = existsSync,
  commandExists = null,
  spawnFn = spawnSync,
} = {}) {
  const effectiveEnv = { ...process.env, ...(env ?? {}) };
  const resolved = resolveSmartEditor({ env: effectiveEnv, platform, exists, commandExists });
  if (!resolved) {
    return {
      ok: false,
      kind: 'notice',
      message: 'No editor found on PATH. Set $VISUAL or $EDITOR (for example: export EDITOR=nano), or press [o] to open in your default app.',
    };
  }
  const invocation = resolveEditorInvocation(resolved.command, filePath, {
    platform,
    env: effectiveEnv,
    exists,
  });
  if (!invocation.command) {
    return { ok: false, kind: 'notice', message: 'Configured $VISUAL / $EDITOR is empty.' };
  }
  return suspendRawForSubprocess(io, () => {
    const result = spawnFn(invocation.command, invocation.args, {
      stdio: 'inherit',
      env: effectiveEnv,
      shell: false,
      windowsVerbatimArguments: Boolean(invocation.windowsVerbatimArguments),
    });
    if (result?.error) {
      const detail = result.error.code === 'ENOENT'
        ? 'command not found'
        : (result.error.message || String(result.error));
      return {
        ok: false,
        kind: 'error',
        editor: resolved.command,
        message: `Could not launch editor "${invocation.command}": ${detail}.`,
      };
    }
    if (result?.status !== 0) {
      const reason = result?.status === null && result?.signal
        ? `signal ${result.signal}`
        : `status ${result?.status ?? 'unknown'}`;
      return {
        ok: false,
        kind: 'notice',
        editor: resolved.command,
        message: `Editor exited with ${reason}; changes were not applied.`,
      };
    }
    return { ok: true, editor: resolved.command, source: resolved.source };
  });
}

/**
 * Edit in-memory text in a temporary file via smart editor resolution.
 * Returns `{ ok: true, text, editor }` or `{ ok: false, kind, message }`.
 */
export async function editTextWithExternalEditor(io, initialText, {
  validate = null,
  formatError = formatErrorFallback,
  fileExtension = '.txt',
  env = undefined,
  platform = process.platform,
  exists = existsSync,
  commandExists = null,
  spawnFn = spawnSync,
} = {}) {
  const extension = fileExtension
    ? (fileExtension.startsWith('.') ? fileExtension : `.${fileExtension}`)
    : '.txt';
  const tmpDir = mkdtempSync(join(tmpdir(), 'agear-edit-'));
  const editFile = join(tmpDir, `merge${extension}`);
  let fileText = null;
  let thrown = null;
  let launchRes = null;

  try {
    writeFileSync(editFile, initialText ?? '', 'utf8');
    launchRes = await launchEditorOnPath(io, editFile, {
      env,
      platform,
      exists,
      commandExists,
      spawnFn,
    });
    if (launchRes.ok) {
      fileText = readFileSync(editFile, 'utf8');
      if (validate) validate(fileText);
    }
  } catch (err) {
    thrown = err;
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  if (thrown) {
    if (launchRes?.ok) {
      return { ok: false, kind: 'error', message: formatError(thrown) };
    }
    const detail = thrown.code === 'ENOENT' ? 'command not found' : (thrown.message || String(thrown));
    return { ok: false, kind: 'error', message: `Could not launch editor: ${detail}.` };
  }
  if (!launchRes?.ok) return launchRes;
  return { ok: true, text: fileText ?? '', editor: launchRes.editor, source: launchRes.source };
}

/**
 * Edit an existing file directly in place (e.g. `SKILL.md` or flagged secret file)
 * via smart editor resolution, returning whether the content changed.
 */
export async function editFileInExternalEditor(io, filePath, {
  validate = null,
  formatError = formatErrorFallback,
  env = undefined,
  platform = process.platform,
  exists = existsSync,
  commandExists = null,
  spawnFn = spawnSync,
} = {}) {
  let before = '';
  try {
    before = readFileSync(filePath, 'utf8');
  } catch (err) {
    return { ok: false, kind: 'error', message: `Cannot read file "${filePath}": ${err.message}` };
  }

  let launchRes;
  try {
    launchRes = await launchEditorOnPath(io, filePath, {
      env,
      platform,
      exists,
      commandExists,
      spawnFn,
    });
  } catch (err) {
    return { ok: false, kind: 'error', message: `Could not launch editor: ${err.message || String(err)}.` };
  }

  if (!launchRes.ok) return launchRes;

  let after = before;
  try {
    after = readFileSync(filePath, 'utf8');
  } catch (err) {
    return { ok: false, kind: 'error', message: `Cannot re-read file "${filePath}": ${err.message}` };
  }

  if (validate) {
    try {
      await validate(after);
    } catch (err) {
      return {
        ok: false,
        kind: 'error',
        changed: after !== before,
        text: after,
        message: formatError(err),
      };
    }
  }
  return {
    ok: true,
    changed: after !== before,
    text: after,
    editor: launchRes.editor,
    source: launchRes.source,
  };
}

/**
 * Open a file using the OS default application (shell-free) and display a clean
 * wait-and-recheck prompt so the user can save edits and press Enter to validate.
 */
export async function openFileInDefaultAppAndWait(io, filePath, {
  title = 'Opened in default app',
  validate = null,
  formatError = formatErrorFallback,
  env = undefined,
  platform = process.platform,
  spawnFn = null,
} = {}) {
  const effectiveEnv = { ...process.env, ...(env ?? {}) };
  let before = '';
  try {
    before = readFileSync(filePath, 'utf8');
  } catch (err) {
    return { ok: false, kind: 'error', message: `Cannot read file "${filePath}": ${err.message}` };
  }

  let invocation;
  try {
    invocation = buildDefaultAppOpenInvocation(filePath, { platform, env: effectiveEnv });
  } catch (err) {
    return { ok: false, kind: 'error', message: err.message };
  }

  try {
    if (spawnFn) {
      const maybeChild = spawnFn(invocation.command, invocation.args, {
        ...invocation.options,
        env: effectiveEnv,
        detached: true,
        stdio: 'ignore',
      });
      if (maybeChild && typeof maybeChild.once === 'function') {
        await new Promise((res, rej) => {
          let settled = false;
          maybeChild.once('spawn', () => {
            if (settled) return;
            settled = true;
            res();
          });
          maybeChild.once('error', (err) => {
            if (settled) return;
            settled = true;
            rej(err);
          });
        });
        if (typeof maybeChild.unref === 'function') maybeChild.unref();
      }
    } else {
      const child = spawn(invocation.command, invocation.args, {
        ...invocation.options,
        env: effectiveEnv,
        detached: true,
        stdio: 'ignore',
      });
      await new Promise((res, rej) => {
        let settled = false;
        child.once('spawn', () => {
          if (settled) return;
          settled = true;
          res();
        });
        child.once('error', (err) => {
          if (settled) return;
          settled = true;
          rej(err);
        });
      });
      child.unref();
    }
  } catch (err) {
    return {
      ok: false,
      kind: 'error',
      message: `Could not open default app via "${invocation.command}": ${err.message || String(err)}.`,
    };
  }

  let statusMsg = '';
  while (true) {
    const maxWidth = Math.max(24, (io?.columns || 80) - 4);
    const screen = [
      `  ${icon.info()} ${t.heading(title)}`,
      '',
      `  ${t.muted('File')}  ${filePath}`,
      '',
      `  ${t.muted('Opened in default app — save changes and press [Enter] to re-check.')}`,
      ...(statusMsg ? ['', `  ${icon.err()} ${t.err(statusMsg)}`] : []),
      '',
      `  ${divider(maxWidth)}`,
      `  ${t.muted('Enter Re-check · Esc Cancel')}`,
    ].join('\n');
    io.render(screen);
    const key = await io.readKey();
    if (key.name === 'ctrl-c') return { ok: false, quit: true };
    if (key.name === 'escape') {
      return {
        ok: false,
        cancelled: true,
        kind: 'notice',
        message: 'Cancelled waiting for default app changes.',
      };
    }
    if (key.name === 'enter') {
      let after = before;
      try {
        after = readFileSync(filePath, 'utf8');
      } catch (err) {
        statusMsg = `Cannot re-read file: ${err.message}`;
        continue;
      }
      if (validate) {
        try {
          await validate(after);
        } catch (err) {
          statusMsg = formatError(err);
          continue;
        }
      }
      return { ok: true, changed: after !== before, text: after };
    }
  }
}

/**
 * Edit in-memory text via a temporary file opened in the OS default app,
 * waiting for the user to save and press Enter before returning the edited text.
 */
export async function openTextInDefaultAppAndWait(io, initialText, {
  title = 'Opened in default app',
  validate = null,
  formatError = formatErrorFallback,
  fileExtension = '.txt',
  env = undefined,
  platform = process.platform,
  spawnFn = null,
} = {}) {
  const extension = fileExtension
    ? (fileExtension.startsWith('.') ? fileExtension : `.${fileExtension}`)
    : '.txt';
  const tmpDir = mkdtempSync(join(tmpdir(), 'agear-open-'));
  const editFile = join(tmpDir, `merge${extension}`);
  try {
    writeFileSync(editFile, initialText ?? '', 'utf8');
    return await openFileInDefaultAppAndWait(io, editFile, {
      title,
      validate,
      formatError,
      env,
      platform,
      spawnFn,
    });
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
