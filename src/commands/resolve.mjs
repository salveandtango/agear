import { loadApplied, loadConfig } from '../core/config.mjs';
import { collectConflicts, findConflict, resolveConflictById } from '../core/conflicts.mjs';
import { AgearError, EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';
import { isGitRepo, mergeInProgress } from '../core/git.mjs';
import { aiPromptLine, callout, icon, kv, section, style } from '../core/ui.mjs';

function serializeConflict(c, { includeStages = false } = {}) {
  const base = {
    id: c.id,
    kind: c.kind,
    ...(c.subkind ? { subkind: c.subkind } : {}),
    ...(c.file ? { file: c.file } : {}),
    ...(c.project ? { project: c.project } : {}),
    ...(c.itemId ? { itemId: c.itemId } : {}),
    repoPath: c.repoPath,
    localPaths: c.localPaths,
    hasMarkers: Boolean(c.hasMarkers),
    diff: c.diff,
  };
  if (includeStages && c.stages) {
    base.stages = {
      base: c.stages.base,
      local: c.stages.ours,
      remote: c.stages.theirs,
      working: c.stages.working,
    };
  }
  return base;
}

export async function runResolve(args = [], opts = {}) {
  const cfg = loadConfig();
  if (!isGitRepo(cfg.repoPath)) {
    throw new AgearError(`Workspace is not initialized at ${cfg.repoPath}. Run \`agear init\` first.`, {
      exitCode: EXIT_CODES.NOT_INITIALIZED,
      code: 'NOT_INITIALIZED',
    });
  }

  const ledger = loadApplied();

  // 1. `agear resolve` (list all active conflicts)
  if (args.length === 0) {
    const conflicts = collectConflicts(cfg, ledger);
    const serialized = conflicts.map(c => serializeConflict(c, { includeStages: Boolean(opts.json) }));
    const hasConflicts = serialized.length > 0;

    const interactive = !opts.json
      && !opts.dryRun
      && !opts.abort
      && (opts.interactive !== undefined
        ? Boolean(opts.interactive)
        : (opts.io ? Boolean(opts.io.interactive) : Boolean(process.stdin.isTTY && process.stdout.isTTY)));
    if (interactive && hasConflicts) {
      const [{ runConflictResolver }, { buildAiConflictAction }] = await Promise.all([
        import('../tui/conflict-flow.mjs'),
        import('../tui/ai-assist.mjs'),
      ]);
      const io = opts.io ?? (await import('../tui/terminal.mjs')).createTuiIO();
      if (io.interactive) {
        const extraConflictActions = opts.extraConflictActions ?? buildAiConflictAction({
          env: opts.env ?? process.env,
          preferredCli: cfg?.aiAssist?.preferredCli ?? null,
        });
        const flow = await runConflictResolver({
          io,
          envOpts: {
            env: opts.env,
            secretsFile: opts.secretsFile,
            checkGhAuth: opts.checkGhAuth,
          },
          syncDeps: opts.syncDeps,
          extraConflictActions,
          backLabel: opts.backLabel ?? 'Exit',
        });
        const remaining = collectConflicts(cfg, loadApplied()).map(c => serializeConflict(c));
        if (flow.action === 'finished' || flow.action === 'aborted') {
          return { text: flow.text ?? '', conflicts: remaining, exitCode: flow.exitCode ?? EXIT_CODES.OK };
        }
        if (flow.action === 'quit') {
          const exitCode = flow.exitCode ?? ((remaining.length > 0 || mergeInProgress(cfg.repoPath))
            ? EXIT_CODES.ACTION_REQUIRED
            : EXIT_CODES.OK);
          return { text: flow.text ?? '', conflicts: remaining, exitCode };
        }
        const exitCode = (remaining.length > 0 || mergeInProgress(cfg.repoPath))
          ? EXIT_CODES.ACTION_REQUIRED
          : (flow.exitCode ?? EXIT_CODES.OK);
        return { text: flow.text ?? '', conflicts: remaining, exitCode };
      }
    }

    const exitCode = hasConflicts ? EXIT_CODES.ACTION_REQUIRED : EXIT_CODES.OK;
    const nextActions = hasConflicts
      ? serialized.map(c => ({
          command: `agear resolve ${c.id} local|repo|-`,
          reason: `Resolve ${c.kind} conflict`,
        }))
      : mergeInProgress(cfg.repoPath)
        ? [{ command: 'agear sync', reason: 'Complete paused merge commit and push' }]
        : [];

    if (opts.json) {
      const payload = jsonEnvelope(
        { conflicts: serialized },
        {
          ok: !hasConflicts,
          code: hasConflicts ? 'CONFLICTS_FOUND' : 'OK',
          nextActions,
        },
      );
      return { text: JSON.stringify(payload, null, 2), conflicts: serialized, exitCode };
    }

    if (!hasConflicts) {
      return {
        text: `${icon.ok()} ${style.green('No unresolved conflicts.')}`,
        conflicts: [],
        exitCode,
      };
    }

    const lines = [section(`Unresolved conflicts (${serialized.length}):`)];
    for (const c of serialized) {
      const targetNote = c.localPaths?.length ? ` → ${c.localPaths.join(', ')}` : '';
      lines.push(`  ${icon.err()} ${style.white(c.id)} ${style.dim(`[${c.kind}]`)}${style.dim(targetNote)}`);
    }
    lines.push(
      '',
      callout('Next steps', [
        `${style.dim('Manual:')}  ${style.cmd(`agear resolve ${serialized[0].id}`)} ${icon.arrow()} ${style.cmd(`agear resolve ${serialized[0].id} local | repo | <file> | -`)}`,
        aiPromptLine(
          mergeInProgress(cfg.repoPath)
            ? 'Run agear resolve -j, merge the conflicting changes, then run agear sync -j.'
            : 'Run agear resolve -j, merge the conflicting local and repo items, then run agear apply -j.'
        ),
      ], 'warn'),
    );
    return { text: lines.join('\n'), conflicts: serialized, exitCode };
  }

  // 2. `agear resolve <id>` (inspect single conflict)
  if (args.length === 1) {
    const conflicts = collectConflicts(cfg, ledger);
    const conflict = findConflict(conflicts, args[0]);
    const serialized = serializeConflict(conflict, { includeStages: true });
    const nextActions = [
      { command: `agear resolve ${conflict.id} local`, reason: 'Keep local version' },
      { command: `agear resolve ${conflict.id} repo`, reason: 'Use repo/remote version' },
    ];
    if (opts.json) {
      const payload = jsonEnvelope(
        { conflict: serialized },
        { ok: false, code: 'CONFLICT_DETAIL', nextActions },
      );
      return { text: JSON.stringify(payload, null, 2), conflict: serialized, exitCode: EXIT_CODES.ACTION_REQUIRED };
    }

    const lines = [
      kv('Conflict:', `${style.white(conflict.id)} ${style.dim(`[${conflict.kind}]`)}`),
      kv('Repo path:', style.path(conflict.repoPath)),
      ...(conflict.localPaths?.length ? [kv('Local path(s):', conflict.localPaths.map(p => style.path(p)).join(', '))] : []),
      '',
      conflict.diff || style.dim('(no diff preview available)'),
      '',
      callout('Resolve options', [
        `${style.cmd(`agear resolve ${conflict.id} local`)}   ${style.dim('# keep local version')}`,
        `${style.cmd(`agear resolve ${conflict.id} repo`)}    ${style.dim('# use repo/remote version')}`,
        `${style.cmd(`agear resolve ${conflict.id} <file>`)}  ${style.dim('# apply merged file (or `-` for stdin)')}`,
        aiPromptLine(`Run agear resolve ${conflict.id} -j and merge both sides cleanly.`),
      ], 'info'),
    ];
    return { text: lines.join('\n'), conflict: serialized, exitCode: EXIT_CODES.ACTION_REQUIRED };
  }

  // 3. `agear resolve <id> <strategy>`
  if (args.length === 2) {
    const result = resolveConflictById(cfg, ledger, args[0], args[1], { stdinText: opts.stdinText });
    const remaining = collectConflicts(cfg, loadApplied());
    const nextActions = [];
    if (remaining.length > 0) {
      nextActions.push({ command: 'agear resolve', reason: `${remaining.length} remaining conflict(s)` });
    } else if (mergeInProgress(cfg.repoPath)) {
      nextActions.push({ command: 'agear sync', reason: 'Commit resolved merge, push, and apply' });
    }

    if (opts.json) {
      const payload = jsonEnvelope(
        {
          resolved: result,
          remaining_count: remaining.length,
        },
        { ok: true, code: 'OK', nextActions },
      );
      return { text: JSON.stringify(payload, null, 2), resolved: result, remainingCount: remaining.length, exitCode: EXIT_CODES.OK };
    }

    const lines = [
      `${icon.ok()} ${style.green(`Resolved ${result.id}`)} ${style.dim(`(${result.strategy} → ${result.action})`)}`,
    ];
    if (remaining.length > 0) {
      lines.push(`  ${icon.warn()} ${style.yellow(`${remaining.length} conflict(s) still remain.`)} Run ${style.cmd('agear resolve')} to inspect.`);
    } else if (mergeInProgress(cfg.repoPath)) {
      lines.push('', callout('Next step', [`Run ${style.cmd('agear sync')} to commit the resolved merge, push, and apply.`], 'info'));
    }
    return { text: lines.join('\n'), resolved: result, remainingCount: remaining.length, exitCode: EXIT_CODES.OK };
  }

  throw new AgearError('Usage: agear resolve [<id> [local | repo | <file> | -]]');
}
