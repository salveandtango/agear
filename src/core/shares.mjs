import { createHash } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { configDir, stateDir, writeJsonAtomic } from './config.mjs';
import { isGitRepo, stripUrlCredentials } from './git.mjs';
import { IGNORED_DIR_NAMES, isValidId, isValidProjectName } from './safety.mjs';
import { computeSourceId, normalizeExternalRepoUrl, SOURCE_SCHEMA_VERSION } from './sources.mjs';
import { safeLstat } from '../hosts/common.mjs';

export const SHARES_SCHEMA_VERSION = 1;
export const SHARES_FILE_NAME = 'shares.json';

/**
 * Validate a share name identifier (same constraints as a skill ID).
 */
export function isValidShareName(name) {
  return isValidId(name);
}

/**
 * Resolve the path to `shares.json`.
 * Stores inside `<personalRepo>/shares.json` when initialized so configs sync across
 * the maintainer's own machines; falls back to `<configDir>/shares.json` when uninitialized.
 */
export function sharesFilePath(cfg, { env } = {}) {
  if (cfg?.syncMode !== 'read-only' && cfg?.repoPath && isGitRepo(cfg.repoPath, { env })) {
    return join(cfg.repoPath, SHARES_FILE_NAME);
  }
  return join(configDir(), SHARES_FILE_NAME);
}

/**
 * Load and normalize `shares.json`. Returns `{ schema_version: 1, shares: {} }` if missing or invalid.
 */
