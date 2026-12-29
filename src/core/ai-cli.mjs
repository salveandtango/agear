import { spawn, spawnSync } from 'node:child_process';
import { existsSync, accessSync, constants as fsConstants, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { getPathEnvValue, getPathextList, prepareCommandSpawn } from './exec.mjs';
import { stripAnsi } from './ui.mjs';

export const DEFAULT_AI_TIMEOUT_MS = 90_000;
const MAX_STDERR_SNIPPET = 400;

/**
 * Supported local AI CLI adapters, in deterministic fallback order.
 * All invocations run read-only/non-interactively via stdin with shell: false.
 */
export const AI_CLI_SPECS = Object.freeze([
  {
    id: 'claude',
    label: 'Claude Code',
    bin: 'claude',
    args: Object.freeze(['-p', '--output-format', 'text', '--tools', '']),
    envMatch: (env) => Boolean(env?.CLAUDECODE) || Object.keys(env || {}).some(k => k.startsWith('CLAUDE_CODE_')),
  },
  {
    id: 'codex',
    label: 'Codex',
    bin: 'codex',
    args: Object.freeze(['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '--ephemeral', '-']),
    envMatch: (env) => Object.keys(env || {}).some(k => k.startsWith('CODEX_')),
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    bin: 'gemini',
    args: Object.freeze(['-p', '']),
    envMatch: (env) => Object.keys(env || {}).some(k => k.startsWith('GEMINI_CLI_')),
  },
  {
    id: 'opencode',
    label: 'OpenCode',
    bin: 'opencode',
    args: Object.freeze(['run', '--archived']),
    envMatch: (env) => Object.keys(env || {}).some(k => k.startsWith('OPENCODE_')),
  },
  {
    id: 'pi',
    label: 'Pi',
    bin: 'pi',
    args: Object.freeze(['-p', '--no-tools', '--no-session', '--no-context-files', '--no-skills', '--no-extensions']),
    envMatch: (env) => Object.keys(env || {}).some(k => k.startsWith('PI_')),
  },
]);

export function getAiCliSpec(cliId) {
  const id = String(cliId ?? '').trim().toLowerCase();
  return AI_CLI_SPECS.find(spec => spec.id === id) ?? null;
}

function defaultWhich(bin, { env = process.env, platform = process.platform } = {}) {
  const target = String(bin ?? '').trim();
  if (!target) return null;
  const pathVar = getPathEnvValue(env);
  if (!pathVar) return null;
  const sep = platform === 'win32' ? ';' : delimiter;
  const dirs = pathVar.split(sep).map(d => d.trim().replace(/^"|"$/gu, '')).filter(Boolean);
  const pathext = platform === 'win32' ? getPathextList(env) : [''];

  for (const dir of dirs) {
    if (platform === 'win32') {
      for (const ext of pathext) {
        const candidates = [
          join(dir, `${target}${ext.toLowerCase()}`),
          join(dir, `${target}${ext}`),
        ];
        for (const candidate of candidates) {
          if (existsSync(candidate)) return candidate;
        }
      }
      const exact = join(dir, target);
      if (existsSync(exact)) return exact;
    } else {
      const candidate = join(dir, target);
      if (!existsSync(candidate)) continue;
      try {
        accessSync(candidate, fsConstants.X_OK);
        return candidate;
      } catch {
        continue;
      }
    }
  }
  return null;
}

/**
 * Two-tier detection of locally available AI CLIs:
 *   Tier 1: Currently running host detected from environment markers (`active: true`).
 *   Tier 2: Installed on PATH (`active: false`).
 * When `preferredCli` matches an available CLI, it is sorted first.
 */
export function detectLocalAiClis({
  env = process.env,
  platform = process.platform,
  whichFn = null,
  preferredCli = null,
} = {}) {
  const probe = whichFn ?? ((bin) => defaultWhich(bin, { env, platform }));
  const preferred = typeof preferredCli === 'string' && preferredCli.trim()
    ? preferredCli.trim().toLowerCase()
    : null;

  const found = [];
  for (let order = 0; order < AI_CLI_SPECS.length; order += 1) {
    const spec = AI_CLI_SPECS[order];
    const probeResult = probe(spec.bin, { env, platform });
    if (!probeResult) continue;
    const binPath = typeof probeResult === 'string' ? probeResult : spec.bin;
    const active = Boolean(spec.envMatch(env));
    found.push({
      id: spec.id,
      label: spec.label,
      bin: spec.bin,
      binPath,
      active,
      preferred: preferred === spec.id,
      tier: active ? 1 : 2,
      order,
    });
  }

  found.sort((a, b) => {
    if (a.preferred !== b.preferred) return a.preferred ? -1 : 1;
    if (a.active !== b.active) return a.active ? -1 : 1;
    return a.order - b.order;
  });

  return found.map((entry, idx) => ({
    id: entry.id,
    label: entry.label,
    bin: entry.bin,
    binPath: entry.binPath,
    active: entry.active,
    preferred: entry.preferred,
    tier: entry.tier,
    recommended: idx === 0,
  }));
}

/**
 * Build a safe, shell-free non-interactive command invocation for a local AI CLI.
 */
export function buildAiCliInvocation(cliId, {
  env = process.env,
  platform = process.platform,
  binPath = null,
} = {}) {
  const spec = getAiCliSpec(cliId);
  if (!spec) {
    throw new Error(`Unsupported local AI CLI: "${cliId}".`);
  }
  const targetBin = binPath || spec.bin;
  const prepared = prepareCommandSpawn(targetBin, [...spec.args], { env, platform });
  return {
    id: spec.id,
    label: spec.label,
    command: prepared.command,
    args: prepared.args,
    options: prepared.options ?? {},
    resolvedBin: prepared.resolvedBin,
    isCmdShim: Boolean(prepared.isCmdShim),
  };
}

function truncateStderr(raw) {
  const text = String(raw ?? '').trim().replace(/\s+/gu, ' ');
  if (!text) return '';
  return text.length > MAX_STDERR_SNIPPET ? `${text.slice(0, MAX_STDERR_SNIPPET)}…` : text;
}

function matchesExpectedSchemaKeys(obj, schema) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (schema === 'conflict-merge') {
    return typeof obj.summary === 'string' && typeof obj.mergedContent === 'string';
  }
  if (schema === 'secret-refactor') {
    return typeof obj.summary === 'string' && typeof obj.refactoredContent === 'string' && Array.isArray(obj.envVars);
  }
  return true;
}

/**
 * String-quote-aware balanced-brace scanner returning all top-level `{...}` JSON objects.
 */
function extractBalancedJsonObjects(text) {
  const objects = [];
  let inString = false;
  let escape = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inString = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === '}' && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return objects;
}

function extractJsonCandidate(rawText, schema = 'conflict-merge') {
  const cleaned = stripAnsi(String(rawText ?? '')).trim();
  if (!cleaned) return null;

  // 1. Direct JSON object.
  if (cleaned.startsWith('{') && cleaned.endsWith('}')) {
    try {
      JSON.parse(cleaned);
      return cleaned;
    } catch {
      // fall through to balanced scan
    }
  }

  // 2. Balanced-brace scan (handles ANSI, prose preamble/suffix, and nested ``` fences inside JSON strings).
  const candidates = extractBalancedJsonObjects(cleaned);
  let firstValidJson = null;
  for (const cand of candidates) {
    try {
      const parsed = JSON.parse(cand);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        if (matchesExpectedSchemaKeys(parsed, schema)) {
          return cand;
        }
        if (firstValidJson === null) firstValidJson = cand;
      }
    } catch {
      continue;
    }
  }
  if (firstValidJson !== null) return firstValidJson;

  // 3. Single fenced block fallback.
  const fencedMatches = [...cleaned.matchAll(/```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```/giu)];
  if (fencedMatches.length === 1) {
    return fencedMatches[0][1].trim();
  }
  return null;
}

/**
 * Strictly parse a JSON response from a local AI CLI (raw JSON, fenced block, or balanced object in prose).
 * Supported schemas: 'conflict-merge', 'secret-refactor'.
 */
export function parseStructuredAiResponse(rawText, schema = 'conflict-merge') {
  const candidate = extractJsonCandidate(rawText, schema);
  if (!candidate) {
    return {
      ok: false,
      code: 'AI_INVALID_JSON',
      message: 'AI response did not contain valid raw JSON or a single fenced JSON block.',
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(candidate);
  } catch (err) {
    return {
      ok: false,
      code: 'AI_INVALID_JSON',
      message: `Failed to parse AI JSON response: ${err.message}`,
    };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      ok: false,
      code: 'AI_SCHEMA_INVALID',
      message: 'AI JSON response must be a top-level object.',
    };
  }

  if (schema === 'conflict-merge') {
    if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) {
      return {
        ok: false,
        code: 'AI_SCHEMA_INVALID',
        message: 'AI conflict-merge response is missing a non-empty "summary" string.',
      };
    }
    if (typeof parsed.mergedContent !== 'string') {
      return {
        ok: false,
        code: 'AI_SCHEMA_INVALID',
        message: 'AI conflict-merge response is missing a "mergedContent" string.',
      };
    }
    return {
      ok: true,
      data: {
        summary: parsed.summary.trim(),
        mergedContent: parsed.mergedContent,
      },
    };
  }

  if (schema === 'secret-refactor') {
    if (typeof parsed.summary !== 'string' || !parsed.summary.trim()) {
      return {
        ok: false,
        code: 'AI_SCHEMA_INVALID',
        message: 'AI secret-refactor response is missing a non-empty "summary" string.',
      };
    }
    if (typeof parsed.refactoredContent !== 'string') {
      return {
        ok: false,
        code: 'AI_SCHEMA_INVALID',
        message: 'AI secret-refactor response is missing a "refactoredContent" string.',
      };
    }
    if (!Array.isArray(parsed.envVars)) {
      return {
        ok: false,
        code: 'AI_SCHEMA_INVALID',
        message: 'AI secret-refactor response is missing an "envVars" array.',
      };
    }
    const envVars = [];
    for (const item of parsed.envVars) {
      if (!item || typeof item !== 'object' || typeof item.name !== 'string' || typeof item.placeholder !== 'string') {
        return {
          ok: false,
          code: 'AI_SCHEMA_INVALID',
          message: 'Each entry in "envVars" must include string "name" and "placeholder" fields.',
        };
      }
      envVars.push({
        name: item.name.trim(),
        placeholder: item.placeholder.trim(),
        ...(typeof item.description === 'string' && item.description.trim()
          ? { description: item.description.trim() }
          : {}),
      });
    }
    return {
      ok: true,
      data: {
        summary: parsed.summary.trim(),
        refactoredContent: parsed.refactoredContent,
        envVars,
      },
    };
  }

  return {
    ok: false,
    code: 'AI_UNKNOWN_SCHEMA',
    message: `Unknown AI response schema: "${schema}".`,
  };
}

