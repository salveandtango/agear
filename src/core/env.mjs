import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { configDir, userHome } from './config.mjs';

export const ENV_KEY_RE = /^[A-Z][A-Z0-9_]*$/;
export const SECRET_KEY_HEURISTIC_RE = /(TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PAT|PRIVATE_KEY|CREDENTIAL)/i;

export function secretsEnvFile() {
  const envFile = process.env.AGEAR_SECRETS_FILE || process.env.AGENT_SYNC_SECRETS_FILE;
  if (envFile) {
    return resolve(envFile);
  }
  return join(configDir(), 'secrets.env');
}


export function unquoteEnvValue(raw) {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/'\\''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\n/g, '\n')
      .replace(/\\r/g, '\r')
      .replace(/\\t/g, '\t')
      .replace(/\\"/g, '"')
      .replace(/\\\\/g, '\\');
  }
  return trimmed;
}

export function quotePosixEnvValue(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

export function parseEnvFile(filePath) {
  const result = {};
  if (!filePath || !existsSync(filePath)) return result;
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const stripped = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eq = stripped.indexOf('=');
    if (eq <= 0) continue;
    const key = stripped.slice(0, eq).trim();
    if (!ENV_KEY_RE.test(key)) continue;
    const value = unquoteEnvValue(stripped.slice(eq + 1));
    result[key] = value;
  }
  return result;
}

export function writeEnvFile(filePath, entries) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // ignore on platforms without POSIX mode support
  }
  const lines = [
    '# Managed by agear env (local machine only — NEVER commit to Git)',
    ...Object.keys(entries)
      .filter((k) => ENV_KEY_RE.test(k) && entries[k] !== undefined && entries[k] !== null)
      .sort()
      .map((k) => `export ${k}=${quotePosixEnvValue(entries[k])}`),
    '',
  ];
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, lines.join('\n'), { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(tmp, 0o600);
  } catch {
    // ignore
  }
  renameSync(tmp, filePath);
  try {
    chmodSync(filePath, 0o600);
  } catch {
    // ignore
  }
}

export function setSecretVar(key, value, filePath = secretsEnvFile()) {
  if (!ENV_KEY_RE.test(key)) {
    throw new Error(`Invalid environment variable name "${key}". Expected uppercase identifier like MY_API_TOKEN.`);
  }
  if (typeof value !== 'string' || !value.length) {
    throw new Error(`Refusing to save an empty value for "${key}". Use \`agear env unset ${key}\` to remove it.`);
  }
  if (/[\r\n\0]/.test(value)) {
    throw new Error(`Value for "${key}" must be a single line without NUL or newline characters.`);
  }
  const current = parseEnvFile(filePath);
  current[key] = value;
  writeEnvFile(filePath, current);
  return filePath;
}

export function unsetSecretVar(key, filePath = secretsEnvFile()) {
  if (!ENV_KEY_RE.test(key)) {
    throw new Error(`Invalid environment variable name "${key}".`);
  }
  const current = parseEnvFile(filePath);
  const existed = Object.prototype.hasOwnProperty.call(current, key);
  if (existed) {
    delete current[key];
    writeEnvFile(filePath, current);
  }
  return { filePath, existed };
}

function normalizeProfileEntry(id, raw, scope, sourceFile) {
  const vars = Array.isArray(raw?.vars)
    ? raw.vars.map((v) => {
        const key = String(v?.key || '').trim();
        if (!ENV_KEY_RE.test(key)) {
          throw new Error(`Invalid env var key "${key}" in ${sourceFile} (profile "${id}")`);
        }
        return {
          key,
          secret: v.secret !== undefined ? Boolean(v.secret) : SECRET_KEY_HEURISTIC_RE.test(key),
          required: v.required !== undefined ? Boolean(v.required) : true,
          description: v.description ? String(v.description) : '',
          hint: v.hint ? String(v.hint) : '',
          defaultValue: v.default !== undefined && v.default !== null ? String(v.default) : null,
        };
      })
    : [];
  return {
    id,
    scope,
    sourceFile,
    description: raw?.description ? String(raw.description) : '',
    skills: Array.isArray(raw?.skills) ? raw.skills.map(String) : [],
    vars,
  };
}

function loadProfilesFile(filePath, scope, targetMap) {
  if (!existsSync(filePath)) return;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new Error(`Failed to parse ${filePath}: ${err.message}`);
  }
  const profiles = parsed?.profiles;
  if (!profiles || typeof profiles !== 'object') return;
  for (const [id, raw] of Object.entries(profiles)) {
    targetMap.set(id, normalizeProfileEntry(id, raw, scope, filePath));
  }
}

export function loadAllEnvProfiles(repoPath) {
  const map = new Map();
  if (!repoPath || !existsSync(repoPath)) return map;
  loadProfilesFile(join(repoPath, 'env-profiles.json'), 'global', map);
  const projectsDir = join(repoPath, 'projects');
  if (existsSync(projectsDir)) {
    for (const entry of readdirSync(projectsDir).sort()) {
      if (entry.startsWith('.')) continue;
      loadProfilesFile(join(projectsDir, entry, 'env-profiles.json'), `project/${entry}`, map);
    }
  }
  return map;
}

export function findVarMeta(profilesMap, key) {
  for (const profile of profilesMap.values()) {
    const found = profile.vars.find((v) => v.key === key);
    if (found) return { profile: profile.id, ...found };
  }
  return null;
}

export function isKeySecret(profilesMap, key) {
  const meta = findVarMeta(profilesMap, key);
  if (meta) return meta.secret;
  return SECRET_KEY_HEURISTIC_RE.test(key);
}

export function buildEnvLookup(options = {}) {
  const env = options.env || process.env;
  const primaryPath = options.secretsFile || secretsEnvFile();
  const primary = parseEnvFile(primaryPath);

  return {
    primaryPath,
    checkKey(key) {
      if (env[key] && String(env[key]).trim().length > 0) {
        return { present: true, source: 'env' };
      }
      if (primary[key] && String(primary[key]).trim().length > 0) {
        return { present: true, source: 'agear' };
      }
      return { present: false, source: null };
    },
  };
}

export function evaluateProfile(profile, lookup) {
  const items = profile.vars.map((v) => {
    const st = lookup.checkKey(v.key);
    return {
      key: v.key,
      secret: v.secret,
      required: v.required,
      present: st.present,
      source: st.source,
      description: v.description,
      hint: v.hint,
      defaultValue: v.defaultValue,
    };
  });
  const missingRequired = items.filter((i) => i.required && !i.present);
  const missingOptional = items.filter((i) => !i.required && !i.present);
  const missingSecrets = missingRequired.filter((i) => i.secret);
  const missingNonSecrets = missingRequired.filter((i) => !i.secret);
  const ready = missingRequired.length === 0;
  return {
    profile: profile.id,
    scope: profile.scope,
    description: profile.description,
    skills: profile.skills,
    secretsFile: lookup.primaryPath,
    ready,
    requiredCount: items.filter((i) => i.required).length,
    presentRequiredCount: items.filter((i) => i.required && i.present).length,
    items,
    missingRequired: missingRequired.map((i) => i.key),
    missingOptional: missingOptional.map((i) => i.key),
    missingSecrets: missingSecrets.map((i) => i.key),
    missingNonSecrets: missingNonSecrets.map((i) => i.key),
    setupCommand: missingRequired.length ? `agear env setup ${profile.id}` : null,
  };
}
