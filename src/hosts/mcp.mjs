import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { expandHome, hostPaths, inferSelectedAiTools, knownAiTools, userHome } from '../core/config.mjs';
import { buildEnvLookup } from '../core/env.mjs';
import {
  discoverRepoMcpServers,
  hashMcpEntry,
  MCP_HOSTS,
  resolveAgearWrapperInvocation,
  rewriteEnvPlaceholders,
} from '../core/mcp.mjs';
import { redactDetectedSecrets } from '../core/safety.mjs';
import { isHostCliAvailable } from './common.mjs';
import { pathKey, samePath } from './links.mjs';

const RETRYABLE_RENAME_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const SENSITIVE_HEADER_RE = /(?:^authorization$|^proxy-authorization$|^cookie$|^set-cookie$|auth|token|secret|key|password|credential|bearer|session)/iu;
const AUTH_SCHEME_PREFIX_RE = /^(Bearer|Basic|Token|ApiKey|Digest)\s+/iu;
const AUTH_SCHEME_ANY_RE = /\b(Bearer|Basic|Token|ApiKey|Digest)\s+\S+/iu;
const SENSITIVE_QUERY_PARAM_RE = /(?:api[_-]?key|apikey|token|secret|password|passwd|pwd|auth|bearer|credential|cred|jwt|session|dsn|connection[_-]?string|database[_-]?url|private[_-]?key|access[_-]?key|client[_-]?secret|signing[_-]?key|webhook[_-]?key)|^key$/iu;
const SECRET_CLI_FLAG_RE = /^--?(?:.*(?:api[-_]?key|apikey|token|secret|password|passwd|auth|bearer|credential|private[-_]?key|access[-_]?key|signing[-_]?key|jwt|dsn|connection[-_]?string|database[-_]?url|db[-_]?url).*)$/iu;
const HEADER_CLI_FLAG_RE = /^(?:-H|--header)$/iu;
const ANY_SCHEME_CREDENTIALS_RE = /\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@"'<>]*):([^/\s@"'<>]+)@([^\s"'<>]+)/giu;
const ALREADY_PLACEHOLDER_RE = /^(?:\$\{[A-Z][A-Z0-9_]*\}|\$\{env:[A-Z][A-Z0-9_]*\}|\{env:[A-Z][A-Z0-9_]*\})$/u;
const ANY_PLACEHOLDER_GLOBAL_RE = /\$\{(?:env:)?([A-Z][A-Z0-9_]*)\}|\{env:([A-Z][A-Z0-9_]*)\}/gu;

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stripJsonStrings(raw) {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
        out += '"';
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += '"';
      continue;
    }
    out += ch;
  }
  return out;
}

function looksLikeJsonc(raw) {
  const outside = stripJsonStrings(String(raw ?? ''));
  return /\/\/|\/\*|,\s*[}\]]/u.test(outside);
}

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.floor(ms));
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      // fallback busy wait only if Atomics.wait unavailable
    }
  }
}

function defaultModeForFile(filePath) {
  return basename(filePath) === '.claude.json' ? 0o600 : 0o644;
}

/**
 * Safely write text to `filePath` via same-directory temp file + fsync + atomic rename
 * with Windows-compatible EBUSY/EPERM/EACCES retries and temp cleanup on failure.
 */
export function writeFileAtomicSafe(filePath, content, {
  mode,
  renameSyncImpl = renameSync,
  retryDelays = [20, 40, 80, 160, 250],
  platform = process.platform,
} = {}) {
  const target = resolve(filePath);
  const dir = dirname(target);
  mkdirSync(dir, { recursive: true, mode: 0o755 });

  let existingMode = null;
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink() || st.isDirectory()) {
      throw new Error(`Refusing to overwrite symlink or directory: ${target}`);
    }
    existingMode = st.mode & 0o777;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }

  const effectiveMode = mode ?? existingMode ?? defaultModeForFile(target);
  const tmpPath = join(dir, `.${basename(target)}.agear-tmp-${process.pid}-${randomBytes(6).toString('hex')}`);
  const fd = openSync(tmpPath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, effectiveMode);
  let closed = false;
  try {
    if (platform !== 'win32') {
      try {
        fchmodSync(fd, effectiveMode);
      } catch {
        // ignore unsupported mode changes
      }
    }
    writeFileSync(fd, content, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    closed = true;

    let lastError = null;
    for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
      try {
        renameSyncImpl(tmpPath, target);
        lastError = null;
        break;
      } catch (err) {
        lastError = err;
        const canRetry = RETRYABLE_RENAME_CODES.has(err?.code) && attempt < retryDelays.length;
        if (!canRetry) break;
        sleepSync(retryDelays[attempt]);
      }
    }
    if (lastError) throw lastError;
  } catch (error) {
    if (!closed) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw error;
  }
}

function ensureOneTimeBackup(targetFile) {
  if (!existsSync(targetFile)) return false;
  const bakPath = `${targetFile}.agear.bak`;
  if (existsSync(bakPath)) return false;
  copyFileSync(targetFile, bakPath);
  return true;
}

function serializeWithMeta(root, { indent = '  ', eol = '\n', trailingNewline = true } = {}) {
  let body = JSON.stringify(root, null, indent);
  if (eol !== '\n') {
    body = body.replace(/\n/gu, eol);
  }
  return trailingNewline ? `${body}${eol}` : body;
}

/**
 * Safely parse a host JSON config file without mutating it.
 * Detects JSONC comments / trailing commas and sibling `.jsonc` files cleanly.
 */