function killProcessTree(child, platform = process.platform) {
  if (!child?.pid) return;
  if (platform === 'win32') {
    try {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        shell: false,
        stdio: 'ignore',
      });
      return;
    } catch {
      // fall through to child.kill
    }
  }
  try {
    child.kill('SIGTERM');
  } catch {
    // ignore
  }
}

export function defaultSpawnRunner({
  command,
  args,
  options = {},
  stdin = '',
  timeoutMs = DEFAULT_AI_TIMEOUT_MS,
  env = process.env,
  cwd = undefined,
  platform = process.platform,
}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const ownsCwd = !cwd;
    const effectiveCwd = ownsCwd ? mkdtempSync(join(tmpdir(), 'agear-ai-cwd-')) : cwd;

    const cleanupCwd = () => {
      if (!ownsCwd) return;
      try {
        rmSync(effectiveCwd, { recursive: true, force: true });
      } catch {
        // ignore cleanup error
      }
    };

    let killTimer = null;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      cleanupCwd();
      resolve(result);
    };

    let child;
    try {
      child = spawn(command, args, {
        ...options,
        shell: false,
        env,
        cwd: effectiveCwd,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (err) {
      finish({ status: null, stdout: '', stderr: '', error: err, timedOut: false });
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      killProcessTree(child, platform);
      killTimer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        // Guarantee resolution even if a grandchild keeps stdout/stderr pipes open.
        finish({ status: null, stdout, stderr, error: null, timedOut: true });
      }, 2000);
      if (killTimer.unref) killTimer.unref();
    }, timeoutMs);
    if (timer.unref) timer.unref();

    child.stdout?.setEncoding?.('utf8');
    child.stderr?.setEncoding?.('utf8');
    child.stdout?.on('data', chunk => { stdout += chunk; });
    child.stderr?.on('data', chunk => { stderr += chunk; });

    child.on('error', err => {
      finish({ status: null, stdout, stderr, error: err, timedOut });
    });

    child.on('close', status => {
      finish({ status, stdout, stderr, error: null, timedOut });
    });

    try {
      if (child.stdin) {
        child.stdin.on('error', () => {
          // ignore EPIPE if child exits before consuming stdin
        });
        child.stdin.end(String(stdin ?? ''), 'utf8');
      }
    } catch {
      // ignore stdin write errors
    }
  });
}

