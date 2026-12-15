import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,79}$/u;

export const SECRET_RULES = [
  { name: 'private-key', pattern: /-----BEGIN [ A-Z]*PRIVATE KEY-----/u },
  { name: 'github-token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{60,})\b/u },
  { name: 'openai-key', pattern: /\bsk-(?:proj-)?[A-Za-z0-9_-]{32,}\b/u },
  { name: 'aws-access-key', pattern: /\bAKIA[A-Z0-9]{16}\b/u },
  { name: 'slack-token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/u },
  { name: 'generic-secret', pattern: /(?:api[_-]?key|client[_-]?secret|access[_-]?token|auth[_-]?token|password)\s*[:=]\s*["'][^\s"'<>]{16,}["']/iu },
];

export const ALLOW_MARKER = 'agear:allow-secret';
export const LEGACY_ALLOW_MARKER = 'agent-sync:allow-secret';
const ALLOW_MARKERS = [ALLOW_MARKER, LEGACY_ALLOW_MARKER];

export const IGNORED_DIR_NAMES = new Set(['.git', 'node_modules', '.DS_Store', '__pycache__', '.pytest_cache', '.mypy_cache']);

export const SENSITIVE_FILENAMES = /^(?:\.env(?:\..+)?|id_rsa|id_ed25519|credentials\.json|device\.json)$/iu;
export const SENSITIVE_EXTENSIONS = /\.(?:pem|key|p12|pfx)$/iu;

const MAX_SCAN_BYTES = 5 * 1024 * 1024;

export function isValidId(id) {
  return typeof id === 'string' && ID_PATTERN.test(id);
}

export function isBinaryBuffer(buf) {
  const len = Math.min(buf.length, 8192);
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function scanBufferForSecrets(relativePath, buf) {
  const findings = [];
  const base = relativePath.split('/').at(-1) ?? '';
  if (SENSITIVE_FILENAMES.test(base) || SENSITIVE_EXTENSIONS.test(base)) {
    findings.push({ file: relativePath, line: 0, rule: 'sensitive-filename' });
  }
  if (buf.length > MAX_SCAN_BYTES || isBinaryBuffer(buf)) {
    return findings;
  }
  const text = buf.toString('utf8');
  const lines = text.split(/\r?\n/u);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (ALLOW_MARKERS.some(marker => line.includes(marker))) continue;
    for (const rule of SECRET_RULES) {
      if (rule.pattern.test(line)) {
        findings.push({ file: relativePath, line: i + 1, rule: rule.name });
      }
    }
  }
  return findings;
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
      if (!isAllowed(finding)) findings.push(finding);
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

export function loadAllowSecretRules(repoDir) {
  const manifestPath = join(repoDir, 'sync.json');
  try {
    const data = JSON.parse(readFileSync(manifestPath, 'utf8'));
    return Array.isArray(data?.allowSecrets) ? data.allowSecrets : [];
  } catch {
    return [];
  }
}

export function formatSecretFindings(findings, { repoDir } = {}) {
  if (!findings?.length) return '';
  const items = findings.map(f =>
    f.line > 0
      ? `  - ${f.file}:${f.line} [${f.rule}]`
      : `  - ${f.file} [${f.rule}]`
  );
  const example = findings[0];
  const syncJsonPath = repoDir ? join(repoDir, 'sync.json') : '<repo>/sync.json';
  return [
    ...items,
    '',
    'To allow intentional false positives:',
    `  - Line match in text/code: add "${ALLOW_MARKER}" in a comment on that line.`,
    `  - JSON, commentless file, or filename match: add an "allowSecrets" entry to ${syncJsonPath}:`,
    `      { "allowSecrets": [{ "file": ${JSON.stringify(example.file)}, "rule": ${JSON.stringify(example.rule)} }] }`,
  ].join('\n');
}

export function createSecretBlockError(findings, { repoDir } = {}) {
  return new Error(
    `Sync blocked: found ${findings.length} potential secret(s):\n${formatSecretFindings(findings, { repoDir })}\nRemove secrets or mark intentional false positives before syncing.`
  );
}

/**
 * Compute a deterministic SHA-256 digest of a directory's files (ignoring .git, node_modules, .DS_Store).
 */
export function directoryHash(dirPath, { ignore = IGNORED_DIR_NAMES, ignoreRelPaths = new Set() } = {}) {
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
  return hash.digest('hex');
}
