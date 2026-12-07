import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, resolvePathArg, userHome } from '../core/config.mjs';
import { dirtyPaths, isGitRepo } from '../core/git.mjs';
import { directoryHash, formatSecretFindings, isValidId, loadAllowSecretRules, scanFilesForSecrets } from '../core/safety.mjs';
import { callout, createProgress, icon, style } from '../core/ui.mjs';
import {
  copyUpstreamTree,
  discoverSkillsInClone,
  importFromSkillLock,
  loadUpstreams,
  normalizeRepoSpec,
  resolveRemoteHead,
  saveUpstreams,
  shallowClone,
} from '../core/upstream.mjs';
import { runApply } from './apply.mjs';
import { runSync } from './sync.mjs';

export function runAddSkill(args, opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agent-sync init\` first.`);
  }
  const [repoSpec] = args;
  if (!repoSpec) {
    throw new Error('Usage: agent-sync add <owner/repo | git-url> [--subpath <dir>] [--name <id>] [--ref <branch>] [--no-apply]');
  }

  const { source, url } = normalizeRepoSpec(repoSpec);
  const progress = opts.progress ?? createProgress({ onUpdate: opts.onProgress });
  const ownsProgress = !opts.progress;
  let cloned;
  try {
    progress.update(`Cloning ${source}...`);
    cloned = shallowClone(url, opts.ref || null);
    progress.update(`Discovering skills in ${source}...`);
    const discovered = discoverSkillsInClone(cloned.dir, opts.subpath || null);
    if (!discovered.length) {
      throw new Error(`No SKILL.md found in ${source}. Specify --subpath <dir> if it lives deeper.`);
    }

    let targets = discovered;
    if (opts.name && !opts.subpath && discovered.length > 1) {
      const matched = discovered.filter(d => d.id === opts.name);
      if (!matched.length) {
        throw new Error(`Skill "${opts.name}" not found in ${source}. Available: ${discovered.map(d => d.id).join(', ')}`);
      }
      targets = matched;
    }

    const upstreams = loadUpstreams(cfg.repoPath);
    const added = [];
    for (let i = 0; i < targets.length; i++) {
      const item = targets[i];
      const id = (targets.length === 1 && opts.name) ? opts.name : (item.id || source.split('/').at(-1).replace(/\.git$/u, ''));
      if (!isValidId(id)) {
        throw new Error(`Invalid skill id "${id}". Pass --name <valid-id>.`);
      }
      progress.update(`Copying skill/${id} (${i + 1}/${targets.length})...`);
      const dest = join(cfg.repoPath, 'skills', id);
      const treeHash = copyUpstreamTree(item.dir, dest, opts.exclude ?? []);
      upstreams.skills[id] = {
        source,
        url,
        subpath: item.subpath,
        ref: opts.ref || null,
        commit: cloned.commit,
        treeHash,
        exclude: opts.exclude ?? [],
        updatedAt: new Date().toISOString(),
      };
      added.push({ id, subpath: item.subpath, commit: cloned.commit });
    }

    saveUpstreams(cfg.repoPath, upstreams);

    progress.update('Scanning added skill(s) for secrets...');
    const dirty = dirtyPaths(cfg.repoPath).filter(p => added.some(a => p.startsWith(`skills/${a.id}/`)));
    const findings = scanFilesForSecrets(cfg.repoPath, dirty, loadAllowSecretRules(cfg.repoPath));

    const lines = [
      `${icon.ok()} ${style.bold(`Added ${added.length} skill(s)`)} ${style.dim('from')} ${style.cyan(source)} ${style.dim(`(${cloned.commit.slice(0, 8)})`)}:`,
      ...added.map(a => `  ${icon.bullet()} ${style.bold(`skill/${a.id}`)} ${style.dim(`(subpath: ${a.subpath})`)}`),
    ];
    if (findings.length) {
      lines.push('', `${icon.warn()} ${style.boldYellow(`Warning: ${findings.length} potential secret match(es) detected:`)}`);
      lines.push(formatSecretFindings(findings));
    }

    if (!opts.noApply) {
      const applied = runApply({ host: opts.host, progress });
      lines.push('', applied.text);
    }
    lines.push('', callout('Next steps', [
      `Run ${style.cmd('agent-sync sync')} to push to your personal repo and share with other machines.`,
    ], 'info'));
    return { text: lines.join('\n'), added, findings };
  } finally {
    if (cloned) cloned.cleanup();
    if (ownsProgress) progress.stop();
  }
}

