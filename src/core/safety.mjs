import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { AgearError, EXIT_CODES } from './errors.mjs';

export const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,79}$/u;
export const PROJECT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/u;
const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor']);

export const SECRET_RULES = [
  { name: 'private-key', pattern: /-----BEGIN [ A-Z]*PRIVATE KEY-----/u },
  { name: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/u },
  { name: 'openai-key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/u },
  { name: 'aws-access-key', pattern: /\bAKIA[A-Z0-9]{16}\b/u },
  { name: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/u },
  { name: 'google-api-key', pattern: /\bAIza[0-9A-Za-z_-]{35}\b/u },
  { name: 'npm-token', pattern: /\bnpm_[A-Za-z0-9]{36,}\b/u },
  { name: 'url-credentials', pattern: /\b(?:https?:\/\/(?:[^\s/:@"'<>]+:[^\s/@"'<>]{8,}|:[^\s/@"'<>]{8,}|[^\s/:@"'<>]{16,})|(?:ssh|git|ftps?):\/\/[^\s/:@"'<>]*:[^\s/@"'<>]{8,})@[A-Za-z0-9.-]+/iu },
  { name: 'generic-secret', pattern: /(?:api[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*["'][^\s"'<>]{16,}["']/iu },
];

export const ALLOW_MARKER = 'agear:allow-secret';

export const IGNORED_DIR_NAMES = new Set(['.git', 'node_modules', '.DS_Store', '__pycache__', '.pytest_cache', '.mypy_cache']);

export const SENSITIVE_FILENAMES = /^(?:\.env(?:\..+)?|id_rsa|id_ed25519|credentials\.json|device\.json)$/iu;
export const SENSITIVE_EXTENSIONS = /\.(?:pem|key|p12|pfx)$/iu;

const MAX_SCAN_BYTES = 5 * 1024 * 1024;

export function isValidId(id) {
  return typeof id === 'string' && !FORBIDDEN_OBJECT_KEYS.has(id) && ID_PATTERN.test(id);
}

/**
 * Validate a project identifier used under `<repo>/projects/<name>` and `v2-config.json`.
 */
export function isValidProjectName(name) {
  return typeof name === 'string' && name !== '.' && name !== '..' && !FORBIDDEN_OBJECT_KEYS.has(name) && PROJECT_NAME_PATTERN.test(name);
}

/**
 * Validate an extension package identifier from untrusted manifests (optionally allowing `@scope/name`).
 */
export function isValidExtensionId(id, { allowScoped = true } = {}) {
  if (typeof id !== 'string' || FORBIDDEN_OBJECT_KEYS.has(id) || id.includes('..')) return false;
  if (!allowScoped) return isValidId(id);
  return /^(?:@[a-z0-9][a-z0-9._-]{0,79}\/)?[a-z0-9][a-z0-9._-]{0,79}$/u.test(id);
}

/**
 * Derive a valid project identifier from a local project directory path.
 */
export function deriveProjectName(dirPath) {
  const base = basename(String(dirPath || '').replace(/[\\/]+$/u, ''));
  let clean = base
    .replace(/[^A-Za-z0-9._-]+/gu, '-')
    .replace(/^[^A-Za-z0-9]+/u, '')
    .replace(/-+$/u, '');
  if (!clean || clean === '.' || clean === '..') clean = 'project';
  return clean.slice(0, 80);
}

export function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

const TEXT_SECURITY_EXT_RE = /\.(?:md|txt|m?js|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|sh|bash|zsh|fish|ps1|json|jsonc|ya?ml|toml|env|ini|cfg|conf|xml|html|css|scss|sql)$/iu;

function isLikelyTextPath(relativePath) {
  const base = String(relativePath ?? '').split('/').at(-1) ?? '';
  return base.startsWith('.env') || TEXT_SECURITY_EXT_RE.test(base) || /^(?:Makefile|Dockerfile|README)$/iu.test(base);
}

/** Decode UTF-8 / UTF-16LE / UTF-16BE / NUL-padded text buffers for secret & conflict-marker scanning; returns null for true binary files. */
export function decodeTextForSecurityScan(relativePath, buf) {
  if (!buf || buf.length > MAX_SCAN_BYTES) return null;
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le').replace(/\0/gu, '');
  }
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    const body = Buffer.from(buf.subarray(2));
    for (let i = 0; i + 1 < body.length; i += 2) {
      const tmp = body[i];
      body[i] = body[i + 1];
      body[i + 1] = tmp;
    }
    return body.toString('utf16le').replace(/\0/gu, '');
  }
  if (isBinaryBuffer(buf)) {
    if (!isLikelyTextPath(relativePath)) return null;
    return buf.toString('utf8').replace(/\0/gu, '');
  }
  return buf.toString('utf8');
}

export function scanBufferForSecrets(relativePath, buf) {
  const findings = [];
  const base = relativePath.split('/').at(-1) ?? '';
  if (SENSITIVE_FILENAMES.test(base) || SENSITIVE_EXTENSIONS.test(base)) {
    findings.push({ file: relativePath, line: 0, rule: 'sensitive-filename' });
  }
  const text = decodeTextForSecurityScan(relativePath, buf);
  if (text === null) {
    return findings;
  }
  const lines = text.split(/\r?\n/u);
  const isMarkdown = /\.(?:md|mdx)$/iu.test(relativePath);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.includes(ALLOW_MARKER)) continue;
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(line)) {
        // P1-2: Skip markdown inline examples (BEGIN PRIVATE KEY header in backticks)
        if (isMarkdown && rule.name === 'private-key') {
          const isInlineExample = /`[^`]*-----BEGIN [ A-Z]*PRIVATE KEY-----[^`]*`/.test(line);
          const hasRealPemBody = /-----BEGIN [ A-Z]*PRIVATE KEY-----[\s\S]*?-----END [ A-Z]*PRIVATE KEY-----/u.test(text);
          if (isInlineExample && !hasRealPemBody) continue;
        }
        findings.push({ file: relativePath, line: i + 1, rule: rule.name });
      }
    }
  }
  return findings;
}

