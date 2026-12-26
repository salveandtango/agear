import { existsSync, readFileSync } from 'node:fs';
import { assertWorkspaceInitialized, loadApplied, loadConfig, saveApplied } from '../core/config.mjs';
import { cleanupMcpEnvProfile, upsertMcpEnvProfile } from '../core/env.mjs';
import { AgearError, EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
import {
  deleteMcpTemplate,
  extractCanonicalEnvRefs,
  mcpTemplateFile,
  normalizeMcpHostList,
  validateAndScanMcpTemplate,
  writeMcpTemplate,
} from '../core/mcp.mjs';
import { isValidId } from '../core/safety.mjs';
import { callout, formatActionTag, icon, kv, section, style } from '../core/ui.mjs';
import {
  applyMcp,
  inspectMcp,
  removeMcpFromHosts,
  scanLocalMcpConfigsForImport,
} from '../hosts/mcp.mjs';

function assertWritableMode(cfg, actionLabel) {
  if (cfg.syncMode === 'read-only') {
    throw new AgearError(
      `Cannot ${actionLabel}: this machine is in read-only sync mode. Switch to read-write with \`agear config set syncMode read-write\` first.`,
      {
        exitCode: EXIT_CODES.ACTION_REQUIRED,
        code: 'READ_ONLY_MODE',
        syncMode: 'read-only',
        nextActions: [
          { command: 'agear config set syncMode read-write', reason: 'Switch this machine back to read-write mode' },
        ],
      },
    );
  }
}

function parseHeaderFlags(rawHeaders = []) {
  const headers = {};
  for (const item of rawHeaders) {
    const str = String(item ?? '');
    const eqIdx = str.indexOf('=');
    if (eqIdx <= 0) {
      throw new AgearError(
        `Invalid --header value "${str}". Expected 'Header-Name=Value'.`,
        { exitCode: EXIT_CODES.ERROR, code: 'INVALID_ARGS' },
      );
    }
    const key = str.slice(0, eqIdx).trim();
    const val = str.slice(eqIdx + 1);
    if (!key) {
      throw new AgearError(
        `Invalid --header value "${str}": header name cannot be empty.`,
        { exitCode: EXIT_CODES.ERROR, code: 'INVALID_ARGS' },
      );
    }
    headers[key] = val;
  }
  return headers;
}

function parseEnvListFlags(rawEnvVars = []) {
  const out = [];
  const seen = new Set();
  for (const raw of rawEnvVars) {
    for (const part of String(raw ?? '').split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (trimmed.includes('=')) {
        const keyPart = trimmed.split('=')[0].trim() || 'KEY';
        throw new AgearError(
          `Refusing plaintext key-value pair "${keyPart}=..." in --env: pass only variable names (e.g. --env ${keyPart}) and save values locally via \`agear env set ${keyPart}\`.`,
          { exitCode: EXIT_CODES.SECRET_BLOCKED, code: 'SECRET_DETECTED' },
        );
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

function statusBadge(status) {
  switch (status) {
    case 'synced':
      return style.ok(status);
    case 'needs-apply':
    case 'needs-update':
    case 'skipped-jsonc':
    case 'invalid-json':
    case 'disabled':
    case 'stale-removed':
      return style.yellow(status);
    case 'mcp-modified':
    case 'mcp-conflict':
    case 'stale-modified':
      return style.red(status);
    default:
      return style.dim(status);
  }
}

function hostOptsFromOpts(opts = {}) {
  return {
    env: opts.env,
    secretsFile: opts.secretsFile,
    stderr: opts.stderr,
    platform: opts.platform,
    hostPaths: opts.mcpHostPaths ?? opts.hostPaths,
    wrapperNodePath: opts.wrapperNodePath,
    wrapperBinPath: opts.wrapperBinPath,
    renameSyncImpl: opts.renameSyncImpl,
    retryDelays: opts.retryDelays,
    catalog: opts.catalog,
  };
}

function serializeHostReports(hostReports) {
  return Object.fromEntries(
    Object.entries(hostReports).map(([host, report]) => [
      host,
      {
        filePath: report.filePath,
        detected: report.detected,
        selected: report.selected,
        items: report.items.map(i => ({
          id: i.id,
          status: i.status,
          ...(i.deliveryMode ? { deliveryMode: i.deliveryMode } : {}),
          ...(i.warning ? { warning: i.warning } : {}),
        })),
      },
    ]),
  );
}

function serializeServers(servers) {
  return servers.map(s => ({
    id: s.id,
    transport: s.transport,
    ...(s.command ? { command: s.command, args: s.args ?? [] } : {}),
    ...(s.url ? { url: s.url } : {}),
    ...(s.headers ? { headers: s.headers } : {}),
    env: s.env ?? [],
    ...(s.envProfile ? { envProfile: s.envProfile } : {}),
    secretDelivery: s.secretDelivery,
    ...(s.transport === 'http' ? { oauth: Boolean(s.oauth ?? false) } : {}),
    ...(s.hosts ? { hosts: s.hosts } : {}),
    enabled: s.enabled,
    file: s.repoRel,
  }));
}

const MCP_SUBCOMMAND_ALLOWED_FLAGS = Object.freeze({
  list: new Set(['json', 'help', 'version']),
  add: new Set(['command', 'args', 'url', 'headers', 'envVars', 'profiles', 'delivery', 'hosts', 'noApply', 'dryRun', 'overwrite', 'json', 'help', 'version']),
  remove: new Set(['dryRun', 'overwrite', 'json', 'help', 'version']),
  apply: new Set(['dryRun', 'overwrite', 'json', 'help', 'version']),
  import: new Set(['dryRun', 'json', 'help', 'version']),
});

function inferUsedOptionKeysFromOpts(opts = {}) {
  const keys = [];
  if (opts.command) keys.push({ key: 'command', token: '--command' });
  if (Array.isArray(opts.args) && opts.args.length) keys.push({ key: 'args', token: '--arg' });
  if (opts.url) keys.push({ key: 'url', token: '--url' });
  if (Array.isArray(opts.headers) && opts.headers.length) keys.push({ key: 'headers', token: '--header' });
  if (Array.isArray(opts.envVars) && opts.envVars.length) keys.push({ key: 'envVars', token: '--env' });
  if (Array.isArray(opts.profiles) && opts.profiles.length) keys.push({ key: 'profiles', token: '--profile' });
  if (opts.delivery) keys.push({ key: 'delivery', token: '--delivery' });
  if (Array.isArray(opts.hosts) && opts.hosts.length) keys.push({ key: 'hosts', token: '--hosts' });
  if (opts.noApply) keys.push({ key: 'noApply', token: '--no-apply' });
  if (opts.dryRun) keys.push({ key: 'dryRun', token: '--dry-run' });
  if (opts.overwrite) keys.push({ key: 'overwrite', token: '--force' });
  if (opts.json) keys.push({ key: 'json', token: '--json' });
  return keys;
}

function assertMcpSubcommandArgs(canonicalSub, rest, opts = {}) {
  const allowed = MCP_SUBCOMMAND_ALLOWED_FLAGS[canonicalSub];
  const used = Array.isArray(opts.usedOptions) ? opts.usedOptions : inferUsedOptionKeysFromOpts(opts);
  for (const opt of used) {
    if (!allowed.has(opt.key)) {
      throw new AgearError(
        `Option ${opt.token} is not supported by \`agear mcp ${canonicalSub}\`. Run \`agear mcp ${canonicalSub} --help\` for usage.`,
        { exitCode: EXIT_CODES.ERROR, code: 'UNSUPPORTED_OPTION' },
      );
    }
  }
  const maxPos = (canonicalSub === 'add' || canonicalSub === 'remove') ? 1 : 0;
  if (rest.length > maxPos) {
    throw new AgearError(
      `Unexpected extra argument "${rest[maxPos]}" for \`agear mcp ${canonicalSub}\`. Run \`agear mcp ${canonicalSub} --help\` for usage.`,
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_ARGS' },
    );
  }
}

function missingEnvNextActions(missingEnv = []) {
  const actions = [];
  for (const m of missingEnv) {
    if (m.delivery === 'env-ref') {
      const note = m.inSecretsOnly?.length
        ? `Export in host shell (found in secrets.env only, invisible to env-ref/HTTP): ${m.missingKeys.join(', ')}`
        : `Export in the shell/OS environment that launches your AI host: ${m.missingKeys.join(', ')}`;
      actions.push({ command: `export ${m.missingKeys[0]}=<value>`, reason: note });
    } else {
      actions.push({ command: `agear env setup ${m.profile}`, reason: `Set missing variable(s): ${m.missingKeys.join(', ')}` });
    }
  }
  return actions;
}

function formatMissingEnvState(missing) {
  if (!missing) return style.ok('ready');
  if (missing.delivery === 'env-ref') {
    const note = missing.inSecretsOnly?.length
      ? `in secrets.env only; export in host shell: ${missing.inSecretsOnly.join(', ')}`
      : 'export in host shell';
    return style.yellow(`missing in host env: ${missing.missingKeys.join(', ')} (${note})`);
  }
  return style.yellow(`missing: ${missing.missingKeys.join(', ')}`);
}

function handleList(cfg, ledger, opts) {
  const report = inspectMcp(cfg.repoPath, cfg, ledger, hostOptsFromOpts(opts));
  const serializedServers = serializeServers(report.servers);
  const serializedHosts = serializeHostReports(report.hosts);
  const nextActions = [];
  if (report.hasConflicts) {
    nextActions.push({ command: 'agear mcp apply --force', reason: 'Overwrite locally modified MCP entries if intended' });
  } else if (report.hasPending) {
    nextActions.push({ command: 'agear apply', reason: 'Project pending MCP server configs to hosts' });
  }
  nextActions.push(...missingEnvNextActions(report.missingEnv));

  if (opts.json) {
    const payload = jsonEnvelope(
      {
        servers: serializedServers,
        hosts: serializedHosts,
        stale: report.stale,
        missingEnv: report.missingEnv,
        invalidTemplates: report.invalidTemplates,
      },
      {
        ok: report.invalidTemplates.length === 0,
        code: report.invalidTemplates.length > 0 ? 'INVALID_MCP_TEMPLATE' : 'OK',
        warnings: report.warnings,
        nextActions,
      },
    );
    return {
      text: JSON.stringify(payload, null, 2),
      data: payload,
      exitCode: report.invalidTemplates.length > 0 ? EXIT_CODES.ERROR : EXIT_CODES.OK,
    };
  }

  const lines = [section(`MCP servers (${report.servers.length})`)];
  if (!report.servers.length && !report.stale.length && !report.invalidTemplates.length) {
    lines.push(`  ${style.dim('No MCP server templates configured in')} ${style.path('mcp/*.json')}`);
  }
  for (const srv of report.servers) {
    const hostStatuses = [];
    for (const [host, hr] of Object.entries(report.hosts)) {
      const hit = hr.items.find(i => i.id === srv.id);
      if (hit) hostStatuses.push(`${host}(${statusBadge(hit.status)})`);
    }
    const modeTag = srv.transport === 'stdio' ? `stdio/${srv.secretDelivery}` : 'http/env-ref';
    const disabledTag = srv.enabled ? '' : ` ${style.dim('[disabled]')}`;
    lines.push(`  ${icon.bullet()} ${style.white(srv.id)} ${style.dim(`[${modeTag}]`)}${disabledTag}${hostStatuses.length ? `  ${hostStatuses.join(style.dim(', '))}` : ''}`);
    if (srv.env.length > 0) {
      const missing = report.missingEnv.find(m => m.id === srv.id);
      const envState = formatMissingEnvState(missing);
      lines.push(`    ${style.dim(`env (${srv.envProfile ?? `mcp-${srv.id}`}):`)} ${srv.env.join(', ')} ${style.dim('·')} ${envState}`);
    }
  }
  for (const inv of report.invalidTemplates) {
    lines.push(`  ${icon.err()} ${style.red(inv.file)}: ${inv.error}`);
  }
  for (const st of report.stale) {
    lines.push(`  ${icon.warn()} ${style.yellow(`stale/${st.host}/${st.id}`)}: ${statusBadge(st.status)}`);
  }
  for (const w of report.warnings) {
    lines.push(`  ${icon.warn()} ${style.yellow(w)}`);
  }
  if (!report.servers.length && !report.warnings.length) {
    lines.push('', callout('Next steps', [
      `Add a stdio server: ${style.cmd('agear mcp add github --command npx --arg -y --arg @modelcontextprotocol/server-github --env GITHUB_TOKEN')}`,
      `Preview existing:   ${style.cmd('agear mcp import --dry-run')}`,
    ], 'info'));
  }

  return {
    text: lines.join('\n'),
    data: report,
    exitCode: report.invalidTemplates.length > 0 ? EXIT_CODES.ERROR : EXIT_CODES.OK,
  };
}

function handleAdd(cfg, ledger, id, opts) {
  assertWritableMode(cfg, 'add MCP server template');
  if (!id || !isValidId(id)) {
    throw new AgearError(
      `Usage: agear mcp add <id> (--command <cmd> [--arg <a> ...] | --url <url> [--header 'K=V']) [--env VAR1,VAR2] [--profile <p>] [--delivery wrap|env-ref] [--hosts claude,cursor,opencode] [--no-apply]`,
      { exitCode: EXIT_CODES.ERROR, code: 'INVALID_MCP_ID' },
    );
  }
  const hasCommand = Boolean(opts.command);
  const hasUrl = Boolean(opts.url);
  if (hasCommand && hasUrl) {
    throw new AgearError('Specify either `--command` (stdio) or `--url` (http), not both.', {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_ARGS',
    });
  }
  if (!hasCommand && !hasUrl) {
    throw new AgearError('Specify `--command <cmd>` for stdio or `--url <url>` for http.', {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_ARGS',
    });
  }
  if (hasCommand && Array.isArray(opts.headers) && opts.headers.length > 0) {
    throw new AgearError('`--header` is only supported with `--url` (http transport).', {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_ARGS',
    });
  }
  if (hasUrl && Array.isArray(opts.args) && opts.args.length > 0) {
    throw new AgearError('`--arg` is only supported with `--command` (stdio transport).', {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_ARGS',
    });
  }

  const targetFile = mcpTemplateFile(cfg.repoPath, id);
  const existedBefore = existsSync(targetFile);
  if (existedBefore && !opts.overwrite) {
    throw new AgearError(
      `MCP server "${id}" already exists at ${targetFile}. Pass \`--force\` to overwrite it.`,
      { exitCode: EXIT_CODES.ERROR, code: 'MCP_ALREADY_EXISTS' },
    );
  }
  let prevProfileId = null;
  if (existedBefore) {
    try {
      const prevParsed = JSON.parse(readFileSync(targetFile, 'utf8').replace(/^\uFEFF/u, ''));
      if (typeof prevParsed?.envProfile === 'string' && prevParsed.envProfile.trim()) {
        prevProfileId = prevParsed.envProfile.trim();
      } else if (Array.isArray(prevParsed?.env) && prevParsed.env.length > 0) {
        prevProfileId = `mcp-${id}`;
      }
    } catch {
      prevProfileId = `mcp-${id}`;
    }
  }

  const envList = parseEnvListFlags(opts.envVars);
  const profileOverride = Array.isArray(opts.profiles) && opts.profiles.length ? opts.profiles[0] : undefined;
  const hosts = Array.isArray(opts.hosts) && opts.hosts.length ? normalizeMcpHostList(opts.hosts) : undefined;
  const headers = hasUrl ? parseHeaderFlags(opts.headers) : undefined;

  if (hasUrl) {
    for (const ref of extractCanonicalEnvRefs(opts.url)) {
      if (!envList.includes(ref)) envList.push(ref);
    }
    for (const val of Object.values(headers ?? {})) {
      for (const ref of extractCanonicalEnvRefs(val)) {
        if (!envList.includes(ref)) envList.push(ref);
      }
    }
  }

  const template = hasCommand
    ? {
        schema_version: 1,
        id,
        transport: 'stdio',
        command: opts.command,
        args: Array.isArray(opts.args) ? opts.args : [],
        env: envList,
        ...(profileOverride ? { envProfile: profileOverride } : (envList.length > 0 ? { envProfile: `mcp-${id}` } : {})),
        secretDelivery: opts.delivery || 'wrap',
        ...(hosts?.length ? { hosts } : {}),
        enabled: true,
      }
    : {
        schema_version: 1,
        id,
        transport: 'http',
        url: opts.url,
        ...(headers && Object.keys(headers).length ? { headers } : {}),
        env: envList,
        ...(profileOverride ? { envProfile: profileOverride } : (envList.length > 0 ? { envProfile: `mcp-${id}` } : {})),
        secretDelivery: opts.delivery || 'env-ref',
        oauth: false,
        ...(hosts?.length ? { hosts } : {}),
        enabled: true,
      };

  const dryRun = Boolean(opts.dryRun);
  if (dryRun) {
    // True read-only dry-run: validate + secret-scan (exit 3) without writing any file.
    const checked = validateAndScanMcpTemplate(cfg.repoPath, template);
    const previewEnvProfile = checked.env.length > 0
      ? {
          profile: checked.envProfile ?? `mcp-${checked.id}`,
          keys: checked.env,
        }
      : null;
    const applyRes = opts.noApply
      ? null
      : applyMcp(cfg.repoPath, cfg, ledger, {
          ...hostOptsFromOpts(opts),
          dryRun: true,
          prune: false,
          force: Boolean(opts.overwrite),
          extraTemplates: [checked],
        });
    const warnings = applyRes?.warnings ?? [];
    const conflicts = applyRes?.conflicts ?? [];
    const nextActions = [
      { command: `agear mcp add ${checked.id} ...`, reason: 'Re-run without --dry-run to save template and apply' },
      ...missingEnvNextActions(applyRes?.missingEnv ?? []),
    ];
    if (opts.json) {
      const payload = jsonEnvelope(
        {
          dryRun: true,
          server: serializeServers([checked])[0],
          filePath: checked.filePath,
          envProfile: previewEnvProfile,
          actions: applyRes?.actions ?? [],
          conflicts,
          missingEnv: applyRes?.missingEnv ?? [],
        },
        {
          ok: conflicts.length === 0,
          code: conflicts.length > 0 ? 'CONFLICTS_FOUND' : 'OK',
          warnings,
          nextActions,
        },
      );
      return {
        text: JSON.stringify(payload, null, 2),
        data: payload,
        exitCode: conflicts.length > 0 ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK,
      };
    }
    const lines = [
      `${icon.info()} ${style.yellow(`Dry run — would save MCP template mcp/${checked.id}.json`)} ${style.dim(`(${checked.transport}/${checked.secretDelivery}):`)}`,
      ...(previewEnvProfile ? [`  ${kv('Env profile:', `${style.white(previewEnvProfile.profile)} ${style.dim(`(${previewEnvProfile.keys.join(', ')})`)}`)}`] : []),
      ...(applyRes?.actions ?? []).map(a => `  ${icon.bullet()} ${style.white(`mcp/${a.host}/${a.id}`)}: ${formatActionTag(a.action)}${a.hint ? ` ${style.dim(`(${a.hint})`)}` : ''}`),
      ...warnings.map(w => `  ${icon.warn()} ${style.yellow(w)}`),
    ];
    return {
      text: lines.join('\n'),
      data: { dryRun: true, server: checked, envProfile: previewEnvProfile, actions: applyRes?.actions ?? [], conflicts },
      exitCode: conflicts.length > 0 ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK,
    };
  }

  // Validate and secret-scan (exit 3) BEFORE touching env-profiles.json or host configs.
  const saved = writeMcpTemplate(cfg.repoPath, template);

  if (prevProfileId && (saved.env.length === 0 || prevProfileId !== saved.envProfile)) {
    cleanupMcpEnvProfile(cfg.repoPath, saved.id, prevProfileId);
  }

  let envProfile = null;
  if (saved.env.length > 0) {
    envProfile = upsertMcpEnvProfile(cfg.repoPath, saved.id, saved.env, {
      profileId: saved.envProfile ?? `mcp-${saved.id}`,
      description: `MCP server ${saved.id}`,
      replaceKeys: existedBefore,
    });
  }

  let applyRes = null;
  if (!opts.noApply) {
    applyRes = applyMcp(cfg.repoPath, cfg, ledger, {
      ...hostOptsFromOpts(opts),
      dryRun: false,
      prune: false,
      force: Boolean(opts.overwrite),
    });
    saveApplied({ ...ledger, mcp: applyRes.nextMcp });
  }

  const warnings = applyRes?.warnings ?? [];
  const conflicts = applyRes?.conflicts ?? [];
  const nextActions = [];
  if (envProfile) {
    if (saved.transport === 'http' || saved.secretDelivery === 'env-ref') {
      nextActions.push(...missingEnvNextActions(applyRes?.missingEnv ?? []));
    } else {
      nextActions.push({ command: `agear env setup ${envProfile.profile}`, reason: 'Set secret value(s) locally (never committed)' });
    }
  }
  nextActions.push({ command: 'agear sync', reason: 'Commit and sync MCP template across machines' });

  if (opts.json) {
    const payload = jsonEnvelope(
      {
        server: serializeServers([saved])[0],
        filePath: saved.filePath,
        envProfile: envProfile ? { profile: envProfile.profile, filePath: envProfile.filePath, keys: envProfile.keys } : null,
        actions: applyRes?.actions ?? [],
        conflicts,
        missingEnv: applyRes?.missingEnv ?? [],
      },
      {
        ok: conflicts.length === 0,
        code: conflicts.length > 0 ? 'CONFLICTS_FOUND' : 'OK',
        warnings,
        nextActions,
      },
    );
    return {
      text: JSON.stringify(payload, null, 2),
      data: payload,
      exitCode: conflicts.length > 0 ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK,
    };
  }

  const lines = [
    `${icon.ok()} ${style.green(`Saved MCP template mcp/${saved.id}.json`)} ${style.dim(`(${saved.transport}/${saved.secretDelivery})`)}`,
    ...(envProfile ? [`  ${kv('Env profile:', `${style.white(envProfile.profile)} ${style.dim(`(${envProfile.keys.join(', ')})`)}`)}`] : []),
    ...(applyRes?.actions ?? []).map(a => `  ${icon.bullet()} ${style.white(`mcp/${a.host}/${a.id}`)}: ${formatActionTag(a.action)}${a.hint ? ` ${style.dim(`(${a.hint})`)}` : ''}`),
    ...warnings.map(w => `  ${icon.warn()} ${style.yellow(w)}`),
  ];
  const tipLines = [];
  if (envProfile) {
    if (saved.transport === 'http' || saved.secretDelivery === 'env-ref') {
      const missingForSelf = (applyRes?.missingEnv ?? []).find(m => m.id === saved.id);
      if (missingForSelf) {
        tipLines.push(`Export in host shell / OS env (env-ref / HTTP does NOT read secrets.env): ${missingForSelf.missingKeys.map(k => style.cmd(`export ${k}=<value>`)).join(style.dim(', '))}`);
      }
    } else {
      tipLines.push(`Set local secret(s): ${style.cmd(`agear env setup ${envProfile.profile}`)}`);
    }
  }
  tipLines.push(`Sync across machines: ${style.cmd('agear sync')}`);
  lines.push('', callout('Next steps', tipLines, 'info'));

  return {
    text: lines.join('\n'),
    data: { server: saved, envProfile, actions: applyRes?.actions ?? [], conflicts },
    exitCode: conflicts.length > 0 ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK,
  };
}

function handleRemove(cfg, ledger, id, opts) {
  assertWritableMode(cfg, 'remove MCP server template');
  if (!id || !isValidId(id)) {
    throw new AgearError('Usage: agear mcp remove <id> [--dry-run] [--force] [-j]', {
      exitCode: EXIT_CODES.ERROR,
      code: 'INVALID_MCP_ID',
    });
  }

  const filePath = mcpTemplateFile(cfg.repoPath, id);
  if (!existsSync(filePath)) {
    throw new AgearError(`MCP server "${id}" not found in ${filePath}. Run \`agear mcp list\` to see managed servers.`, {
      exitCode: EXIT_CODES.ERROR,
      code: 'MCP_NOT_FOUND',
    });
  }

  let profileId = `mcp-${id}`;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    if (typeof parsed?.envProfile === 'string' && parsed.envProfile.trim()) {
      profileId = parsed.envProfile.trim();
    }
  } catch {
    // fallback to default mcp-<id>
  }

  const dryRun = Boolean(opts.dryRun);
  const hostRes = removeMcpFromHosts(id, cfg, ledger, {
    ...hostOptsFromOpts(opts),
    dryRun,
    force: Boolean(opts.overwrite),
  });

  let envCleanup = { updated: false, removedProfile: false };
  if (!dryRun) {
    deleteMcpTemplate(cfg.repoPath, id);
    envCleanup = cleanupMcpEnvProfile(cfg.repoPath, id, profileId);
    saveApplied({ ...ledger, mcp: hostRes.nextMcp });
  }

  const nextActions = dryRun
    ? [{ command: `agear mcp remove ${id}`, reason: 'Remove template and unmodified host entries' }]
    : [{ command: 'agear sync', reason: 'Commit and propagate removal across machines' }];

  if (opts.json) {
    const payload = jsonEnvelope(
      {
        id,
        dryRun,
        filePath,
        actions: hostRes.actions,
        protectedHosts: hostRes.protectedHosts,
        envProfileCleanup: envCleanup,
      },
      {
        ok: true,
        code: 'OK',
        warnings: hostRes.warnings,
        nextActions,
      },
    );
    return {
      text: JSON.stringify(payload, null, 2),
      data: payload,
      exitCode: EXIT_CODES.OK,
    };
  }

  const lines = [
    dryRun
      ? `${icon.info()} ${style.yellow(`Dry run — would remove MCP server "${id}":`)}`
      : `${icon.ok()} ${style.white(`Removed MCP server "${id}":`)}`,
    `  ${icon.bullet()} ${style.white('repo')}: ${formatActionTag('remove')} ${style.path(filePath)}`,
    ...hostRes.actions.map(a => `  ${icon.bullet()} ${style.white(`mcp/${a.host}/${a.id}`)}: ${formatActionTag(a.action)}${a.hint ? ` ${style.dim(`(${a.hint})`)}` : ''}`),
    ...(envCleanup.removedProfile ? [`  ${icon.bullet()} ${style.white('env-profiles.json')}: ${formatActionTag('remove')} ${style.dim(profileId)}`] : []),
    ...hostRes.warnings.map(w => `  ${icon.warn()} ${style.yellow(w)}`),
  ];

  return {
    text: lines.join('\n'),
    data: { id, dryRun, actions: hostRes.actions, protectedHosts: hostRes.protectedHosts, envCleanup },
    exitCode: EXIT_CODES.OK,
  };
}

function handleApply(cfg, ledger, opts) {
  const dryRun = Boolean(opts.dryRun);
  const res = applyMcp(cfg.repoPath, cfg, ledger, {
    ...hostOptsFromOpts(opts),
    dryRun,
    prune: true,
    force: Boolean(opts.overwrite),
  });
  if (!dryRun) {
    saveApplied({ ...ledger, mcp: res.nextMcp });
  }
  const hasConflicts = res.conflicts.length > 0;
  const nextActions = hasConflicts
    ? [{ command: 'agear mcp apply --force', reason: 'Overwrite locally modified MCP entries if intended' }]
    : [];

  if (opts.json) {
    const payload = jsonEnvelope(
      {
        dryRun,
        actions: res.actions,
        conflicts: res.conflicts,
        missingEnv: res.missingEnv,
        invalidTemplates: res.invalidTemplates,
      },
      {
        ok: !hasConflicts && res.invalidTemplates.length === 0,
        code: hasConflicts ? 'CONFLICTS_FOUND' : (res.invalidTemplates.length ? 'INVALID_MCP_TEMPLATE' : 'OK'),
        warnings: res.warnings,
        nextActions,
      },
    );
    return {
      text: JSON.stringify(payload, null, 2),
      data: payload,
      exitCode: hasConflicts ? EXIT_CODES.ACTION_REQUIRED : (res.invalidTemplates.length ? EXIT_CODES.ERROR : EXIT_CODES.OK),
    };
  }

  const lines = [
    dryRun
      ? `${icon.info()} ${style.yellow('Dry run — MCP projection preview:')}`
      : `${icon.ok()} ${style.white('Applied MCP server projection:')}`,
    ...(res.actions.length
      ? res.actions.map(a => `  ${icon.bullet()} ${style.white(`mcp/${a.host}/${a.id}`)}: ${formatActionTag(a.action)}${a.hint ? ` ${style.dim(`(${a.hint})`)}` : ''}`)
      : [`  ${style.dim('All MCP server configs are already up to date.')}`]),
    ...res.warnings.map(w => `  ${icon.warn()} ${style.yellow(w)}`),
  ];

  return {
    text: lines.join('\n'),
    data: res,
    exitCode: hasConflicts ? EXIT_CODES.ACTION_REQUIRED : (res.invalidTemplates.length ? EXIT_CODES.ERROR : EXIT_CODES.OK),
  };
}

function handleImport(cfg, ledger, opts) {
  if (!opts.dryRun) {
    throw new AgearError(
      'Full write import is not available in v1 (planned for a future release). Run `agear mcp import --dry-run` for a read-only preview, or add servers explicitly with `agear mcp add <id> ...`.',
      {
        exitCode: EXIT_CODES.ERROR,
        code: 'IMPORT_WRITE_NOT_SUPPORTED',
        nextActions: [
          { command: 'agear mcp import --dry-run', reason: 'Preview existing host MCP configs without modifying files' },
          { command: 'agear mcp add --help', reason: 'Add a canonical MCP server template explicitly' },
        ],
      },
    );
  }

  const preview = scanLocalMcpConfigsForImport(cfg.repoPath, cfg, ledger, hostOptsFromOpts(opts));
  if (opts.json) {
    const payload = jsonEnvelope(preview, {
      ok: true,
      code: 'OK',
      warnings: preview.warnings,
      nextActions: [
        { command: 'agear mcp add --help', reason: 'Add discovered servers explicitly using ${VAR} placeholders' },
      ],
    });
    return { text: JSON.stringify(payload, null, 2), data: payload, exitCode: EXIT_CODES.OK };
  }

  const lines = [
    `${icon.info()} ${style.yellow('Dry run — read-only MCP import preview (no files modified, secrets redacted):')}`,
  ];
  for (const h of preview.hosts) {
    lines.push(`  ${kv(`${h.host}:`, `${style.dim(h.filePath)} (${h.status}, ${h.count} server(s))`)}`);
  }
  if (preview.servers.length > 0) {
    lines.push('');
    for (const srv of preview.servers) {
      const envHint = srv.suggestedEnvVars.length
        ? ` ${style.dim('→ suggested env:')} ${style.white(srv.suggestedEnvVars.map(v => `\${${v}}`).join(', '))}`
        : '';
      lines.push(`  ${icon.bullet()} ${style.white(`${srv.host}/${srv.id}`)} ${style.dim(`[${srv.transport}]`)}${envHint}`);
      if (srv.preview.env && Object.keys(srv.preview.env).length) {
        lines.push(`    ${style.dim('env:')} ${Object.entries(srv.preview.env).map(([k, v]) => `${k}=${v}`).join(', ')}`);
      }
      if (srv.preview.headers && Object.keys(srv.preview.headers).length) {
        lines.push(`    ${style.dim('headers:')} ${Object.entries(srv.preview.headers).map(([k, v]) => `${k}: ${v}`).join(', ')}`);
      }
      if (srv.preview.url) {
        lines.push(`    ${style.dim('url:')} ${srv.preview.url}`);
      }
    }
  } else {
    lines.push('', `  ${style.dim('No MCP servers discovered across Claude Code, Cursor, or OpenCode configs.')}`);
  }
  for (const w of preview.warnings) {
    lines.push(`  ${icon.warn()} ${style.yellow(w)}`);
  }

  return { text: lines.join('\n'), data: preview, exitCode: EXIT_CODES.OK };
}

/**
 * Entry point for the `agear mcp` command namespace (MVP v1).
 */
export function runMcp(args = [], opts = {}) {
  const cfg = loadConfig();
  const [rawSub, ...rest] = args;
  const sub = rawSub ? String(rawSub).toLowerCase() : 'list';

  if (sub === 'import') {
    assertMcpSubcommandArgs('import', rest, opts);
    return handleImport(cfg, loadApplied(), opts);
  }

  assertWorkspaceInitialized(cfg.repoPath);
  const ledger = loadApplied();

  if (sub === 'list' || sub === 'ls') {
    assertMcpSubcommandArgs('list', rest, opts);
    return handleList(cfg, ledger, opts);
  }
  if (sub === 'add') {
    assertMcpSubcommandArgs('add', rest, opts);
    return handleAdd(cfg, ledger, rest[0], opts);
  }
  if (sub === 'remove' || sub === 'rm') {
    assertMcpSubcommandArgs('remove', rest, opts);
    return handleRemove(cfg, ledger, rest[0], opts);
  }
  if (sub === 'apply') {
    assertMcpSubcommandArgs('apply', rest, opts);
    return handleApply(cfg, ledger, opts);
  }

  throw new AgearError(
    `Unknown mcp subcommand "${rawSub}". Use: list, add, remove, apply, import --dry-run.`,
    { exitCode: EXIT_CODES.ERROR, code: 'UNKNOWN_SUBCOMMAND' },
  );
}