export function readHostJsonSafe(host, targetFile, { jsoncFallbackPath = null } = {}) {
  if (!existsSync(targetFile)) {
    if (jsoncFallbackPath && existsSync(jsoncFallbackPath)) {
      return {
        status: 'skipped-jsonc',
        filePath: jsoncFallbackPath,
        warning: `Skipped ${host} MCP config (JSONC comments unsupported in v1; use plain JSON): ${jsoncFallbackPath}`,
      };
    }
    return {
      status: 'missing',
      filePath: targetFile,
      root: null,
      indent: '  ',
      eol: '\n',
      trailingNewline: true,
    };
  }
  if (targetFile.toLowerCase().endsWith('.jsonc')) {
    return {
      status: 'skipped-jsonc',
      filePath: targetFile,
      warning: `Skipped ${host} MCP config (JSONC comments unsupported in v1; use plain JSON): ${targetFile}`,
    };
  }

  let raw;
  try {
    raw = readFileSync(targetFile, 'utf8');
  } catch (err) {
    return {
      status: 'invalid-json',
      filePath: targetFile,
      warning: `Skipped ${host} MCP config (unreadable file: ${err.message}): ${targetFile}`,
    };
  }

  let rawClean;
  let parsed;
  try {
    rawClean = raw.replace(/^\uFEFF/u, '');
    parsed = JSON.parse(rawClean);
  } catch {
    if (looksLikeJsonc(raw.replace(/^\uFEFF/u, ''))) {
      return {
        status: 'skipped-jsonc',
        filePath: targetFile,
        warning: `Skipped ${host} MCP config (JSONC comments unsupported in v1; use plain JSON): ${targetFile}`,
      };
    }
    return {
      status: 'invalid-json',
      filePath: targetFile,
      warning: `Skipped ${host} MCP config (invalid JSON; fix manually before applying): ${targetFile}`,
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      status: 'invalid-json',
      filePath: targetFile,
      warning: `Skipped ${host} MCP config (expected top-level JSON object): ${targetFile}`,
    };
  }

  const eol = rawClean.includes('\r\n') ? '\r\n' : '\n';
  const trailingNewline = rawClean.endsWith('\n');
  const indentMatch = /^\{\r?\n([ \t]+)"/u.exec(rawClean);
  const indent = indentMatch ? indentMatch[1] : '  ';

  return {
    status: 'ok',
    filePath: targetFile,
    root: parsed,
    indent,
    eol,
    trailingNewline,
  };
}

/**
 * Resolve host configuration file paths and local detection state for the 3 v1 MCP hosts.
 */
export function resolveMcpHostTargets(cfg = {}, opts = {}) {
  const home = userHome();
  const hp = hostPaths();
  const overrides = opts.hostPaths ?? {};

  const claudeFile = overrides.claude
    ? resolve(overrides.claude)
    : process.env.AGEAR_CLAUDE_MCP_CONFIG
      ? resolve(expandHome(process.env.AGEAR_CLAUDE_MCP_CONFIG))
      : join(home, '.claude.json');
  const claudeDir = join(home, '.claude');
  const claudeDirExists = existsSync(claudeFile) || existsSync(claudeDir);

  const cursorFile = overrides.cursor
    ? resolve(overrides.cursor)
    : process.env.AGEAR_CURSOR_MCP_CONFIG
      ? resolve(expandHome(process.env.AGEAR_CURSOR_MCP_CONFIG))
      : join(home, '.cursor', 'mcp.json');
  const cursorDir = join(home, '.cursor');
  const cursorDetected = existsSync(cursorFile) || existsSync(cursorDir);

  const opencodeFile = overrides.opencode ? resolve(overrides.opencode) : hp.opencodeConfig;
  const opencodeJsonc = join(dirname(opencodeFile), 'opencode.jsonc');
  const opencodeDetected = existsSync(opencodeFile)
    || existsSync(opencodeJsonc)
    || existsSync(dirname(opencodeFile))
    || existsSync(join(home, '.opencode'))
    || isHostCliAvailable('opencode');

  const catalog = opts.catalog ?? knownAiTools();
  const inferred = inferSelectedAiTools(cfg, catalog);
  const selectedSet = new Set(Array.isArray(cfg?.tools) && cfg.tools.length > 0 ? cfg.tools : inferred);

  return {
    claude: {
      host: 'claude',
      filePath: claudeFile,
      jsoncFallbackPath: null,
      detected: claudeDirExists,
      selected: selectedSet.has('claude'),
      hasClaudeDir: claudeDirExists,
    },
    cursor: {
      host: 'cursor',
      filePath: cursorFile,
      jsoncFallbackPath: null,
      detected: cursorDetected,
      selected: selectedSet.has('cursor'),
    },
    opencode: {
      host: 'opencode',
      filePath: opencodeFile,
      jsoncFallbackPath: opencodeJsonc,
      detected: opencodeDetected,
      selected: selectedSet.has('opencode'),
    },
  };
}

function isOpenCodeServerEntry(obj) {
  return isPlainObject(obj) && (
    typeof obj.type === 'string'
    || Array.isArray(obj.command)
    || typeof obj.url === 'string'
  );
}

function isOpenCodeNestedServersContainer(mcpObj) {
  return isPlainObject(mcpObj)
    && isPlainObject(mcpObj.servers)
    && !isOpenCodeServerEntry(mcpObj.servers);
}

function getContainer(root, host) {
  if (!isPlainObject(root)) return null;
  if (host === 'opencode') {
    if (isOpenCodeNestedServersContainer(root.mcp)) return root.mcp.servers;
    if (isPlainObject(root.mcp)) return root.mcp;
    return null;
  }
  return isPlainObject(root.mcpServers) ? root.mcpServers : null;
}

function ensureContainer(root, host) {
  if (host === 'opencode') {
    if (isOpenCodeNestedServersContainer(root.mcp)) return root.mcp.servers;
    if (!isPlainObject(root.mcp)) root.mcp = {};
    return root.mcp;
  }
  if (!isPlainObject(root.mcpServers)) root.mcpServers = {};
  return root.mcpServers;
}

function findLedgerFileKey(mcpLedger, targetFile, platform) {
  if (!isPlainObject(mcpLedger)) return null;
  if (Object.hasOwn(mcpLedger, targetFile)) return targetFile;
  for (const existingKey of Object.keys(mcpLedger)) {
    if (samePath(existingKey, targetFile, { platform })) return existingKey;
  }
  return null;
}

function getLedgerEntry(mcpLedger, targetFile, serverId, platform) {
  const fileKey = findLedgerFileKey(mcpLedger, targetFile, platform);
  if (!fileKey) return null;
  const bucket = mcpLedger[fileKey];
  if (!isPlainObject(bucket) || !Object.hasOwn(bucket, serverId)) return null;
  return bucket[serverId];
}

function setLedgerEntry(mcpLedger, targetFile, serverId, record, platform) {
  const existingKey = findLedgerFileKey(mcpLedger, targetFile, platform);
  const fileKey = existingKey ?? resolve(targetFile);
  if (!isPlainObject(mcpLedger[fileKey])) mcpLedger[fileKey] = {};
  mcpLedger[fileKey][serverId] = record;
}

function deleteLedgerEntry(mcpLedger, targetFile, serverId, platform) {
  const fileKey = findLedgerFileKey(mcpLedger, targetFile, platform);
  if (!fileKey || !isPlainObject(mcpLedger[fileKey])) return;
  delete mcpLedger[fileKey][serverId];
  if (Object.keys(mcpLedger[fileKey]).length === 0) {
    delete mcpLedger[fileKey];
  }
}

function cloneMcpLedger(rawMcp) {
  const copy = {};
  if (!isPlainObject(rawMcp)) return copy;
  for (const [fileKey, bucket] of Object.entries(rawMcp)) {
    if (!isPlainObject(bucket)) continue;
    copy[fileKey] = {};
    for (const [serverId, rec] of Object.entries(bucket)) {
      if (isPlainObject(rec)) {
        copy[fileKey][serverId] = { ...rec };
      }
    }
  }
  return copy;
}

/**
 * Render one canonical MCP template into the target host's native JSON entry shape.
 */
export function renderMcpEntryForHost(tpl, host, wrapperOpts = {}) {
  const envVars = Array.isArray(tpl.env) ? tpl.env : [];
  const shouldWrap = tpl.transport === 'stdio' && envVars.length > 0 && tpl.secretDelivery !== 'env-ref';
  const deliveryMode = envVars.length === 0 ? 'none' : (shouldWrap ? 'wrap' : 'env-ref');

  const buildHeaders = () => {
    if (!isPlainObject(tpl.headers) || !Object.keys(tpl.headers).length) return null;
    const out = {};
    for (const [k, v] of Object.entries(tpl.headers)) {
      out[k] = rewriteEnvPlaceholders(v, host);
    }
    return out;
  };

  let entry;
  if (host === 'opencode') {
    if (tpl.transport === 'stdio') {
      if (shouldWrap) {
        const { nodePath, binPath } = resolveAgearWrapperInvocation(wrapperOpts);
        entry = {
          type: 'local',
          command: [nodePath, binPath, 'run', '-p', tpl.envProfile, '--', tpl.command, ...(tpl.args ?? [])],
          enabled: true,
        };
      } else {
        entry = {
          type: 'local',
          command: [tpl.command, ...(tpl.args ?? [])],
          ...(envVars.length > 0
            ? { environment: Object.fromEntries(envVars.map(k => [k, `{env:${k}}`])) }
            : {}),
          enabled: true,
        };
      }
    } else {
      const headers = buildHeaders();
      entry = {
        type: 'remote',
        url: rewriteEnvPlaceholders(tpl.url, 'opencode'),
        ...(headers ? { headers } : {}),
        oauth: Boolean(tpl.oauth ?? false),
        enabled: true,
      };
    }
  } else if (host === 'cursor') {
    if (tpl.transport === 'stdio') {
      if (shouldWrap) {
        const { nodePath, binPath } = resolveAgearWrapperInvocation(wrapperOpts);
        entry = {
          command: nodePath,
          args: [binPath, 'run', '-p', tpl.envProfile, '--', tpl.command, ...(tpl.args ?? [])],
        };
      } else {
        entry = {
          command: tpl.command,
          args: [...(tpl.args ?? [])],
          ...(envVars.length > 0
            ? { env: Object.fromEntries(envVars.map(k => [k, `\${env:${k}}`])) }
            : {}),
        };
      }
    } else {
      const headers = buildHeaders();
      entry = {
        url: rewriteEnvPlaceholders(tpl.url, 'cursor'),
        ...(headers ? { headers } : {}),
      };
    }
  } else {
    // claude
    if (tpl.transport === 'stdio') {
      if (shouldWrap) {
        const { nodePath, binPath } = resolveAgearWrapperInvocation(wrapperOpts);
        entry = {
          command: nodePath,
          args: [binPath, 'run', '-p', tpl.envProfile, '--', tpl.command, ...(tpl.args ?? [])],
        };
      } else {
        entry = {
          command: tpl.command,
          args: [...(tpl.args ?? [])],
          ...(envVars.length > 0
            ? { env: Object.fromEntries(envVars.map(k => [k, `\${${k}}`])) }
            : {}),
        };
      }
    } else {
      const headers = buildHeaders();
      entry = {
        type: 'http',
        url: rewriteEnvPlaceholders(tpl.url, 'claude'),
        ...(headers ? { headers } : {}),
      };
    }
  }

  return {
    entry,
    deliveryMode,
    entryHash: hashMcpEntry(entry),
  };
}

function shouldTargetHost(tpl, host, targetInfo, cfg) {
  if (Array.isArray(tpl.hosts) && tpl.hosts.length > 0) {
    return tpl.hosts.includes(host);
  }
  const hasExplicitTools = Array.isArray(cfg?.tools) && cfg.tools.length > 0;
  const active = hasExplicitTools ? targetInfo.selected : (targetInfo.selected || targetInfo.detected);
  if (!active) return false;
  // Never blindly create ~/.claude.json on machines without Claude Code unless explicitly requested in tpl.hosts.
  if (host === 'claude' && !targetInfo.hasClaudeDir) return false;
  return true;
}

function wrapperOptsFromOpts(opts = {}) {
  return {
    nodePath: opts.wrapperNodePath,
    binPath: opts.wrapperBinPath,
  };
}

function collectMissingEnv(servers, opts = {}) {
  const processEnv = opts.env ?? process.env;
  const lookup = buildEnvLookup({
    env: processEnv,
    secretsFile: opts.secretsFile,
    stderr: opts.stderr,
    platform: opts.platform,
    warnOnLoad: false,
  });
  const missingEnv = [];
  for (const srv of servers) {
    if (!srv.enabled || !Array.isArray(srv.env) || srv.env.length === 0) continue;
    const delivery = srv.transport === 'http'
      ? 'env-ref'
      : (srv.secretDelivery === 'env-ref' ? 'env-ref' : 'wrap');
    if (delivery === 'wrap') {
      const missingKeys = srv.env.filter(key => !lookup.checkKey(key).present);
      if (missingKeys.length > 0) {
        missingEnv.push({
          id: srv.id,
          profile: srv.envProfile ?? `mcp-${srv.id}`,
          delivery: 'wrap',
          missingKeys,
        });
      }
      continue;
    }
    // env-ref (including all HTTP servers) relies strictly on the host process environment,
    // NOT ~/.config/agear/secrets.env.
    const missingKeys = srv.env.filter(key => !(processEnv[key] !== undefined && String(processEnv[key]).trim().length > 0));
    if (missingKeys.length > 0) {
      const inSecretsOnly = missingKeys.filter(key => lookup.checkKey(key).source === 'configured');
      missingEnv.push({
        id: srv.id,
        profile: srv.envProfile ?? `mcp-${srv.id}`,
        delivery: 'env-ref',
        missingKeys,
        ...(inSecretsOnly.length ? { inSecretsOnly } : {}),
      });
    }
  }
  return missingEnv;
}

/**
 * Inspect repo MCP templates against local host configs, ledger ownership, and env readiness.
 * Never returns plaintext secret values.
 */
export function inspectMcp(repoPath, cfg = {}, ledger = {}, opts = {}) {
  const platform = opts.platform ?? process.platform;
  const targets = resolveMcpHostTargets(cfg, opts);
  const discovered = discoverRepoMcpServers(repoPath);
  const invalidTemplates = discovered.invalid;
  let servers = discovered.servers;
  if (Array.isArray(opts.extraTemplates) && opts.extraTemplates.length > 0) {
    const byId = new Map(servers.map(s => [s.id, s]));
    for (const extra of opts.extraTemplates) {
      if (extra?.id) byId.set(extra.id, extra);
    }
    servers = [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  const mcpLedger = isPlainObject(ledger?.mcp) ? ledger.mcp : {};
  const wrapperOpts = wrapperOptsFromOpts(opts);
  const hostOrder = opts.onlyHost ? [opts.onlyHost] : MCP_HOSTS;
  const hostReadCache = new Map();
  const warnings = [];
  const warningSet = new Set();
  const addWarning = (msg) => {
    if (!msg || warningSet.has(msg)) return;
    warningSet.add(msg);
    warnings.push(msg);
  };

  const readHost = (host) => {
    if (hostReadCache.has(host)) return hostReadCache.get(host);
    const info = targets[host];
    const doc = readHostJsonSafe(host, info.filePath, { jsoncFallbackPath: info.jsoncFallbackPath });
    hostReadCache.set(host, doc);
    return doc;
  };

  const hostReports = {};
  for (const host of hostOrder) {
    hostReports[host] = {
      host,
      filePath: targets[host].filePath,
      detected: targets[host].detected,
      selected: targets[host].selected,
      items: [],
    };
  }

  const expectedByFileKey = new Map();
  const markExpected = (filePath, id) => {
    const k = pathKey(filePath, { platform });
    if (!expectedByFileKey.has(k)) expectedByFileKey.set(k, new Set());
    expectedByFileKey.get(k).add(id);
  };

  for (const tpl of servers) {
    for (const host of hostOrder) {
      const targetInfo = targets[host];
      if (!shouldTargetHost(tpl, host, targetInfo, cfg)) continue;
      if (!tpl.enabled) {
        hostReports[host].items.push({
          host,
          id: tpl.id,
          status: 'disabled',
          filePath: targetInfo.filePath,
        });
        continue;
      }

      markExpected(targetInfo.filePath, tpl.id);
      const doc = readHost(host);
      if (doc.status === 'skipped-jsonc' || doc.status === 'invalid-json') {
        addWarning(doc.warning);
        hostReports[host].items.push({
          host,
          id: tpl.id,
          status: doc.status,
          filePath: doc.filePath,
          warning: doc.warning,
        });
        continue;
      }

      const rendered = renderMcpEntryForHost(tpl, host, wrapperOpts);
      const container = doc.status === 'ok' ? getContainer(doc.root, host) : null;
      const hasOnDisk = Boolean(container && Object.hasOwn(container, tpl.id));
      const recorded = getLedgerEntry(mcpLedger, targetInfo.filePath, tpl.id, platform);

      if (!hasOnDisk) {
        hostReports[host].items.push({
          host,
          id: tpl.id,
          status: 'needs-apply',
          filePath: targetInfo.filePath,
          deliveryMode: rendered.deliveryMode,
          entry: rendered.entry,
          entryHash: rendered.entryHash,
        });
        continue;
      }

      const diskHash = hashMcpEntry(container[tpl.id]);
      if (recorded) {
        if (diskHash !== recorded.entryHash) {
          hostReports[host].items.push({
            host,
            id: tpl.id,
            status: 'mcp-modified',
            filePath: targetInfo.filePath,
            deliveryMode: rendered.deliveryMode,
            entry: rendered.entry,
            entryHash: rendered.entryHash,
            diskHash,
            recordedHash: recorded.entryHash,
          });
        } else if (diskHash === rendered.entryHash) {
          hostReports[host].items.push({
            host,
            id: tpl.id,
            status: 'synced',
            filePath: targetInfo.filePath,
            deliveryMode: rendered.deliveryMode,
            entryHash: rendered.entryHash,
          });
        } else {
          hostReports[host].items.push({
            host,
            id: tpl.id,
            status: 'needs-update',
            filePath: targetInfo.filePath,
            deliveryMode: rendered.deliveryMode,
            entry: rendered.entry,
            entryHash: rendered.entryHash,
            diskHash,
            recordedHash: recorded.entryHash,
          });
        }
      } else if (diskHash === rendered.entryHash) {
        hostReports[host].items.push({
          host,
          id: tpl.id,
          status: 'synced',
          filePath: targetInfo.filePath,
          deliveryMode: rendered.deliveryMode,
          entryHash: rendered.entryHash,
          adoptLedger: true,
        });
      } else {
        hostReports[host].items.push({
          host,
          id: tpl.id,
          status: 'mcp-conflict',
          filePath: targetInfo.filePath,
          deliveryMode: rendered.deliveryMode,
          entry: rendered.entry,
          entryHash: rendered.entryHash,
          diskHash,
        });
      }
    }
  }

  // Inspect ledger entries no longer expected (deleted or disabled templates, or host deselected)
  const stale = [];
  for (const [filePath, bucket] of Object.entries(mcpLedger)) {
    if (!isPlainObject(bucket)) continue;
    const expectedIds = expectedByFileKey.get(pathKey(filePath, { platform })) ?? new Set();
    for (const [serverId, rec] of Object.entries(bucket)) {
      if (expectedIds.has(serverId)) continue;
      const host = rec?.adapter && MCP_HOSTS.includes(rec.adapter) ? rec.adapter : 'claude';
      if (opts.onlyHost && host !== opts.onlyHost) continue;
      const doc = hostReadCache.get(host) && samePath(targets[host].filePath, filePath, { platform })
        ? hostReadCache.get(host)
        : readHostJsonSafe(host, filePath, { jsoncFallbackPath: targets[host]?.jsoncFallbackPath ?? null });
      if (doc.status === 'skipped-jsonc' || doc.status === 'invalid-json') {
        addWarning(doc.warning);
        stale.push({ host, id: serverId, filePath: doc.filePath, status: doc.status, warning: doc.warning });
        continue;
      }
      const container = doc.status === 'ok' ? getContainer(doc.root, host) : null;
      const hasOnDisk = Boolean(container && Object.hasOwn(container, serverId));
      if (!hasOnDisk) {
        stale.push({ host, id: serverId, filePath, status: 'ledger-orphan' });
        continue;
      }
      const diskHash = hashMcpEntry(container[serverId]);
      if (diskHash === rec.entryHash) {
        stale.push({ host, id: serverId, filePath, status: 'stale-removed', recordedHash: rec.entryHash });
      } else {
        stale.push({ host, id: serverId, filePath, status: 'stale-modified', recordedHash: rec.entryHash, diskHash });
      }
    }
  }

  const missingEnv = collectMissingEnv(servers, opts);
  const allHostItems = Object.values(hostReports).flatMap(r => r.items);
  const conflicts = [];
  for (const item of allHostItems) {
    if (item.status !== 'mcp-modified' && item.status !== 'mcp-conflict') continue;
    const hint = item.status === 'mcp-modified'
      ? 'Locally modified managed MCP entry preserved (pass --force to overwrite)'
      : 'Existing unmanaged MCP entry preserved (pass --force to overwrite)';
    conflicts.push({
      id: `mcp:${item.host}/${item.id}`,
      kind: item.status,
      host: item.host,
      itemId: item.id,
      filePath: item.filePath,
      localPaths: [item.filePath],
      hint,
    });
  }
  for (const item of stale) {
    if (item.status !== 'stale-modified') continue;
    const hint = 'Locally modified removed MCP entry preserved (pass --force to remove)';
    conflicts.push({
      id: `mcp:${item.host}/${item.id}`,
      kind: 'mcp-modified',
      host: item.host,
      itemId: item.id,
      filePath: item.filePath,
      localPaths: [item.filePath],
      hint,
    });
  }
  const hasConflicts = conflicts.length > 0;
  const hasPending = allHostItems.some(i => i.status === 'needs-apply' || i.status === 'needs-update' || i.adoptLedger)
    || stale.some(i => i.status === 'stale-removed' || i.status === 'ledger-orphan');

  return {
    servers,
    hosts: hostReports,
    stale,
    conflicts,
    warnings,
    invalidTemplates,
    missingEnv,
    hasConflicts,
    hasPending,
  };
}

function applyFileMutations(host, filePath, mutations, { jsoncFallbackPath, force, platform, ledgerRef, renameSyncImpl, retryDelays }) {
  // Anti-race re-read right before writing
  const fresh = readHostJsonSafe(host, filePath, { jsoncFallbackPath });
  if (fresh.status === 'skipped-jsonc' || fresh.status === 'invalid-json') {
    return { skipped: true, warning: fresh.warning, status: fresh.status, applied: [], protected: [] };
  }

  const root = fresh.status === 'ok' ? fresh.root : {};
  const meta = { indent: fresh.indent, eol: fresh.eol, trailingNewline: fresh.trailingNewline };
  let dirty = false;
  const applied = [];
  const protectedItems = [];

  for (const mut of mutations) {
    const container = mut.op === 'delete' ? getContainer(root, host) : ensureContainer(root, host);
    const hasOnDisk = Boolean(container && Object.hasOwn(container, mut.id));

    if (mut.op === 'set') {
      const recorded = getLedgerEntry(ledgerRef, filePath, mut.id, platform);
      if (hasOnDisk && !force) {
        const currentHash = hashMcpEntry(container[mut.id]);
        if (recorded && currentHash !== recorded.entryHash) {
          protectedItems.push({ ...mut, action: 'mcp-modified' });
          continue;
        }
        if (!recorded && currentHash !== mut.entryHash) {
          protectedItems.push({ ...mut, action: 'mcp-conflict' });
          continue;
        }
      }
      if (!hasOnDisk || hashMcpEntry(container[mut.id]) !== mut.entryHash) {
        container[mut.id] = mut.entry;
        dirty = true;
      }
      setLedgerEntry(ledgerRef, filePath, mut.id, {
        entryHash: mut.entryHash,
        adapter: host,
        deliveryMode: mut.deliveryMode,
        managedAt: new Date().toISOString(),
      }, platform);
      applied.push(mut);
    } else if (mut.op === 'delete') {
      const recorded = getLedgerEntry(ledgerRef, filePath, mut.id, platform);
      if (!hasOnDisk) {
        deleteLedgerEntry(ledgerRef, filePath, mut.id, platform);
        applied.push(mut);
        continue;
      }
      const currentHash = hashMcpEntry(container[mut.id]);
      if (!force && recorded && currentHash !== recorded.entryHash) {
        protectedItems.push({ ...mut, action: 'stale-modified' });
        continue;
      }
      delete container[mut.id];
      dirty = true;
      deleteLedgerEntry(ledgerRef, filePath, mut.id, platform);
      applied.push(mut);
    }
  }

  if (dirty) {
    ensureOneTimeBackup(filePath);
    const serialized = serializeWithMeta(root, meta);
    writeFileAtomicSafe(filePath, serialized, {
      renameSyncImpl,
      retryDelays,
      platform,
    });
  }

  return { skipped: false, warning: null, applied, protected: protectedItems };
}

/**
 * Surgically project canonical MCP templates onto Claude Code, Cursor, and OpenCode configs.
 */
export function applyMcp(repoPath, cfg = {}, ledger = {}, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const prune = opts.prune !== false;
  const force = Boolean(opts.force);
  const platform = opts.platform ?? process.platform;
  const inspected = inspectMcp(repoPath, cfg, ledger, opts);
  const targets = resolveMcpHostTargets(cfg, opts);
  const nextMcp = cloneMcpLedger(ledger?.mcp);
  const actions = [];
  const conflicts = [];
  const warnings = [...inspected.warnings];
  const warningSet = new Set(warnings);
  const addWarning = (w) => {
    if (!w || warningSet.has(w)) return;
    warningSet.add(w);
    warnings.push(w);
  };

  const mutationsByFile = new Map();
  const queueMutation = (host, filePath, mut) => {
    const key = `${host}\0${pathKey(filePath, { platform })}`;
    if (!mutationsByFile.has(key)) {
      mutationsByFile.set(key, {
        host,
        filePath,
        jsoncFallbackPath: targets[host]?.jsoncFallbackPath ?? null,
        mutations: [],
      });
    }
    mutationsByFile.get(key).mutations.push(mut);
  };

  for (const [host, report] of Object.entries(inspected.hosts)) {
    for (const item of report.items) {
      if (item.status === 'skipped-jsonc' || item.status === 'invalid-json') {
        actions.push({ host, id: item.id, action: item.status, filePath: item.filePath, hint: item.warning });
      } else if (item.status === 'needs-apply') {
        if (dryRun) {
          actions.push({ host, id: item.id, action: 'add', filePath: item.filePath });
        } else {
          queueMutation(host, item.filePath, {
            op: 'set',
            id: item.id,
            action: 'add',
            entry: item.entry,
            entryHash: item.entryHash,
            deliveryMode: item.deliveryMode,
          });
        }
      } else if (item.status === 'needs-update') {
        if (dryRun) {
          actions.push({ host, id: item.id, action: 'update', filePath: item.filePath });
        } else {
          queueMutation(host, item.filePath, {
            op: 'set',
            id: item.id,
            action: 'update',
            entry: item.entry,
            entryHash: item.entryHash,
            deliveryMode: item.deliveryMode,
          });
        }
      } else if (item.status === 'synced' && item.adoptLedger && !dryRun) {
        setLedgerEntry(nextMcp, item.filePath, item.id, {
          entryHash: item.entryHash,
          adapter: host,
          deliveryMode: item.deliveryMode,
          managedAt: new Date().toISOString(),
        }, platform);
      } else if (item.status === 'mcp-modified' || item.status === 'mcp-conflict') {
        if (force) {
          if (dryRun) {
            actions.push({ host, id: item.id, action: 'force-update', filePath: item.filePath });
          } else {
            queueMutation(host, item.filePath, {
              op: 'set',
              id: item.id,
              action: 'force-update',
              entry: item.entry,
              entryHash: item.entryHash,
              deliveryMode: item.deliveryMode,
            });
          }
        } else {
          const hint = item.status === 'mcp-modified'
            ? 'Locally modified managed MCP entry preserved (pass --force to overwrite)'
            : 'Existing unmanaged MCP entry preserved (pass --force to overwrite)';
          actions.push({ host, id: item.id, action: item.status, filePath: item.filePath, hint });
          conflicts.push({
            id: `mcp:${host}/${item.id}`,
            kind: item.status,
            host,
            itemId: item.id,
            filePath: item.filePath,
            hint,
          });
        }
      }
    }
  }

  for (const item of inspected.stale) {
    if (item.status === 'ledger-orphan') {
      if (!dryRun) deleteLedgerEntry(nextMcp, item.filePath, item.id, platform);
    } else if (item.status === 'stale-removed') {
      if (!prune) {
        actions.push({ host: item.host, id: item.id, action: 'stale-kept', filePath: item.filePath });
      } else if (dryRun) {
        actions.push({ host: item.host, id: item.id, action: 'prune', filePath: item.filePath });
      } else {
        queueMutation(item.host, item.filePath, {
          op: 'delete',
          id: item.id,
          action: 'prune',
        });
      }
    } else if (item.status === 'stale-modified') {
      if (prune && force) {
        if (dryRun) {
          actions.push({ host: item.host, id: item.id, action: 'prune', filePath: item.filePath });
        } else {
          queueMutation(item.host, item.filePath, {
            op: 'delete',
            id: item.id,
            action: 'prune',
          });
        }
      } else {
        const hint = 'Locally modified removed MCP entry preserved (pass --force to remove)';
        actions.push({ host: item.host, id: item.id, action: 'mcp-modified', filePath: item.filePath, hint });
        conflicts.push({
          id: `mcp:${item.host}/${item.id}`,
          kind: 'mcp-modified',
          host: item.host,
          itemId: item.id,
          filePath: item.filePath,
          hint,
        });
      }
    }
  }

  if (!dryRun) {
    for (const group of mutationsByFile.values()) {
      const res = applyFileMutations(group.host, group.filePath, group.mutations, {
        jsoncFallbackPath: group.jsoncFallbackPath,
        force,
        platform,
        ledgerRef: nextMcp,
        renameSyncImpl: opts.renameSyncImpl,
        retryDelays: opts.retryDelays,
      });
      if (res.skipped) {
        addWarning(res.warning);
        for (const mut of group.mutations) {
          actions.push({ host: group.host, id: mut.id, action: res.status, filePath: group.filePath, hint: res.warning });
        }
        continue;
      }
      for (const mut of res.applied) {
        actions.push({ host: group.host, id: mut.id, action: mut.action, filePath: group.filePath });
      }
      for (const prot of res.protected) {
        const hint = prot.action === 'mcp-conflict'
          ? 'Existing unmanaged MCP entry preserved (pass --force to overwrite)'
          : 'Locally modified MCP entry preserved (pass --force to overwrite)';
        actions.push({ host: group.host, id: prot.id, action: 'mcp-modified', filePath: group.filePath, hint });
        conflicts.push({
          id: `mcp:${group.host}/${prot.id}`,
          kind: prot.action,
          host: group.host,
          itemId: prot.id,
          filePath: group.filePath,
          hint,
        });
      }
    }
  }

  return {
    actions,
    nextMcp,
    warnings,
    conflicts,
    missingEnv: inspected.missingEnv,
    invalidTemplates: inspected.invalidTemplates,
    inspected,
  };
}

/**
 * Remove one MCP server entry from every ledger-tracked host config file safely.
 * Protects locally modified entries (`mcp-modified`) unless `force: true`.
 */
export function removeMcpFromHosts(serverId, cfg = {}, ledger = {}, {
  dryRun = false,
  force = false,
  platform = process.platform,
  renameSyncImpl,
  retryDelays,
  hostPaths: hostPathOverrides,
} = {}) {
  const targets = resolveMcpHostTargets(cfg, { hostPaths: hostPathOverrides });
  const nextMcp = cloneMcpLedger(ledger?.mcp);
  const actions = [];
  const warnings = [];
  const protectedHosts = [];

  for (const [filePath, bucket] of Object.entries(nextMcp)) {
    if (!isPlainObject(bucket) || !Object.hasOwn(bucket, serverId)) continue;
    const rec = bucket[serverId];
    const host = rec?.adapter && MCP_HOSTS.includes(rec.adapter) ? rec.adapter : 'claude';
    const doc = readHostJsonSafe(host, filePath, { jsoncFallbackPath: targets[host]?.jsoncFallbackPath ?? null });
    if (doc.status === 'skipped-jsonc' || doc.status === 'invalid-json') {
      warnings.push(doc.warning);
      actions.push({ host, id: serverId, action: doc.status, filePath: doc.filePath, hint: doc.warning });
      continue;
    }

    const container = doc.status === 'ok' ? getContainer(doc.root, host) : null;
    const hasOnDisk = Boolean(container && Object.hasOwn(container, serverId));
    if (!hasOnDisk) {
      if (!dryRun) deleteLedgerEntry(nextMcp, filePath, serverId, platform);
      actions.push({ host, id: serverId, action: 'ledger-orphan', filePath });
      continue;
    }

    const diskHash = hashMcpEntry(container[serverId]);
    if (!force && diskHash !== rec.entryHash) {
      const hint = 'Locally modified MCP entry preserved (pass --force to remove from host)';
      protectedHosts.push({ host, filePath, id: serverId });
      actions.push({ host, id: serverId, action: 'mcp-modified', filePath, hint });
      if (!dryRun) {
        // Release ledger ownership since the repo template is being removed while keeping local edits.
        deleteLedgerEntry(nextMcp, filePath, serverId, platform);
      }
      continue;
    }

    if (dryRun) {
      actions.push({ host, id: serverId, action: 'remove', filePath });
      continue;
    }

    const res = applyFileMutations(host, filePath, [{ op: 'delete', id: serverId, action: 'remove' }], {
      jsoncFallbackPath: targets[host]?.jsoncFallbackPath ?? null,
      force,
      platform,
      ledgerRef: nextMcp,
      renameSyncImpl,
      retryDelays,
    });
    if (res.skipped) {
      warnings.push(res.warning);
      actions.push({ host, id: serverId, action: res.status, filePath, hint: res.warning });
      continue;
    }
    for (const mut of res.applied) {
      actions.push({ host, id: mut.id, action: 'remove', filePath });
    }
    for (const prot of res.protected) {
      protectedHosts.push({ host, filePath, id: serverId });
      actions.push({
        host,
        id: prot.id,
        action: 'mcp-modified',
        filePath,
        hint: 'Locally modified MCP entry preserved (pass --force to remove from host)',
      });
      deleteLedgerEntry(nextMcp, filePath, serverId, platform);
    }
  }

  return { actions, nextMcp, warnings, protectedHosts };
}

function toEnvVarSegment(raw) {
  return String(raw ?? '')
    .trim()
    .replace(/[^A-Za-z0-9]+/gu, '_')
    .replace(/^_+|_+$/gu, '')
    .toUpperCase() || 'SECRET';
}

function parseCliHeaderArgWithSep(raw) {
  const str = String(raw ?? '');
  const colonIdx = str.indexOf(':');
  const eqIdx = str.indexOf('=');
  if (colonIdx > 0 && (eqIdx === -1 || colonIdx < eqIdx)) {
    const rawAfter = str.slice(colonIdx + 1);
    const leadingWs = rawAfter.match(/^\s*/u)?.[0] ?? '';
    return {
      name: str.slice(0, colonIdx).trim(),
      sep: `:${leadingWs}`,
      value: rawAfter.trim(),
    };
  }
  if (eqIdx > 0) {
    return {
      name: str.slice(0, eqIdx).trim(),
      sep: '=',
      value: str.slice(eqIdx + 1).trim(),
    };
  }
  return { name: '', sep: '', value: str.trim() };
}

function isLikelyPathOrScope(tok) {
  return /^(?:[./~]|@[^/]+\/|[A-Za-z]:[\\/])/u.test(tok) || /\.(?:mjs|cjs|js|ts|json|jsonc|py|sh|exe|cmd)$/iu.test(tok);
}

function redactFallbackString(raw, serverId, suggestions, fieldLabel) {
  let out = String(raw ?? '');
  if (!out || ALREADY_PLACEHOLDER_RE.test(out.trim())) return out;

  // Preserve placeholders while running fallback redaction
  const placeholders = [];
  out = out.replace(ANY_PLACEHOLDER_GLOBAL_RE, (m) => {
    const idx = placeholders.push(m) - 1;
    return `__AGEAR_PH_${idx}__`;
  });

  // Arbitrary-scheme URIs with embedded credentials
  ANY_SCHEME_CREDENTIALS_RE.lastIndex = 0;
  if (ANY_SCHEME_CREDENTIALS_RE.test(out)) {
    out = out.replace(ANY_SCHEME_CREDENTIALS_RE, '$1***@$4');
    const varName = `${toEnvVarSegment(serverId)}_URL_CREDENTIALS`;
    suggestions?.push({ field: fieldLabel, suggestedVar: varName, placeholder: `\${${varName}}` });
  }

  // Known secret patterns from core safety scanner
  const secretMasked = redactDetectedSecrets(out);
  if (secretMasked !== out) {
    out = secretMasked.replace(/\[REDACTED:[^\]]+\]/gu, '<REDACTED>');
    const varName = `${toEnvVarSegment(serverId)}_SECRET`;
    suggestions?.push({ field: fieldLabel, suggestedVar: varName, placeholder: `\${${varName}}` });
  }

  // Inline auth scheme followed by literal token
  out = out.replace(/\b(Bearer|Basic|Token|ApiKey|Digest)\s+(?!__AGEAR_PH_\d+__|<REDACTED>)(\S+)/giu, (_, scheme) => {
    const varName = `${toEnvVarSegment(serverId)}_${toEnvVarSegment(scheme)}`;
    suggestions?.push({ field: fieldLabel, suggestedVar: varName, placeholder: `${scheme} \${${varName}}` });
    return `${scheme} <REDACTED>`;
  });

  // Standalone high-entropy tokens (skip file paths, URLs already masked, npm scoped package names, placeholders)
  out = out.replace(/\S+/gu, (tok) => {
    if (tok === '<REDACTED>' || tok.includes('__AGEAR_PH_') || tok.includes('://') || isLikelyPathOrScope(tok)) {
      return tok;
    }
    const eqPos = tok.indexOf('=');
    if (eqPos > 0) {
      const k = tok.slice(0, eqPos);
      const v = tok.slice(eqPos + 1);
      if (v && !v.includes('__AGEAR_PH_') && !isLikelyPathOrScope(v) && isHighEntropyHeaderToken(v)) {
        const varName = `${toEnvVarSegment(serverId)}_${toEnvVarSegment(k.replace(/^-+/u, ''))}`;
        suggestions?.push({ field: fieldLabel, suggestedVar: varName, placeholder: `\${${varName}}` });
        return `${k}=<REDACTED>`;
      }
      return tok;
    }
    if (isHighEntropyHeaderToken(tok)) {
      const varName = `${toEnvVarSegment(serverId)}_SECRET`;
      suggestions?.push({ field: fieldLabel, suggestedVar: varName, placeholder: `\${${varName}}` });
      return '<REDACTED>';
    }
    return tok;
  });

  return out.replace(/__AGEAR_PH_(\d+)__/gu, (_, idx) => placeholders[Number(idx)] ?? '');
}

function redactSecretArgs(args, serverId) {
  if (!Array.isArray(args)) return { args: [], suggestions: [] };
  const redacted = [];
  const suggestions = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (typeof arg !== 'string') {
      redacted.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0) {
      const flag = arg.slice(0, eqIdx);
      const val = arg.slice(eqIdx + 1);
      if (HEADER_CLI_FLAG_RE.test(flag)) {
        const hdr = parseCliHeaderArgWithSep(val);
        if (hdr.name) {
          const res = redactHeaderValue(hdr.name, hdr.value, serverId);
          redacted.push(`${flag}=${hdr.name}${hdr.sep}${res.value}`);
          if (res.suggestion) suggestions.push({ ...res.suggestion, field: `args[${i}]` });
        } else {
          const res = redactHeaderValue('Authorization', val, serverId);
          redacted.push(`${flag}=${res.value}`);
          if (res.suggestion) suggestions.push({ ...res.suggestion, field: `args[${i}]` });
        }
        continue;
      }
      if (SECRET_CLI_FLAG_RE.test(flag) && val && !ALREADY_PLACEHOLDER_RE.test(val.trim())) {
        const varName = `${toEnvVarSegment(serverId)}_${toEnvVarSegment(flag.replace(/^-+/u, ''))}`;
        redacted.push(`${flag}=<REDACTED>`);
        suggestions.push({ field: `args[${i}]`, suggestedVar: varName, placeholder: `\${${varName}}` });
        continue;
      }
      if (val.includes('://')) {
        const u = redactUrlSecrets(val, serverId, `args[${i}]`);
        redacted.push(`${flag}=${redactFallbackString(u.url, serverId, suggestions, `args[${i}]`)}`);
        suggestions.push(...u.suggestions);
        continue;
      }
    } else if (HEADER_CLI_FLAG_RE.test(arg) && i + 1 < args.length) {
      const nextVal = String(args[i + 1] ?? '');
      redacted.push(arg);
      const hdr = parseCliHeaderArgWithSep(nextVal);
      if (hdr.name) {
        const res = redactHeaderValue(hdr.name, hdr.value, serverId);
        redacted.push(`${hdr.name}${hdr.sep}${res.value}`);
        if (res.suggestion) suggestions.push({ ...res.suggestion, field: `args[${i + 1}]` });
      } else {
        const res = redactHeaderValue('Authorization', nextVal, serverId);
        redacted.push(res.value);
        if (res.suggestion) suggestions.push({ ...res.suggestion, field: `args[${i + 1}]` });
      }
      i += 1;
      continue;
    } else if (SECRET_CLI_FLAG_RE.test(arg) && i + 1 < args.length) {
      const nextVal = String(args[i + 1] ?? '');
      redacted.push(arg);
      if (nextVal && !ALREADY_PLACEHOLDER_RE.test(nextVal.trim())) {
        const varName = `${toEnvVarSegment(serverId)}_${toEnvVarSegment(arg.replace(/^-+/u, ''))}`;
        redacted.push('<REDACTED>');
        suggestions.push({ field: `args[${i + 1}]`, suggestedVar: varName, placeholder: `\${${varName}}` });
      } else {
        redacted.push(nextVal);
      }
      i += 1;
      continue;
    }
    if (arg.includes('://')) {
      const u = redactUrlSecrets(arg, serverId, `args[${i}]`);
      redacted.push(redactFallbackString(u.url, serverId, suggestions, `args[${i}]`));
      suggestions.push(...u.suggestions);
      continue;
    }
    redacted.push(redactFallbackString(arg, serverId, suggestions, `args[${i}]`));
  }
  return { args: redacted, suggestions };
}

function isHighEntropyHeaderToken(token) {
  const tok = String(token ?? '').trim();
  if (tok.length < 20) return false;
  if (/^[a-z0-9.+-]+\/[a-z0-9.+-]+(?:;\s*[a-z0-9._=-]+)?$/iu.test(tok)) return false;
  if (/^\d+(?:\.\d+)*$/u.test(tok)) return false;
  if (/^[0-9a-f]{24,}$/iu.test(tok)) return true;
  const classes = (/[a-z]/u.test(tok) ? 1 : 0) + (/[A-Z]/u.test(tok) ? 1 : 0) + (/\d/u.test(tok) ? 1 : 0);
  if (classes < 2) return false;
  const counts = new Map();
  for (const ch of tok) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const c of counts.values()) {
    const p = c / tok.length;
    h -= p * Math.log2(p);
  }
  return tok.length >= 24 && /^[A-Za-z0-9+/=_-]+$/u.test(tok) ? h >= 3.2 : h >= 3.5;
}

