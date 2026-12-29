import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from './config.mjs';
import { AgearError, EXIT_CODES } from './errors.mjs';
import { isValidId, isValidProjectName } from './safety.mjs';
import { stripControlChars } from './ui.mjs';
import {
  createSecretStore,
  ENV_KEY_RE,
  FileSecretStore,
  parseEnvFile,
  quotePosixEnvValue,
  secretsEnvFile,
  SecretStore,
  unquoteEnvValue,
} from './secret-store.mjs';

export {
  createSecretStore,
  ENV_KEY_RE,
  FileSecretStore,
  parseEnvFile,
  quotePosixEnvValue,
  secretsEnvFile,
  SecretStore,
  unquoteEnvValue,
};

export function setSecretVar(key, value, filePath = secretsEnvFile()) {
  return new FileSecretStore({ filePath }).set(key, value);
}

export function unsetSecretVar(key, filePath = secretsEnvFile()) {
  return new FileSecretStore({ filePath }).unset(key);
}

function normalizeKeySpec(entry, id, sourceFile) {
  let name;
  let required = true;
  let description = '';
  let hint = '';
  let defaultValue = null;

  if (typeof entry === 'string') {
    name = entry.trim();
  } else if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
    name = String(entry.name ?? entry.key ?? '').trim();
    required = entry.required !== undefined ? Boolean(entry.required) : true;
    description = entry.description ? stripControlChars(entry.description).trim() : '';
    hint = entry.hint ? stripControlChars(entry.hint).trim() : '';
    defaultValue = entry.default !== undefined && entry.default !== null ? String(entry.default) : null;
  } else {
    throw new Error(`Invalid env key declaration in ${sourceFile} (profile "${id}").`);
  }

  if (!ENV_KEY_RE.test(name)) {
    throw new Error(`Invalid env var key "${name}" in ${sourceFile} (profile "${id}")`);
  }

  return {
    name,
    key: name,
    required,
    description,
    hint,
    defaultValue,
  };
}

function normalizeProfileEntry(id, raw, scope, sourceFile) {
  const rawEntries = Array.isArray(raw?.keys)
    ? raw.keys
    : Array.isArray(raw?.vars)
      ? raw.vars
      : [];
  const keys = rawEntries.map(entry => normalizeKeySpec(entry, id, sourceFile));
  return {
    id,
    scope,
    sourceFile,
    description: raw?.description ? stripControlChars(raw.description).trim() : '',
    skills: Array.isArray(raw?.skills) ? raw.skills.map(String) : [],
    mcp: Array.isArray(raw?.mcp) ? raw.mcp.map(String) : [],
    keys,
    vars: keys,
  };
}

const FORBIDDEN_PROFILE_KEYS = new Set(['__proto__', 'constructor']);

export class ProfileMap extends Map {
  constructor(entries = []) {
    super();
    this.warnings = [];
    for (const [k, v] of entries) {
      this.set(k, v);
    }
  }

  _parseLookupSpec(rawSpec, preferredScope = null) {
    const raw = String(rawSpec ?? '').trim();
    if (!raw) return { id: '', explicitScope: preferredScope };
    const colonIdx = raw.indexOf(':');
    if (colonIdx > 0) {
      const prefix = raw.slice(0, colonIdx);
      const id = raw.slice(colonIdx + 1);
      if (prefix === 'global' || prefix.startsWith('project/')) {
        return { id, explicitScope: prefix };
      }
    }
    if (raw.startsWith('project/')) {
      const rest = raw.slice('project/'.length);
      const slashIdx = rest.indexOf('/');
      if (slashIdx > 0 && slashIdx < rest.length - 1) {
        return {
          id: rest.slice(slashIdx + 1),
          explicitScope: `project/${rest.slice(0, slashIdx)}`,
        };
      }
    }
    return { id: raw, explicitScope: preferredScope };
  }

  has(key) {
    if (super.has(key)) return true;
    const { id, explicitScope } = this._parseLookupSpec(key);
    if (!id) return false;
    if (explicitScope) return super.has(`${explicitScope}:${id}`);
    for (const prof of this.values()) {
      if (prof.id === id) return true;
    }
    return false;
  }

  get(key) {
    if (super.has(key)) return super.get(key);
    const { id, explicitScope } = this._parseLookupSpec(key);
    if (!id) return undefined;
    if (explicitScope) return super.get(`${explicitScope}:${id}`);
    if (super.has(`global:${id}`)) return super.get(`global:${id}`);
    for (const prof of this.values()) {
      if (prof.id === id) return prof;
    }
    return undefined;
  }

  resolve(key, preferredScope = null) {
    const { id, explicitScope } = this._parseLookupSpec(key, preferredScope);
    if (!id) return null;
    if (explicitScope) {
      return super.get(`${explicitScope}:${id}`) ?? null;
    }
    const matches = [...this.values()].filter(prof => prof.id === id);
    if (matches.length === 0) return null;
    if (matches.length === 1) return matches[0];
    const candidates = matches.map(m => `${m.scope}:${m.id}`);
    const scopeHint = matches.find(m => m.scope.startsWith('project/'));
    const fixHint = scopeHint
      ? `--project ${scopeHint.scope.slice('project/'.length)} or ${candidates[0]}`
      : candidates[0];
    throw new AgearError(
      `Env profile "${id}" exists in multiple scopes (${candidates.join(', ')}). Specify ${fixHint}.`,
      {
        exitCode: EXIT_CODES.ERROR,
        code: 'AMBIGUOUS_PROFILE',
        details: { profile: id, candidates },
      },
    );
  }

  availableLabels() {
    return [...this.values()].map(p => (p.scope === 'global' ? p.id : `${p.scope}:${p.id}`));
  }
}

function loadProfilesFile(filePath, scope, targetMap) {
  if (!existsSync(filePath)) return;
  let parsed;
  try {
    parsed = JSON.parse(readFileSyncSafe(filePath));
  } catch (err) {
    throw new Error(`Failed to parse ${filePath}: ${err.message}`);
  }
  const profiles = parsed?.profiles;
  if (!profiles || typeof profiles !== 'object') return;
  for (const [id, raw] of Object.entries(profiles)) {
    if (FORBIDDEN_PROFILE_KEYS.has(id)) continue;
    targetMap.set(`${scope}:${id}`, normalizeProfileEntry(id, raw, scope, filePath));
  }
}

function readFileSyncSafe(filePath) {
  return readFileSync(filePath, 'utf8');
}

function stripYamlInlineComment(text) {
  const s = String(text ?? '');
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle && s[i - 1] !== '\\') {
      inDouble = !inDouble;
      continue;
    }
    if (ch === '#' && !inSingle && !inDouble) {
      if (i === 0 || /\s/u.test(s[i - 1])) {
        return s.slice(0, i).trimEnd();
      }
    }
  }
  return s;
}

/**
 * Parse `env:` declarations from a SKILL.md YAML frontmatter block.
 * Supports:
 *   env: [API_KEY, OPTIONAL_KEY?]
 *   env:
 *     - API_KEY
 *     - name: SECRET_TOKEN
 *       required: false
 *       hint: Token from dashboard
 */