/** Replace any non-allowlisted secret matches in text (e.g. before rendering a TUI diff preview). */
export function redactDetectedSecrets(text) {
  return String(text ?? '')
    .split('\n')
    .map(line => {
      if (line.includes(ALLOW_MARKER)) return line;
      let masked = line;
      for (const rule of SECRET_RULES) {
        const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`;
        masked = masked.replace(new RegExp(rule.pattern.source, flags), `[REDACTED:${rule.name}]`);
      }
      return masked;
    })
    .join('\n');
}

/** Return true if any intermediate directory segment along `relPath` inside `rootDir` is a symlink or non-directory. */
export function hasSymlinkedIntermediateDir(rootDir, relPath) {
  if (typeof relPath !== 'string' || !relPath) return true;
  const segs = relPath.replace(/\\/gu, '/').split('/').filter(Boolean);
  if (!segs.length) return true;
  let cur = rootDir;
  for (let i = 0; i < segs.length - 1; i++) {
    cur = join(cur, segs[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT') break;
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return true;
  }
  return false;
}

/**
 * Scan caller-supplied `{ fullPath, relativePath }` entries for secrets while honoring allowSecrets rules.
 */
export function scanMappedFilesForSecrets(entries, allowRules = []) {
  const isAllowed = finding => allowRules.some(entry =>
    entry && entry.file === finding.file && (!entry.rule || entry.rule === finding.rule)
  );
  const findings = [];
  for (const { fullPath, relativePath } of entries) {
    let info;
    try {
      info = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    const buf = readFileSync(fullPath);
    for (const finding of scanBufferForSecrets(relativePath, buf)) {
      if (!isAllowed(finding)) findings.push({ ...finding, path: resolve(fullPath) });
    }
  }
  return findings;
}

export function scanFilesForSecrets(repoDir, relativePaths, allowRules = []) {
  return scanMappedFilesForSecrets(
    relativePaths.map(rel => ({ fullPath: join(repoDir, rel), relativePath: rel })),
    allowRules
  );
}

/** Collect physical regular files under `dirPath` (skipping symlinks & ignored dirs) and scan them directly without `.gitignore` filtering. */
export function scanDirectoryTreeForSecrets(dirPath, repoRelPrefix, repoDir) {
  const entries = [];
  function walk(current, prefix) {
    let names;
    try {
      names = readdirSync(current).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (IGNORED_DIR_NAMES.has(name)) continue;
      const full = join(current, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      const repoRel = repoRelPrefix ? `${repoRelPrefix}/${rel}` : rel;
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        entries.push({ fullPath: full, relativePath: repoRel });
      }
    }
  }
  walk(dirPath, '');
  if (!entries.length) return [];
  return scanMappedFilesForSecrets(entries, repoDir ? loadAllowSecretRules(repoDir) : []);
}

/** Assert a physical directory tree contains no secrets or sensitive files (`.env`, `.key`, etc.), ignoring `.gitignore`. */
export function assertDirectoryHasNoSecrets(dirPath, repoRelPrefix, repoDir) {
  const findings = scanDirectoryTreeForSecrets(dirPath, repoRelPrefix, repoDir);
  if (findings.length > 0) {
    throw createSecretBlockError(findings, { repoDir });
  }
}

export function loadAllowSecretRules(repoDir) {
  const manifestPath = join(repoDir, 'sync.json');
  try {
    const data = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return Array.isArray(data?.allowSecrets) ? data.allowSecrets : [];
  } catch {
    return [];
  }
}

function inferSkillScopeFromRelPath(relPath) {
  const s = String(relPath ?? '').replace(/\\/gu, '/');
  const globalMatch = /^skills\/([^/]+)(?:\/|$)/u.exec(s);
  if (globalMatch) return { skillId: globalMatch[1], project: null };
  const projMatch = /^projects\/([^/]+)\/skills\/([^/]+)(?:\/|$)/u.exec(s);
  if (projMatch) return { skillId: projMatch[2], project: projMatch[1] };
  return null;
}

export function formatSecretFindings(findings, { repoDir } = {}) {
  if (!findings?.length) return '';
  const items = findings.map(f => {
    const loc = f.line > 0 ? `${f.file}:${f.line}` : f.file;
    const sameAsRepo = f.path && repoDir && resolve(f.path) === resolve(repoDir, f.file);
    const physicalSuffix = f.path && !sameAsRepo ? ` (${resolve(f.path)})` : '';
    return `  - ${loc} [${f.rule}]${physicalSuffix}`;
  });
  const example = findings[0];
  const syncJsonPath = repoDir ? join(repoDir, 'sync.json') : '<repo>/sync.json';
  const inferred = inferSkillScopeFromRelPath(example.file);
  const skillArg = inferred ? inferred.skillId : '<skill-id>';
  const projFlag = inferred?.project ? ` --project ${inferred.project}` : '';
  return [
    ...items,
    '',
    'If this is a real credential (recommended):',
    '  1. Read it from an environment variable in your script instead of hardcoding (and remove .env / key files).',
    '  2. Declare & store locally (never committed to Git):',
    `       agear env add ${skillArg}${projFlag} <ENV_KEY> && agear env setup ${skillArg}`,
    '  3. Run with injected credentials:',
    `       agear run --skill ${skillArg} -- <command>`,
    '',
    'To allow intentional false positives:',
    `  - Line match in text/code: add "${ALLOW_MARKER}" in a comment on that line.`,
    `  - JSON, commentless file, or filename match: add an "allowSecrets" entry to ${syncJsonPath}:`,
    `      { "allowSecrets": [{ "file": ${JSON.stringify(example.file)}, "rule": ${JSON.stringify(example.rule)} }] }`,
  ].join('\n');
}

export function createSecretBlockError(findings, { repoDir } = {}) {
  const inferred = findings?.[0] ? inferSkillScopeFromRelPath(findings[0].file) : null;
  const skillArg = inferred ? inferred.skillId : '<skill-id>';
  const projFlag = inferred?.project ? ` --project ${inferred.project}` : '';
  return new AgearError(
    [
      `Sync blocked: found ${findings.length} potential secret(s):`,
      formatSecretFindings(findings, { repoDir }),
      '',
      'Manual:  Extract real secrets to env vars (or mark false positives above), then re-run `agear sync`.',
      'Ask AI:  "Run agear sync -j, inspect blocked findings (mark verified doc/fixture false positives with agear:allow-secret; refactor real secrets to env vars via agear env add without echoing secret values), and tell me any agear env setup command to run."',
    ].join('\n'),
    {
      exitCode: EXIT_CODES.SECRET_BLOCKED,
      code: 'SECRET_DETECTED',
      details: { findings },
      nextActions: [
        {
          command: `agear env add ${skillArg}${projFlag} <ENV_KEY>`,
          reason: 'Declare required environment variable(s) after refactoring hardcoded secret',
        },
        {
          command: `agear env setup ${skillArg}`,
          reason: 'Enter secret value locally into 0600 secrets.env (never committed)',
        },
        {
          command: 'agear sync',
          reason: 'Retry sync after extracting secrets or marking false positives',
        },
      ],
    },
  );
}

/**
 * Compute a deterministic SHA-256 digest of a directory's files (ignoring .git, node_modules, .DS_Store).
 */
export function directoryHash(dirPath, { ignore = IGNORED_DIR_NAMES, ignoreRelPaths = new Set(), cache = null } = {}) {
  const canUseCache = cache instanceof Map && ignore === IGNORED_DIR_NAMES;
  const cacheKey = canUseCache
    ? `${dirPath}\0${ignoreRelPaths.size ? [...ignoreRelPaths].sort().join('\0') : ''}`
    : null;
  if (canUseCache && cache.has(cacheKey)) {
    return cache.get(cacheKey);
  }

  const hash = createHash('sha256');
  const entries = [];

  function walk(current, prefix) {
    const names = readdirSync(current).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    for (const name of names) {
      if (ignore.has(name)) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (ignoreRelPaths.has(rel)) continue;
      const full = join(current, name);
      const info = lstatSync(full);
      if (info.isDirectory()) {
        walk(full, rel);
      } else if (info.isFile()) {
        const bytes = readFileSync(full);
        const execBit = (info.mode & 0o100) ? 'x' : '-';
        const fileDigest = createHash('sha256').update(bytes).digest('hex');
        entries.push(`${rel}\0${execBit}\0${fileDigest}`);
      } else if (info.isSymbolicLink()) {
        entries.push(`${rel}\0l\0${info.size}`);
      }
    }
  }

  walk(dirPath, '');
  for (const entry of entries) {
    hash.update(entry + '\n');
  }
  const digest = hash.digest('hex');
  if (canUseCache) cache.set(cacheKey, digest);
  return digest;
}
