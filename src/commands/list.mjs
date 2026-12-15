import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadApplied, loadConfig, SUPPORTED_HOSTS } from '../core/config.mjs';
import { isGitRepo } from '../core/git.mjs';
import { callout, icon, section, style } from '../core/ui.mjs';
import { loadUpstreams } from '../core/upstream.mjs';
import { discoverHostExtensions } from '../hosts/common.mjs';
import { HOST_PROJECTORS } from '../hosts/index.mjs';
import { discoverRepoSkills, inspectSkills } from '../hosts/skills.mjs';

function readSkillDescriptions(skillDir) {
  const file = join(skillDir, 'SKILL.md');
  if (!existsSync(file)) return { summary: '', full: '' };
  try {
    const text = readFileSync(file, 'utf8');
    const fm = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(text)?.[1] ?? '';
    let desc = fm.match(/^description:\s*(.+)$/mu)?.[1]?.trim() ?? '';
    desc = desc.replace(/^["'>|-]+\s*/u, '').replace(/["']$/u, '').trim();
    if (!desc) {
      const multi = fm.match(/^description:\s*[>|]-?\s*\n((?:[ \t]+.+\n?)+)/mu)?.[1];
      if (multi) desc = multi.split('\n').map(l => l.trim()).join(' ');
    }
    desc = desc.replace(/\s+/gu, ' ').trim();
    return {
      summary: desc.length > 68 ? `${desc.slice(0, 65)}...` : desc,
      full: desc,
    };
  } catch {
    return { summary: '', full: '' };
  }
}

function readExtensionMetadata(ext) {
  let upstream = null;
  let description = '';
  const pkgFile = join(ext.path, 'package.json');
  if (existsSync(pkgFile)) {
    try {
      const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
      if (typeof pkg.description === 'string') description = pkg.description.trim();
      const repoField = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
      const m = typeof repoField === 'string' && /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(repoField);
      if (m) upstream = m[1];
    } catch { /* ignore */ }
  }
  if (!description && ext.host === 'codex') {
    const pluginFile = join(ext.path, '.codex-plugin', 'plugin.json');
    if (existsSync(pluginFile)) {
      try {
        const mf = JSON.parse(readFileSync(pluginFile, 'utf8'));
        if (typeof mf.description === 'string') description = mf.description.trim();
      } catch { /* ignore */ }
    }
  }
  return { upstream, description };
}

function matchesQuery(needle, fields) {
  if (!needle) return true;
  return fields.some(f => typeof f === 'string' && f.toLowerCase().includes(needle));
}

function summarizeSkillStatus(statuses) {
  if (!statuses.length) return 'unprojected';
  if (statuses.every(s => s === 'synced')) return 'synced';
  const notable = [...new Set(statuses.filter(s => s !== 'synced'))];
  return notable.join(',');
}

function formatListStatus(paddedStatus, rawStatus) {
  if (rawStatus === 'synced') return style.ok(paddedStatus);
  if (rawStatus.includes('unmanaged-conflict')) return style.boldRed(paddedStatus);
  if (['needs-link', 'needs-install', 'needs-relink', 'updated', 'code-updated'].some(s => rawStatus.includes(s))) {
    return style.cyan(paddedStatus);
  }
  return style.yellow(paddedStatus);
}

function formatEmptyScopeLine({ total, query, issues, emptyHint }) {
  if (total === 0 || (!query && !issues)) return `  ${emptyHint}`;
  const reason = query && issues
    ? `none matching "${query}" with issues`
    : query
      ? `none matching "${query}"`
      : 'no issues';
  return `  ${style.dim(`(${reason} — ${total} total)`)}`;
}

function buildListNextSteps({ skillEntries, extensionEntries, totalSkills, totalExtensions, query, issues }) {
  const allStatuses = [...skillEntries, ...extensionEntries].map(item => item.status);
  const steps = [];
  const hasConflict = allStatuses.some(s => s.includes('unmanaged-conflict'));
  const hasApplyable = allStatuses.some(s =>
    ['needs-link', 'needs-install', 'needs-relink', 'needs-refresh', 'updated', 'code-updated'].some(k => s.includes(k))
  );
  const hasAdoptable = allStatuses.some(s => s.includes('adoptable'));
  const hasLegacy = allStatuses.some(s => s.includes('legacy-managed'));

  if (hasConflict) {
    steps.push(`Run ${style.cmd('agear apply --dry-run')} to inspect unmanaged conflict diffs before making changes.`);
  }
  if (hasApplyable) {
    steps.push(`Run ${style.cmd('agear apply')} to link or refresh pending skills and extensions.`);
  }
  if (hasAdoptable) {
    steps.push(`Run ${style.cmd('agear apply --adopt')} to link identical local skill directories.`);
  }
  if (hasLegacy) {
    steps.push(`Run ${style.cmd('agear apply --migrate-legacy')} to switch legacy v1 symlinks.`);
  }
  if (steps.length) {
    return callout('Next steps', steps, hasConflict ? 'warn' : 'info');
  }
  if (issues && totalSkills + totalExtensions > 0 && !query) {
    return callout('Next steps', [
      `${icon.ok()} ${style.ok('No issues found — all managed entries are synced.')}`,
    ], 'ok');
  }
  if (query && skillEntries.length + extensionEntries.length === 0) {
    return callout('Next steps', [
      `Run ${style.cmd('agear list')} without a query to view all managed entries.`,
    ], 'info');
  }
  if (skillEntries.length + extensionEntries.length > 0) {
    return callout('Next steps', [
      `Search by keyword with ${style.cmd('agear list <query>')}, or spot non-synced items with ${style.cmd('agear list --issues')}.`,
    ], 'info');
  }
  return null;
}

export function runList(args = [], opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`);
  }

  const scopes = ['all', 'skills', 'skill', 'extensions', 'extension'];
  let scope = 'all';
  let queryParts = args;
  if (args.length > 0 && scopes.includes(args[0])) {
    scope = args[0];
    queryParts = args.slice(1);
  }
  const rawQuery = queryParts.join(' ').trim();
  const query = rawQuery.length ? rawQuery : null;
  const needle = query ? query.toLowerCase() : null;

  const wantSkills = scope === 'all' || scope === 'skills' || scope === 'skill';
  const wantExtensions = scope === 'all' || scope === 'extensions' || scope === 'extension';

  if (opts.host && !SUPPORTED_HOSTS.includes(opts.host)) {
    throw new Error(`Unknown host "${opts.host}". Supported: ${SUPPORTED_HOSTS.join(', ')}`);
  }

  const ledger = loadApplied();
  const upstreams = loadUpstreams(cfg.repoPath);

  let skillEntries = [];
  let totalSkills = 0;
  if (wantSkills) {
    const repoSkills = discoverRepoSkills(cfg.repoPath);
    const inspected = inspectSkills(cfg.repoPath, ledger, cfg.skillTargets);
    const byId = new Map();
    for (const item of inspected) {
      if (item.status === 'ledger-orphan' || item.status === 'stale-removed') continue;
      if (!byId.has(item.id)) byId.set(item.id, []);
      byId.get(item.id).push(item.status);
    }
    const allSkills = repoSkills.map(s => {
      const upstream = upstreams.skills?.[s.id] ?? null;
      const upstreamLabel = upstream?.source
        ? `${upstream.source}${upstream.archived ? ' (archived)' : ''}`
        : null;
      const { summary, full } = readSkillDescriptions(s.path);
      return {
        entry: {
          id: s.id,
          status: summarizeSkillStatus(byId.get(s.id) ?? []),
          upstream: upstreamLabel,
          archived: Boolean(upstream?.archived),
          description: summary,
          path: s.path,
        },
        fullDescription: full,
      };
    });
    totalSkills = allSkills.length;
    skillEntries = allSkills
      .filter(({ entry, fullDescription }) => {
        if (opts.issues && entry.status === 'synced') return false;
        return matchesQuery(needle, [entry.id, fullDescription, entry.upstream]);
      })
      .map(({ entry }) => entry);
  }

  let extensionEntries = [];
  let totalExtensions = 0;
  if (wantExtensions) {
    const hostsToCheck = opts.host ? [opts.host] : SUPPORTED_HOSTS;
    const allExtensions = [];
    for (const host of hostsToCheck) {
      const projector = HOST_PROJECTORS[host];
      const available = projector.isAvailable();
      const repoExts = discoverHostExtensions(cfg.repoPath, host);
      const inspectedMap = available
        ? new Map(projector.inspect(cfg.repoPath, ledger).map(i => [i.id, i]))
        : new Map();
      for (const ext of repoExts) {
        const inspected = inspectedMap.get(ext.id);
        const extKey = `${host}/${ext.id}`;
        const extMeta = upstreams.extensions?.[extKey] ?? upstreams.extensions?.[ext.id] ?? null;
        const pkgMeta = readExtensionMetadata(ext);
        let sourceLabel = extMeta?.source
          ? `${extMeta.source}${extMeta.note ? ` (${extMeta.note})` : ''}`
          : pkgMeta.upstream;
        allExtensions.push({
          entry: {
            host,
            id: ext.id,
            version: ext.version,
            status: available ? (inspected?.status ?? 'unknown') : 'host-not-installed',
            upstream: sourceLabel,
            path: ext.path,
          },
          description: pkgMeta.description,
        });
      }
    }
    totalExtensions = allExtensions.length;
    extensionEntries = allExtensions
      .filter(({ entry, description }) => {
        if (opts.issues && entry.status === 'synced') return false;
        return matchesQuery(needle, [entry.id, description, entry.upstream, entry.host]);
      })
      .map(({ entry }) => entry);
  }

  if (opts.json) {
    const payload = {
      repo: cfg.repoPath,
      skillTargets: cfg.skillTargets,
      ...(query ? { query } : {}),
      ...(opts.issues ? { issues: true } : {}),
      ...(wantSkills ? { skills: skillEntries } : {}),
      ...(wantExtensions ? { extensions: extensionEntries } : {}),
    };
    return { text: JSON.stringify(payload, null, 2), ...payload };
  }

  const lines = [];
  const isFiltered = Boolean(query || opts.issues);
  const filterSuffix = [
    query ? `query: "${query}"` : null,
    opts.issues ? 'issues only' : null,
  ].filter(Boolean).join(' · ');

  if (wantSkills) {
    const countLabel = isFiltered ? `${skillEntries.length}/${totalSkills}` : `${skillEntries.length}`;
    const metaParts = [
      filterSuffix || null,
      `targets: ${cfg.skillTargets.join(', ')}`,
    ].filter(Boolean).join(' · ');
    lines.push(`${section(`Skills (${countLabel})`)} ${style.dim(`· ${metaParts}`)}`);
    if (!skillEntries.length) {
      lines.push(formatEmptyScopeLine({
        total: totalSkills,
        query,
        issues: Boolean(opts.issues),
        emptyHint: `${style.dim('(none) — run')} ${style.cmd('agear import skills --link')} ${style.dim('or')} ${style.cmd('agear add <owner/repo>')}`,
      }));
    } else {
      const nameWidth = Math.min(34, Math.max(12, ...skillEntries.map(s => s.id.length)));
      const statusWidth = Math.max(11, ...skillEntries.map(s => s.status.length));
      for (const s of skillEntries) {
        const paddedName = s.id.padEnd(nameWidth);
        const paddedStatus = s.status.padEnd(statusWidth);
        const srcTag = s.upstream ? `[${s.upstream}]` : '[local]';
        const srcStyled = s.upstream ? style.cyan(srcTag) : style.dim(srcTag);
        const desc = s.description ? style.dim(` · ${s.description}`) : '';
        lines.push(`  ${style.bold(paddedName)}  ${formatListStatus(paddedStatus, s.status)}  ${srcStyled}${desc}`);
      }
    }
  }

  if (wantSkills && wantExtensions) lines.push('');

  if (wantExtensions) {
    const countLabel = isFiltered ? `${extensionEntries.length}/${totalExtensions}` : `${extensionEntries.length}`;
    const metaParts = [
      opts.host ? `host: ${opts.host}` : null,
      filterSuffix || null,
    ].filter(Boolean);
    const metaTail = metaParts.length ? ` ${style.dim(`· ${metaParts.join(' · ')}`)}` : '';
    lines.push(`${section(`Extensions (${countLabel})`)}${metaTail}`);
    if (!extensionEntries.length) {
      lines.push(formatEmptyScopeLine({
        total: totalExtensions,
        query,
        issues: Boolean(opts.issues),
        emptyHint: `${style.dim('(none) — run')} ${style.cmd('agear import extension <host> <dir>')}`,
      }));
    } else {
      const hostWidth = Math.max(9, ...extensionEntries.map(e => e.host.length));
      const idWidth = Math.max(28, ...extensionEntries.map(e => e.id.length));
      const verWidth = Math.max(9, ...extensionEntries.map(e => `v${e.version}`.length));
      const statusWidth = Math.max(10, ...extensionEntries.map(e => e.status.length));
      for (const e of extensionEntries) {
        const paddedHost = e.host.padEnd(hostWidth);
        const paddedId = e.id.padEnd(idWidth);
        const paddedVer = `v${e.version}`.padEnd(verWidth);
        const paddedStatus = e.status.padEnd(statusWidth);
        const srcTag = e.upstream ? `[${e.upstream}]` : '[local]';
        const srcStyled = e.upstream ? style.cyan(srcTag) : style.dim(srcTag);
        lines.push(`  ${style.cyan(paddedHost)}  ${style.bold(paddedId)}  ${style.dim(paddedVer)}  ${formatListStatus(paddedStatus, e.status)}  ${srcStyled}`);
      }
    }
  }

  const nextBlock = buildListNextSteps({
    skillEntries,
    extensionEntries,
    totalSkills,
    totalExtensions,
    query,
    issues: Boolean(opts.issues),
  });
  if (nextBlock) {
    lines.push('', nextBlock);
  }

  return { text: lines.join('\n'), skills: skillEntries, extensions: extensionEntries };
}
