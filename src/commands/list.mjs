import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadApplied, loadConfig, SUPPORTED_HOSTS } from '../core/config.mjs';
import { AgearError, EXIT_CODES, SCHEMA_VERSION } from '../core/errors.mjs';
import { checkGitInstalled, isGitRepo } from '../core/git.mjs';
import { callout, icon, matchesQuery, section, stripControlChars, style } from '../core/ui.mjs';
import { loadUpstreams } from '../core/upstream.mjs';
import { discoverHostExtensions } from '../hosts/common.mjs';
import { HOST_PROJECTORS } from '../hosts/index.mjs';
import { discoverRepoProjects, inspectProjects } from '../hosts/projects.mjs';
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
    desc = stripControlChars(desc).replace(/\s+/gu, ' ').trim();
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
      if (typeof pkg.description === 'string') description = stripControlChars(pkg.description).replace(/\s+/gu, ' ').trim();
      const repoField = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
      const m = typeof repoField === 'string' && /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(repoField);
      if (m) upstream = stripControlChars(m[1]).trim();
    } catch { /* ignore */ }
  }
  if (!description && ext.host === 'codex') {
    const pluginFile = join(ext.path, '.codex-plugin', 'plugin.json');
    if (existsSync(pluginFile)) {
      try {
        const mf = JSON.parse(readFileSync(pluginFile, 'utf8'));
        if (typeof mf.description === 'string') description = stripControlChars(mf.description).replace(/\s+/gu, ' ').trim();
      } catch { /* ignore */ }
    }
  }
  return { upstream, description };
}

function summarizeSkillStatus(statuses) {
  if (!statuses.length) return 'unprojected';
  if (statuses.every(s => s === 'synced')) return 'synced';
  const notable = [...new Set(statuses.filter(s => s !== 'synced'))];
  return notable.join(',');
}