export function parseSkillFrontmatterEnv(markdown) {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(String(markdown ?? ''));
  if (!match) return [];
  const lines = match[1].split(/\r?\n/u);
  const entries = [];

  const pushToken = rawToken => {
    const cleaned = stripYamlInlineComment(String(rawToken ?? '').trim()).trim().replace(/^['"]|['"]$/gu, '').trim();
    if (!cleaned) return;
    if (cleaned.endsWith('?')) {
      entries.push({ name: cleaned.slice(0, -1).trim(), required: false });
    } else {
      entries.push(cleaned);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const header = /^env:\s*(.*)$/u.exec(line);
    if (!header) continue;
    const rest = stripYamlInlineComment(header[1]).trim();
    if (rest.startsWith('[') && rest.endsWith(']')) {
      const inner = rest.slice(1, -1);
      for (const tok of inner.split(',')) pushToken(tok);
      break;
    }
    if (rest) {
      pushToken(rest);
      break;
    }
    // Multiline YAML list under `env:`
    let currentObj = null;
    for (let j = i + 1; j < lines.length; j++) {
      const sub = lines[j];
      if (!sub.trim() || /^\s*#/u.test(sub)) continue;
      if (!/^\s/u.test(sub)) break;
      const itemMatch = /^\s+-\s+(.*)$/u.exec(sub);
      if (itemMatch) {
        if (currentObj) {
          entries.push(currentObj);
          currentObj = null;
        }
        const body = stripYamlInlineComment(itemMatch[1]).trim();
        if (!body) continue;
        const kvMatch = /^(name|key):\s*(.+)$/u.exec(body);
        if (kvMatch) {
          currentObj = { name: kvMatch[2].trim().replace(/^['"]|['"]$/gu, '').trim() };
        } else {
          pushToken(body);
        }
      } else if (currentObj) {
        const propMatch = /^\s+(name|key|required|hint|description|default):\s*(.+)$/u.exec(sub);
        if (propMatch) {
          const [, prop, rawVal] = propMatch;
          const val = stripYamlInlineComment(rawVal).trim().replace(/^['"]|['"]$/gu, '').trim();
          if (prop === 'required') currentObj.required = val.toLowerCase() !== 'false';
          else if (prop === 'name' || prop === 'key') currentObj.name = val;
          else currentObj[prop] = val;
        }
      }
    }
    if (currentObj) entries.push(currentObj);
    break;
  }
  return entries;
}

function loadFrontmatterSkillEnvProfiles(repoPath, targetMap) {
  const coveredScopedSkills = new Set();
  for (const prof of targetMap.values()) {
    coveredScopedSkills.add(`${prof.scope}:${prof.id}`);
    for (const s of prof.skills ?? []) coveredScopedSkills.add(`${prof.scope}:${s}`);
  }

  const scanDir = (skillsDir, scope) => {
    if (!existsSync(skillsDir)) return;
    for (const name of readdirSync(skillsDir).sort()) {
      if (name.startsWith('.') || !isValidId(name)) continue;
      const mdPath = join(skillsDir, name, 'SKILL.md');
      if (!existsSync(mdPath)) continue;
      let rawEntries;
      try {
        rawEntries = parseSkillFrontmatterEnv(readFileSyncSafe(mdPath));
      } catch {
        continue;
      }
      if (!rawEntries.length) continue;

      const keys = [];
      for (const entry of rawEntries) {
        if (typeof entry === 'string' && !ENV_KEY_RE.test(entry)) {
          const refProf = targetMap.get(`${scope}:${entry}`) ?? (scope !== 'global' ? targetMap.get(`global:${entry}`) : null);
          if (refProf) {
            if (!refProf.skills.includes(name)) refProf.skills.push(name);
            coveredScopedSkills.add(`${scope}:${name}`);
            continue;
          }
        }
        try {
          keys.push(normalizeKeySpec(entry, name, mdPath));
        } catch (err) {
          targetMap.warnings.push(`Ignored invalid env declaration in ${mdPath}: ${err.message}`);
        }
      }
      if (!keys.length) continue;

      const scopedSkillKey = `${scope}:${name}`;
      if (coveredScopedSkills.has(scopedSkillKey) || targetMap.has(scopedSkillKey)) {
        const matchingProfiles = [...targetMap.values()].filter(
          p => p.scope === scope && (p.id === name || (p.skills ?? []).includes(name))
        );
        const direct = targetMap.get(scopedSkillKey) ?? matchingProfiles[0];
        if (direct) {
          const seenNames = new Set(direct.keys.map(k => k.name));
          for (const kSpec of keys) {
            if (!seenNames.has(kSpec.name)) {
              direct.keys.push(kSpec);
              seenNames.add(kSpec.name);
            }
          }
        }
        continue;
      }

      targetMap.set(scopedSkillKey, {
        id: name,
        scope,
        sourceFile: mdPath,
        fromFrontmatter: true,
        description: `Declared in ${name}/SKILL.md`,
        skills: [name],
        keys,
        vars: keys,
      });
      coveredScopedSkills.add(scopedSkillKey);
    }
  };

  scanDir(join(repoPath, 'skills'), 'global');
  const projectsDir = join(repoPath, 'projects');
  if (existsSync(projectsDir)) {
    for (const entry of readdirSync(projectsDir).sort()) {
      if (entry.startsWith('.') || !isValidProjectName(entry)) continue;
      scanDir(join(projectsDir, entry, 'skills'), `project/${entry}`);
    }
  }
}

export function loadAllEnvProfiles(repoPath) {
  const map = new ProfileMap();
  if (!repoPath || !existsSync(repoPath)) return map;
  loadProfilesFile(join(repoPath, 'env-profiles.json'), 'global', map);
  const projectsDir = join(repoPath, 'projects');
  if (existsSync(projectsDir)) {
    for (const entry of readdirSync(projectsDir).sort()) {
      if (entry.startsWith('.') || !isValidProjectName(entry)) continue;
      loadProfilesFile(join(projectsDir, entry, 'env-profiles.json'), `project/${entry}`, map);
    }
  }
  loadFrontmatterSkillEnvProfiles(repoPath, map);
  return map;
}

/**
 * Create or update a skill's env declaration in `<repo>/env-profiles.json` (or project env-profiles.json).
 * Profile ID defaults to `skillId` unless `profileId` is explicitly specified.
 */
export function upsertSkillEnvProfile(repoPath, skillId, rawKeys, { profileId = null, project = null, forceGlobal = false, description = '' } = {}) {
  if (!skillId || !isValidId(skillId)) {
    throw new Error(`Invalid skill id "${skillId}".`);
  }
  const parsedKeys = (rawKeys ?? []).map(raw => {
    const trimmed = String(raw ?? '').trim();
    const optional = trimmed.endsWith('?');
    const keyName = optional ? trimmed.slice(0, -1) : trimmed;
    if (!ENV_KEY_RE.test(keyName)) {
      throw new Error(`Invalid env var key "${raw}". Use uppercase letters, digits, and underscores (optionally ending with ? for optional).`);
    }
    return optional ? { name: keyName, required: false } : keyName;
  });
  if (!parsedKeys.length) {
    throw new Error('Provide at least one environment variable name (e.g. `agear env add my-skill API_KEY`).');
  }

  // Auto-detect project scope if skill only lives under a single repo project (unless forceGlobal is set)
  let targetProject = forceGlobal ? null : (project || null);
  if (targetProject && !isValidProjectName(targetProject)) {
    throw new Error(`Invalid project name "${targetProject}".`);
  }
  if (!forceGlobal && !targetProject && !existsSync(join(repoPath, 'skills', skillId, 'SKILL.md'))) {
    const projectsDir = join(repoPath, 'projects');
    if (existsSync(projectsDir)) {
      const hits = [];
      for (const entry of readdirSync(projectsDir).sort()) {
        if (entry.startsWith('.') || !isValidProjectName(entry)) continue;
        if (existsSync(join(projectsDir, entry, 'skills', skillId, 'SKILL.md'))) hits.push(entry);
      }
      if (hits.length === 1) targetProject = hits[0];
    }
  }

  const filePath = targetProject
    ? join(repoPath, 'projects', targetProject, 'env-profiles.json')
    : join(repoPath, 'env-profiles.json');
  let doc = { version: 1, profiles: {} };
  if (existsSync(filePath)) {
    doc = JSON.parse(readFileSyncSafe(filePath));
    if (!doc.profiles || typeof doc.profiles !== 'object') doc.profiles = {};
  }

  const id = profileId || skillId;
  if (FORBIDDEN_PROFILE_KEYS.has(id)) {
    throw new Error(`Invalid profile id "${id}".`);
  }
  const existing = Object.hasOwn(doc.profiles, id) ? doc.profiles[id] : { skills: [], keys: [] };
  const skillsSet = new Set(Array.isArray(existing.skills) ? existing.skills.map(String) : []);
  skillsSet.add(skillId);

  const existingKeys = Array.isArray(existing.keys)
    ? existing.keys
    : Array.isArray(existing.vars)
      ? existing.vars
      : [];
  const keyByName = new Map();
  for (const k of existingKeys) {
    const kName = typeof k === 'string' ? k : String(k?.name ?? k?.key ?? '');
    if (kName) keyByName.set(kName, k);
  }
  for (const k of parsedKeys) {
    const kName = typeof k === 'string' ? k : k.name;
    keyByName.set(kName, k);
  }

  doc.profiles[id] = {
    ...(description || existing.description ? { description: description || existing.description } : {}),
    skills: [...skillsSet],
    keys: [...keyByName.values()],
  };
  writeJsonAtomic(filePath, doc, 0o644);
  return {
    profile: id,
    scope: targetProject ? `project/${targetProject}` : 'global',
    filePath,
    skills: doc.profiles[id].skills,
    keys: doc.profiles[id].keys,
  };
}

/**
 * Create or update an MCP server env declaration in `<repo>/env-profiles.json`.
 * Uses `mcp: [...]` (keeping `skills` untouched) so dangling-skill audits ignore MCP entries.
 */
export function upsertMcpEnvProfile(repoPath, mcpId, rawKeys, { profileId = `mcp-${mcpId}`, description = '', replaceKeys = false } = {}) {
  if (!mcpId || !isValidId(mcpId)) {
    throw new Error(`Invalid MCP server id "${mcpId}".`);
  }
  const id = String(profileId ?? `mcp-${mcpId}`).trim();
  if (!id || FORBIDDEN_PROFILE_KEYS.has(id) || !isValidId(id)) {
    throw new Error(`Invalid env profile id "${profileId}".`);
  }
  const parsedKeys = [];
  const seenKeyNames = new Set();
  for (const raw of rawKeys ?? []) {
    const keyName = String(raw ?? '').trim();
    if (!ENV_KEY_RE.test(keyName)) {
      throw new Error(`Invalid env var key "${raw}". Use uppercase letters, digits, and underscores.`);
    }
    if (!seenKeyNames.has(keyName)) {
      seenKeyNames.add(keyName);
      parsedKeys.push(keyName);
    }
  }
  if (!parsedKeys.length) {
    throw new Error('Provide at least one environment variable name for the MCP env profile.');
  }

  const filePath = join(repoPath, 'env-profiles.json');
  let doc = { version: 1, profiles: {} };
  if (existsSync(filePath)) {
    doc = JSON.parse(readFileSyncSafe(filePath));
    if (!doc.profiles || typeof doc.profiles !== 'object') doc.profiles = {};
  }

  const existing = Object.hasOwn(doc.profiles, id) ? doc.profiles[id] : { skills: [], mcp: [], keys: [] };
  const skillsList = Array.isArray(existing.skills) ? existing.skills.map(String) : [];
  const mcpSet = new Set(Array.isArray(existing.mcp) ? existing.mcp.map(String) : []);
  mcpSet.add(mcpId);

  const existingKeys = Array.isArray(existing.keys)
    ? existing.keys
    : Array.isArray(existing.vars)
      ? existing.vars
      : [];
  const otherMcp = [...mcpSet].filter(id => id !== mcpId);
  const shouldReplace = Boolean(replaceKeys && skillsList.length === 0 && otherMcp.length === 0);
  let nextKeys;
  if (shouldReplace) {
    nextKeys = [...parsedKeys];
  } else {
    const keyByName = new Map();
    for (const k of existingKeys) {
      const kName = typeof k === 'string' ? k : String(k?.name ?? k?.key ?? '');
      if (kName) keyByName.set(kName, k);
    }
    for (const kName of parsedKeys) {
      if (!keyByName.has(kName)) keyByName.set(kName, kName);
    }
    nextKeys = [...keyByName.values()];
  }

  doc.profiles[id] = {
    description: description || existing.description || `MCP server ${mcpId}`,
    skills: skillsList,
    mcp: [...mcpSet],
    keys: nextKeys,
  };
  writeJsonAtomic(filePath, doc, 0o644);
  return {
    profile: id,
    scope: 'global',
    filePath,
    skills: doc.profiles[id].skills,
    mcp: doc.profiles[id].mcp,
    keys: doc.profiles[id].keys,
  };
}

/**
 * Remove `mcpId` from an MCP env profile's `mcp` list in `<repo>/env-profiles.json`.
 * Deletes the profile entry if neither `mcp` nor `skills` references remain.
 */
export function cleanupMcpEnvProfile(repoPath, mcpId, profileId = `mcp-${mcpId}`) {
  if (!profileId || FORBIDDEN_PROFILE_KEYS.has(profileId)) {
    throw new Error(`Invalid profile id "${profileId}".`);
  }
  const filePath = join(repoPath, 'env-profiles.json');
  if (!existsSync(filePath)) {
    return { updated: false, removedProfile: false, filePath };
  }
  const doc = JSON.parse(readFileSyncSafe(filePath));
  if (!doc?.profiles || !Object.hasOwn(doc.profiles, profileId)) {
    return { updated: false, removedProfile: false, filePath };
  }
  const entry = doc.profiles[profileId];
  const currentMcp = Array.isArray(entry?.mcp) ? entry.mcp.map(String) : [];
  if (!currentMcp.includes(mcpId)) {
    return { updated: false, removedProfile: false, filePath };
  }
  const remainingMcp = currentMcp.filter(id => id !== mcpId);
  const remainingSkills = Array.isArray(entry?.skills) ? entry.skills.map(String) : [];
  if (remainingMcp.length === 0 && remainingSkills.length === 0) {
    delete doc.profiles[profileId];
    writeJsonAtomic(filePath, doc, 0o644);
    return { updated: true, removedProfile: true, filePath, profile: profileId };
  }
  entry.mcp = remainingMcp;
  writeJsonAtomic(filePath, doc, 0o644);
  return {
    updated: true,
    removedProfile: false,
    filePath,
    profile: profileId,
    remainingMcp,
    remainingSkills,
  };
}

function resolveProfilesFileForScope(repoPath, scope) {
  if (!scope || scope === 'global') {
    return join(repoPath, 'env-profiles.json');
  }
  if (scope.startsWith('project/')) {
    const projName = scope.slice('project/'.length);
    if (!isValidProjectName(projName)) {
      throw new Error(`Invalid project name "${projName}".`);
    }
    return join(repoPath, 'projects', projName, 'env-profiles.json');
  }
  throw new Error(`Invalid env profile scope "${scope}". Expected "global" or "project/<name>".`);
}

/**
 * Remove a declared env profile from `<repo>/env-profiles.json` or `<repo>/projects/<name>/env-profiles.json`.
 */
export function removeEnvProfile(repoPath, profileId, scope = 'global') {
  if (FORBIDDEN_PROFILE_KEYS.has(profileId)) {
    throw new Error(`Invalid profile id "${profileId}".`);
  }
  const filePath = resolveProfilesFileForScope(repoPath, scope);
  if (!existsSync(filePath)) return { removed: false, filePath };
  const doc = JSON.parse(readFileSyncSafe(filePath));
  if (!doc?.profiles || !Object.hasOwn(doc.profiles, profileId)) {
    return { removed: false, filePath };
  }
  delete doc.profiles[profileId];
  writeJsonAtomic(filePath, doc, 0o644);
  return { removed: true, filePath, profile: profileId, scope };
}

/**
 * Remove specific deleted `skillIds` from a profile's `skills` array in `env-profiles.json`.
 * If no active skills remain on the profile, removes the profile entry entirely.
 */
export function pruneEnvProfileSkills(repoPath, profileId, skillIds = [], scope = 'global') {
  if (FORBIDDEN_PROFILE_KEYS.has(profileId)) {
    throw new Error(`Invalid profile id "${profileId}".`);
  }
  const filePath = resolveProfilesFileForScope(repoPath, scope);
  if (!existsSync(filePath)) return { updated: false, removedProfile: false, filePath, remainingSkills: [] };
  const doc = JSON.parse(readFileSyncSafe(filePath));
  if (!doc?.profiles || !Object.hasOwn(doc.profiles, profileId)) {
    return { updated: false, removedProfile: false, filePath, remainingSkills: [] };
  }
  const removeSet = new Set(skillIds);
  const entry = doc.profiles[profileId];
  const currentSkills = Array.isArray(entry?.skills) ? entry.skills : [];
  const currentMcp = Array.isArray(entry?.mcp) ? entry.mcp : [];
  const remaining = currentSkills.filter(id => !removeSet.has(id));
  if (remaining.length === 0 && currentMcp.length === 0) {
    delete doc.profiles[profileId];
    writeJsonAtomic(filePath, doc, 0o644);
    return { updated: true, removedProfile: true, filePath, profile: profileId, scope, remainingSkills: [] };
  }
  entry.skills = remaining;
  writeJsonAtomic(filePath, doc, 0o644);
  return { updated: true, removedProfile: false, filePath, profile: profileId, scope, remainingSkills: remaining };
}

function readRawProfilesDoc(filePath) {
  if (!existsSync(filePath)) {
    return { existed: false, doc: { version: 1, profiles: {} } };
  }
  const parsed = JSON.parse(readFileSyncSafe(filePath));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Invalid env-profiles.json at ${filePath}`);
  }
  const profiles = parsed.profiles && typeof parsed.profiles === 'object' && !Array.isArray(parsed.profiles)
    ? parsed.profiles
    : {};
  return { existed: true, doc: { ...parsed, version: parsed.version ?? 1, profiles } };
}

function extractRawKeys(rawProf) {
  const source = Array.isArray(rawProf?.keys)
    ? rawProf.keys
    : Array.isArray(rawProf?.vars)
      ? rawProf.vars
      : [];
  return source.map(entry => (entry && typeof entry === 'object' ? { ...entry } : entry));
}

function rawKeyName(entry) {
  return typeof entry === 'string' ? entry.trim() : String(entry?.name ?? entry?.key ?? '').trim();
}

function mergeRawKeys(existingKeys, incomingKeys) {
  const merged = [];
  const seen = new Set();
  for (const entry of [...existingKeys, ...incomingKeys]) {
    const name = rawKeyName(entry);
    if (!name || seen.has(name)) continue;
    seen.add(name);
    merged.push(entry && typeof entry === 'object' ? { ...entry } : entry);
  }
  return merged;
}

/**
 * Prune `skillId` from every profile in `scope` that references it (or matches `skillId` with empty skills/mcp).
 * Deletes profiles that become empty (no remaining skills or mcp references).
 */
export function pruneSkillFromScopeEnvProfiles(repoPath, skillId, scope) {
  const filePath = resolveProfilesFileForScope(repoPath, scope);
  if (!skillId || !existsSync(filePath)) return { filePath, cleaned: [] };
  const { doc } = readRawProfilesDoc(filePath);
  const matchedProfileIds = [];
  for (const [profId, rawProf] of Object.entries(doc.profiles)) {
    if (FORBIDDEN_PROFILE_KEYS.has(profId) || !rawProf || typeof rawProf !== 'object') continue;
    const skills = Array.isArray(rawProf.skills) ? rawProf.skills.map(String) : [];
    const mcp = Array.isArray(rawProf.mcp) ? rawProf.mcp.map(String) : [];
    const matchesSkill = skills.includes(skillId)
      || (skills.length === 0 && mcp.length === 0 && profId === skillId);
    if (matchesSkill) matchedProfileIds.push(profId);
  }
  const cleaned = [];
  for (const profId of matchedProfileIds) {
    const res = pruneEnvProfileSkills(repoPath, profId, [skillId], scope);
    if (res.updated) cleaned.push(res);
  }
  return { filePath, cleaned };
}

/**
 * Plan lossless migration of env-profiles.json entries referencing `skillId`
 * from `fromScope` to `toScope`. Pure read-only (zero disk writes).
 */
export function planSkillEnvMigration(repoPath, skillId, { fromScope, toScope, excludeSkills = [] }) {
  const fromFile = resolveProfilesFileForScope(repoPath, fromScope);
  const toFile = resolveProfilesFileForScope(repoPath, toScope);
  if (!skillId || fromScope === toScope) {
    return { fromFile, toFile, fromScope, toScope, entries: [] };
  }

  const excludeSet = new Set(excludeSkills ?? []);
  const { doc: fromDoc } = readRawProfilesDoc(fromFile);
  const entries = [];
  for (const [profile, rawProf] of Object.entries(fromDoc.profiles)) {
    if (FORBIDDEN_PROFILE_KEYS.has(profile) || !rawProf || typeof rawProf !== 'object') continue;
    const skills = Array.isArray(rawProf.skills) ? rawProf.skills.map(String) : [];
    const mcp = Array.isArray(rawProf.mcp) ? rawProf.mcp.map(String) : [];
    const matchesSkill = skills.includes(skillId)
      || (skills.length === 0 && mcp.length === 0 && profile === skillId);
    if (!matchesSkill) continue;

    const otherSkills = skills.filter(s => s !== skillId && !excludeSet.has(s));
    const action = (otherSkills.length === 0 && mcp.length === 0) ? 'moved-exclusive' : 'split-shared';
    const keys = extractRawKeys(rawProf).map(rawKeyName).filter(Boolean);
    entries.push({
      profile,
      action,
      from_scope: fromScope,
      to_scope: toScope,
      keys,
      otherSkills,
      mcp,
    });
  }

  return { fromFile, toFile, fromScope, toScope, entries };
}

/**
 * Migrate env-profiles.json entries referencing `skillId` between `fromScope` and `toScope`.
 * Exclusive profiles move verbatim; shared profiles (referenced by other skills or MCP entries)
 * are split/merged into the destination while retaining remaining references at the source.
 * Local `~/.config/agear/secrets.env` is never modified.
 */
export function migrateSkillEnvProfiles(repoPath, skillId, { fromScope, toScope, dryRun = false } = {}) {
  const plan = planSkillEnvMigration(repoPath, skillId, { fromScope, toScope });
  const summaryEntries = plan.entries.map(({ profile, action, from_scope, to_scope, keys }) => ({
    profile,
    action,
    from_scope,
    to_scope,
    keys,
  }));
  if (plan.entries.length === 0 || dryRun) {
    return { ...plan, changed: false, migrated: summaryEntries };
  }

  const { doc: fromDoc } = readRawProfilesDoc(plan.fromFile);
  const { doc: toDoc } = readRawProfilesDoc(plan.toFile);

  for (const entry of plan.entries) {
    const rawFrom = fromDoc.profiles[entry.profile];
    if (!rawFrom || typeof rawFrom !== 'object') continue;
    const incomingKeys = extractRawKeys(rawFrom);
    const existingTo = Object.hasOwn(toDoc.profiles, entry.profile)
      ? toDoc.profiles[entry.profile]
      : null;

    if (entry.action === 'moved-exclusive') {
      delete fromDoc.profiles[entry.profile];
    } else {
      fromDoc.profiles[entry.profile] = {
        ...rawFrom,
        skills: entry.otherSkills,
      };
    }

    if (existingTo && typeof existingTo === 'object') {
      const toSkills = new Set(Array.isArray(existingTo.skills) ? existingTo.skills.map(String) : []);
      toSkills.add(skillId);
      const mergedKeys = mergeRawKeys(extractRawKeys(existingTo), incomingKeys);
      const description = existingTo.description || rawFrom.description || '';
      const toMcp = Array.isArray(existingTo.mcp) ? existingTo.mcp.map(String) : [];
      toDoc.profiles[entry.profile] = {
        ...(description ? { description } : {}),
        skills: [...toSkills],
        ...(toMcp.length ? { mcp: toMcp } : {}),
        keys: mergedKeys,
      };
    } else {
      toDoc.profiles[entry.profile] = {
        ...(rawFrom.description ? { description: rawFrom.description } : {}),
        skills: [skillId],
        keys: incomingKeys,
      };
    }
  }

  writeJsonAtomic(plan.fromFile, fromDoc, 0o644);
  writeJsonAtomic(plan.toFile, toDoc, 0o644);
  return { ...plan, changed: true, migrated: summaryEntries };
}

export function resolveProfilesForSkill(profilesMap, skillId) {
  const matches = [];
  for (const profile of profilesMap.values()) {
    if (profile.skills.includes(skillId)) {
      matches.push(profile);
    }
  }
  if (!matches.length && profilesMap.has(skillId)) {
    matches.push(profilesMap.get(skillId));
  }
  return matches;
}

function collectManagedSkillIds(repoPath) {
  const globalSkills = new Set();
  const projectSkills = new Map();
  const allSkills = new Set();

  if (!repoPath || !existsSync(repoPath)) {
    return { globalSkills, projectSkills, allSkills };
  }

  const skillsDir = join(repoPath, 'skills');
  if (existsSync(skillsDir)) {
    for (const name of readdirSync(skillsDir).sort()) {
      if (name.startsWith('.') || !isValidId(name)) continue;
      const dir = join(skillsDir, name);
      try {
        if (lstatSync(dir).isDirectory() && existsSync(join(dir, 'SKILL.md'))) {
          globalSkills.add(name);
          allSkills.add(name);
        }
      } catch {
        // ignore unreadable entries
      }
    }
  }

  const projectsDir = join(repoPath, 'projects');
  if (existsSync(projectsDir)) {
    for (const projName of readdirSync(projectsDir).sort()) {
      if (projName.startsWith('.') || !isValidProjectName(projName)) continue;
      const projSkillsDir = join(projectsDir, projName, 'skills');
      if (!existsSync(projSkillsDir)) continue;
      const set = new Set();
      for (const name of readdirSync(projSkillsDir).sort()) {
        if (name.startsWith('.') || !isValidId(name)) continue;
        const dir = join(projSkillsDir, name);
        try {
          if (lstatSync(dir).isDirectory() && existsSync(join(dir, 'SKILL.md'))) {
            set.add(name);
            allSkills.add(name);
          }
        } catch {
          // ignore unreadable entries
        }
      }
      projectSkills.set(projName, set);
    }
  }

  return { globalSkills, projectSkills, allSkills };
}

function damerauLevenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let best = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        best = Math.min(best, dp[i - 2][j - 2] + 1);
      }
      dp[i][j] = best;
    }
  }
  return dp[m][n];
}

export function rankSkillCandidates(target, candidateIds) {
  const lowTarget = String(target ?? '').toLowerCase();
  if (!lowTarget) return [];
  const targetParts = lowTarget.split(/[-_]+/u).filter(Boolean);
  const scored = [];

  for (const cand of candidateIds) {
    const lowCand = String(cand ?? '').toLowerCase();
    if (!lowCand || lowCand === lowTarget) continue;
    const candParts = lowCand.split(/[-_]+/u).filter(Boolean);
    const sharesLeadingPrefix = targetParts.length >= 2
      && candParts.length >= 2
      && targetParts[0] === candParts[0];

    const targetStemParts = sharesLeadingPrefix ? targetParts.slice(1) : targetParts;
    const candStemParts = sharesLeadingPrefix ? candParts.slice(1) : candParts;
    const targetStem = targetStemParts.join('-');
    const candStem = candStemParts.join('-');
    if (!targetStem || !candStem) continue;

    const minStemLen = Math.min(targetStem.length, candStem.length);
    const maxStemLen = Math.max(targetStem.length, candStem.length);
    const stemDist = damerauLevenshtein(targetStem, candStem);
    const fullDist = sharesLeadingPrefix ? stemDist : damerauLevenshtein(lowTarget, lowCand);
    const maxAllowedEdits = maxStemLen <= 4 ? 1 : maxStemLen <= 9 ? 2 : 3;
    const normDist = stemDist / maxStemLen;

    const isCloseTypo = minStemLen >= 3 && stemDist <= maxAllowedEdits && normDist <= 0.30;
    const isStrongContains = minStemLen >= 4
      && (candStem.includes(targetStem) || targetStem.includes(candStem))
      && (minStemLen / maxStemLen) >= 0.50;

    const targetSet = new Set(targetStemParts);
    const candSet = new Set(candStemParts);
    const sharedTokens = [...targetSet].filter(tok => candSet.has(tok));
    const unionCount = new Set([...targetSet, ...candSet]).size;
    const jaccard = unionCount > 0 ? sharedTokens.length / unionCount : 0;
    const sharedCharLen = sharedTokens.reduce((sum, tok) => sum + tok.length, 0);
    const isStrongTokenOverlap = sharedTokens.length >= 2 && jaccard >= 0.50 && sharedCharLen >= 4;

    if (isCloseTypo || isStrongContains || isStrongTokenOverlap) {
      const tier = isCloseTypo ? 0 : isStrongContains ? 1 : 2;
      scored.push({
        id: cand,
        tier,
        normDist,
        stemDist,
        jaccard,
        fullDist,
      });
    }
  }

  scored.sort((a, b) =>
    a.tier - b.tier
    || a.normDist - b.normDist
    || a.stemDist - b.stemDist
    || b.jaccard - a.jaccard
    || a.fullDist - b.fullDist
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );

  if (
    scored.length >= 2
    && scored[0].tier === 0
    && scored[0].stemDist <= 2
    && (scored[1].tier > 0 || scored[1].stemDist > scored[0].stemDist + 1)
  ) {
    return [scored[0].id];
  }
  return scored.slice(0, 2).map(s => s.id);
}

/**
 * Deterministically detect env-profiles.json `skills` entries referencing missing/renamed skills.
 * Never mutates configuration automatically.
 */
export function inspectDanglingProfileSkills(repoPath, profilesMap = loadAllEnvProfiles(repoPath)) {
  if (!profilesMap || profilesMap.size === 0) return [];
  const { globalSkills, projectSkills, allSkills } = collectManagedSkillIds(repoPath);
  const allList = [...allSkills].sort();
  const dangling = [];

  for (const profile of profilesMap.values()) {
    if (!profile.skills.length) continue;
    const isProjectScope = profile.scope.startsWith('project/');
    const projName = isProjectScope ? profile.scope.slice('project/'.length) : null;
    const scopeValid = isProjectScope
      ? (projectSkills.get(projName) ?? new Set())
      : allSkills;
    const scopePool = isProjectScope ? [...scopeValid].sort() : allList;

    for (const skillId of profile.skills) {
      if (scopeValid.has(skillId)) continue;
      if (isProjectScope) {
        const foundInScopes = [];
        if (globalSkills.has(skillId)) foundInScopes.push('global');
        for (const [otherProj, set] of projectSkills.entries()) {
          if (otherProj !== projName && set.has(skillId)) {
            foundInScopes.push(`project/${otherProj}`);
          }
        }
        if (foundInScopes.length > 0) {
          dangling.push({
            profile: profile.id,
            scope: profile.scope,
            skill_id: skillId,
            candidates: [],
            found_in_scopes: foundInScopes,
          });
          continue;
        }
      }
      dangling.push({
        profile: profile.id,
        scope: profile.scope,
        skill_id: skillId,
        candidates: rankSkillCandidates(skillId, scopePool),
      });
    }
  }

  return dangling;
}

export function buildEnvLookup(options = {}) {
  const env = options.env || process.env;
  const store = createSecretStore(options);
  const permissions = store.inspectPermissions();
  const storeValues = store.getAll();

  return {
    primaryPath: store.filePath ?? options.secretsFile ?? secretsEnvFile(),
    permissions,
    checkKey(name) {
      if (Object.hasOwn(storeValues, name) && String(storeValues[name]).trim().length > 0) {
        return { present: true, status: 'configured', source: 'configured' };
      }
      if (env[name] !== undefined && String(env[name]).trim().length > 0) {
        return { present: true, status: 'inherited', source: 'inherited' };
      }
      return { present: false, status: 'missing', source: null };
    },
  };
}

export function evaluateProfile(profile, lookup) {
  const items = profile.keys.map(v => {
    const st = lookup.checkKey(v.name);
    return {
      name: v.name,
      key: v.name,
      required: v.required,
      present: st.present,
      status: st.status,
      source: st.source,
      description: v.description,
      hint: v.hint,
      defaultValue: v.defaultValue,
    };
  });
  const missingRequired = items.filter(i => i.required && !i.present).map(i => i.name);
  const missingOptional = items.filter(i => !i.required && !i.present).map(i => i.name);
  const inheritedRequired = items.filter(i => i.required && i.status === 'inherited').map(i => i.name);
  const ready = missingRequired.length === 0;
  const scopes = profile.scope === 'global' ? 'env-profiles.json' : `${profile.scope}/env-profiles.json`;
  return {
    profile: profile.id,
    scope: profile.scope,
    sourceFile: profile.sourceFile,
    targetFile: scopes,
    fromFrontmatter: Boolean(profile.fromFrontmatter),
    description: profile.description,
    skills: profile.skills,
    secretsFile: lookup.primaryPath,
    permissions_warning: lookup.permissions?.warning ?? null,
    ready,
    requiredCount: items.filter(i => i.required).length,
    presentRequiredCount: items.filter(i => i.required && i.present).length,
    items,
    missingRequired,
    missingOptional,
    inheritedRequired,
    setupCommand: missingRequired.length ? `agear env setup ${profile.id}` : null,
    setCommands: missingRequired.map(k => `agear env set ${k}`),
    owner_guidance: missingRequired.length
      ? `Ask the human owner to run ${missingRequired.map(k => `\`agear env set ${k}\``).join(', ')} in an interactive terminal.`
      : null,
  };
}

export function collectSkillFrontmatterKeyNames(mdPath) {
  if (!mdPath || !existsSync(mdPath)) return [];
  let rawEntries;
  try {
    rawEntries = parseSkillFrontmatterEnv(readFileSyncSafe(mdPath));
  } catch {
    return [];
  }
  const names = [];
  for (const entry of rawEntries) {
    try {
      names.push(normalizeKeySpec(entry, 'SKILL.md', mdPath).name);
    } catch {
      // ignore invalid frontmatter key declarations
    }
  }
  return names;
}

function collectAllSurvivingFrontmatterKeys(repoPath, droppedFrontmatterScopes = new Set()) {
  const retained = new Set();
  if (!repoPath || !existsSync(repoPath)) return retained;

  const scan = (skillsDir, scope) => {
    if (!existsSync(skillsDir)) return;
    for (const name of readdirSync(skillsDir).sort()) {
      if (name.startsWith('.') || !isValidId(name)) continue;
      if (droppedFrontmatterScopes.has(`${scope}:${name}`)) continue;
      const mdPath = join(skillsDir, name, 'SKILL.md');
      for (const kName of collectSkillFrontmatterKeyNames(mdPath)) {
        retained.add(kName);
      }
    }
  };

  scan(join(repoPath, 'skills'), 'global');
  const projectsDir = join(repoPath, 'projects');
  if (existsSync(projectsDir)) {
    for (const projName of readdirSync(projectsDir).sort()) {
      if (projName.startsWith('.') || !isValidProjectName(projName)) continue;
      scan(join(projectsDir, projName, 'skills'), `project/${projName}`);
    }
  }
  return retained;
}

export function cleanupOrphanFrontmatterSecrets(repoPath, candidateKeys = [], envOpts = {}) {
  const uniqueCandidates = [...new Set((candidateKeys ?? []).filter(k => ENV_KEY_RE.test(k)))];
  if (!uniqueCandidates.length) return { unsetKeys: [], keptKeys: [] };

  const profiles = loadAllEnvProfiles(repoPath);
  const referenced = collectAllSurvivingFrontmatterKeys(repoPath);
  for (const prof of profiles.values()) {
    for (const k of prof.keys) referenced.add(k.name);
  }

  const store = createSecretStore({ ...envOpts, warnOnLoad: false });
  const storeValues = store.getAll();
  const unsetKeys = [];
  const keptKeys = [];
  for (const key of uniqueCandidates) {
    if (!Object.hasOwn(storeValues, key)) continue;
    if (referenced.has(key)) {
      keptKeys.push(key);
    } else {
      const res = store.unset(key);
      if (res.existed) unsetKeys.push(key);
    }
  }
  return { unsetKeys: unsetKeys.sort(), keptKeys: keptKeys.sort() };
}

function collectActiveMcpIds(repoPath) {
  const ids = new Set();
  if (!repoPath || !existsSync(repoPath)) return ids;
  const dir = join(repoPath, 'mcp');
  if (!existsSync(dir)) return ids;
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return ids;
  }
  for (const name of names) {
    if (name.startsWith('.') || !name.toLowerCase().endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (!isValidId(id)) continue;
    try {
      if (lstatSync(join(dir, name)).isFile()) ids.add(id);
    } catch {
      // ignore unreadable entries
    }
  }
  return ids;
}

/**
 * Plan removal/pruning of declared env profile(s) plus cleanup of exclusive local secrets.env keys.
 * Never reads or returns plaintext secret values.
 */
export function planEnvProfileRemoval(repoPath, targets = [], envOpts = {}) {
  const profiles = loadAllEnvProfiles(repoPath);
  const dangling = inspectDanglingProfileSkills(repoPath, profiles);
  const activeMcpIds = collectActiveMcpIds(repoPath);
  const store = createSecretStore({ ...envOpts, warnOnLoad: false });
  const storeValues = store.getAll();
  const defaultScope = envOpts.project ? `project/${envOpts.project}` : null;

  const deduped = new Map();
  for (const rawTarget of targets) {
    const t = typeof rawTarget === 'string' ? { profile: rawTarget } : rawTarget;
    const rawId = String(t?.profile ?? '').trim();
    if (!rawId) continue;
    const preferredScope = t.scope ?? defaultScope ?? null;
    const resolved = profiles.resolve(rawId, preferredScope);
    if (!resolved) {
      const available = profiles.availableLabels().join(', ') || '(none)';
      throw new AgearError(`Unknown env profile "${rawId}". Available profiles: ${available}`);
    }
    const mapKey = `${resolved.scope}:${resolved.id}`;
    const prev = deduped.get(mapKey);
    deduped.set(mapKey, {
      profile: resolved.id,
      scope: resolved.scope,
      prof: resolved,
      forceDeleteProfile: Boolean(t.forceDeleteProfile || prev?.forceDeleteProfile),
    });
  }
  if (!deduped.size) {
    throw new AgearError('Specify at least one env profile to remove.');
  }

  const entries = [];
  for (const t of deduped.values()) {
    const prof = t.prof;
    const profDangling = dangling.filter(d => d.profile === prof.id && d.scope === prof.scope);
    const missingSkillIds = profDangling.map(d => d.skill_id);
    const missingSet = new Set(missingSkillIds);
    const remainingSkills = (prof.skills ?? []).filter(id => !missingSet.has(id));
    const remainingMcp = (prof.mcp ?? []).filter(id => activeMcpIds.has(id));
    const targetFile = prof.scope === 'global' ? 'env-profiles.json' : `${prof.scope}/env-profiles.json`;

    let kind;
    if (prof.fromFrontmatter) {
      kind = 'clear-secrets';
    } else if (!t.forceDeleteProfile && missingSkillIds.length > 0 && (remainingSkills.length > 0 || remainingMcp.length > 0)) {
      kind = 'prune-skills';
    } else if (!t.forceDeleteProfile && missingSkillIds.length === 0 && (remainingMcp.length > 0 || remainingSkills.length > 1)) {
      const refs = [
        ...remainingSkills.map(s => `skill/${s}`),
        ...remainingMcp.map(m => `mcp/${m}`),
      ];
      throw new AgearError(
        `Env profile "${prof.id}" [${prof.scope}] is in use by active target(s) (${refs.join(', ')}). Pass --force to remove it anyway.`,
        {
          exitCode: EXIT_CODES.ERROR,
          code: 'SHARED_PROFILE_ACTIVE',
          details: { profile: prof.id, scope: prof.scope, skills: remainingSkills, mcp: remainingMcp },
        },
      );
    } else {
      kind = 'delete-profile';
    }

    entries.push({
      profile: prof.id,
      scope: prof.scope,
      targetFile,
      sourceFile: prof.sourceFile,
      fromFrontmatter: Boolean(prof.fromFrontmatter),
      kind,
      missingSkillIds,
      remainingSkills,
      keys: prof.keys.map(k => k.name),
    });
  }

  const droppedProfileKeys = new Set(
    entries
      .filter(e => e.kind === 'delete-profile' || e.kind === 'clear-secrets')
      .map(e => `${e.scope}:${e.profile}`)
  );
  const droppedFrontmatterKeys = new Set(
    entries.filter(e => e.kind === 'clear-secrets').map(e => `${e.scope}:${e.profile}`)
  );
  const retainedKeys = collectAllSurvivingFrontmatterKeys(repoPath, droppedFrontmatterKeys);
  for (const prof of profiles.values()) {
    if (droppedProfileKeys.has(`${prof.scope}:${prof.id}`)) continue;
    for (const k of prof.keys) retainedKeys.add(k.name);
  }

  const keysToUnsetSet = new Set();
  const sharedKeysKeptSet = new Set();
  for (const e of entries) {
    if (e.kind !== 'delete-profile' && e.kind !== 'clear-secrets') continue;
    for (const keyName of e.keys) {
      if (!Object.hasOwn(storeValues, keyName)) continue;
      if (retainedKeys.has(keyName)) sharedKeysKeptSet.add(keyName);
      else keysToUnsetSet.add(keyName);
    }
  }
  const keysToUnset = [...keysToUnsetSet].sort();
  const sharedKeysKept = [...sharedKeysKeptSet].sort();

  const deletedEntries = entries.filter(e => e.kind === 'delete-profile');
  const prunedEntries = entries.filter(e => e.kind === 'prune-skills');
  const clearedEntries = entries.filter(e => e.kind === 'clear-secrets');

  const willDo = [];
  if (deletedEntries.length === 1) {
    const e = deletedEntries[0];
    willDo.push(`Delete profile "${e.profile}" from ${e.targetFile}`);
  } else if (deletedEntries.length > 1) {
    const list = deletedEntries.slice(0, 5).map(e => e.profile).join(', ')
      + (deletedEntries.length > 5 ? ` (+${deletedEntries.length - 5} more)` : '');
    willDo.push(`Delete ${deletedEntries.length} profile(s) from env-profiles.json: ${list}`);
  }
  for (const e of prunedEntries) {
    willDo.push(
      `Prune removed skill(s) [${e.missingSkillIds.join(', ')}] from "${e.profile}" in ${e.targetFile} (keep: ${e.remainingSkills.join(', ')})`
    );
  }
  for (const e of clearedEntries) {
    willDo.push(`Clear local secret values for frontmatter profile "${e.profile}"`);
  }
  if (keysToUnset.length > 0) {
    willDo.push(`Unset ${keysToUnset.length} exclusive key(s) from ${store.filePath}: ${keysToUnset.join(', ')}`);
  }

  const willNotTouch = [];
  if (sharedKeysKept.length > 0) {
    willNotTouch.push(`Shared keys still needed by active profile(s): ${sharedKeysKept.join(', ')}`);
  } else if (keysToUnset.length === 0 && prunedEntries.length === entries.length) {
    willNotTouch.push(`Local values in ${store.filePath} (still needed by active skill(s))`);
  }
  if (clearedEntries.length > 0) {
    willNotTouch.push('`env:` frontmatter declarations inside SKILL.md (remove or edit the skill to undeclare)');
  }
  willNotTouch.push('Remote Git repository until you run `agear sync`');

  const previewLines = entries.map(e => {
    const unsetForEntry = (e.kind === 'delete-profile' || e.kind === 'clear-secrets')
      ? e.keys.filter(k => keysToUnsetSet.has(k))
      : [];
    const unsetNote = unsetForEntry.length ? ` → unset ${unsetForEntry.join(', ')}` : '';
    if (e.kind === 'prune-skills') {
      return `  prune   ${e.profile} [${e.scope}]: drop [${e.missingSkillIds.join(', ')}], keep [${e.remainingSkills.join(', ')}]`;
    }
    if (e.kind === 'clear-secrets') {
      return `  clear   ${e.profile} [${e.scope}] (frontmatter)${unsetNote || ' → no local keys stored'}`;
    }
    return `  delete  ${e.profile} [${e.scope}] (${e.targetFile})${unsetNote}`;
  });

  return {
    entries,
    keysToUnset,
    sharedKeysKept,
    secretsFile: store.filePath,
    willDo,
    willNotTouch,
    previewText: previewLines.join('\n'),
  };
}

/**
 * Execute a planned env profile removal + exclusive secrets.env cleanup.
 */
export function executeEnvProfileRemoval(repoPath, targets = [], envOpts = {}) {
  const plan = planEnvProfileRemoval(repoPath, targets, envOpts);
  const removedProfiles = [];
  const prunedProfiles = [];
  const clearedProfiles = [];

  for (const e of plan.entries) {
    if (e.kind === 'delete-profile') {
      const res = removeEnvProfile(repoPath, e.profile, e.scope);
      if (res.removed) removedProfiles.push(e.profile);
    } else if (e.kind === 'prune-skills') {
      const res = pruneEnvProfileSkills(repoPath, e.profile, e.missingSkillIds, e.scope);
      if (res.updated) prunedProfiles.push({ profile: e.profile, removedSkills: e.missingSkillIds, remainingSkills: res.remainingSkills });
    } else if (e.kind === 'clear-secrets') {
      clearedProfiles.push(e.profile);
    }
  }

  const store = createSecretStore({ ...envOpts, warnOnLoad: false });
  const unsetKeys = [];
  for (const key of plan.keysToUnset) {
    const res = store.unset(key);
    if (res.existed) unsetKeys.push(key);
  }

  let summary;
  if (plan.entries.length === 1) {
    const e = plan.entries[0];
    if (e.kind === 'prune-skills') {
      summary = `Pruned [${e.missingSkillIds.join(', ')}] from "${e.profile}" (kept: ${e.remainingSkills.join(', ')})`;
    } else if (e.kind === 'clear-secrets') {
      summary = unsetKeys.length
        ? `Cleared ${unsetKeys.length} local secret(s) (${unsetKeys.join(', ')}) for "${e.profile}"`
        : `No stored local secrets to clear for "${e.profile}"`;
    } else {
      summary = unsetKeys.length
        ? `Removed env profile "${e.profile}" & cleared ${unsetKeys.length} secret(s) (${unsetKeys.join(', ')})`
        : `Removed env profile "${e.profile}"`;
    }
  } else {
    const parts = [];
    if (removedProfiles.length) parts.push(`removed ${removedProfiles.length} profile(s)`);
    if (prunedProfiles.length) parts.push(`pruned ${prunedProfiles.length} shared profile(s)`);
    if (clearedProfiles.length) parts.push(`cleared ${clearedProfiles.length} frontmatter profile(s)`);
    const head = parts.length ? parts.join(', ') : 'processed 0 profiles';
    const tail = unsetKeys.length ? `; unset ${unsetKeys.length} secret(s) (${unsetKeys.join(', ')})` : '';
    summary = `${head.charAt(0).toUpperCase()}${head.slice(1)}${tail}`;
  }

  return {
    plan,
    removedProfiles,
    prunedProfiles,
    clearedProfiles,
    unsetKeys,
    sharedKeysKept: plan.sharedKeysKept,
    secretsFile: plan.secretsFile,
    summary,
  };
}
