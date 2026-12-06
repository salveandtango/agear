import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadApplied, loadConfig, SUPPORTED_HOSTS } from '../core/config.mjs';
import { isGitRepo } from '../core/git.mjs';
import { loadUpstreams } from '../core/upstream.mjs';
import { discoverHostExtensions } from '../hosts/common.mjs';
import { HOST_PROJECTORS } from '../hosts/index.mjs';
import { discoverRepoSkills, inspectSkills } from '../hosts/skills.mjs';

function readSkillSummary(skillDir) {
  const file = join(skillDir, 'SKILL.md');
  if (!existsSync(file)) return '';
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
    return desc.length > 68 ? `${desc.slice(0, 65)}...` : desc;
  } catch {
    return '';
  }
}

function summarizeSkillStatus(statuses) {
  if (!statuses.length) return 'unprojected';
  if (statuses.every(s => s === 'synced')) return 'synced';
  const notable = [...new Set(statuses.filter(s => s !== 'synced'))];
  return notable.join(',');
}

export function runList(args, opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agent-sync init\` first.`);
  }

  const [scope = 'all'] = args;
  if (!['all', 'skills', 'skill', 'extensions', 'extension'].includes(scope)) {
    throw new Error('Usage: agent-sync list [skills | extensions] [--host <host>] [--json]');
  }
  const wantSkills = scope === 'all' || scope === 'skills' || scope === 'skill';
  const wantExtensions = scope === 'all' || scope === 'extensions' || scope === 'extension';

  if (opts.host && !SUPPORTED_HOSTS.includes(opts.host)) {
    throw new Error(`Unknown host "${opts.host}". Supported: ${SUPPORTED_HOSTS.join(', ')}`);
  }

  const ledger = loadApplied();
  const upstreams = loadUpstreams(cfg.repoPath);

  let skillEntries = [];
  if (wantSkills) {
    const repoSkills = discoverRepoSkills(cfg.repoPath);
    const inspected = inspectSkills(cfg.repoPath, ledger, cfg.skillTargets);
    const byId = new Map();
    for (const item of inspected) {
      if (item.status === 'ledger-orphan' || item.status === 'stale-removed') continue;
      if (!byId.has(item.id)) byId.set(item.id, []);
      byId.get(item.id).push(item.status);
    }
    skillEntries = repoSkills.map(s => {
      const upstream = upstreams.skills?.[s.id] ?? null;
      const upstreamLabel = upstream?.source
        ? `${upstream.source}${upstream.archived ? ' (archived)' : ''}`
        : null;
      return {
        id: s.id,
        status: summarizeSkillStatus(byId.get(s.id) ?? []),
        upstream: upstreamLabel,
        archived: Boolean(upstream?.archived),
        description: readSkillSummary(s.path),
        path: s.path,
      };
    });
  }

  let extensionEntries = [];
  if (wantExtensions) {
    const hostsToCheck = opts.host ? [opts.host] : SUPPORTED_HOSTS;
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
        let sourceLabel = extMeta?.source
          ? `${extMeta.source}${extMeta.note ? ` (${extMeta.note})` : ''}`
          : null;
        if (!sourceLabel) {
          const pkgFile = join(ext.path, 'package.json');
          if (existsSync(pkgFile)) {
            try {
              const pkg = JSON.parse(readFileSync(pkgFile, 'utf8'));
              const repoField = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
              const m = typeof repoField === 'string' && /github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/u.exec(repoField);
              if (m) sourceLabel = m[1];
            } catch { /* ignore */ }
          }
        }
        extensionEntries.push({
          host,
          id: ext.id,
          version: ext.version,
          status: available ? (inspected?.status ?? 'unknown') : 'host-not-installed',
          upstream: sourceLabel,
          path: ext.path,
        });
      }
    }
  }

  if (opts.json) {
    const payload = {
      repo: cfg.repoPath,
      skillTargets: cfg.skillTargets,
      ...(wantSkills ? { skills: skillEntries } : {}),
      ...(wantExtensions ? { extensions: extensionEntries } : {}),
    };
    return { text: JSON.stringify(payload, null, 2), ...payload };
  }

  const lines = [];

  if (wantSkills) {
    lines.push(`Skills (${skillEntries.length}) · targets: ${cfg.skillTargets.join(', ')}`);
    if (!skillEntries.length) {
      lines.push('  (none) — run `agent-sync import skills --link` or `agent-sync add <owner/repo>`');
    } else {
      const nameWidth = Math.min(34, Math.max(12, ...skillEntries.map(s => s.id.length)));
      for (const s of skillEntries) {
        const srcTag = s.upstream ? `[${s.upstream}]` : '[local]';
        const desc = s.description ? ` · ${s.description}` : '';
        lines.push(`  ${s.id.padEnd(nameWidth)}  ${s.status.padEnd(11)}  ${srcTag}${desc}`);
      }
    }
  }

  if (wantSkills && wantExtensions) lines.push('');

  if (wantExtensions) {
    lines.push(`Extensions (${extensionEntries.length})${opts.host ? ` · host: ${opts.host}` : ''}`);
    if (!extensionEntries.length) {
      lines.push('  (none) — run `agent-sync import extension <host> <dir>`');
    } else {
      for (const e of extensionEntries) {
        const srcTag = e.upstream ? `[${e.upstream}]` : '[local]';
        lines.push(`  ${e.host.padEnd(9)}  ${e.id.padEnd(28)}  v${e.version.padEnd(8)}  ${e.status.padEnd(10)}  ${srcTag}`);
      }
    }
  }

  return { text: lines.join('\n'), skills: skillEntries, extensions: extensionEntries };
}
