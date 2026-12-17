import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { writeJsonAtomic } from './config.mjs';
import { isValidId, isValidProjectName } from './safety.mjs';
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
    description = entry.description ? String(entry.description) : '';
    hint = entry.hint ? String(entry.hint) : '';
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
    description: raw?.description ? String(raw.description) : '',
    skills: Array.isArray(raw?.skills) ? raw.skills.map(String) : [],
    keys,
    vars: keys,
  };
}

const FORBIDDEN_PROFILE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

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
    targetMap.set(id, normalizeProfileEntry(id, raw, scope, filePath));
  }
}

function readFileSyncSafe(filePath) {
  return readFileSync(filePath, 'utf8');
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
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(String(markdown ?? ''));
  if (!match) return [];
  const lines = match[1].split(/\r?\n/u);
  const entries = [];

  const pushToken = rawToken => {
    const cleaned = String(rawToken ?? '').trim().replace(/^['"]|['"]$/gu, '').trim();
    if (!cleaned) return;
    if (cleaned.endsWith('?')) {
      entries.push({ name: cleaned.slice(0, -1), required: false });
    } else {
      entries.push(cleaned);
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const header = /^env:\s*(.*)$/u.exec(line);
    if (!header) continue;
    const rest = header[1].trim();
    if (rest.startsWith('[') && rest.endsWith(']')) {
      const inner = rest.slice(1, -1);
      for (const tok of inner.split(',')) pushToken(tok);
      break;
    }
    if (rest && !rest.startsWith('#')) {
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
        const body = itemMatch[1].trim();
        const kvMatch = /^(name|key):\s*(.+)$/u.exec(body);
        if (kvMatch) {
          currentObj = { name: kvMatch[2].trim().replace(/^['"]|['"]$/gu, '') };
        } else {
          pushToken(body);
        }
      } else if (currentObj) {
        const propMatch = /^\s+(name|key|required|hint|description|default):\s*(.+)$/u.exec(sub);
        if (propMatch) {
          const [, prop, rawVal] = propMatch;
          const val = rawVal.trim().replace(/^['"]|['"]$/gu, '');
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
  const coveredSkills = new Set();
  for (const prof of targetMap.values()) {
    coveredSkills.add(prof.id);
    for (const s of prof.skills ?? []) coveredSkills.add(s);
  }

  const scanDir = (skillsDir, scope) => {
    if (!existsSync(skillsDir)) return;
    for (const name of readdirSync(skillsDir).sort()) {
      if (name.startsWith('.') || !isValidId(name)) continue;
      const mdPath = join(skillsDir, name, 'SKILL.md');
      if (!existsSync(mdPath)) continue;
      if (coveredSkills.has(name) || targetMap.has(name)) continue;
      let rawEntries;
      try {
        rawEntries = parseSkillFrontmatterEnv(readFileSyncSafe(mdPath));
      } catch {
        continue;
      }
      if (!rawEntries.length) continue;
      const keys = rawEntries.map(entry => normalizeKeySpec(entry, name, mdPath));
      targetMap.set(name, {
        id: name,
        scope,
        sourceFile: mdPath,
        fromFrontmatter: true,
        description: `Declared in ${name}/SKILL.md`,
        skills: [name],
        keys,
        vars: keys,
      });
      coveredSkills.add(name);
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
  const map = new Map();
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
export function upsertSkillEnvProfile(repoPath, skillId, rawKeys, { profileId = null, project = null, description = '' } = {}) {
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

  // Auto-detect project scope if skill only lives under a single repo project
  let targetProject = project || null;
  if (targetProject && !isValidProjectName(targetProject)) {
    throw new Error(`Invalid project name "${targetProject}".`);
  }
  if (!targetProject && !existsSync(join(repoPath, 'skills', skillId, 'SKILL.md'))) {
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
  const remaining = currentSkills.filter(id => !removeSet.has(id));
  if (remaining.length === 0) {
    delete doc.profiles[profileId];
    writeJsonAtomic(filePath, doc, 0o644);
    return { updated: true, removedProfile: true, filePath, profile: profileId, scope, remainingSkills: [] };
  }
  entry.skills = remaining;
  writeJsonAtomic(filePath, doc, 0o644);
  return { updated: true, removedProfile: false, filePath, profile: profileId, scope, remainingSkills: remaining };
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

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  return dp[m][n];
}

function rankSkillCandidates(target, candidateIds) {
  const targetTokens = new Set(target.toLowerCase().split(/[-_]+/u).filter(Boolean));
  const threshold = Math.max(3, Math.floor(target.length * 0.45));
  const scored = [];
  for (const cand of candidateIds) {
    const lowTarget = target.toLowerCase();
    const lowCand = cand.toLowerCase();
    const dist = levenshtein(lowTarget, lowCand);
    const contains = lowCand.includes(lowTarget) || lowTarget.includes(lowCand);
    const candTokens = lowCand.split(/[-_]+/u).filter(Boolean);
    const sharedTokens = candTokens.filter(tok => targetTokens.has(tok)).length;
    if (contains || sharedTokens > 0 || dist <= threshold) {
      scored.push({
        id: cand,
        contains: contains ? 0 : 1,
        sharedPenalty: -sharedTokens,
        dist,
      });
    }
  }
  scored.sort((a, b) =>
    a.contains - b.contains
    || a.sharedPenalty - b.sharedPenalty
    || a.dist - b.dist
    || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  );
  return scored.slice(0, 3).map(s => s.id);
}

/**
 * Deterministically detect env-profiles.json `skills` entries referencing missing/renamed skills.
 * Never mutates configuration automatically.
 */
export function inspectDanglingProfileSkills(repoPath, profilesMap = loadAllEnvProfiles(repoPath)) {
  if (!profilesMap || profilesMap.size === 0) return [];
  const { projectSkills, allSkills } = collectManagedSkillIds(repoPath);
  const allList = [...allSkills].sort();
  const dangling = [];

  for (const profile of profilesMap.values()) {
    if (!profile.skills.length) continue;
    const scopeValid = profile.scope.startsWith('project/')
      ? (projectSkills.get(profile.scope.slice('project/'.length)) ?? new Set())
      : allSkills;
    for (const skillId of profile.skills) {
      if (scopeValid.has(skillId)) continue;
      const scopePool = profile.scope.startsWith('project/')
        ? [...new Set([...scopeValid, ...allList])]
        : allList;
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
  return {
    profile: profile.id,
    scope: profile.scope,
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
