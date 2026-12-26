import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { isAbsolute, join, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeJsonAtomic } from './config.mjs';
import { ENV_KEY_RE } from './env.mjs';
import { AgearError, EXIT_CODES } from './errors.mjs';
import { createSecretBlockError, isValidId, scanBufferForSecrets } from './safety.mjs';

export const MCP_SCHEMA_VERSION = 1;
export const MCP_HOSTS = Object.freeze(['claude', 'cursor', 'opencode']);
export const MCP_HOST_ALIASES = Object.freeze({
  claude: 'claude',
  'claude-code': 'claude',
  cursor: 'cursor',
  opencode: 'opencode',
});
export const MCP_TRANSPORTS = Object.freeze(['stdio', 'http']);
export const MCP_DELIVERIES = Object.freeze(['wrap', 'env-ref']);
export const CANONICAL_PLACEHOLDER_RE = /\$\{([A-Z][A-Z0-9_]*)\}/gu;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const DEFAULT_BIN_PATH = resolve(fileURLToPath(new URL('../../bin/agear.mjs', import.meta.url)));

function isAnyAbsolutePath(p) {
  return typeof p === 'string' && p.length > 0 && (isAbsolute(p) || win32.isAbsolute(p) || /^[A-Za-z]:[\\/]/u.test(p));
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Normalize a single MCP host alias (`claude`, `claude-code`, `cursor`, `opencode`).
 */
export function normalizeMcpHost(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  const mapped = MCP_HOST_ALIASES[key];
  if (!mapped) {
    throw new AgearError(
      `Unknown MCP host "${raw}". Supported hosts: ${MCP_HOSTS.join(', ')}.`,
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_MCP_HOST' },
    );
  }
  return mapped;
}

/**
 * Normalize and deduplicate a list (or comma-separated string) of MCP hosts.
 */
export function normalizeMcpHostList(rawList) {
  const items = Array.isArray(rawList)
    ? rawList.flatMap(item => String(item ?? '').split(','))
    : String(rawList ?? '').split(',');
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const trimmed = item.trim();
    if (!trimmed) continue;
    const host = normalizeMcpHost(trimmed);
    if (!seen.has(host)) {
      seen.add(host);
      out.push(host);
    }
  }
  return out;
}

/**
 * Extract unique uppercase environment variable names referenced via `${VAR}` placeholders.
 */
export function extractCanonicalEnvRefs(text) {
  const out = [];
  const seen = new Set();
  const input = String(text ?? '');
  CANONICAL_PLACEHOLDER_RE.lastIndex = 0;
  let match;
  while ((match = CANONICAL_PLACEHOLDER_RE.exec(input)) !== null) {
    const varName = match[1];
    if (!seen.has(varName)) {
      seen.add(varName);
      out.push(varName);
    }
  }
  return out;
}

/**
 * Format a single env variable reference in the target host's native placeholder syntax.
 */
export function formatHostEnvRef(varName, host) {
  const key = String(varName ?? '').trim();
  if (host === 'cursor') return `\${env:${key}}`;
  if (host === 'opencode') return `{env:${key}}`;
  return `\${${key}}`;
}

/**
 * Rewrite canonical `${VAR}` placeholders in a string into host-specific placeholder syntax.
 */
export function rewriteEnvPlaceholders(text, host) {
  return String(text ?? '').replace(CANONICAL_PLACEHOLDER_RE, (_, varName) => formatHostEnvRef(varName, host));
}

function canonicalizeValue(value) {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (isPlainObject(value)) {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue;
      out[key] = canonicalizeValue(value[key]);
    }
    return out;
  }
  return value;
}

/**
 * Deterministically stringify JSON with recursively sorted object keys (arrays preserve order).
 */
export function canonicalJsonStringify(value) {
  return JSON.stringify(canonicalizeValue(value));
}

/**
 * Compute a deterministic SHA-256 hex hash of a rendered host MCP entry object.
 */
export function hashMcpEntry(entry) {
  return createHash('sha256').update(canonicalJsonStringify(entry), 'utf8').digest('hex');
}

/**
 * Resolve absolute Node executable and `bin/agear.mjs` paths for GUI-safe `agear run` wrapping.
 */
export function resolveAgearWrapperInvocation({ nodePath, binPath } = {}) {
  const resolvedNode = nodePath || process.env.AGEAR_MCP_NODE_BIN || process.execPath;
  const resolvedBin = binPath || process.env.AGEAR_MCP_BIN || DEFAULT_BIN_PATH;
  if (!isAnyAbsolutePath(resolvedNode)) {
    throw new AgearError(
      `Wrapper node path must be absolute (got "${resolvedNode}").`,
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_WRAPPER_PATH' },
    );
  }
  if (!isAnyAbsolutePath(resolvedBin)) {
    throw new AgearError(
      `Wrapper bin path must be absolute (got "${resolvedBin}").`,
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_WRAPPER_PATH' },
    );
  }
  return { nodePath: resolvedNode, binPath: resolvedBin };
}

