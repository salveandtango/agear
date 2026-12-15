import { hostname } from 'node:os';
import { createTerminalPromptIO, resolveConflictFile } from '../ai/resolver.mjs';
import { loadApplied, loadConfig } from '../core/config.mjs';
import {
  aheadBehind,
  commit,
  conflictFiles,
  currentBranch,
  dirtyPaths,
  fetchRemote,
  getRemoteUrl,
  hasHead,
  isGitRepo,
  mergeAbort,
  mergeCommit,
  mergeInProgress,
  mergeRef,
  pushBranch,
  readConflictStages,
  remoteRefExists,
  runGit,
  stageAll,
  stageFiles,
} from '../core/git.mjs';
import { formatSecretFindings, loadAllowSecretRules, scanFilesForSecrets } from '../core/safety.mjs';
import { callout, createProgress, icon, style } from '../core/ui.mjs';
import { harvestProjects } from '../hosts/projects.mjs';
import { runApply } from './apply.mjs';
import { groupPathsByUnit } from './status.mjs';

function assertNoSecrets(repoDir, paths) {
  const findings = scanFilesForSecrets(repoDir, paths, loadAllowSecretRules(repoDir));
  if (findings.length > 0) {
    throw new Error(
      `Sync blocked: found ${findings.length} potential secret(s):\n${formatSecretFindings(findings)}\nRemove secrets or mark intentional examples before syncing.`
    );
  }
}

async function resolveAllConflicts(repoDir, cfg, opts) {
  const aiConfig = {
    ...cfg.ai,
    ...(opts.aiProvider ? { provider: opts.aiProvider } : {}),
    ...(opts.aiModel ? { model: opts.aiModel } : {}),
  };
  const io = opts.io ?? createTerminalPromptIO();
  const files = conflictFiles(repoDir);
  const resolved = [];
  const skipped = [];

  for (const file of files) {
    const stages = readConflictStages(repoDir, file);
    const outcome = await resolveConflictFile(repoDir, stages, {
      aiConfig,
      io,
      invoke: opts.invokeAi,
      detect: opts.detectAi,
    });
    if (outcome.status === 'resolved') {
      assertNoSecrets(repoDir, [file]);
      stageFiles(repoDir, [file]);
      resolved.push({ file, strategy: outcome.strategy });
    } else if (outcome.status === 'deleted') {
      runGit(['rm', '-f', '--', file], { cwd: repoDir });
      resolved.push({ file, strategy: outcome.strategy });
    } else {
      skipped.push({ file, strategy: outcome.strategy });
    }
  }

  return { resolved, skipped };
}

