import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { hasConflictMarkers } from './conflicts.mjs';
import { setSecretVar, upsertSkillEnvProfile } from './env.mjs';
import { ENV_KEY_RE, secretsEnvFile } from './secret-store.mjs';
import { ALLOW_MARKER, isValidId, isValidProjectName, scanBufferForSecrets, SECRET_RULES } from './safety.mjs';

export const PLACEHOLDER_TOKEN_RE = /<SECRET_PLACEHOLDER_\d+>/gu;
const PEM_PRIVATE_KEY_HEADER_RE = /-----BEGIN [ A-Z]*PRIVATE KEY-----/u;

const OUTER_SPAN_RULES = new Set(['generic-secret', 'url-credentials']);

function filterAllowedFindings(findings, relativePath, allowRules = []) {
  return findings.filter(finding => !allowRules.some(entry =>
    entry && entry.file === (finding.file || relativePath) && (!entry.rule || entry.rule === finding.rule),
  ));
}

function makeGlobalRule(rule) {
  const flags = rule.pattern.flags.includes('g') ? rule.pattern.flags : `${rule.pattern.flags}g`;
  return new RegExp(rule.pattern.source, flags);
}

/**
 * Extract the sensitive value span `{ start, end, value, rule }` inside a line match.
 * For compound outer rules (`generic-secret`, `url-credentials`), only the quoted value
 * or credential segment is extracted so surrounding keys/hosts remain intact for AI context.
 */