function formatListStatus(paddedStatus, rawStatus) {
  if (rawStatus === 'synced') return style.ok(paddedStatus);
  if (rawStatus.includes('unmanaged-conflict')) return style.red(paddedStatus);
  if (['needs-link', 'needs-install', 'needs-relink', 'needs-copy', 'needs-copy-update', 'needs-update', 'updated', 'code-updated'].some(s => rawStatus.includes(s))) {
    return style.yellow(paddedStatus);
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

function buildListNextSteps({
  skillEntries,
  extensionEntries,
  projectSkillEntries = [],
  totalSkills,
  totalExtensions,
  totalProjectSkills = 0,
  query,
  issues,
}) {
  const allStatuses = [...skillEntries, ...extensionEntries, ...projectSkillEntries].map(item => item.status);
  const steps = [];
  const hasConflict = allStatuses.some(s => s.includes('unmanaged-conflict'));
  const hasApplyable = allStatuses.some(s =>
    ['needs-link', 'needs-install', 'needs-relink', 'needs-refresh', 'needs-copy', 'needs-copy-update', 'needs-update', 'updated', 'code-updated'].some(k => s.includes(k))
  );
  const hasAdoptable = allStatuses.some(s => s.includes('adoptable'));
  const hasLegacy = allStatuses.some(s => s.includes('legacy-managed'));
  const hasLocalMod = allStatuses.some(s => s.includes('local-modified'));
  const hasUnbound = allStatuses.some(s => s.includes('unbound'));

  if (hasConflict) {
    steps.push(`Run ${style.cmd('agear apply --dry-run')} to inspect unmanaged conflict diffs before making changes.`);
  }
  if (hasLocalMod) {
    steps.push(`Run ${style.cmd('agear sync')} to harvest and push local project skill edits.`);
  }
  if (hasApplyable) {
    steps.push(`Run ${style.cmd('agear apply')} to link or refresh pending skills, extensions, and project copies.`);
  }
  if (hasAdoptable) {
    steps.push(`Run ${style.cmd('agear apply --adopt')} to link identical local skill directories.`);
  }
  if (hasLegacy) {
    steps.push(`Run ${style.cmd('agear apply')} to switch legacy v1 symlinks.`);
  }
  if (hasUnbound) {
    steps.push(`Run ${style.cmd('agear project bind <name> <local-dir>')} to bind unbound repo projects.`);
  }
  if (steps.length) {
    return callout('Next steps', steps, hasConflict ? 'warn' : 'info');
  }
  const totalShown = skillEntries.length + extensionEntries.length + projectSkillEntries.length;
  if (issues && totalSkills + totalExtensions + totalProjectSkills > 0 && !query) {
    return callout('Next steps', [
      `${icon.ok()} ${style.ok('No issues found — all managed entries are synced.')}`,
    ], 'ok');
  }
  if (query && totalShown === 0) {
    return callout('Next steps', [
      `Run ${style.cmd('agear list')} without a query to view all managed entries.`,
    ], 'info');
  }
  if (totalShown > 0) {
    return callout('Next steps', [
      `Search by keyword with ${style.cmd('agear list <query>')}, or spot non-synced items with ${style.cmd('agear list --issues')}.`,
    ], 'info');
  }
  return null;
}

const LIST_SCOPES = new Set([
  'all',
  'skills',
  'skill',
  'extensions',
  'extension',
  'projects',
  'project',
  'project-skills',
  'project-skill',
]);

export function runList(args = [], opts = {}) {
  const cfg = loadConfig();
  const hasPersonalRepo = isGitRepo(cfg.repoPath, { env: opts.env });
  const sourceEntries = Object.values(cfg.sources ?? {});
  if (!hasPersonalRepo && sourceEntries.length > 0) {
    const sourcesSummary = sourceEntries.map(s => ({
      id: s.id,
      repo: s.repo,
      branch: s.branch,
      mode: s.mode,
      scope: s.scope,
      ...(s.project ? { project: s.project } : {}),
      ...(s.projectDir ? { projectDir: s.projectDir } : {}),
    }));
    if (opts.json) {
      const payload = {
        schema_version: SCHEMA_VERSION,
        ok: true,
        code: 'OK',
        initialized: false,
        consumer_mode: true,
        sources: sourcesSummary,
        skills: [],
        extensions: [],
        projects: [],
      };
      return { text: JSON.stringify(payload, null, 2), exitCode: EXIT_CODES.OK, ...payload };
    }
    const lines = [
      section(`Joined sources (${sourceEntries.length}):`),
      ...sourceEntries.map(s => {
        const tag = s.mode === 'read-write' ? '[ext · rw]' : '[ext · ro]';
        return `  ${icon.bullet()} ${style.white(s.id)} ${style.dim(`${tag} ${s.scope}${s.project ? `:${s.project}` : ''} → ${s.repo}`)}`;
      }),
    ];
    return { text: lines.join('\n'), exitCode: EXIT_CODES.OK, initialized: false, consumer_mode: true, sources: sourcesSummary };
  }
  if (!hasPersonalRepo) {
    if (!checkGitInstalled(opts.env)) {
      throw new AgearError('git is required on PATH.', {
        exitCode: EXIT_CODES.ERROR,
        code: 'GIT_NOT_INSTALLED',
      });
    }
    throw new AgearError(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`, {
      exitCode: EXIT_CODES.NOT_INITIALIZED,
      code: 'NOT_INITIALIZED',
    });
  }

  let scope = 'all';
  let queryParts = args;
  if (args.length > 0 && LIST_SCOPES.has(args[0])) {
    scope = args[0];
    queryParts = args.slice(1);
  }
  const rawQuery = queryParts.join(' ').trim();
  const query = rawQuery.length ? rawQuery : null;
  const needle = query ? query.toLowerCase() : null;

  const isProjectScope = Boolean(opts.project)
    || ['projects', 'project', 'project-skills', 'project-skill'].includes(scope);
  const wantSkills = !opts.project && (scope === 'all' || scope === 'skills' || scope === 'skill');
  const wantExtensions = !opts.project && (scope === 'all' || scope === 'extensions' || scope === 'extension');
  const wantProjectSkills = Boolean(opts.project) || scope === 'all' || isProjectScope;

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
        ? stripControlChars(`${upstream.source}${upstream.archived ? ' (archived)' : ''}`).trim()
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
          ? stripControlChars(`${extMeta.source}${extMeta.note ? ` (${extMeta.note})` : ''}`).trim()
          : pkgMeta.upstream;
        allExtensions.push({
          entry: {
            host,
            id: ext.id,
            version: ext.version,
            status: available ? (inspected?.status ?? 'unknown') : 'host-not-installed',
            upstream: sourceLabel,
            description: pkgMeta.description || '',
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

  let projectSkillEntries = [];
  let totalProjectSkills = 0;
  if (wantProjectSkills) {
    const repoProjects = discoverRepoProjects(cfg.repoPath);
    const projectReports = inspectProjects(cfg.repoPath, cfg, ledger);
    const reportByName = new Map(projectReports.map(r => [r.name, r]));
    const allProjectSkills = [];
    for (const proj of repoProjects) {
      if (opts.project && proj.name !== opts.project) continue;
      const report = reportByName.get(proj.name);
      const isBound = Object.hasOwn(cfg.projects ?? {}, proj.name);
      for (const s of proj.skills) {
        let status;
        if (!isBound) {
          status = 'unbound';
        } else if (report?.missingLocalDir) {
          status = 'missing-local-dir';
        } else {
          const itemStatuses = (report?.items ?? [])
            .filter(i => i.kind === 'project-skill' && i.id === s.id)
            .map(i => i.status);
          status = summarizeSkillStatus(itemStatuses);
        }
        const { summary, full } = readSkillDescriptions(s.path);
        const projUpstream = upstreams.skills?.[`project/${proj.name}/${s.id}`] ?? null;
        const projUpstreamLabel = projUpstream?.source
          ? stripControlChars(`${projUpstream.source}${projUpstream.archived ? ' (archived)' : ''}`).trim()
          : null;
        allProjectSkills.push({
          entry: {
            project: proj.name,
            id: s.id,
            status,
            upstream: projUpstreamLabel,
            archived: Boolean(projUpstream?.archived),
            description: summary,
            path: s.path,
            repoRel: `projects/${proj.name}/skills/${s.id}`,
          },
          fullDescription: full,
        });
      }
    }
    totalProjectSkills = allProjectSkills.length;
    projectSkillEntries = allProjectSkills
      .filter(({ entry, fullDescription }) => {
        if (opts.issues && entry.status === 'synced') return false;
        return matchesQuery(needle, [
          entry.project,
          entry.id,
          `${entry.project}/${entry.id}`,
          `project/${entry.project}/${entry.id}`,
          entry.upstream,
          fullDescription,
        ]);
      })
      .map(({ entry }) => entry);
  }

  const showProjectSkills = isProjectScope || totalProjectSkills > 0;

  if (opts.json) {
    const payload = {
      schema_version: SCHEMA_VERSION,
      ok: true,
      code: 'OK',
      repo: cfg.repoPath,
      skillTargets: cfg.skillTargets,
      ...(opts.project ? { project: opts.project } : {}),
      ...(query ? { query } : {}),
      ...(opts.issues ? { issues: true } : {}),
      ...(wantSkills ? { skills: skillEntries } : {}),
      ...(wantExtensions ? { extensions: extensionEntries } : {}),
      ...(showProjectSkills ? { projectSkills: projectSkillEntries } : {}),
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
        emptyHint: `${style.dim('(none) — run')} ${style.cmd('agear sync')} ${style.dim('to adopt local skills, or')} ${style.cmd('agear add <owner/repo>')}`,
      }));
    } else {
      const nameWidth = Math.min(34, Math.max(12, ...skillEntries.map(s => s.id.length)));
      const statusWidth = Math.max(11, ...skillEntries.map(s => s.status.length));
      for (const s of skillEntries) {
        const paddedName = s.id.padEnd(nameWidth);
        const paddedStatus = s.status.padEnd(statusWidth);
        const srcTag = s.upstream ? `[${s.upstream}]` : '[local]';
        const srcStyled = s.upstream ? style.white(srcTag) : style.dim(srcTag);
        const desc = s.description ? style.dim(` · ${s.description}`) : '';
        lines.push(`  ${style.white(paddedName)}  ${formatListStatus(paddedStatus, s.status)}  ${srcStyled}${desc}`);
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
        const srcStyled = e.upstream ? style.white(srcTag) : style.dim(srcTag);
        lines.push(`  ${style.white(paddedHost)}  ${style.white(paddedId)}  ${style.dim(paddedVer)}  ${formatListStatus(paddedStatus, e.status)}  ${srcStyled}`);
      }
    }
  }

  if (showProjectSkills) {
    if (lines.length) lines.push('');
    const countLabel = isFiltered ? `${projectSkillEntries.length}/${totalProjectSkills}` : `${projectSkillEntries.length}`;
    const metaParts = [
      opts.project ? `project: ${opts.project}` : null,
      filterSuffix || null,
    ].filter(Boolean);
    const metaTail = metaParts.length ? ` ${style.dim(`· ${metaParts.join(' · ')}`)}` : '';
    lines.push(`${section(`Project Skills (${countLabel})`)}${metaTail}`);
    if (!projectSkillEntries.length) {
      lines.push(formatEmptyScopeLine({
        total: totalProjectSkills,
        query,
        issues: Boolean(opts.issues),
        emptyHint: `${style.dim('(none) — run')} ${style.cmd('agear project add .')} ${style.dim('inside a project')}`,
      }));
    } else {
      const projWidth = Math.max(12, ...projectSkillEntries.map(p => p.project.length));
      const idWidth = Math.min(34, Math.max(12, ...projectSkillEntries.map(p => p.id.length)));
      const statusWidth = Math.max(11, ...projectSkillEntries.map(p => p.status.length));
      for (const ps of projectSkillEntries) {
        const paddedProj = ps.project.padEnd(projWidth);
        const paddedId = ps.id.padEnd(idWidth);
        const paddedStatus = ps.status.padEnd(statusWidth);
        const srcTag = ps.upstream ? `[${ps.upstream}]` : '[local]';
        const srcStyled = ps.upstream ? style.white(srcTag) : style.dim(srcTag);
        const desc = ps.description ? style.dim(` · ${ps.description}`) : '';
        lines.push(`  ${style.white(paddedProj)}  ${style.white(paddedId)}  ${formatListStatus(paddedStatus, ps.status)}  ${srcStyled}${desc}`);
      }
    }
  }

  const nextBlock = buildListNextSteps({
    skillEntries,
    extensionEntries,
    projectSkillEntries,
    totalSkills,
    totalExtensions,
    totalProjectSkills,
    query,
    issues: Boolean(opts.issues),
  });
  if (nextBlock) {
    lines.push('', nextBlock);
  }

  return { text: lines.join('\n'), skills: skillEntries, extensions: extensionEntries, projectSkills: projectSkillEntries };
}

/**
 * Search managed skills, host extensions, and project skills by keyword or filter flags.
 */
export function runSearch(args = [], opts = {}) {
  const queryParts = args.length > 0 && LIST_SCOPES.has(args[0]) ? args.slice(1) : args;
  const query = queryParts.join(' ').trim();
  if (!query && !opts.issues && !opts.host && !opts.project) {
    throw new AgearError('Usage: agear search [skills | extensions | projects] <query> [--host <host>] [--project <name>] [--issues] [-j]');
  }
  return runList(args, opts);
}