export async function runUpdateSkills(args, opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agent-sync init\` first.`);
  }
  const upstreams = loadUpstreams(cfg.repoPath);
  const allEntries = Object.entries(upstreams.skills);
  if (!allEntries.length) {
    return {
      text: [
        'No upstream GitHub skills are tracked yet in upstreams.json.',
        'Next:',
        '  - Import existing GitHub sources from ~/.agents/.skill-lock.json: `agent-sync upstream import-lock`',
        '  - Or add a GitHub skill directly: `agent-sync add <owner/repo>`',
      ].join('\n'),
      updated: [],
      upToDate: [],
      errors: [],
    };
  }

  let selected;
  if (args.length > 0) {
    selected = [];
    for (const id of args) {
      if (!Object.hasOwn(upstreams.skills, id)) {
        throw new Error(`Skill "${id}" is not tracked in upstreams.json. Run \`agent-sync upstream list\` to see tracked skills.`);
      }
      selected.push([id, upstreams.skills[id]]);
    }
  } else {
    selected = allEntries;
  }

  // Separate archived/snapshot-only entries from actively tracked GitHub upstreams.
  const archived = [];
  const activeSelected = [];
  for (const pair of selected) {
    if (pair[1]?.archived || !pair[1]?.url) archived.push(pair[0]);
    else activeSelected.push(pair);
  }

  // Group by unique (url, ref) so multi-skill repos like mattpocock/skills are fetched only ONCE.
  const groups = new Map();
  for (const [id, meta] of activeSelected) {
    const key = `${meta.url}\0${meta.ref ?? ''}`;
    if (!groups.has(key)) groups.set(key, { url: meta.url, ref: meta.ref ?? null, source: meta.source, items: [] });
    groups.get(key).items.push([id, meta]);
  }

  const updated = [];
  const upToDate = [];
  const available = [];
  const errors = [];
  const ownsProgress = !opts.progress;
  const progress = opts.progress ?? createProgress({ onUpdate: opts.onProgress });

  const totalRepos = groups.size;
  let repoIdx = 0;

  try {
    for (const group of groups.values()) {
      repoIdx += 1;
      const skillCountLabel = group.items.length > 1 ? ` (${group.items.length} skills)` : ` (${group.items[0][0]})`;
      progress.update(`[${repoIdx}/${totalRepos}] Checking upstream: ${group.source}${skillCountLabel}...`);

      let remoteCommit;
      try {
        remoteCommit = resolveRemoteHead(group.url, group.ref);
      } catch (error) {
        errors.push(`${group.source}: ${error.message}`);
        continue;
      }

      const needsFetch = group.items.some(([, meta]) => meta.commit !== remoteCommit);
      if (!needsFetch) {
        for (const [id] of group.items) upToDate.push(id);
        continue;
      }

      if (opts.check) {
        for (const [id, meta] of group.items) {
          if (meta.commit === remoteCommit) upToDate.push(id);
          else available.push({ id, source: group.source, from: meta.commit?.slice(0, 8) ?? 'unpinned', to: remoteCommit.slice(0, 8) });
        }
        continue;
      }

      progress.update(`[${repoIdx}/${totalRepos}] Cloning ${group.source}${skillCountLabel}...`);
      let cloned;
      try {
        cloned = shallowClone(group.url, group.ref);
      } catch (error) {
        errors.push(`${group.source}: ${error.message}`);
        continue;
      }

      try {
        for (const [id, meta] of group.items) {
          progress.update(`[${repoIdx}/${totalRepos}] Updating skill/${id} from ${group.source}...`);
          const sub = meta.subpath || '.';
          const srcDir = sub === '.' ? cloned.dir : join(cloned.dir, sub);
          const destDir = join(cfg.repoPath, 'skills', id);
          if (!existsSync(join(srcDir, 'SKILL.md'))) {
            errors.push(`skill/${id}: upstream subpath "${sub}" no longer contains SKILL.md in ${group.source}`);
            continue;
          }
          const beforeHash = existsSync(destDir) ? directoryHash(destDir) : null;
          const afterHash = copyUpstreamTree(srcDir, destDir, meta.exclude ?? []);
          upstreams.skills[id] = {
            ...meta,
            commit: cloned.commit,
            treeHash: afterHash,
            updatedAt: new Date().toISOString(),
          };
          if (beforeHash === afterHash) {
            upToDate.push(id);
          } else {
            updated.push({ id, source: group.source, commit: cloned.commit.slice(0, 8) });
          }
        }
      } finally {
        cloned.cleanup();
      }
    }

    if (!opts.check) {
      progress.update('Saving upstreams.json...');
      saveUpstreams(cfg.repoPath, upstreams);
    }

    const lines = [];
    if (opts.check) {
      lines.push(`${icon.ok()} ${style.bold(`Checked ${activeSelected.length} active upstream skill(s) across ${groups.size} repo(s)`)}${archived.length ? style.dim(` (${archived.length} archived snapshot(s) skipped)`) : ''}:`);
      if (available.length) {
        lines.push(`  ${style.boldYellow(`Updates available (${available.length}):`)}`);
        for (const item of available) {
          lines.push(`    ${icon.bullet()} ${style.bold(`skill/${item.id}`)} ${style.dim(`(${item.source}: ${item.from} -> ${item.to})`)}`);
        }
        lines.push('', callout('Next steps', [
          `Run ${style.cmd('agent-sync update')} ${style.dim('(or')} ${style.cmd('agent-sync update <skill-id>')}${style.dim(')')} to pull upstream updates.`,
        ], 'info'));
      } else {
        lines.push(`  ${style.ok('All tracked upstream skills are up to date.')}`);
      }
    } else {
      lines.push(`${icon.ok()} ${style.bold('Upstream check complete')} ${style.dim(`(${groups.size} repo(s)${archived.length ? `, ${archived.length} archived skipped` : ''})`)}:`);
      if (updated.length) {
        lines.push(`  ${style.boldGreen(`Updated (${updated.length}):`)}`);
        for (const item of updated) {
          lines.push(`    ${icon.bullet()} ${style.bold(`skill/${item.id}`)} ${style.dim(`(${item.source} @ ${item.commit})`)}`);
        }
      }
      if (upToDate.length) {
        lines.push(`  ${style.dim(`Unchanged / up to date (${upToDate.length}):`)} ${upToDate.slice(0, 8).join(', ')}${upToDate.length > 8 ? style.dim(` (+${upToDate.length - 8} more)`) : ''}`);
      }
    }

    if (errors.length) {
      lines.push('', `${icon.err()} ${style.boldRed('Errors:')}`);
      for (const err of errors) lines.push(`  ${icon.bullet()} ${style.red(err)}`);
    }

    if (!opts.check && updated.length > 0) {
      progress.update('Scanning updated skill(s) for secrets...');
      const dirty = dirtyPaths(cfg.repoPath).filter(p => updated.some(u => p.startsWith(`skills/${u.id}/`)));
      const findings = scanFilesForSecrets(cfg.repoPath, dirty, loadAllowSecretRules(cfg.repoPath));
      if (findings.length) {
        lines.push('', `${icon.warn()} ${style.boldYellow(`Warning: ${findings.length} potential secret match(es) in updated skill(s):`)}`);
        lines.push(formatSecretFindings(findings));
      }
      if (opts.sync) {
        const synced = await runSync({
          message: `update: upstream skills (${updated.map(u => u.id).slice(0, 4).join(', ')})`,
          host: opts.host,
          progress,
        });
        lines.push('', synced.text);
      } else {
        lines.push('', callout('Next steps', [
          `Review changes with ${style.cmd(`git -C ${cfg.repoPath} diff`)}, then run ${style.cmd('agent-sync sync')} to push to all your machines.`,
        ], 'info'));
      }
    }

    return { text: lines.join('\n'), updated, upToDate, available, errors };
  } finally {
    if (ownsProgress) progress.stop();
  }
}