function redactHeaderValue(headerName, value, serverId) {
  const str = String(value ?? '');
  if (!str) return { value: '', suggestion: null };
  ANY_PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
  const residual = str.replace(ANY_PLACEHOLDER_GLOBAL_RE, '');
  const isSensitive = SENSITIVE_HEADER_RE.test(headerName);
  const startScheme = AUTH_SCHEME_PREFIX_RE.exec(str) ?? AUTH_SCHEME_PREFIX_RE.exec(residual.trimStart());
  const residualScheme = AUTH_SCHEME_ANY_RE.exec(residual);
  const varHint = `${toEnvVarSegment(serverId)}_${toEnvVarSegment(headerName)}`;

  if (isSensitive) {
    const cleaned = residual.replace(/\b(?:Bearer|Basic|Token|ApiKey|Digest)\b/giu, '').replace(/[\s:=,;]+/gu, '');
    if (!cleaned) {
      return { value: str, suggestion: null };
    }
    const prefix = startScheme ? `${startScheme[1]} ` : (residualScheme ? `${residualScheme[1]} ` : '');
    return {
      value: `${prefix}<REDACTED>`,
      suggestion: { field: `headers.${headerName}`, suggestedVar: varHint, placeholder: `${prefix}\${${varHint}}` },
    };
  }
  if (residualScheme) {
    const prefix = `${(startScheme ?? residualScheme)[1]} `;
    return {
      value: `${prefix}<REDACTED>`,
      suggestion: { field: `headers.${headerName}`, suggestedVar: varHint, placeholder: `${prefix}\${${varHint}}` },
    };
  }
  if (redactDetectedSecrets(residual) !== residual || residual.split(/[\s,;]+/u).filter(Boolean).some(isHighEntropyHeaderToken)) {
    return {
      value: '<REDACTED>',
      suggestion: { field: `headers.${headerName}`, suggestedVar: varHint, placeholder: `\${${varHint}}` },
    };
  }
  return { value: str, suggestion: null };
}