export function loadShares(cfg, { env } = {}) {
  const filePath = sharesFilePath(cfg, { env });
  if (!existsSync(filePath)) {
    return { schema_version: SHARES_SCHEMA_VERSION, shares: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8'));
    const shares = {};
    if (raw?.shares && typeof raw.shares === 'object' && !Array.isArray(raw.shares)) {
      for (const [name, entry] of Object.entries(raw.shares)) {
        if (!isValidShareName(name) || !entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const repo = typeof entry.repo === 'string' && entry.repo.trim() ? entry.repo.trim() : null;
        if (!repo) continue;
        const source = normalizeShareSource(entry.source);
        const skills = Array.isArray(entry.skills)
          ? [...new Set(entry.skills.filter(s => typeof s === 'string' && isValidId(s)))].sort()
          : [];
        shares[name] = {
          repo,
          branch: typeof entry.branch === 'string' && entry.branch.trim() ? entry.branch.trim() : 'main',
          source,
          skills,
          lastPushedAt: typeof entry.lastPushedAt === 'string' && entry.lastPushedAt.trim()
            ? entry.lastPushedAt.trim()
            : null,
        };
      }
    }
    return { schema_version: SHARES_SCHEMA_VERSION, shares };
  } catch {
    return { schema_version: SHARES_SCHEMA_VERSION, shares: {} };
  }
}

/**
 * Persist `shares.json` to personal repo (when initialized) or config dir fallback.
 */
export function saveShares(cfg, data, { env } = {}) {
  const inRepo = Boolean(cfg?.syncMode !== 'read-only' && cfg?.repoPath && isGitRepo(cfg.repoPath, { env }));
  const filePath = sharesFilePath(cfg, { env });
  const normalized = {
    schema_version: SHARES_SCHEMA_VERSION,
    shares: {},
  };
  for (const name of Object.keys(data?.shares ?? {}).sort()) {
    const entry = data.shares[name];
    if (!isValidShareName(name) || !entry?.repo) continue;
    normalized.shares[name] = {
      repo: entry.repo,
      branch: entry.branch || 'main',
      source: normalizeShareSource(entry.source),
      skills: [...new Set((entry.skills ?? []).filter(s => isValidId(s)))].sort(),
      lastPushedAt: entry.lastPushedAt || null,
    };
  }
  writeJsonAtomic(filePath, normalized, inRepo ? 0o644 : 0o600);
  return { filePath, data: normalized };
}

export function normalizeShareSource(raw) {
  if (raw && typeof raw === 'object' && raw.kind === 'project' && typeof raw.project === 'string' && isValidProjectName(raw.project)) {
    return { kind: 'project', project: raw.project };
  }
  return { kind: 'global' };
}

/**
 * Separate root directory for maintainer share push caches (`<stateDir>/shares`).
 * Deliberately distinct from consumer `sourcesDir()`.
 */
export function sharesCacheRoot() {
  return join(stateDir(), 'shares');
}

/**
 * Deterministic local cache ID for a share definition.
 */
export function computeShareCacheId(name, repo, branch = 'main', { platform = process.platform } = {}) {
  const baseId = computeSourceId(repo, branch, { platform });
  const safeName = String(name || 'share').toLowerCase().replace(/[^a-z0-9_-]+/gu, '-').replace(/^-+|-+$/gu, '') || 'share';
  const suffix = createHash('sha256').update(`${safeName}:${baseId}`).digest('hex').slice(0, 8);
  return `${safeName}--${suffix}`;
}

export function shareCacheDir(cacheId) {
  return join(sharesCacheRoot(), cacheId);
}

/**
 * Resolve the normalized push URL for a share target repository.
 */
export function normalizeShareRepoUrl(raw) {
  return normalizeExternalRepoUrl(raw);
}

/**
 * Extract GitHub `owner/repo` if `repoUrl` targets github.com (HTTPS, SSH, SCP, or shorthand).
 * Returns null for local paths, bare repos, and non-GitHub hosts.
 */
export function parseGitHubOwnerRepo(repoUrl) {
  const raw = stripUrlCredentials(String(repoUrl ?? '').trim());
  if (!raw) return null;
  if (raw.startsWith('/') || raw.startsWith('./') || raw.startsWith('../') || raw.startsWith('~/') || raw.startsWith('file://')) {
    return null;
  }
  if (/^[A-Za-z]:[\\/]/u.test(raw)) return null;

  // Shorthand owner/repo
  const shorthand = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?$/u.exec(raw);
  if (shorthand) return `${shorthand[1]}/${shorthand[2]}`;

  // SCP-style git@github.com:owner/repo.git
  const scp = /^(?:[^@]+@)?github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/iu.exec(raw);
  if (scp) return `${scp[1]}/${scp[2]}`;

  // Standard URL
  try {
    const u = new URL(raw);
    if (u.hostname.toLowerCase() !== 'github.com') return null;
    const parts = u.pathname.replace(/^\/+|\/+$/gu, '').replace(/\.git$/iu, '').split('/').filter(Boolean);
    if (parts.length !== 2) return null;
    if (!/^[A-Za-z0-9_.-]+$/u.test(parts[0]) || !/^[A-Za-z0-9_.-]+$/u.test(parts[1])) return null;
    return `${parts[0]}/${parts[1]}`;
  } catch {
    return null;
  }
}

/**
 * Build shell-free arguments for `gh repo create <owner/repo> --private`.
 */
export function buildGhCreateRepoArgs(ownerRepo, { description = '' } = {}) {
  const args = ['repo', 'create', ownerRepo, '--private'];
  if (description && description.trim()) {
    args.push('--description', description.trim());
  }
  return args;
}

/**
 * Render concise auto-generated README.md for a shared skills repo.
 * Uses only `@salveandtango/agear` (never unscoped `npx agear`).
 */
export function renderShareReadme({ name, repo, branch = 'main', source, skills = [], deprecated = {} }) {
  const joinFlag = source?.kind === 'project' ? ' --project' : '';
  const branchFlag = branch && branch !== 'main' ? ` -b ${branch}` : '';
  const skillList = skills.length
    ? skills.map(id => `- \`${id}\``).join('\n')
    : '_(no active skills)_';
  const depIds = Object.keys(deprecated ?? {}).sort();
  const depSection = depIds.length
    ? `\n## Deprecated Skills\n\n${depIds.map(id => `- \`${id}\`${deprecated[id]?.reason ? ` — ${deprecated[id].reason}` : ''}`).join('\n')}\n`
    : '';
  return `# ${name} (Shared Agear Skills)

This repository is a selective subset of AI agent skills published with [Agear](https://github.com/salveandtango/agear).

## Join with Agear

Install (or run via \`npx @salveandtango/agear\`):

\`\`\`sh
npm install -g @salveandtango/agear
agear join ${repo}${joinFlag}${branchFlag}
\`\`\`

To pull updates later:

\`\`\`sh
agear update
\`\`\`

## Included Skills (${skills.length})

${skillList}
${depSection}`;
}

/**
 * List skill IDs under a skills directory (`<dir>/<id>/SKILL.md`).
 */
export function listSkillIdsInDir(skillsDir) {
  if (!skillsDir || !existsSync(skillsDir)) return [];
  const out = [];
  for (const name of readdirSync(skillsDir).sort()) {
    if (name.startsWith('.') || IGNORED_DIR_NAMES.has(name) || !isValidId(name)) continue;
    const full = join(skillsDir, name);
    try {
      if (lstatSync(full).isDirectory() && existsSync(join(full, 'SKILL.md'))) {
        out.push(name);
      }
    } catch {
      // ignore unreadable
    }
  }
  return out;
}

/**
 * Collect regular files under a directory into `{ fullPath, relativePath }` entries
 * mapped to `relPrefix/...`. Skips symlinks and ignored directories.
 */
export function collectMappedFiles(rootDir, relPrefix, out = []) {
  if (!rootDir || !existsSync(rootDir)) return out;
  function walk(cur, prefix) {
    let names;
    try {
      names = readdirSync(cur).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (IGNORED_DIR_NAMES.has(name)) continue;
      const full = join(cur, name);
      const st = safeLstat(full);
      if (!st || st.isSymbolicLink()) continue;
      const rel = prefix ? `${prefix}/${name}` : name;
      if (st.isDirectory()) {
        walk(full, rel);
      } else if (st.isFile()) {
        out.push({ fullPath: full, relativePath: rel });
      }
    }
  }
  walk(rootDir, relPrefix);
  return out;
}

export { SOURCE_SCHEMA_VERSION };