/**
 * Invoke a local AI CLI as a read-only black box over stdin with bounded timeout.
 * Never throws on CLI/auth/parse errors and never mutates workspace files.
 */
export async function invokeLocalAiCli(cliId, prompt, {
  schema = 'conflict-merge',
  timeoutMs = DEFAULT_AI_TIMEOUT_MS,
  env = process.env,
  platform = process.platform,
  cwd = undefined,
  binPath = null,
  runner = null,
} = {}) {
  let invocation;
  try {
    invocation = buildAiCliInvocation(cliId, { env, platform, binPath });
  } catch (err) {
    return {
      ok: false,
      cli: cliId,
      code: 'AI_CLI_UNSUPPORTED',
      message: err.message,
      stderrSnippet: '',
    };
  }

  const execRunner = runner ?? defaultSpawnRunner;
  let result;
  try {
    result = await execRunner({
      id: invocation.id,
      command: invocation.command,
      args: invocation.args,
      options: invocation.options,
      stdin: String(prompt ?? ''),
      timeoutMs,
      env,
      cwd,
      platform,
    });
  } catch (err) {
    return {
      ok: false,
      cli: invocation.id,
      code: 'AI_CLI_ERROR',
      message: `Failed to execute ${invocation.label}: ${err.message}`,
      stderrSnippet: '',
    };
  }

  const stderrSnippet = truncateStderr(result?.stderr);
  if (result?.timedOut) {
    return {
      ok: false,
      cli: invocation.id,
      code: 'AI_TIMEOUT',
      message: `${invocation.label} timed out after ${Math.round(timeoutMs / 1000)}s.`,
      stderrSnippet,
    };
  }
  if (result?.error) {
    return {
      ok: false,
      cli: invocation.id,
      code: 'AI_SPAWN_FAILED',
      message: `Could not launch ${invocation.label}: ${result.error.message}`,
      stderrSnippet,
    };
  }
  if (result?.status !== 0) {
    const suffix = stderrSnippet ? ` (${stderrSnippet})` : '';
    return {
      ok: false,
      cli: invocation.id,
      code: 'AI_NON_ZERO_EXIT',
      message: `${invocation.label} exited with code ${result?.status ?? 'unknown'}${suffix}.`,
      stderrSnippet,
    };
  }

  const parsed = parseStructuredAiResponse(result?.stdout, schema);
  if (!parsed.ok) {
    return {
      ok: false,
      cli: invocation.id,
      code: parsed.code,
      message: parsed.message,
      stderrSnippet,
    };
  }

  return {
    ok: true,
    cli: invocation.id,
    data: parsed.data,
    rawOutput: result.stdout,
  };
}