export async function runSync(opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new Error(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`);
  }

  const repoDir = cfg.repoPath;
  const branch = currentBranch(repoDir);
  const remoteName = cfg.remote || 'origin';
  const remoteUrl = getRemoteUrl(repoDir, remoteName);
  const logLines = [];
  const ownsProgress = !opts.progress;
  const progress = opts.progress ?? createProgress({ onUpdate: opts.onProgress });

  try {
    if (opts.abort) {
      if (!mergeInProgress(repoDir)) {
        return { text: 'No merge is currently in progress.', status: 'noop' };
      }
      progress.update('Aborting in-progress merge...');
      mergeAbort(repoDir);
      return { text: 'Aborted in-progress merge. Local working tree restored.', status: 'aborted' };
    }

    if (opts.continueMerge) {
      if (!mergeInProgress(repoDir)) {
        return { text: 'No merge is currently in progress. Run `agear sync` normally.', status: 'noop' };
      }
      const remainingBefore = conflictFiles(repoDir);
      if (remainingBefore.length > 0) {
        progress.pause();
        const { resolved, skipped } = await resolveAllConflicts(repoDir, cfg, opts);
        if (resolved.length) {
          logLines.push(`Resolved ${resolved.length} file(s): ${resolved.map(r => `${r.file} (${r.strategy})`).join(', ')}`);
        }
        if (skipped.length) {
          logLines.push(`Still unresolved (${skipped.length}): ${skipped.map(s => s.file).join(', ')}`);
          logLines.push('Next: edit the remaining file(s) or re-run `agear sync --continue`, or `agear sync --abort`.');
          return { text: logLines.join('\n'), status: 'conflicts', skipped };
        }
      }
      progress.update('Scanning merged files for secrets...');
      assertNoSecrets(repoDir, dirtyPaths(repoDir));
      progress.update('Creating merge commit...');
      mergeCommit(repoDir, opts.message || `sync(${hostname()}): merge ${remoteName}/${branch}`);
      logLines.push('Completed merge commit.');
    } else {
      if (mergeInProgress(repoDir)) {
        throw new Error('A merge is already in progress. Run `agear sync --continue` or `agear sync --abort`.');
      }

      // 0. Harvest one-sided local edits from bound project directories
      if (Object.keys(cfg.projects ?? {}).length > 0) {
        progress.update('Checking bound projects for local edits...');
        const { harvested } = harvestProjects(repoDir, cfg, loadApplied());
        if (harvested.length > 0) {
          const items = harvested.slice(0, 4).map(h => `project/${h.project}/${h.id}`).join(', ')
            + (harvested.length > 4 ? ` (+${harvested.length - 4} more)` : '');
          logLines.push(`${icon.ok()} ${style.green('Harvested local project edits:')} ${style.bold(items)}`);
        }
      }

      // 1. Scan & commit local edits
      progress.update('Checking local workspace changes...');
      const localDirty = dirtyPaths(repoDir);
      if (localDirty.length > 0) {
        progress.update(`Scanning ${localDirty.length} changed file(s) for secrets...`);
        assertNoSecrets(repoDir, localDirty);
        progress.update('Committing local changes...');
        stageAll(repoDir);
        const units = groupPathsByUnit(localDirty);
        const summary = units.slice(0, 4).join(', ') + (units.length > 4 ? ` (+${units.length - 4} more)` : '');
        const message = opts.message || `sync(${hostname()}): update ${summary}`;
        commit(repoDir, message);
        logLines.push(`${icon.ok()} ${style.green('Committed local changes:')} ${style.bold(summary)}`);
      }

      // 2. Fetch & merge remote
      if (remoteUrl) {
        progress.update(`Fetching from ${remoteName}...`);
        fetchRemote(repoDir, remoteName);
        if (remoteRefExists(repoDir, remoteName, branch)) {
          const counts = aheadBehind(repoDir, remoteName, branch);
          if (!hasHead(repoDir) || counts.behind > 0) {
            progress.update(`Merging ${remoteName}/${branch}...`);
            const merged = mergeRef(repoDir, `${remoteName}/${branch}`);
            if (merged.ok) {
              if (!merged.upToDate) {
                logLines.push(merged.fastForward
                  ? `${icon.ok()} ${style.green(`Fast-forwarded from ${remoteName}/${branch}.`)}`
                  : `${icon.ok()} ${style.green(`Auto-merged ${remoteName}/${branch} without conflicts.`)}`);
              }
            } else {
              logLines.push(`${icon.warn()} ${style.boldYellow(`Merge conflicts detected in ${merged.conflicts.length} file(s):`)} ${merged.conflicts.join(', ')}`);
              progress.pause();
              const { resolved, skipped } = await resolveAllConflicts(repoDir, cfg, opts);
              if (resolved.length) {
                logLines.push(`${icon.ok()} ${style.green(`Resolved ${resolved.length} file(s):`)} ${resolved.map(r => `${r.file} (${r.strategy})`).join(', ')}`);
              }
              if (skipped.length) {
                logLines.push(`${icon.err()} ${style.boldRed(`Unresolved conflicts remain (${skipped.length}):`)} ${skipped.map(s => s.file).join(', ')}`);
                logLines.push('', callout('Next steps', [
                  `Edit remaining file(s) and run ${style.cmd('agear sync --continue')}, or cancel with ${style.cmd('agear sync --abort')}.`,
                ], 'warn'));
                return { text: logLines.join('\n'), status: 'conflicts', skipped };
              }
              progress.update('Committing resolved merge...');
              mergeCommit(repoDir, opts.message || `sync(${hostname()}): merge ${remoteName}/${branch}`);
              logLines.push(`${icon.ok()} ${style.green('Committed resolved merge.')}`);
            }
          }
        }
      }
    }

    // 3. Push if remote configured and ahead (or brand new remote branch)
    if (remoteUrl && !opts.noPush && hasHead(repoDir)) {
      const hasRemote = remoteRefExists(repoDir, remoteName, branch);
      const counts = hasRemote ? aheadBehind(repoDir, remoteName, branch) : { ahead: 1, behind: 0 };
      if (!hasRemote || counts.ahead > 0) {
        progress.update(`Pushing ${branch} to ${remoteName}...`);
        pushBranch(repoDir, remoteName, branch);
        logLines.push(`${icon.ok()} ${style.green(`Pushed ${branch} to ${remoteName}.`)}`);
      }
    } else if (!remoteUrl) {
      logLines.push(`${icon.warn()} ${style.yellow('No Git remote configured (local commit only).')} Set one with ${style.cmd('agear config set remote <git-url>')}`);
    }

    if (!logLines.length) {
      logLines.push(`${icon.ok()} ${style.dim('Git workspace is already up to date.')}`);
    }

    // 4. Declarative apply
    let applyResult = null;
    if (!opts.noApply) {
      applyResult = runApply({
        migrateLegacy: Boolean(opts.migrateLegacy),
        adopt: Boolean(opts.adopt),
        host: opts.host,
        noPrune: Boolean(opts.noPrune),
        progress,
        env: opts.env,
        secretsFile: opts.secretsFile,
      });
      logLines.push('', applyResult.text);
    }

    return { text: logLines.join('\n'), status: 'synced', applyResult };
  } finally {
    if (ownsProgress) progress.stop();
  }
}