function redactUrlSecrets(rawUrl, serverId, fieldPrefix = 'url') {
  const suggestions = [];
  const input = String(rawUrl ?? '');
  const placeholders = [];
  const maskedPlaceholders = input.replace(ANY_PLACEHOLDER_GLOBAL_RE, (m) => {
    const idx = placeholders.push(m) - 1;
    return `__AGEAR_PH_${idx}__`;
  });
  const restorePlaceholders = (s) => s.replace(/__AGEAR_PH_(\d+)__/gu, (_, idx) => placeholders[Number(idx)] ?? '');

  let displayUrl = maskedPlaceholders;
  try {
    const parsed = new URL(maskedPlaceholders);
    let changed = false;
    const rawUser = parsed.username.replace(/__AGEAR_PH_\d+__/gu, '').trim();
    const rawPass = parsed.password.replace(/__AGEAR_PH_\d+__/gu, '').trim();
    if (rawUser || rawPass) {
      parsed.username = '***';
      parsed.password = '';
      changed = true;
      const varName = `${toEnvVarSegment(serverId)}_URL_CREDENTIALS`;
      suggestions.push({ field: `${fieldPrefix}.credentials`, suggestedVar: varName, placeholder: `\${${varName}}` });
    }
    for (const [param, val] of [...parsed.searchParams.entries()]) {
      if (!SENSITIVE_QUERY_PARAM_RE.test(param)) continue;
      if (!val.replace(/__AGEAR_PH_\d+__/gu, '').trim()) continue;
      parsed.searchParams.set(param, '<REDACTED>');
      changed = true;
      const varName = `${toEnvVarSegment(serverId)}_${toEnvVarSegment(param)}`;
      suggestions.push({ field: `${fieldPrefix}.query.${param}`, suggestedVar: varName, placeholder: `\${${varName}}` });
    }
    if (changed) {
      displayUrl = parsed.toString().replaceAll(encodeURIComponent('<REDACTED>'), '<REDACTED>');
    }
  } catch {
    ANY_SCHEME_CREDENTIALS_RE.lastIndex = 0;
    if (ANY_SCHEME_CREDENTIALS_RE.test(maskedPlaceholders)) {
      displayUrl = maskedPlaceholders.replace(ANY_SCHEME_CREDENTIALS_RE, '$1***@$4');
      const varName = `${toEnvVarSegment(serverId)}_URL_CREDENTIALS`;
      suggestions.push({ field: `${fieldPrefix}.credentials`, suggestedVar: varName, placeholder: `\${${varName}}` });
    }
  }
  const restored = restorePlaceholders(displayUrl);
  return { url: restored, suggestions };
}

