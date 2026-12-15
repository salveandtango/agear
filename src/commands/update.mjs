import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, resolvePathArg, userHome } from '../core/config.mjs';
import { dirtyPaths, isGitRepo } from '../core/git.mjs';
import { directoryHash, formatSecretFindings, isValidId, loadAllowSecretRules, scanFilesForSecrets } from '../core/safety.mjs';
import { callout, createProgress, formatSampleList, icon, section, style } from '../core/ui.mjs';
import {
  copyUpstreamTree,
  discoverSkillsInClone,
  importFromSkillLock,
  loadUpstreams,
  normalizeRepoSpec,
  resolveRemoteHeadAsync,
  saveUpstreams,
  shallowClone,
  shallowCloneAsync,
} from '../core/upstream.mjs';
import { runApply } from './apply.mjs';
import { runSync } from './sync.mjs';

const DEFAULT_UPDATE_CONCURRENCY = 5;

function buildGitOpts(opts) {
  const gitOpts = {};
  if (opts.env !== undefined) gitOpts.env = opts.env;
  if (opts.checkGhAuth !== undefined) gitOpts.checkGhAuth = opts.checkGhAuth;
  return gitOpts;
}

function resolveConcurrency(value) {
  if (value === undefined) return DEFAULT_UPDATE_CONCURRENCY;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? Math.max(1, Math.floor(parsed)) : DEFAULT_UPDATE_CONCURRENCY;
}

async function runWithConcurrency(items, concurrency, worker) {
  if (!items.length) return [];
  const results = new Array(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, items.length);
  const workers = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(workers);
  return results;
}

function formatUpdateProgress({ completed, totalRepos, active, actionText }) {
  const activeNames = [...active.values()];
  const activeSummary = activeNames.length > 1
    ? ` (${activeNames.length} active: ${activeNames.slice(0, 2).join(', ')}${activeNames.length > 2 ? `, +${activeNames.length - 2}` : ''})`
    : '';
  return `[${completed}/${totalRepos}] ${actionText}${activeSummary}...`;
}

async function processUpstreamGroup(group, index, { cfg, check, gitOpts, onPhase }) {
  const result = { updated: [], upToDate: [], available: [], errors: [], skillUpdates: [] };
  const skillCountLabel = group.items.length > 1 ? ` (${group.items.length} skills)` : ` (${group.items[0][0]})`;

  onPhase(index, group.source, `Checking ${group.source}${skillCountLabel}`);
  let remoteCommit;
  try {
    remoteCommit = await resolveRemoteHeadAsync(group.url, group.ref, gitOpts);
  } catch (error) {
    result.errors.push(`${group.source}: ${error.message}`);
    return result;
  }

  const needsFetch = group.items.some(([, meta]) => meta.commit !== remoteCommit);
  if (!needsFetch) {
    for (const [id] of group.items) result.upToDate.push(id);
    return result;
  }

  if (check) {
    for (const [id, meta] of group.items) {
      if (meta.commit === remoteCommit) result.upToDate.push(id);
      else result.available.push({ id, source: group.source, from: meta.commit?.slice(0, 8) ?? 'unpinned', to: remoteCommit.slice(0, 8) });
    }
    return result;
  }

  onPhase(index, group.source, `Cloning ${group.source}${skillCountLabel}`);
  let cloned;
  try {
    cloned = await shallowCloneAsync(group.url, group.ref, gitOpts);
  } catch (error) {
    result.errors.push(`${group.source}: ${error.message}`);
    return result;
  }

  try {
    for (const [id, meta] of group.items) {
      onPhase(index, group.source, `Updating skill/${id} from ${group.source}`);
      const sub = meta.subpath || '.';
      const srcDir = sub === '.' ? cloned.dir : join(cloned.dir, sub);
      const destDir = join(cfg.repoPath, 'skills', id);
      if (!existsSync(join(srcDir, 'SKILL.md'))) {
        result.errors.push(`skill/${id}: upstream subpath "${sub}" no longer contains SKILL.md in ${group.source}`);
        continue;
      }
      const beforeHash = existsSync(destDir) ? directoryHash(destDir) : null;
      const afterHash = copyUpstreamTree(srcDir, destDir, meta.exclude ?? []);
      result.skillUpdates.push([id, {
        ...meta,
        commit: cloned.commit,
        treeHash: afterHash,
        updatedAt: new Date().toISOString(),
      }]);
      if (beforeHash === afterHash) {
        result.upToDate.push(id);
      } else {
        result.updated.push({ id, source: group.source, commit: cloned.commit.slice(0, 8) });
      }
    }
  } finally {
    cloned.cleanup();
  }

  return result;
}

