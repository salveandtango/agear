import { randomBytes } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hasConflictMarkers } from './conflicts.mjs';
import { setSecretVar, upsertSkillEnvProfile } from './env.mjs';
import { ENV_KEY_RE, secretsEnvFile } from './secret-store.mjs';
import { ALLOW_MARKER, isValidId, isValidProjectName, scanBufferForSecrets, SECRET_RULES } from './safety.mjs';

export const PLACEHOLDER_TOKEN_RE = /<SECRET_PLACEHOLDER_\d+>/gu;

function filterAllowedFindings(findings, relativePath, allowRules = []) {
  return findings.filter(finding => !allowRules.some(entry =>
    entry && entry.file === (finding.file || relativePath) && (!entry.rule || entry.rule === finding.rule),
  ));
}

function makeGlobalRule(rule) {
  const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`;
  return new RegExp(rule.pattern.source, flags);
}

function replaceGenericSecretValue(matchStr, alloc) {
  // generic-secret matches key/value assignments with quoted long literals
  return matchStr.replace(/([:=]\s*["'])([^"']{16,})(["'])/u, (_, prefix, secretVal, quote) => {
    const ph = alloc(secretVal, 'generic-secret');
    return `${prefix}${ph}${quote}`;
  });
}

function replaceUrlCredentialsValue(matchStr, alloc) {
  // url-credentials matches scheme://user:pass@host
  return matchStr.replace(/(:\/\/)([^/\s@"'<>]+)(@)/u, (_, scheme, creds, at) => {
    const ph = alloc(creds, 'url-credentials');
    return `${scheme}${ph}${at}`;
  });
}

/**
 * Redact every detected secret span in `text` into deterministic in-memory
 * placeholders (`<SECRET_PLACEHOLDER_1>`, `<SECRET_PLACEHOLDER_2>`, ...).
 * Returns `{ ok, redactedText, placeholderMap, placeholders }` without mutating disk.
 */
export function redactSecretsToPlaceholders(text, relativePath, { allowRules = [] } = {}) {
  const rawText = String(text ?? '');
  const initialFindings = filterAllowedFindings(
    scanBufferForSecrets(relativePath, Buffer.from(rawText, 'utf8')),
    relativePath,
    allowRules,
  );
  if (initialFindings.some(f => f.rule === 'sensitive-filename')) {
    return {
      ok: false,
      code: 'SENSITIVE_FILENAME',
      message: `Cannot redact sensitive filename "${relativePath}" in place. Rename or remove it instead.`,
      findings: initialFindings,
    };
  }

  const placeholderMap = new Map();
  const valueToPlaceholder = new Map();
  let counter = 0;

  const alloc = (secretValue, rule, line = 1) => {
    const val = String(secretValue ?? '');
    if (valueToPlaceholder.has(val)) {
      return valueToPlaceholder.get(val);
    }
    counter += 1;
    const ph = `<SECRET_PLACEHOLDER_${counter}>`;
    valueToPlaceholder.set(val, ph);
    placeholderMap.set(ph, { value: val, rule, line });
    return ph;
  };

  // First handle multi-line PEM private key blocks so END markers and bodies are never leaked.
  let working = rawText.replace(
    /-----BEGIN [ A-Z]*PRIVATE KEY-----[\s\S]*?-----END [ A-Z]*PRIVATE KEY-----/gu,
    (block) => {
      const lineNum = rawText.slice(0, rawText.indexOf(block)).split(/\r?\n/u).length;
      return alloc(block, 'private-key', lineNum);
    },
  );

  const lines = working.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i];
    if (line.includes(ALLOW_MARKER)) continue;
    const lineNo = i + 1;
    for (const rule of SECRET_RULES) {
      const re = makeGlobalRule(rule);
      if (rule.name === 'generic-secret') {
        line = line.replace(re, match => replaceGenericSecretValue(match, (val, r) => alloc(val, r, lineNo)));
      } else if (rule.name === 'url-credentials') {
        line = line.replace(re, match => replaceUrlCredentialsValue(match, (val, r) => alloc(val, r, lineNo)));
      } else {
        line = line.replace(re, match => alloc(match, rule.name, lineNo));
      }
    }
    lines[i] = line;
  }
  const redactedText = lines.join('\n');

  // Verify the redacted text has zero remaining findings under scanBufferForSecrets.
  const remaining = filterAllowedFindings(
    scanBufferForSecrets(relativePath, Buffer.from(redactedText, 'utf8')),
    relativePath,
    allowRules,
  );
  if (remaining.length > 0) {
    return {
      ok: false,
      code: 'REDACTION_INCOMPLETE',
      message: `Local redaction could not safely mask ${remaining.length} finding(s) in "${relativePath}" (${remaining.map(f => f.rule).join(', ')}). Refusing to send to AI.`,
      findings: remaining,
    };
  }

  const placeholders = [...placeholderMap.entries()].map(([placeholder, meta]) => ({
    placeholder,
    rule: meta.rule,
    line: meta.line,
  }));

  return {
    ok: true,
    redactedText,
    placeholderMap,
    placeholders,
    knownSecretValues: [...placeholderMap.values()].map(entry => entry.value),
  };
}

/**
 * Mandatory pre-send zero-egress guard.
 * Scans the EXACT prompt payload bytes going to stdin and aborts if ANY rule matches
 * or ANY captured real secret value appears verbatim in the payload.
 */
export function assertZeroSecretEgress(promptPayload, relativePath = 'prompt.txt', {
  allowRules = [],
  knownSecretValues = [],
} = {}) {
  const payload = String(promptPayload ?? '');
  const findings = filterAllowedFindings(
    scanBufferForSecrets(relativePath, Buffer.from(payload, 'utf8')),
    relativePath,
    allowRules,
  );
  if (findings.length > 0) {
    return {
      ok: false,
      code: 'SECRET_EGRESS_BLOCKED',
      message: `Zero-egress guard aborted AI request: ${findings.length} secret finding(s) detected in redacted prompt payload (${findings.map(f => f.rule).join(', ')}).`,
      findings,
    };
  }
  for (const val of knownSecretValues) {
    if (typeof val === 'string' && val.length >= 4 && payload.includes(val)) {
      return {
        ok: false,
        code: 'SECRET_EGRESS_BLOCKED',
        message: 'Zero-egress guard aborted AI request: a real secret literal was still present in the outgoing prompt payload.',
        findings: [{ file: relativePath, line: 0, rule: 'literal-secret-leak' }],
      };
    }
  }
  return { ok: true, findings: [] };
}

/**
 * Deterministically validate AI-refactored code before offering Apply in the TUI.
 */
export function validateRefactoredSecretOutput(result, relativePath, placeholderMap, { allowRules = [] } = {}) {
  const content = String(result?.refactoredContent ?? '');
  const envVars = Array.isArray(result?.envVars) ? result.envVars : [];
  const gates = [];

  // Gate 1: Zero residual placeholders.
  PLACEHOLDER_TOKEN_RE.lastIndex = 0;
  const leftoverPlaceholders = content.match(PLACEHOLDER_TOKEN_RE) ?? [];
  gates.push({
    name: 'No residual placeholders',
    ok: leftoverPlaceholders.length === 0,
    detail: leftoverPlaceholders.length === 0
      ? '0 placeholder tokens remain'
      : `Found leftover placeholder(s): ${[...new Set(leftoverPlaceholders)].join(', ')}`,
  });

  // Gate 2: Zero secret findings.
  const secretFindings = filterAllowedFindings(
    scanBufferForSecrets(relativePath, Buffer.from(content, 'utf8')),
    relativePath,
    allowRules,
  );
  gates.push({
    name: 'Zero secret findings',
    ok: secretFindings.length === 0,
    detail: secretFindings.length === 0
      ? '0 secret findings'
      : `${secretFindings.length} secret finding(s) [${[...new Set(secretFindings.map(f => f.rule))].join(', ')}]`,
  });

  // Gate 3: Valid env var names & placeholder mapping.
  const badEnvVars = [];
  const mapEntries = placeholderMap instanceof Map
    ? placeholderMap
    : new Map(Object.entries(placeholderMap || {}));
  for (const ev of envVars) {
    if (!ev || typeof ev.name !== 'string' || !ENV_KEY_RE.test(ev.name)) {
      badEnvVars.push(`invalid name "${ev?.name ?? ''}"`);
      continue;
    }
    if (!ev.placeholder || !mapEntries.has(ev.placeholder)) {
      badEnvVars.push(`unknown placeholder "${ev.placeholder ?? ''}" for ${ev.name}`);
    }
  }
  const missingPlaceholder = [...mapEntries.keys()].filter(ph => !envVars.some(ev => ev.placeholder === ph));
  if (missingPlaceholder.length > 0) {
    badEnvVars.push(`unmapped placeholder(s): ${missingPlaceholder.join(', ')}`);
  }
  gates.push({
    name: 'Valid env var mapping',
    ok: badEnvVars.length === 0,
    detail: badEnvVars.length === 0
      ? `${envVars.length} env var(s) mapped`
      : badEnvVars.join('; '),
  });

  // Gate 4: Zero conflict markers.
  const hasMarkers = hasConflictMarkers(content);
  gates.push({
    name: 'No conflict markers',
    ok: !hasMarkers,
    detail: hasMarkers ? 'Conflict markers detected' : '0 conflict markers',
  });

  return {
    ok: gates.every(g => g.ok),
    gates,
  };
}

function inferSkillScopeFromRel(targetRel) {
  const norm = String(targetRel ?? '').replace(/\\/gu, '/').replace(/^\/+/u, '');
  const projMatch = /^projects\/([^/]+)\/skills\/([^/]+)\//u.exec(norm);
  if (projMatch && isValidProjectName(projMatch[1]) && isValidId(projMatch[2])) {
    return { project: projMatch[1], skillId: projMatch[2] };
  }
  const globalMatch = /^skills\/([^/]+)\//u.exec(norm);
  if (globalMatch && isValidId(globalMatch[1])) {
    return { project: null, skillId: globalMatch[1] };
  }
  return { project: null, skillId: null };
}

function writeFileAtomic(filePath, content) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = join(dir, `.agear.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  writeFileSync(tmpPath, content, 'utf8');
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Apply a user-confirmed secret refactor:
 *   1. Atomically writes `refactoredContent` to `targetAbs`,
 *   2. Registers required env var(s) in `env-profiles.json` when inside a skill,
 *   3. Saves each captured real secret value into local 0600 `secrets.env`.
 */
export function applySecretRefactor({
  targetAbs,
  targetRel,
  repoPath,
  refactoredContent,
  envVars = [],
  placeholderMap,
  secretsFile = undefined,
  skillId = null,
  project = null,
} = {}) {
  const mapEntries = placeholderMap instanceof Map
    ? placeholderMap
    : new Map(Object.entries(placeholderMap || {}));

  const targetSecretsFile = secretsFile || secretsEnvFile();
  const storedKeys = [];

  // Persist real secret values locally (0600) first so we never drop secrets if something fails later.
  for (const ev of envVars) {
    if (!ev?.name || !ENV_KEY_RE.test(ev.name)) continue;
    const entry = mapEntries.get(ev.placeholder);
    if (!entry || typeof entry.value !== 'string' || !entry.value.length) continue;
    if (/[\r\n\0]/u.test(entry.value)) {
      // Multi-line secrets (e.g. private keys) cannot be stored in single-line secrets.env.
      continue;
    }
    setSecretVar(ev.name, entry.value, targetSecretsFile);
    storedKeys.push(ev.name);
  }

  writeFileAtomic(targetAbs, refactoredContent);

  const inferred = inferSkillScopeFromRel(targetRel);
  const resolvedSkillId = skillId ?? inferred.skillId;
  const resolvedProject = project ?? inferred.project;
  let registeredProfile = null;
  const validKeyNames = [...new Set(envVars.map(ev => ev?.name).filter(name => ENV_KEY_RE.test(String(name ?? ''))))];
  if (repoPath && resolvedSkillId && validKeyNames.length > 0) {
    registeredProfile = upsertSkillEnvProfile(repoPath, resolvedSkillId, validKeyNames, {
      project: resolvedProject,
    });
  }

  return {
    ok: true,
    wroteFile: targetAbs,
    registeredProfile,
    storedKeys,
    secretsFile: targetSecretsFile,
  };
}