function extractSecretSpan(ruleName, matchText, matchIndex) {
  if (ruleName === 'generic-secret') {
    const inner = /[:=]\s*["']([^"']{16,})["']/u.exec(matchText);
    if (inner) {
      const quoteOffset = matchText.indexOf(inner[1], inner.index);
      if (quoteOffset >= 0) {
        return {
          start: matchIndex + quoteOffset,
          end: matchIndex + quoteOffset + inner[1].length,
          value: inner[1],
          rule: ruleName,
        };
      }
    }
  }
  if (ruleName === 'url-credentials') {
    const inner = /:([^/\s@"'<>]+)@/u.exec(matchText);
    const fullCreds = /:\/\/([^/\s@"'<>]+)@/u.exec(matchText);
    if (fullCreds) {
      const credsOffset = matchText.indexOf(fullCreds[1], fullCreds.index);
      if (credsOffset >= 0) {
        return {
          start: matchIndex + credsOffset,
          end: matchIndex + credsOffset + fullCreds[1].length,
          value: fullCreds[1],
          rule: ruleName,
        };
      }
    }
    if (inner) {
      const off = matchText.indexOf(inner[1], inner.index);
      if (off >= 0) {
        return {
          start: matchIndex + off,
          end: matchIndex + off + inner[1].length,
          value: inner[1],
          rule: ruleName,
        };
      }
    }
  }
  return {
    start: matchIndex,
    end: matchIndex + matchText.length,
    value: matchText,
    rule: ruleName,
  };
}

/**
 * Select non-overlapping secret spans prioritizing outer enclosing spans
 * (`generic-secret`, `url-credentials`, then longer matches).
 */
function selectOuterSpans(line) {
  const candidates = [];
  for (const rule of SECRET_RULES) {
    if (rule.name === 'private-key') continue;
    const re = makeGlobalRule(rule);
    let m;
    while ((m = re.exec(line)) !== null) {
      if (!m[0]) break;
      const span = extractSecretSpan(rule.name, m[0], m.index);
      if (span.value) {
        candidates.push({
          ...span,
          outerPriority: OUTER_SPAN_RULES.has(rule.name) ? 1 : 0,
          len: span.end - span.start,
        });
      }
    }
  }
  candidates.sort((a, b) => {
    if (a.outerPriority !== b.outerPriority) return b.outerPriority - a.outerPriority;
    if (a.len !== b.len) return b.len - a.len;
    return a.start - b.start;
  });

  const chosen = [];
  for (const cand of candidates) {
    const overlaps = chosen.some(existing => cand.start < existing.end && cand.end > existing.start);
    if (!overlaps) chosen.push(cand);
  }
  chosen.sort((a, b) => a.start - b.start);
  return chosen;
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

  // Reject ANY PEM private key (complete or truncated) so multi-line keys are never leaked or dropped.
  if (PEM_PRIVATE_KEY_HEADER_RE.test(rawText) && initialFindings.some(f => f.rule === 'private-key')) {
    return {
      ok: false,
      code: 'PRIVATE_KEY_MANUAL_REQUIRED',
      message: `Detected a PEM private key in "${relativePath}". Move private keys out of the sync repo manually and reference a local file path instead of AI refactoring.`,
      findings: initialFindings.filter(f => f.rule === 'private-key'),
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

  const applyRulePass = (inputText, rulesSubset) => {
    const allowedRules = new Set(rulesSubset.map(r => r.name));
    const lines = inputText.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      if (line.includes(ALLOW_MARKER)) continue;
      const spans = selectOuterSpans(line).filter(s => allowedRules.has(s.rule));
      if (!spans.length) continue;
      const lineNo = i + 1;
      let out = '';
      let cursor = 0;
      for (const span of spans) {
        out += line.slice(cursor, span.start);
        out += alloc(span.value, span.rule, lineNo);
        cursor = span.end;
      }
      out += line.slice(cursor);
      lines[i] = out;
    }
    let swept = lines.join('\n');
    const sortedEntries = [...placeholderMap.entries()]
      .sort(([, a], [, b]) => b.value.length - a.value.length);
    for (const [ph, meta] of sortedEntries) {
      if (meta.value && swept.includes(meta.value)) {
        swept = swept.split(meta.value).join(ph);
      }
    }
    return swept;
  };

  // Pass 1: outer enclosing rules (generic-secret, url-credentials) + full-file literal sweep
  // so compound secrets repeated in comments are masked in full before inner rules run.
  const outerRules = SECRET_RULES.filter(r => OUTER_SPAN_RULES.has(r.name));
  const innerRules = SECRET_RULES.filter(r => !OUTER_SPAN_RULES.has(r.name) && r.name !== 'private-key');
  let redactedText = applyRulePass(rawText, outerRules);
  // Pass 2: all remaining rules + full-file literal sweep (longest secret first).
  redactedText = applyRulePass(redactedText, innerRules);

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
    return { project: projMatch[1], skillId: projMatch[2], explicitGlobal: false };
  }
  const globalMatch = /^skills\/([^/]+)\//u.exec(norm);
  if (globalMatch && isValidId(globalMatch[1])) {
    return { project: null, skillId: globalMatch[1], explicitGlobal: true };
  }
  return { project: null, skillId: null, explicitGlobal: false };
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
 *   1. Pre-validates ALL secret values & target env-profiles.json BEFORE modifying any file,
 *   2. Saves each captured real secret value into local 0600 `secrets.env`,
 *   3. Registers required env var(s) in `env-profiles.json` (respecting explicit global scope),
 *   4. Atomically writes `refactoredContent` to `targetAbs`, rolling back on failure.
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
  const inferred = inferSkillScopeFromRel(targetRel);
  const resolvedSkillId = skillId ?? inferred.skillId;
  const resolvedProject = project ?? inferred.project;
  const forceGlobal = project === null && inferred.explicitGlobal;

  // Step 1: Pre-validate all secret entries before mutating anything on disk.
  const toStore = [];
  for (const ev of envVars) {
    if (!ev?.name || !ENV_KEY_RE.test(ev.name)) {
      throw new Error(`Invalid environment variable name "${ev?.name ?? ''}". Refusing to apply secret refactor.`);
    }
    const entry = mapEntries.get(ev.placeholder);
    if (!entry || typeof entry.value !== 'string' || !entry.value.length) {
      throw new Error(`Missing captured secret value for "${ev.name}" (${ev.placeholder}). Refusing to overwrite ${targetRel}.`);
    }
    if (/[\r\n\0]/u.test(entry.value)) {
      throw new Error(`Secret value for "${ev.name}" contains newline or NUL characters and cannot be stored safely in secrets.env. Move it out of the repo manually.`);
    }
    toStore.push({ name: ev.name, value: entry.value });
  }

  // Step 2: Pre-validate existing env-profiles.json before mutating targetAbs or secrets.env.
  const validKeyNames = [...new Set(toStore.map(item => item.name))];
  if (repoPath && resolvedSkillId && validKeyNames.length > 0) {
    const profileFile = resolvedProject
      ? join(repoPath, 'projects', resolvedProject, 'env-profiles.json')
      : join(repoPath, 'env-profiles.json');
    if (existsSync(profileFile)) {
      const parsed = JSON.parse(readFileSync(profileFile, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(`Invalid env-profiles.json at ${profileFile}. Refusing to overwrite ${targetRel}.`);
      }
    }
  }

  // Snapshot previous files for rollback safety.
  const hadTarget = existsSync(targetAbs);
  const prevTargetContent = hadTarget ? readFileSync(targetAbs) : null;
  const hadSecrets = existsSync(targetSecretsFile);
  const prevSecretsContent = hadSecrets ? readFileSync(targetSecretsFile) : null;

  const storedKeys = [];
  let registeredProfile = null;
  let wroteTarget = false;

  try {
    for (const item of toStore) {
      setSecretVar(item.name, item.value, targetSecretsFile);
      storedKeys.push(item.name);
    }

    writeFileAtomic(targetAbs, refactoredContent);
    wroteTarget = true;

    if (repoPath && resolvedSkillId && validKeyNames.length > 0) {
      registeredProfile = upsertSkillEnvProfile(repoPath, resolvedSkillId, validKeyNames, {
        project: resolvedProject,
        forceGlobal,
      });
    }
  } catch (err) {
    if (wroteTarget) {
      try {
        if (hadTarget && prevTargetContent !== null) writeFileAtomic(targetAbs, prevTargetContent);
        else rmSync(targetAbs, { force: true });
      } catch {
        // ignore rollback error
      }
    }
    if (storedKeys.length > 0) {
      try {
        if (hadSecrets && prevSecretsContent !== null) writeFileAtomic(targetSecretsFile, prevSecretsContent);
        else rmSync(targetSecretsFile, { force: true });
      } catch {
        // ignore rollback error
      }
    }
    throw err;
  }

  return {
    ok: true,
    wroteFile: targetAbs,
    registeredProfile,
    storedKeys,
    secretsFile: targetSecretsFile,
  };
}
