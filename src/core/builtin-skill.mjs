import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgearError, EXIT_CODES } from './errors.mjs';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

export const BUILTIN_AGEAR_ID = 'agear';
export const BUILTIN_AGEAR_SOURCE = 'builtin:agear';
export const BUILTIN_AGEAR_DIR = fileURLToPath(new URL('../../skills/agear', import.meta.url));

/**
 * Resolve metadata and source directory for the bundled `agear` companion skill.
 */
export function getBuiltinAgearSkill() {
  const skillMd = join(BUILTIN_AGEAR_DIR, 'SKILL.md');
  if (!existsSync(skillMd)) {
    throw new AgearError(`Bundled agear skill files are missing at ${BUILTIN_AGEAR_DIR}. Reinstall agear.`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'BUILTIN_SKILL_MISSING',
    });
  }
  return {
    id: BUILTIN_AGEAR_ID,
    source: BUILTIN_AGEAR_SOURCE,
    subpath: 'skills/agear',
    version: pkg.version,
    dir: BUILTIN_AGEAR_DIR,
  };
}

/**
 * Build the canonical upstreams.json skill entry for the bundled `builtin:agear` skill.
 */
export function buildBuiltinSkillMeta(builtin, {
  treeHash,
  exclude = [],
  project = null,
  skillId = null,
  updatedAt = new Date().toISOString(),
} = {}) {
  return {
    source: builtin.source,
    builtin: builtin.id,
    version: builtin.version,
    subpath: builtin.subpath,
    ...(project ? { project, skillId: skillId || builtin.id } : {}),
    treeHash,
    exclude,
    updatedAt,
  };
}

/**
 * Return true when an upstreams.json skill entry refers to the built-in CLI skill.
 */
export function isBuiltinSkillMeta(meta) {
  return Boolean(meta && (meta.builtin === BUILTIN_AGEAR_ID || meta.source === BUILTIN_AGEAR_SOURCE));
}

/**
 * Return true when a user's `agear add <spec>` target refers to the bundled `agear` skill
 * rather than a local directory path.
 */
export function isBuiltinAgearSpec(repoSpec, { cwdExists = false } = {}) {
  const trimmed = String(repoSpec ?? '').trim();
  if (trimmed === BUILTIN_AGEAR_SOURCE) return true;
  if (trimmed === BUILTIN_AGEAR_ID && !cwdExists) return true;
  return false;
}