function assertCleanSingleLine(value, label) {
  if (typeof value !== 'string' || /[\r\n\0]/u.test(value)) {
    throw new AgearError(`Invalid ${label}: must be a single-line string without NUL or newline characters.`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_MCP_TEMPLATE',
    });
  }
}

/**
 * Validate and normalize a canonical `<repo>/mcp/<id>.json` template (schema_version: 1).
 */
export function validateMcpTemplate(raw, { expectedId = null, sourceFile = null } = {}) {
  const ctx = sourceFile ? ` in ${sourceFile}` : '';
  if (!isPlainObject(raw)) {
    throw new AgearError(`Invalid MCP template${ctx}: expected a JSON object.`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_MCP_TEMPLATE',
    });
  }
  if (raw.schema_version !== MCP_SCHEMA_VERSION) {
    throw new AgearError(
      `Invalid MCP template${ctx}: expected schema_version ${MCP_SCHEMA_VERSION} (got ${JSON.stringify(raw.schema_version)}).`,
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_MCP_TEMPLATE' },
    );
  }
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!isValidId(id)) {
    throw new AgearError(
      `Invalid MCP server id "${raw.id}"${ctx}. Use lower-case letters, digits, hyphens, or underscores.`,
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_MCP_ID' },
    );
  }
  if (expectedId && id !== expectedId) {
    throw new AgearError(
      `MCP template id "${id}" does not match filename "${expectedId}.json"${ctx}.`,
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_MCP_TEMPLATE' },
    );
  }

  const transport = typeof raw.transport === 'string' ? raw.transport.trim().toLowerCase() : '';
  if (transport === 'sse') {
    throw new AgearError(
      `Unsupported MCP transport "sse"${ctx}: v1 supports only "stdio" and "http".`,
      { exitCode: EXIT_CODES.ERROR, code: 'UNSUPPORTED_MCP_TRANSPORT' },
    );
  }
  if (!MCP_TRANSPORTS.includes(transport)) {
    throw new AgearError(
      `Invalid MCP transport "${raw.transport}"${ctx}. Expected "stdio" or "http".`,
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_MCP_TEMPLATE' },
    );
  }

  const enabled = raw.enabled === undefined ? true : raw.enabled;
  if (typeof enabled !== 'boolean') {
    throw new AgearError(`Invalid "enabled" value${ctx}: expected boolean.`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_MCP_TEMPLATE',
    });
  }

  let hosts;
  if (raw.hosts !== undefined) {
    if (!Array.isArray(raw.hosts) && typeof raw.hosts !== 'string') {
      throw new AgearError(`Invalid "hosts" value${ctx}: expected an array of host names.`, {
        exitCode: EXIT_CODES.ERROR,
        code: 'INVALID_MCP_TEMPLATE',
      });
    }
    hosts = normalizeMcpHostList(raw.hosts);
    if (!hosts.length) {
      throw new AgearError(`Invalid "hosts" value${ctx}: specify at least one host (${MCP_HOSTS.join(', ')}).`, {
        exitCode: EXIT_CODES.ERROR,
        code: 'INVALID_MCP_TEMPLATE',
      });
    }
  }

  const envList = [];
  const seenEnv = new Set();
  const pushEnvKey = (keyRaw) => {
    const key = String(keyRaw ?? '').trim();
    if (!ENV_KEY_RE.test(key)) {
      throw new AgearError(
        `Invalid env variable name "${keyRaw}"${ctx}. Expected uppercase identifier like API_TOKEN.`,
        { exitCode: EXIT_CODES.ERROR, code: 'INVALID_MCP_ENV' },
      );
    }
    if (!seenEnv.has(key)) {
      seenEnv.add(key);
      envList.push(key);
    }
  };
  if (raw.env !== undefined) {
    if (!Array.isArray(raw.env)) {
      throw new AgearError(
        `Invalid "env" field${ctx}: expected an array of variable names (never plaintext key-value pairs).`,
        { exitCode: EXIT_CODES.ERROR, code: 'INVALID_MCP_TEMPLATE' },
      );
    }
    for (const entry of raw.env) {
      if (typeof entry !== 'string') {
        throw new AgearError(`Invalid "env" entry${ctx}: expected string variable name.`, {
          exitCode: EXIT_CODES.ERROR,
          code: 'INVALID_MCP_TEMPLATE',
        });
      }
      if (entry.includes('=')) {
        throw new AgearError(
          `Refusing key-value pair "${entry.split('=')[0]}=..." in MCP template env${ctx}: declare only variable names and store values in local secrets.env.`,
          { exitCode: EXIT_CODES.SECRET_BLOCKED, code: 'SECRET_DETECTED' },
        );
      }
      pushEnvKey(entry);
    }
  }

  if (transport === 'stdio') {
    if (typeof raw.command !== 'string' || !raw.command.trim()) {
      throw new AgearError(`MCP stdio server "${id}" requires a non-empty "command"${ctx}.`, {
        exitCode: EXIT_CODES.ERROR,
        code: 'INVALID_MCP_TEMPLATE',
      });
    }
    assertCleanSingleLine(raw.command, 'command');
    const command = raw.command.trim();

    let args = [];
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args)) {
        throw new AgearError(`Invalid "args" field${ctx}: expected an array of strings.`, {
          exitCode: EXIT_CODES.ERROR,
          code: 'INVALID_MCP_TEMPLATE',
        });
      }
      args = raw.args.map((arg, idx) => {
        if (typeof arg !== 'string') {
          throw new AgearError(`Invalid args[${idx}]${ctx}: expected string.`, {
            exitCode: EXIT_CODES.ERROR,
            code: 'INVALID_MCP_TEMPLATE',
          });
        }
        assertCleanSingleLine(arg, `args[${idx}]`);
        return arg;
      });
    }

    const secretDelivery = raw.secretDelivery === undefined ? 'wrap' : String(raw.secretDelivery).trim().toLowerCase();
    if (!MCP_DELIVERIES.includes(secretDelivery)) {
      throw new AgearError(
        `Invalid secretDelivery "${raw.secretDelivery}"${ctx}. Expected "wrap" or "env-ref".`,
        { exitCode: EXIT_CODES.ERROR, code: 'INVALID_MCP_TEMPLATE' },
      );
    }

    let envProfile;
    if (raw.envProfile !== undefined && raw.envProfile !== null && String(raw.envProfile).trim() !== '') {
      const p = String(raw.envProfile).trim();
      if (!isValidId(p)) {
        throw new AgearError(`Invalid envProfile "${p}"${ctx}.`, {
          exitCode: EXIT_CODES.ERROR,
          code: 'INVALID_MCP_TEMPLATE',
        });
      }
      envProfile = p;
    } else if (envList.length > 0) {
      envProfile = `mcp-${id}`;
    }

    return {
      schema_version: MCP_SCHEMA_VERSION,
      id,
      transport: 'stdio',
      command,
      args,
      env: envList,
      ...(envProfile ? { envProfile } : {}),
      secretDelivery,
      ...(hosts ? { hosts } : {}),
      enabled,
    };
  }

  // HTTP transport
  if (typeof raw.url !== 'string' || !raw.url.trim()) {
    throw new AgearError(`MCP http server "${id}" requires a non-empty "url"${ctx}.`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_MCP_TEMPLATE',
    });
  }
  assertCleanSingleLine(raw.url, 'url');
  const url = raw.url.trim();
  if (!/^https?:\/\/\S+$/iu.test(url)) {
    throw new AgearError(`Invalid MCP http url "${url}"${ctx}: must start with http:// or https:// without whitespace.`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_MCP_TEMPLATE',
    });
  }

  let headers;
  if (raw.headers !== undefined) {
    if (!isPlainObject(raw.headers)) {
      throw new AgearError(`Invalid "headers" field${ctx}: expected a JSON object of string values.`, {
        exitCode: EXIT_CODES.ERROR,
        code: 'INVALID_MCP_TEMPLATE',
      });
    }
    headers = {};
    for (const [hKey, hVal] of Object.entries(raw.headers)) {
      if (FORBIDDEN_KEYS.has(hKey) || !hKey.trim()) {
        throw new AgearError(`Invalid header name "${hKey}"${ctx}.`, {
          exitCode: EXIT_CODES.ERROR,
          code: 'INVALID_MCP_TEMPLATE',
        });
      }
      if (typeof hVal !== 'string') {
        throw new AgearError(`Invalid header value for "${hKey}"${ctx}: expected string.`, {
          exitCode: EXIT_CODES.ERROR,
          code: 'INVALID_MCP_TEMPLATE',
        });
      }
      assertCleanSingleLine(hVal, `header "${hKey}"`);
      headers[hKey.trim()] = hVal;
    }
  }

  const secretDelivery = raw.secretDelivery === undefined ? 'env-ref' : String(raw.secretDelivery).trim().toLowerCase();
  if (secretDelivery !== 'env-ref') {
    throw new AgearError(
      `Invalid secretDelivery "${raw.secretDelivery}" for HTTP MCP server "${id}"${ctx}: HTTP servers must use "env-ref" (wrap is only for stdio).`,
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_MCP_TEMPLATE' },
    );
  }

  let oauth = false;
  if (raw.oauth !== undefined) {
    if (typeof raw.oauth !== 'boolean') {
      throw new AgearError(`Invalid "oauth" value${ctx}: expected boolean.`, {
        exitCode: EXIT_CODES.ERROR,
        code: 'INVALID_MCP_TEMPLATE',
      });
    }
    oauth = raw.oauth;
  }

  for (const ref of extractCanonicalEnvRefs(url)) pushEnvKey(ref);
  if (headers) {
    for (const val of Object.values(headers)) {
      for (const ref of extractCanonicalEnvRefs(val)) pushEnvKey(ref);
    }
  }

  let envProfile;
  if (raw.envProfile !== undefined && raw.envProfile !== null && String(raw.envProfile).trim() !== '') {
    const p = String(raw.envProfile).trim();
    if (!isValidId(p)) {
      throw new AgearError(`Invalid envProfile "${p}"${ctx}.`, {
        exitCode: EXIT_CODES.ERROR,
        code: 'INVALID_MCP_TEMPLATE',
      });
    }
    envProfile = p;
  } else if (envList.length > 0) {
    envProfile = `mcp-${id}`;
  }

  return {
    schema_version: MCP_SCHEMA_VERSION,
    id,
    transport: 'http',
    url,
    ...(headers && Object.keys(headers).length ? { headers } : {}),
    env: envList,
    ...(envProfile ? { envProfile } : {}),
    secretDelivery: 'env-ref',
    oauth,
    ...(hosts ? { hosts } : {}),
    enabled,
  };
}