export function runUpstream(args) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agent-sync init\` first.`);
  }
  const [sub = 'list', ...rest] = args;

  if (sub === 'list') {
    const upstreams = loadUpstreams(cfg.repoPath);
    const entries = Object.entries(upstreams.skills);
    if (!entries.length) {
      return {
        text: 'No upstream skills tracked yet.\nNext: `agent-sync upstream import-lock` or `agent-sync add <owner/repo>`.',
        entries: [],
      };
    }
    const lines = [
      `Tracked upstream skills (${entries.length}):`,
      ...entries.map(([id, m]) => m.archived
        ? `  - ${id}: ${m.source} (archived snapshot)`
        : `  - ${id}: ${m.source} (subpath: ${m.subpath || '.'}, commit: ${m.commit ? m.commit.slice(0, 8) : 'unpinned'})`),
      '',
      'Next: run `agent-sync update --check` to check GitHub for newer commits.',
    ];
    return { text: lines.join('\n'), entries };
  }

  if (sub === 'import-lock') {
    const lockPath = rest[0]
      ? resolvePathArg(rest[0])
      : join(userHome(), '.agents', '.skill-lock.json');
    const { imported, skipped } = importFromSkillLock(cfg.repoPath, lockPath);
    const lines = [
      `Imported ${imported.length} upstream source(s) from ${lockPath} into upstreams.json.`,
    ];
    if (skipped.length) {
      lines.push(`Skipped ${skipped.length} entry/entries (${skipped.slice(0, 5).map(s => `${s.id}: ${s.reason}`).join(', ')}${skipped.length > 5 ? ', ...' : ''}).`);
    }
    lines.push('', 'Next: run `agent-sync update --check` to check for upstream GitHub updates, then `agent-sync sync`.');
    return { text: lines.join('\n'), imported, skipped };
  }

  if (sub === 'remove' || sub === 'untrack') {
    const id = rest[0];
    if (!id) throw new Error('Usage: agent-sync upstream remove <skill-id>');
    const upstreams = loadUpstreams(cfg.repoPath);
    if (!Object.hasOwn(upstreams.skills, id)) {
      return { text: `Skill "${id}" is not tracked in upstreams.json.` };
    }
    delete upstreams.skills[id];
    saveUpstreams(cfg.repoPath, upstreams);
    return { text: `Stopped tracking upstream for "${id}" (local skill files kept).` };
  }

  throw new Error('Usage: agent-sync upstream [list | import-lock [lockfile] | remove <skill-id>]');
}