function summarizeDiscoveredServer(host, serverId, rawEntry) {
  if (!isPlainObject(rawEntry)) {
    return { host, id: serverId, transport: 'unknown', preview: {}, suggestions: [] };
  }
  const suggestions = [];
  const preview = {};
  let transport = 'stdio';

  if (host === 'opencode') {
    if (rawEntry.type === 'remote' || typeof rawEntry.url === 'string') {
      transport = 'http';
      const u = redactUrlSecrets(rawEntry.url, serverId);
      preview.url = redactFallbackString(u.url, serverId, suggestions, 'url');
      suggestions.push(...u.suggestions);
    } else {
      transport = 'stdio';
      const cmdArr = Array.isArray(rawEntry.command) ? rawEntry.command : [];
      preview.command = redactFallbackString(cmdArr[0] ?? '', serverId, suggestions, 'command');
      if (cmdArr.length > 1) {
        const a = redactSecretArgs(cmdArr.slice(1), serverId);
        preview.args = a.args;
        suggestions.push(...a.suggestions);
      }
    }
  } else if (typeof rawEntry.url === 'string' && !rawEntry.command) {
    transport = rawEntry.type === 'sse' ? 'sse' : 'http';
    const u = redactUrlSecrets(rawEntry.url, serverId);
    preview.url = redactFallbackString(u.url, serverId, suggestions, 'url');
    suggestions.push(...u.suggestions);
  } else {
    transport = 'stdio';
    preview.command = redactFallbackString(
      typeof rawEntry.command === 'string' ? rawEntry.command : '',
      serverId,
      suggestions,
      'command',
    );
    if (Array.isArray(rawEntry.args)) {
      const a = redactSecretArgs(rawEntry.args, serverId);
      preview.args = a.args;
      suggestions.push(...a.suggestions);
    }
  }

  const envObj = host === 'opencode' ? rawEntry.environment : rawEntry.env;
  if (isPlainObject(envObj)) {
    const redactedEnv = {};
    for (const [k, v] of Object.entries(envObj)) {
      const strVal = typeof v === 'string' ? v : '';
      if (ALREADY_PLACEHOLDER_RE.test(strVal.trim())) {
        redactedEnv[k] = strVal;
      } else {
        redactedEnv[k] = '<REDACTED>';
        const varName = toEnvVarSegment(k);
        suggestions.push({ field: `env.${k}`, suggestedVar: varName, placeholder: `\${${varName}}` });
      }
    }
    preview.env = redactedEnv;
  }

  if (isPlainObject(rawEntry.headers)) {
    const redactedHeaders = {};
    for (const [k, v] of Object.entries(rawEntry.headers)) {
      const res = redactHeaderValue(k, v, serverId);
      redactedHeaders[k] = res.suggestion
        ? res.value
        : redactFallbackString(res.value, serverId, suggestions, `headers.${k}`);
      if (res.suggestion) suggestions.push(res.suggestion);
    }
    preview.headers = redactedHeaders;
  }

  const uniqueSuggestions = [];
  const seen = new Set();
  for (const s of suggestions) {
    const key = `${s.field}\0${s.suggestedVar}`;
    if (!seen.has(key)) {
      seen.add(key);
      uniqueSuggestions.push(s);
    }
  }

  return {
    host,
    id: serverId,
    transport,
    preview,
    suggestions: uniqueSuggestions,
    suggestedEnvVars: [...new Set(uniqueSuggestions.map(s => s.suggestedVar))],
  };
}