export function mcpDir(repoPath) {
  return join(repoPath, 'mcp');
}

export function mcpTemplateFile(repoPath, id) {
  return join(mcpDir(repoPath), `${id}.json`);
}

/**
 * Discover and validate canonical MCP server templates under `<repo>/mcp/*.json`.
 * Corrupt or invalid files are returned in `invalid` instead of crashing unrelated commands.
 */
export function discoverRepoMcpServers(repoPath) {
  const dir = mcpDir(repoPath);
  if (!existsSync(dir)) {
    return { servers: [], invalid: [] };
  }
  const servers = [];
  const invalid = [];
  let names;
  try {
    names = readdirSync(dir).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  } catch (err) {
    invalid.push({ id: null, file: 'mcp', path: dir, error: err.message });
    return { servers, invalid };
  }
  for (const name of names) {
    if (name.startsWith('.') || !name.toLowerCase().endsWith('.json')) continue;
    const fullPath = join(dir, name);
    let st;
    try {
      st = lstatSync(fullPath);
    } catch {
      continue;
    }
    if (!st.isFile() || st.isSymbolicLink()) continue;
    const expectedId = name.slice(0, -'.json'.length);
    const relFile = `mcp/${name}`;
    try {
      const parsed = JSON.parse(readFileSync(fullPath, 'utf8').replace(/^\uFEFF/u, ''));
      const tpl = validateMcpTemplate(parsed, { expectedId, sourceFile: relFile });
      servers.push({ ...tpl, filePath: fullPath, repoRel: relFile });
    } catch (error) {
      invalid.push({ id: expectedId, file: relFile, path: fullPath, error: error.message });
    }
  }
  return { servers, invalid };
}