export function runAddSkill(args, opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`);
  }
  const [repoSpec] = args;
  if (!repoSpec) {
    throw new Error('Usage: agear add <owner/repo | git-url> [--subpath <dir>] [--name <id>] [--ref <branch>] [--no-apply]');
  }

  const { source, url } = normalizeRepoSpec(repoSpec);
  const progress = opts.progress ?? createProgress({ onUpdate: opts.onProgress });
  const ownsProgress = !opts.progress;
  let cloned;
  try {
    progress.update(`Cloning ${source}...`);
    cloned = shallowClone(url, opts.ref || null, buildGitOpts(opts));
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
      lines.push(formatSecretFindings(findings, { repoDir: cfg.repoPath }));
    }

    if (!opts.noApply) {
      const applied = runApply({
        host: opts.host,
        progress,
        env: opts.env,
        secretsFile: opts.secretsFile,
        checkGhAuth: opts.checkGhAuth,
      });
      lines.push('', applied.text);
    }
    lines.push('', callout('Next steps', [
      `Run ${style.cmd('agear sync')} to push to your personal repo and share with other machines.`,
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
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`);
  }
  const upstreams = loadUpstreams(cfg.repoPath);
  const allEntries = Object.entries(upstreams.skills);
  if (!allEntries.length) {
    return {
      text: [
        'No upstream GitHub skills are tracked yet in upstreams.json.',
        'Next:',
        '  - Import existing GitHub sources from ~/.agents/.skill-lock.json: `agear upstream import-lock`',
        '  - Or add a GitHub skill directly: `agear add <owner/repo>`',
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
        throw new Error(`Skill "${id}" is not tracked in upstreams.json. Run \`agear upstream list\` to see tracked skills.`);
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
  const gitOpts = buildGitOpts(opts);
  const concurrency = resolveConcurrency(opts.concurrency);
  const groupList = [...groups.values()];
  const totalRepos = groupList.length;
  let completed = 0;
  const active = new Map();

  const onPhase = (index, source, actionText) => {
    active.set(index, source);
    progress.update(formatUpdateProgress({ completed, totalRepos, active, actionText }));
  };

  try {
    const groupResults = await runWithConcurrency(groupList, concurrency, async (group, index) => {
      try {
        return await processUpstreamGroup(group, index, {
          cfg,
          check: Boolean(opts.check),
          gitOpts,
          onPhase,
        });
      } finally {
        active.delete(index);
        completed += 1;
        const remaining = [...active.values()];
        const tail = remaining.length
          ? `Finished ${group.source}; active: ${remaining.slice(0, 2).join(', ')}${remaining.length > 2 ? `, +${remaining.length - 2}` : ''}`
          : `${opts.check ? 'Checked' : 'Processed'} ${totalRepos} upstream repo(s)`;
        progress.update(`[${completed}/${totalRepos}] ${tail}...`);
      }
    });

    for (const res of groupResults) {
      updated.push(...res.updated);
      upToDate.push(...res.upToDate);
      available.push(...res.available);
      errors.push(...res.errors);
      for (const [id, newMeta] of res.skillUpdates) {
        upstreams.skills[id] = newMeta;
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
          `Run ${style.cmd('agear update')} ${style.dim('(or')} ${style.cmd('agear update <skill-id>')}${style.dim(')')} to pull upstream updates.`,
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
        lines.push(`  ${style.dim(`Unchanged / up to date (${upToDate.length}):`)} ${formatSampleList(upToDate, 8, x => String(x), { dimMore: true })}`);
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
        lines.push(formatSecretFindings(findings, { repoDir: cfg.repoPath }));
      }
      if (opts.sync) {
        const synced = await runSync({
          message: `update: upstream skills (${updated.map(u => u.id).slice(0, 4).join(', ')})`,
          host: opts.host,
          progress,
          env: opts.env,
          secretsFile: opts.secretsFile,
          checkGhAuth: opts.checkGhAuth,
        });
        lines.push('', synced.text);
      } else {
        lines.push('', callout('Next steps', [
          `Review changes with ${style.cmd('agear diff')}, then run ${style.cmd('agear sync')} to push to all your machines.`,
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
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`);
  }
  const [sub = 'list', ...rest] = args;

  if (sub === 'list') {
    const upstreams = loadUpstreams(cfg.repoPath);
    const entries = Object.entries(upstreams.skills);
    if (!entries.length) {
      return {
        text: [
          `${icon.info()} ${style.dim('No upstream skills tracked yet.')}`,
          '',
          callout('Next steps', [
            `Run ${style.cmd('agear upstream import-lock')} or ${style.cmd('agear add <owner/repo>')}.`,
          ], 'info'),
        ].join('\n'),
        entries: [],
      };
    }
    const idWidth = Math.max(12, ...entries.map(([id]) => id.length + 1));
    const lines = [section(`Tracked upstream skills (${entries.length}):`)];
    for (const [id, m] of entries) {
      const label = `${id}:`.padEnd(idWidth);
      const detail = m.archived
        ? style.yellow('(archived snapshot)')
        : style.dim(`(subpath: ${m.subpath || '.'}, commit: ${m.commit ? m.commit.slice(0, 8) : 'unpinned'})`);
      lines.push(`  ${icon.bullet()} ${style.bold(label)}  ${style.cyan(m.source)} ${detail}`);
    }
    lines.push('', callout('Next steps', [
      `Run ${style.cmd('agear update --check')} to check GitHub for newer commits.`,
    ], 'info'));
    return { text: lines.join('\n'), entries };
  }

  if (sub === 'import-lock') {
    const lockPath = rest[0]
      ? resolvePathArg(rest[0])
      : join(userHome(), '.agents', '.skill-lock.json');
    const { imported, skipped } = importFromSkillLock(cfg.repoPath, lockPath);
    const lines = [
      `${icon.ok()} ${style.bold(`Imported ${imported.length} upstream source(s)`)} ${style.dim('from')} ${style.path(lockPath)} ${style.dim('into upstreams.json.')}`,
    ];
    if (skipped.length) {
      const sample = skipped.slice(0, 5).map(s => `${s.id}: ${s.reason}`).join(', ');
      lines.push(`  ${icon.warn()} ${style.yellow(`Skipped ${skipped.length} entry/entries`)} ${style.dim(`(${sample}${skipped.length > 5 ? ', ...' : ''}).`)}`);
    }
    lines.push('', callout('Next steps', [
      `Run ${style.cmd('agear update --check')} to check for upstream GitHub updates, then ${style.cmd('agear sync')}.`,
    ], 'info'));
    return { text: lines.join('\n'), imported, skipped };
  }

  if (sub === 'remove' || sub === 'untrack') {
    const id = rest[0];
    if (!id) throw new Error('Usage: agear upstream remove <skill-id>');
    const upstreams = loadUpstreams(cfg.repoPath);
    if (!Object.hasOwn(upstreams.skills, id)) {
      return { text: `${icon.info()} ${style.dim(`Skill "${id}" is not tracked in upstreams.json.`)}` };
    }
    delete upstreams.skills[id];
    saveUpstreams(cfg.repoPath, upstreams);
    return {
      text: `${icon.ok()} ${style.green(`Stopped tracking upstream for "${id}"`)} ${style.dim('(local skill files kept).')}`,
    };
  }

  throw new Error('Usage: agear upstream [list | import-lock [lockfile] | remove <skill-id>]');
}