/**
 * Strictly read-only scan of Claude Code, Cursor, and OpenCode local MCP configs.
 * Redacts all secret-bearing fields and suggests `${VAR}` placeholders without ever echoing raw values.
 */
export function scanLocalMcpConfigsForImport(_repoPath, cfg = {}, _ledger = {}, opts = {}) {
  const targets = resolveMcpHostTargets(cfg, opts);
  const discovered = [];
  const warnings = [];
  const hostsScanned = [];

  for (const host of MCP_HOSTS) {
    const info = targets[host];
    const doc = readHostJsonSafe(host, info.filePath, { jsoncFallbackPath: info.jsoncFallbackPath });
    if (doc.status === 'missing') {
      hostsScanned.push({ host, filePath: info.filePath, status: 'missing', count: 0 });
      continue;
    }
    if (doc.status === 'skipped-jsonc' || doc.status === 'invalid-json') {
      warnings.push(doc.warning);
      hostsScanned.push({ host, filePath: doc.filePath, status: doc.status, count: 0, warning: doc.warning });
      continue;
    }
    const container = getContainer(doc.root, host);
    const entries = isPlainObject(container) ? Object.entries(container) : [];
    for (const [serverId, rawEntry] of entries) {
      discovered.push(summarizeDiscoveredServer(host, serverId, rawEntry));
    }
    hostsScanned.push({ host, filePath: info.filePath, status: 'ok', count: entries.length });
  }

  return {
    dryRun: true,
    hosts: hostsScanned,
    servers: discovered,
    warnings,
  };
}