/**
 * Validate and secret-scan (exit 3 on hit) an MCP template without writing to disk.
 */
export function validateAndScanMcpTemplate(repoPath, template) {
  const validated = validateMcpTemplate(template);
  const relPath = `mcp/${validated.id}.json`;
  const jsonText = JSON.stringify(validated, null, 2) + '\n';
  const findings = scanBufferForSecrets(relPath, Buffer.from(jsonText, 'utf8'));
  if (findings.length > 0) {
    throw createSecretBlockError(findings, { repoDir: repoPath });
  }
  const filePath = mcpTemplateFile(repoPath, validated.id);
  return { ...validated, filePath, repoRel: relPath };
}

/**
 * Validate, secret-scan (exit 3 on hit), and atomically write `<repo>/mcp/<id>.json`.
 */
export function writeMcpTemplate(repoPath, template) {
  const { filePath, repoRel, ...validated } = validateAndScanMcpTemplate(repoPath, template);
  writeJsonAtomic(filePath, validated, 0o644);
  return { ...validated, filePath, repoRel };
}

/**
 * Remove `<repo>/mcp/<id>.json` if present.
 */
export function deleteMcpTemplate(repoPath, id) {
  if (!isValidId(id)) {
    throw new AgearError(`Invalid MCP server id "${id}".`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_MCP_ID',
    });
  }
  const filePath = mcpTemplateFile(repoPath, id);
  const existed = existsSync(filePath);
  if (existed) {
    rmSync(filePath, { force: true });
  }
  return { existed, filePath };
}