/**
 * Build a strict JSON prompt envelope for conflict merge assistance.
 */
export function buildConflictMergePrompt({
  filePath,
  conflictScope = 'git-whole-file',
  localContent = '',
  remoteContent = '',
  workingContent = '',
  baseContent = null,
} = {}) {
  const envelope = {
    task: 'conflict-merge',
    instructions: [
      'Resolve the conflict below by combining non-conflicting intent cleanly.',
      'Do NOT write files or run any tools. Respond ONLY with a single JSON object matching the outputSchema.',
      'Do NOT leave any git conflict markers (<<<<<<<, =======, >>>>>>>).',
      'Preserve YAML frontmatter when merging SKILL.md files.',
      'Do NOT introduce any real secrets or credentials.',
    ],
    outputSchema: {
      summary: 'One concise sentence explaining how the conflict was resolved.',
      mergedContent: 'The complete resolved text string (no conflict markers).',
    },
    conflict: {
      filePath: String(filePath ?? ''),
      scope: conflictScope,
      localContent: String(localContent ?? ''),
      remoteContent: String(remoteContent ?? ''),
      ...(workingContent ? { workingContent: String(workingContent) } : {}),
      ...(baseContent !== null && baseContent !== undefined ? { baseContent: String(baseContent) } : {}),
    },
  };
  return JSON.stringify(envelope, null, 2);
}

/**
 * Build a strict JSON prompt envelope for zero-egress secret placeholder refactoring.
 * Caller MUST pass already-redacted content containing only <SECRET_PLACEHOLDER_N> tokens.
 */
export function buildSecretRefactorPrompt({
  filePath,
  redactedContent,
  placeholders = [],
} = {}) {
  const envelope = {
    task: 'secret-refactor',
    instructions: [
      'Refactor the redacted file below so every <SECRET_PLACEHOLDER_N> token is replaced with an environment variable read.',
      'Do NOT write files or run any tools. Respond ONLY with a single JSON object matching the outputSchema.',
      'Every <SECRET_PLACEHOLDER_N> MUST be removed from refactoredContent and mapped to an UPPER_SNAKE_CASE env var in envVars.',
      'Do NOT leave any git conflict markers or hard-coded secret values.',
    ],
    outputSchema: {
      summary: 'One concise sentence describing the refactoring.',
      refactoredContent: 'The complete refactored file text with zero <SECRET_PLACEHOLDER_*> tokens.',
      envVars: [
        {
          name: 'UPPER_SNAKE_CASE_NAME',
          placeholder: '<SECRET_PLACEHOLDER_1>',
          description: 'Optional short description of the env var.',
        },
      ],
    },
    file: {
      filePath: String(filePath ?? ''),
      placeholders,
      redactedContent: String(redactedContent ?? ''),
    },
  };
  return JSON.stringify(envelope, null, 2);
}
