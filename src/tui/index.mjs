import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runApply } from '../commands/apply.mjs';
import { getCompletionInstallHint, SUPPORTED_COMPLETION_SHELLS } from '../commands/completion.mjs';
import { runDoctorAsync } from '../commands/doctor.mjs';
import { runEnv } from '../commands/env.mjs';
import { runImport } from '../commands/import.mjs';
import { runDiff } from '../commands/inspect.mjs';
import { runList } from '../commands/list.mjs';
import { runRemove } from '../commands/remove.mjs';
import { runSelfUpdate } from '../commands/self-update.mjs';
import { runAddSkill, runUpdateSkills } from '../commands/update.mjs';
import {
  deriveTargetsFromTools,
  inferSelectedAiTools,
  knownAiTools,
  loadApplied,
  loadConfig,
  saveConfig,
  skillsTargetDir,
} from '../core/config.mjs';
import { collectConflicts } from '../core/conflicts.mjs';
import {
  buildEnvLookup,
  evaluateProfile,
  executeEnvProfileRemoval,
  inspectDanglingProfileSkills,
  loadAllEnvProfiles,
  planEnvProfileRemoval,
} from '../core/env.mjs';
import { formatSecretFindings, loadAllowSecretRules, scanFilesForSecrets } from '../core/safety.mjs';
import { formatInlineOrBulletList, icon } from '../core/ui.mjs';
import { checkForStartupUpdate, getCachedUpdate, readUpdateCheckCache } from '../core/update-check.mjs';
import { auditLocalSkills } from '../hosts/skills.mjs';
import { runSkillBrowser } from './browser.mjs';
import { runConflictResolver } from './conflict-flow.mjs';
import {
  buildDashboardMenuItems,
  buildDashboardState,
  renderDashboardHeader,
} from './dashboard.mjs';
import { editFileInExternalEditor, openFileInDefaultAppAndWait } from './external-edit.mjs';
import { runMcpScreen } from './mcp.mjs';
import { runOnboardWizard } from './onboard.mjs';
import { runProjectsManager } from './projects.mjs';
import {
  confirmAction,
  createTuiIO,
  multiSelect,
  outputViewer,
  runTuiTask,
  selectMenu,
  textPrompt,
} from './terminal.mjs';
import { buildSyncPreviewPlan } from './sync-preview.mjs';
import { executeSyncWithProgress, prepareSyncPreviewTask } from './sync-worker-client.mjs';
import { t } from './theme.mjs';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

/**
 * Modular action builder for secret-block recovery prompts.
 * PR-2 can pass `extraActions` (e.g. `[A] Ask local AI CLI to assist`) without refactoring PR-1.
 */
export function buildSecretRecoveryItems(flaggedFiles = [], { extraActions = [] } = {}) {
  const extras = Array.isArray(extraActions) ? extraActions.filter(Boolean) : [];
  const items = [];
  if (flaggedFiles.length > 0) {
    items.push(
      {
        value: 'edit',
        label: `[e] Edit ${flaggedFiles[0]} (external editor)`,
        mode: 'confirm',
        description: 'Open the flagged file in smart external editor, remove or replace the secret, and save to re-scan.',
        safetyNote: 'Sync resumes automatically once secret scan returns 0 findings.',
      },
      {
        value: 'open',
        label: `[o] Open ${flaggedFiles[0]} (default app)`,
        mode: 'confirm',
        description: 'Open the flagged file in your OS default app, save changes, and press Enter to re-scan.',
        safetyNote: 'Sync resumes automatically once secret scan returns 0 findings.',
      },
    );
  }
  items.push(
    ...extras,
    {
      value: 'cancel',
      label: 'Cancel & return to dashboard',
      mode: 'read-only',
      description: 'Leave the file unchanged and abort this sync.',
    },
  );
  return items;
}

/**
 * Interactive recovery loop when `agear sync` is blocked by `SECRET_DETECTED` (exit 3).
 * Lets the user edit `[e]` or open `[o]` the flagged file, re-scans automatically,
 * and returns `{ resolved: true }` only when 0 findings remain.
 */
export async function runSecretRecoveryLoop({
  io,
  repoPath,
  findings = [],
  envOpts = {},
  extraSecretActions = [],
  editFn = editFileInExternalEditor,
  openFn = openFileInDefaultAppAndWait,
} = {}) {
  let currentFindings = Array.isArray(findings) ? findings : [];
  let statusBanner = '';

  while (true) {
    const flaggedFiles = [...new Set(currentFindings.map(f => f.file).filter(Boolean))];
    if (!flaggedFiles.length) {
      return { resolved: true, quit: false };
    }
    const targetRel = flaggedFiles[0];
    const targetAbs = join(repoPath, targetRel);
    const rules = [...new Set(currentFindings.map(f => f.rule).filter(Boolean))];
    const findingSummary = String(formatSecretFindings(currentFindings, { repoDir: repoPath }) || '')
      .split(/\r?\n/u)
      .filter(Boolean)
      .slice(0, 6);

    const headerLines = [
      `  ${icon.err()} ${t.heading('Sync Blocked — Secret Detected')}`,
      `  ${t.muted(`Rule(s): ${rules.join(', ') || 'secret'} · Flagged file(s): ${flaggedFiles.length}`)}`,
      '',
      ...findingSummary.map(line => `  ${t.warn(line)}`),
    ];
    const items = buildSecretRecoveryItems(flaggedFiles, { extraActions: extraSecretActions });
    const pick = await selectMenu({
      headerLines,
      items,
      statusBanner,
      footerHint: '↑/↓ Move · Enter Select · e Edit · o Open · Esc Cancel',
      hotkeys: { e: 'edit', o: 'open' },
      io,
    });
    statusBanner = '';
    if (pick.type === 'quit') return { resolved: false, quit: true };
    if (pick.type === 'cancel' || pick.value === 'cancel') return { resolved: false, quit: false };

    if (pick.value === 'edit' || pick.value === 'open') {
      const editRes = pick.value === 'open'
        ? await openFn(io, targetAbs, { title: `Secret Recovery · ${targetRel}`, env: envOpts.env })
        : await editFn(io, targetAbs, { env: envOpts.env });
      if (editRes?.quit) return { resolved: false, quit: true };
      if (!editRes?.ok) {
        statusBanner = editRes?.kind === 'notice'
          ? `${icon.warn()} ${t.warn(editRes.message)}`
          : `${icon.err()} ${t.err(editRes?.message || 'Could not edit file.')}`;
        continue;
      }
      const allowRules = loadAllowSecretRules(repoPath);
      const rescanned = scanFilesForSecrets(repoPath, flaggedFiles, allowRules);
      if (rescanned.length === 0) {
        return { resolved: true, quit: false };
      }
      currentFindings = rescanned;
      statusBanner = `${icon.warn()} ${t.warn(`${rescanned.length} secret finding(s) still remain — edit again and save.`)}`;
    }
  }
}

const DASHBOARD_HELP_LINES = [
  `${t.heading('↑ / ↓')}      Move selection`,
  `${t.heading('Enter')}      Open selected screen or action`,
  `${t.heading('?')}          Show this keyboard shortcuts overlay`,
  `${t.heading('Esc')}        Go back / Exit dashboard`,
  `${t.heading('Ctrl+C')}     Quit immediately`,
  '',
  t.muted('Inside Skills Browser: [e] Edit SKILL.md · [o] Default app · [m] Move scope · [/] Search'),
  t.muted('Inside Conflicts & Secret Recovery: [e] Smart editor · [o] Default app + re-check'),
];

/**
 * Persistent interactive TUI loop ("Status + Recommended Action" Control Center).
 * Enforces Constraint C2 (preview-then-confirm before any file write, delete, or remote push)
 * and Goal #2 (stays in the dashboard with live state refresh until the user quits).
 */
export async function runTui(opts = {}) {
  const io = opts.io ?? createTuiIO();
  if (!io.interactive) {
    throw new Error('Interactive TUI requires a TTY terminal. Run `agear --help` to see CLI commands.');
  }

  const envOpts = {
    env: opts.env,
    secretsFile: opts.secretsFile,
    checkGhAuth: opts.checkGhAuth,
  };

  const viewerCols = Math.max(24, Math.min((io?.columns || 80) - 4, 140));
  let pendingSubAction = null;
  let returnToSettings = false;
  let settingsCursor = 0;
  let cachedState = null;
  const updateEnv = opts.env ?? process.env;
  const updateCurrentVersion = opts.updateCheck?.currentVersion ?? pkg.version;
  const startupUpdate = checkForStartupUpdate({
    argv: ['tui'],
    mode: 'tui',
    currentVersion: updateCurrentVersion,
    env: updateEnv,
    stderr: opts.stderr ?? process.stderr,
    ...(opts.updateCheck ?? {}),
  });
  try {
    while (true) {
      const state = cachedState ?? buildDashboardState(envOpts);
      cachedState = state;
      let action;
      let enteredFromSettings = false;
      if (pendingSubAction) {
        action = pendingSubAction;
        pendingSubAction = null;
        enteredFromSettings = action !== 'settings' && returnToSettings;
        if (action === 'settings') returnToSettings = false;
      } else {
        const updateInfo = startupUpdate.skipped
          ? null
          : getCachedUpdate(
            readUpdateCheckCache({ cacheFile: opts.updateCheck?.cacheFile, env: updateEnv }),
            updateCurrentVersion,
          );
        const headerLines = renderDashboardHeader(state, pkg.version, { columns: io.columns, updateInfo });
        const items = buildDashboardMenuItems(state);
        const pick = await selectMenu({
          headerLines,
          items,
          footerHint: !state.initialized
            ? '↑/↓ Move · Enter Select · ? Help · Esc Exit'
            : state.cfg?.syncMode === 'read-only'
              ? 'read-only · ↑/↓ Move · Enter Select · ? Help · Esc Exit'
              : '↑/↓ Move · Enter Select · ? Help · Esc Exit',
          helpLines: DASHBOARD_HELP_LINES,
          io,
        });

        if (pick.type === 'quit' || pick.type === 'cancel' || pick.value === 'quit') {
          io.clear();
          return { text: '' };
        }
        action = pick.value;
      }

      try {
        if (action === 'onboard') {
          cachedState = null;
          await runOnboardWizard({ ...opts, io, sharedIO: true });
          if (enteredFromSettings) pendingSubAction = 'settings';
          continue;
        }

        if (action === 'diff') {
          const res = runDiff([]);
          const v = await outputViewer({
            title: 'Pending Diffs (Workspace & Bound Projects)',
            content: res.text,
            backLabel: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
            io,
          });
          if (v.action === 'quit') return { text: '' };
          if (enteredFromSettings) pendingSubAction = 'settings';
          continue;
        }

        if (action === 'inspect-conflicts') {
          const res = await runApply({ dryRun: true, columns: viewerCols, ...envOpts });
          const v = await outputViewer({ title: 'Unmanaged Conflicts Preview (Read-Only)', content: res.text, tone: 'warn', io });
          if (v.action === 'quit') return { text: '' };
          continue;
        }

        if (action === 'conflicts') {
          cachedState = null;
          const flow = await runConflictResolver({
            io,
            envOpts,
            syncDeps: opts.syncDeps,
            backLabel: 'Back to dashboard',
          });
          if (flow.action === 'quit') return { text: '' };
          continue;
        }

        if (action === 'sync') {
          const projectLocalEdits = (state.projectReports ?? []).flatMap(r =>
            (r.items ?? [])
              .filter(it => it.status === 'local-modified')
              .map(it => ({
                project: r.name,
                label: `project/${r.name}/${it.id}`,
                path: it.destPath || it.relPath || it.id,
              }))
          );
          const pendingApplyCount = state.counts.pendingSkills
            + state.counts.hostPending
            + state.counts.projectPending
            + state.counts.adoptableSkills
            + state.counts.legacySkills
            + state.counts.projectAdoptable;
          const preview = await runTuiTask({
            io,
            title: 'Sync In Progress',
            initialMessage: 'Loading sync preview…',
            task: setMessage => prepareSyncPreviewTask({
              projectLocalEdits,
              offlineUpstreamCheck: Boolean(opts.offlineUpstreamCheck),
              env: opts.env ?? null,
            }, setMessage),
          });
          // Preview updates upstream-check.json even if the user cancels sync execution.
          cachedState = null;
          const plan = buildSyncPreviewPlan(preview, {
            pendingApplyCount,
            merging: Boolean(state.merging),
            conflicts: state.conflicts ?? [],
            totalConflicts: state.totalConflicts ?? 0,
            syncMode: state.cfg?.syncMode ?? 'read-write',
          });
          if (!plan.actionable) {
            const v = await outputViewer({
              title: 'Sync Preview — No Changes',
              content: plan.noChangesText,
              tone: 'ok',
              backLabel: 'Back to dashboard',
              io,
            });
            if (v.action === 'quit') return { text: '' };
            continue;
          }
          const ok = await confirmAction({
            title: plan.title,
            willDo: plan.willDo,
            willNotTouch: [
              'Local secrets in secrets.env (never committed to Git)',
              'Unmanaged conflicting local files (protected, never overwritten)',
            ],
            notices: plan.notices,
            previewText: plan.previewText,
            confirmLabel: plan.confirmLabel,
            cancelLabel: plan.cancelLabel,
            io,
          });
          if (ok) {
            cachedState = null;
            const isReadOnlySync = state.cfg?.syncMode === 'read-only' || Boolean(opts.syncDeps?.pullOnly);
            const syncOpts = {
              columns: viewerCols,
              ...envOpts,
              ...opts.syncDeps,
              ...(plan.includeUpstreamUpdates ? { withUpdates: true } : {}),
              ...(!isReadOnlySync && preview.deletedItems.length
                ? { confirmDeletions: preview.deletedItems.map(i => i.label) }
                : {}),
            };
            const runSyncAttempt = () => runTuiTask({
              io,
              title: 'Sync In Progress',
              initialMessage: 'Loading sync…',
              task: setMessage => executeSyncWithProgress(syncOpts, setMessage),
            });
            let res;
            while (true) {
              try {
                res = await runSyncAttempt();
                break;
              } catch (syncErr) {
                const isSecretBlock = syncErr?.code === 'SECRET_DETECTED' || syncErr?.exitCode === 3;
                const findings = Array.isArray(syncErr?.details?.findings) ? syncErr.details.findings : [];
                if (isSecretBlock && findings.length > 0 && !isReadOnlySync) {
                  const rec = await runSecretRecoveryLoop({
                    io,
                    repoPath: loadConfig().repoPath,
                    findings,
                    envOpts,
                    extraSecretActions: opts.extraSecretActions,
                  });
                  if (rec.quit) return { text: '' };
                  if (rec.resolved) continue;
                  res = null;
                  break;
                }
                throw syncErr;
              }
            }
            if (!res) continue;
            if (res.status === 'conflicts' && !isReadOnlySync && collectConflicts(loadConfig(), loadApplied()).length > 0) {
              const flow = await runConflictResolver({
                io,
                envOpts,
                syncDeps: opts.syncDeps,
                backLabel: 'Back to dashboard',
              });
              if (flow.action === 'quit') return { text: '' };
              continue;
            }
            const hasUpstreamErrors = Boolean(res.upstreamErrors?.length);
            const hasNonInteractiveConflicts = res.status === 'conflicts';
            const v = await outputViewer({
              title: hasNonInteractiveConflicts
                ? 'Sync Complete (with conflicts)'
                : hasUpstreamErrors
                  ? 'Sync Complete (with upstream errors)'
                  : 'Sync Complete',
              content: res.text,
              tone: hasNonInteractiveConflicts || hasUpstreamErrors ? 'warn' : 'ok',
              io,
            });
            if (v.action === 'quit') return { text: '' };
          }
          continue;
        }

        if (action === 'apply') {
          const useAdopt = state.hasAdoptOrLegacy;
          const dryRes = await runApply({
            dryRun: true,
            adopt: useAdopt,
            migrateLegacy: useAdopt,
            columns: viewerCols,
            ...envOpts,
          });
          const ok = await confirmAction({
            title: useAdopt ? 'Confirm Apply (adopt & link)' : 'Confirm Apply',
            willDo: [
              'Project repo skills, host extensions, and bound projects onto this machine',
              ...(useAdopt ? ['Adopt identical local directories and migrate any legacy v1 symlinks'] : []),
            ],
            willNotTouch: [
              'Differing local files or folders (protected as unmanaged conflicts)',
              'Remote Git repository (apply is 100% offline)',
            ],
            previewText: dryRes.text,
            confirmLabel: 'Apply projections',
            io,
          });
          if (ok) {
            cachedState = null;
            const res = await runApply({ adopt: useAdopt, migrateLegacy: useAdopt, columns: viewerCols, ...envOpts });
            const v = await outputViewer({ title: 'Apply Result', content: res.text, tone: 'ok', io });
            if (v.action === 'quit') return { text: '' };
          }
          continue;
        }

        if (action === 'browse') {
          const res = await runSkillBrowser({
            io,
            envOpts,
            onMutated: () => { cachedState = null; },
          });
          if (res.quit) return { text: '' };
          continue;
        }

        if (action === 'update') {
          cachedState = null;
          io.render(`  ${t.heading('Checking Upstream GitHub Skills')}\n\n  ${t.muted('Fetching latest commit hashes from tracked repositories...')}`);
          const checkRes = await runUpdateSkills([], { check: true, columns: viewerCols, ...envOpts });
          if (checkRes.available?.length > 0) {
            const okPull = await confirmAction({
              title: `Pull ${checkRes.available.length} Upstream Skill Update(s)`,
              willDo: [
                `Fetch latest code for ${checkRes.available.length} tracked skill(s) into your local sync repo`,
                'Update upstreams.json metadata and run secret scan',
              ],
              willNotTouch: [
                'Your Git remote (until you confirm `sync`)',
                'Excluded top-level folders configured per skill',
              ],
              previewText: checkRes.text,
              confirmLabel: 'Pull updates now',
              io,
            });
            if (okPull) {
              io.render(`  ${t.heading('Pulling Upstream Updates')}\n\n  ${t.muted('Cloning updated upstream repositories...')}`);
              const pulled = await runUpdateSkills([], { columns: viewerCols, ...envOpts });
              const pullTone = pulled.errors?.length ? 'err' : (pulled.skippedModified?.length ? 'warn' : 'ok');
              const v = await outputViewer({
                title: pulled.updated?.length ? 'Upstream Updates Pulled' : 'Upstream Update Result',
                content: pulled.text,
                tone: pullTone,
                backLabel: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
                io,
              });
              if (v.action === 'quit') return { text: '' };
            }
          } else {
            const checkTone = checkRes.errors?.length ? 'err' : 'ok';
            const v = await outputViewer({
              title: 'Upstream Update Check',
              content: checkRes.text,
              tone: checkTone,
              backLabel: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
              io,
            });
            if (v.action === 'quit') return { text: '' };
          }
          if (enteredFromSettings) pendingSubAction = 'settings';
          continue;
        }

        if (action === 'add') {
          cachedState = null;
          const specPrompt = await textPrompt({
            title: 'Add Skill or Project',
            subtitle: 'Paste a GitHub repo/folder URL, `npx skills add ...`, a local skill or project path, or `agear`.',
            promptLabel: 'URL, command, or path:',
            placeholder: 'e.g. owner/repo, https://github.com/o/r/tree/main/skills/x, or ~/my-app',
            allowEmpty: false,
            io,
          });
          if (specPrompt.cancelled) continue;
          const rawInput = specPrompt.value.trim();
          const isBuiltin = rawInput === 'agear' || rawInput === 'builtin:agear';
          const ok = await confirmAction({
            title: isBuiltin
              ? 'Confirm Installing Built-in `agear` Companion Skill'
              : `Confirm Adding ${rawInput}`,
            willDo: isBuiltin
              ? [
                  `Copy bundled agear companion skill into ${join(state.cfg.repoPath, 'skills', 'agear')}`,
                  'Record builtin:agear in upstreams.json and link locally',
                ]
              : [
                  `Auto-detect ${rawInput} (GitHub repo/folder, npx skills command, local skill, or project folder)`,
                  'Add to your sync workspace and apply locally',
                ],
            willNotTouch: ['Your Git remote until you run sync'],
            confirmLabel: 'Add now',
            io,
          });
          if (ok) {
            io.render(`  ${t.heading('Adding...')}\n\n  ${t.muted(isBuiltin ? 'Copying built-in agear skill...' : `Processing ${rawInput}...`)}`);
            const res = await runAddSkill([rawInput], { columns: viewerCols, ...envOpts });
            const v = await outputViewer({ title: 'Added', content: res.text, tone: 'ok', io });
            if (v.action === 'quit') return { text: '' };
          }
          continue;
        }

        if (action === 'import-skills') {
          cachedState = null;
          const sourceDir = skillsTargetDir();
          const audit = auditLocalSkills(state.cfg.repoPath, [sourceDir], { ignoredSkills: state.cfg.ignoredSkills });
          const previewLines = [
            `Source directory: ${sourceDir}`,
            `Target sync repo: ${join(state.cfg.repoPath, 'skills')}`,
            '',
            ...(audit.untrackedSkills.length
              ? formatInlineOrBulletList(
                  `Valid untracked skills (${audit.untrackedSkills.length}):`,
                  audit.untrackedSkills,
                  { width: null, limit: 8, inlineMax: 1, formatItem: s => s.id },
                )
              : ['Valid untracked skills: none (all valid skills are already in the sync repo)']),
            ...(audit.invalidEntries.length
              ? [
                  ...formatInlineOrBulletList(
                    `Skipped / messy entries (${audit.invalidEntries.length}):`,
                    audit.invalidEntries,
                    { width: null, limit: 8, inlineMax: 1, formatItem: e => `${e.name} (${e.reason})` },
                  ),
                  `To keep any skipped folder, place a SKILL.md inside ${join(state.cfg.repoPath, 'skills')}/<name>/.`,
                ]
              : []),
          ];

          if (!audit.untrackedSkills.length) {
            const v = await outputViewer({ title: 'Local Skills Audit', content: previewLines.join('\n'), tone: 'info', io });
            if (v.action === 'quit') return { text: '' };
            continue;
          }

          const ok = await confirmAction({
            title: `Import ${audit.untrackedSkills.length} Local Skill(s)`,
            willDo: [
              `Copy ${audit.untrackedSkills.length} valid skill(s) from ${sourceDir} into ${join(state.cfg.repoPath, 'skills')}`,
              'Convert those local skill folders into symlinks pointing at your sync repo',
            ],
            willNotTouch: [
              'Non-skill / messy entries without SKILL.md',
              'Skills already present in your sync repo',
            ],
            previewText: previewLines.join('\n'),
            confirmLabel: 'Import & link valid skills',
            io,
          });
          if (ok) {
            const res = runImport(['skills'], { link: true, skipIgnored: true });
            const v = await outputViewer({ title: 'Import Complete', content: res.text, tone: 'ok', io });
            if (v.action === 'quit') return { text: '' };
          }
          continue;
        }

        if (action === 'remove') {
          cachedState = null;
          let removeQuery = '';
          let markedValues = [];
          let statusBanner = '';
          while (true) {
            const listed = runList([], {});
            const removable = [
              ...(listed.skills ?? []).map(s => ({
                value: `skill:${s.id}`,
                label: `skill/${s.id}`,
                badge: s.status,
                badgeTone: t.statusTone(s.status),
                mode: 'confirm',
                description: s.description || 'Managed skill in sync repo.',
                searchTerms: ['skill', s.id, s.upstream || 'local'],
                rmArgs: ['skill', s.id],
              })),
              ...(listed.extensions ?? []).map(e => ({
                value: `ext:${e.host}/${e.id}`,
                label: `extension/${e.host}/${e.id}`,
                badge: e.status,
                badgeTone: t.statusTone(e.status),
                mode: 'confirm',
                description: e.description
                  ? `${e.description} (${e.host} v${e.version})`
                  : `Managed ${e.host} extension v${e.version}.`,
                searchTerms: ['extension', e.host, e.id, e.upstream || 'local', e.description || ''],
                rmArgs: ['extension', `${e.host}/${e.id}`],
              })),
              ...(listed.projectSkills ?? []).map(ps => ({
                value: `project:${ps.project}/${ps.id}`,
                label: `project/${ps.project}/${ps.id}`,
                badge: ps.status,
                badgeTone: t.statusTone(ps.status),
                mode: 'confirm',
                description: ps.description || `Managed project skill in "${ps.project}".`,
                searchTerms: ['project', ps.project, ps.id],
                rmArgs: ['project', `${ps.project}/${ps.id}`],
              })),
            ];
            if (!removable.length) {
              const v = await outputViewer({
                title: 'Remove Skill or Extension',
                content: statusBanner
                  ? `${statusBanner}\n\n${t.muted('No remaining managed skills or extensions in the sync repo.')}`
                  : t.muted('No managed skills or extensions found in the sync repo.'),
                io,
              });
              if (v.action === 'quit') return { text: '' };
              break;
            }
            const targetPick = await selectMenu({
              headerLines: [
                `  ${t.heading('Remove Skill or Extension')}`,
                `  ${t.muted('Press / to search, Space to mark items (a for all visible), then Enter twice to delete.')}`,
              ],
              items: [
                ...removable,
                {
                  value: '__back__',
                  label: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
                  mode: 'read-only',
                  description: enteredFromSettings ? 'Return to Settings & Tools.' : 'Return to dashboard.',
                  pinned: true,
                },
              ],
              searchable: true,
              multiMark: true,
              initialQuery: removeQuery,
              initialMarked: markedValues,
              statusBanner,
              io,
            });
            if (targetPick.type === 'quit') return { text: '' };
            if (targetPick.type === 'cancel' || (targetPick.type === 'select' && targetPick.value === '__back__')) break;

            removeQuery = targetPick.query ?? removeQuery;
            statusBanner = '';

            const targets = targetPick.type === 'submit-marked'
              ? targetPick.items
              : [targetPick.item];
            markedValues = targetPick.type === 'submit-marked'
              ? targetPick.values
              : (targetPick.markedValues ?? []);
            if (!targets.length) continue;

            const labels = targets.map(it => it.label);
            const isBatch = labels.length > 1;
            const summary = isBatch ? `${labels.length} items` : labels[0];
            const listPreview = labels.slice(0, 6).join(', ')
              + (labels.length > 6 ? ` (+${labels.length - 6} more)` : '');
            const dryPreview = targets
              .map(it => runRemove(it.rmArgs, { dryRun: true }).text)
              .join('\n\n');
            const okDel = await confirmAction({
              title: isBatch ? `Confirm Removal (${labels.length} items)` : `Confirm Removal: ${labels[0]}`,
              willDo: [
                isBatch
                  ? `Delete ${labels.length} selected items from your sync repo: ${listPreview}`
                  : `Delete ${labels[0]} from your sync repo`,
                'Remove matching upstreams.json entries and unlink/uninstall local projections',
              ],
              willNotTouch: ['Unmanaged local directories', 'Remote Git repository until you run sync'],
              previewText: dryPreview,
              confirmLabel: `Delete ${summary}`,
              cancelLabel: 'Cancel (stay in list)',
              dangerous: true,
              defaultConfirm: true,
              io,
            });
            if (okDel) {
              const succeeded = [];
              const failed = [];
              const errorBlocks = [];
              for (const it of targets) {
                try {
                  runRemove(it.rmArgs, {});
                  succeeded.push(it);
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  failed.push({ item: it, msg });
                  errorBlocks.push(`${icon.err()} ${it.label}: ${msg}`);
                }
              }
              const succeededVals = new Set(succeeded.map(it => it.value));
              markedValues = markedValues.filter(v => !succeededVals.has(v));

              if (failed.length > 0) {
                const v = await outputViewer({
                  title: `Removed ${succeeded.length}/${targets.length} item(s) (${failed.length} failed)`,
                  content: errorBlocks.join('\n\n'),
                  tone: 'warn',
                  backLabel: 'Back to search results',
                  io,
                });
                if (v.action === 'quit') return { text: '' };
              }
              if (succeeded.length > 0) {
                statusBanner = succeeded.length === 1
                  ? `${icon.ok()} ${t.ok(`Removed ${succeeded[0].label}`)}`
                  : `${icon.ok()} ${t.ok(`Removed ${succeeded.length} item(s)`)}`;
              }
            }
          }
          if (enteredFromSettings) pendingSubAction = 'settings';
          continue;
        }
        if (action === 'mcp') {
          cachedState = null;
          const res = await runMcpScreen({
            io,
            envOpts,
            onMutated: () => { cachedState = null; },
          });
          if (res.quit) return { text: '' };
          if (res.navigateTo === 'env') {
            pendingSubAction = 'env';
          }
          continue;
        }

        if (action === 'ai-tools') {
          cachedState = null;
          const freshState = buildDashboardState(envOpts);
          const catalog = knownAiTools();
          const current = new Set(inferSelectedAiTools(freshState.cfg, catalog));
          const picked = await multiSelect({
            title: 'Select AI Tools You Use',
            subtitle: 'Choose once: agear derives global skill dirs, project skill dirs, and extension hosts automatically.',
            minSelected: 1,
            items: catalog.map(c => ({
              value: c.id,
              label: `${c.name} (${c.id})`,
              hint: `${c.detected ? 'detected' : 'not found'}${c.projectRel ? ` · ${c.projectRel}` : ''}${c.host ? ` · ext:${c.host}` : ''}`,
              checked: current.has(c.id),
            })),
            io,
          });
          if (!picked.cancelled) {
            const derived = deriveTargetsFromTools(picked.values, catalog);
            const okSave = await confirmAction({
              title: 'Save AI Tool Selection',
              willDo: [
                `AI tools: ${derived.tools.join(', ')}`,
                `Global skill dirs: ${derived.skillTargets.join(', ')}`,
                `Extension hosts: ${derived.hosts.join(', ') || '(none)'}`,
              ],
              willNotTouch: ['Your Git commits or local secrets'],
              confirmLabel: 'Save & apply',
              io,
            });
            if (okSave) {
              const latest = loadConfig();
              saveConfig({
                ...latest,
                tools: derived.tools,
                skillTargets: derived.skillTargets,
                hosts: derived.hosts,
              });
              const applied = await runApply({ columns: viewerCols, ...envOpts });
              const v = await outputViewer({ title: 'AI Tools Updated', content: applied.text, tone: 'ok', io });
              if (v.action === 'quit') return { text: '' };
            }
          }
          continue;
        }

        if (action === 'completion') {
          const hintLines = SUPPORTED_COMPLETION_SHELLS.map(shell => (
            `${t.heading(shell.padEnd(11))} ${getCompletionInstallHint(shell)}`
          ));
          const v = await outputViewer({
            title: 'Shell Completion Setup',
            content: [
              'Enable fast Tab completion for your shell:',
              '',
              ...hintLines,
              '',
              t.muted('Tip: run `agear completion <shell>` to inspect the generated script.'),
            ].join('\n'),
            tone: 'info',
            backLabel: 'Back to dashboard',
            io,
          });
          if (v.action === 'quit') return { text: '' };
          continue;
        }

        if (action === 'doctor') {
          if (!state.initialized) {
            const doc = await runDoctorAsync({ noFetch: true, noExitCode: true, columns: viewerCols, ...envOpts });
            const tone = doc.summary.fail > 0 ? 'err' : doc.summary.warn > 0 ? 'warn' : 'ok';
            const v = await outputViewer({
              title: 'Read-Only Diagnostics (doctor)',
              content: doc.text,
              tone,
              backLabel: 'Back to First-Run Home',
              io,
            });
            if (v.action === 'quit') return { text: '' };
            continue;
          }
          const modePick = await selectMenu({
            headerLines: [
              `  ${t.heading('Health Check (doctor)')}`,
              `  ${t.muted('Choose offline check (instant) or full check including remote Git reachability.')}`,
            ],
            items: [
              {
                value: 'offline',
                label: 'Quick offline check (--no-fetch)',
                mode: 'read-only',
                description: 'Instant check of runtime, workspace, hosts, targets, local skills, projects, and secrets.',
              },
              {
                value: 'online',
                label: 'Full check (including remote reachability)',
                mode: 'read-only',
                description: 'Also verifies Git remote authentication and connectivity over the network.',
              },
              {
                value: 'back',
                label: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
                mode: 'read-only',
                description: enteredFromSettings ? 'Return to Settings & Tools.' : 'Return to dashboard.',
              },
            ],
            footerHint: '↑/↓ Move · Enter Run · Esc Back',
            io,
          });
          if (modePick.type === 'quit') return { text: '' };
          if (modePick.type !== 'select' || modePick.value === 'back') {
            if (enteredFromSettings) pendingSubAction = 'settings';
            continue;
          }

          if (modePick.value === 'online') {
            cachedState = null;
            io.render(`  ${t.heading('Running Full Health Check')}\n\n  ${t.muted('Probing Git remote reachability and local environment...')}`);
          }
          const doc = await runDoctorAsync({ noFetch: modePick.value === 'offline', noExitCode: true, columns: viewerCols, ...envOpts });
          const tone = doc.summary.fail > 0 ? 'err' : doc.summary.warn > 0 ? 'warn' : 'ok';
          const v = await outputViewer({
            title: 'agear doctor',
            content: doc.text,
            tone,
            backLabel: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
            io,
          });
          if (v.action === 'quit') return { text: '' };
          if (enteredFromSettings) pendingSubAction = 'settings';
          continue;
        }

        if (action === 'projects') {
          cachedState = null;
          const res = await runProjectsManager({ io, envOpts });
          if (res.quit) return { text: '' };
          continue;
        }

        if (action === 'env') {
          cachedState = null;
          let envQuery = '';
          let markedValues = [];
          let statusBanner = '';
          while (true) {
            const profiles = loadAllEnvProfiles(state.cfg.repoPath);
            const lookup = buildEnvLookup(envOpts);
            const dangling = inspectDanglingProfileSkills(state.cfg.repoPath, profiles);
            const danglingByProfile = new Map();
            for (const d of dangling) {
              const dKey = `${d.scope}:${d.profile}`;
              if (!danglingByProfile.has(dKey)) danglingByProfile.set(dKey, []);
              danglingByProfile.get(dKey).push(d);
            }
            const reports = [...profiles.values()].map(p => evaluateProfile(p, lookup));
            if (!reports.length) {
              const v = await outputViewer({
                title: 'Local Secrets & Env Profiles',
                content: statusBanner
                  ? `${statusBanner}\n\n${t.muted(`No env profiles declared in ${state.cfg.repoPath} (env-profiles.json / projects/*/env-profiles.json).`)}`
                  : t.muted(`No env profiles declared in ${state.cfg.repoPath} (env-profiles.json / projects/*/env-profiles.json).`),
                backLabel: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
                io,
              });
              if (v.action === 'quit') return { text: '' };
              break;
            }
            const danglingProfileCount = danglingByProfile.size;
            const envPick = await selectMenu({
              headerLines: [
                `  ${t.heading('Manage Local Secrets & Env Profiles')}`,
                `  ${t.muted(`Stored locally in ${lookup.primaryPath} (mode 0600, never committed to Git).`)}`,
                `  ${t.muted('Press / to search, Space to mark items (a for all visible), then Enter twice to remove or configure.')}`,
                ...(danglingProfileCount > 0
                  ? [`  ${icon.warn()} ${t.warn(`${danglingProfileCount} profile(s) reference skill(s) that were already removed — mark with Space (or search "removed" + a) and press Enter twice to clean up.`)}`]
                  : []),
              ],
              items: [
                ...reports.map(r => {
                  const missingSkills = danglingByProfile.get(`${r.scope}:${r.profile}`) ?? [];
                  const allRemoved = missingSkills.length > 0
                    && Array.isArray(r.skills)
                    && r.skills.length > 0
                    && missingSkills.length >= r.skills.length;
                  const statusPart = r.ready
                    ? `ready ${r.presentRequiredCount}/${r.requiredCount}`
                    : `missing ${r.missingRequired.length}/${r.requiredCount}`;
                  const badge = missingSkills.length
                    ? (allRemoved ? `skill removed · ${statusPart}` : `${missingSkills.length} skill removed · ${statusPart}`)
                    : statusPart;
                  const badgeTone = allRemoved ? 'err' : (missingSkills.length ? 'warn' : (r.ready ? 'ok' : 'warn'));
                  const removedNames = missingSkills.map(d => d.skill_id).join(', ');
                  const baseDesc = r.ready
                    ? 'All required variables present.'
                    : `Missing: ${r.missingRequired.join(', ')}.`;
                  const description = missingSkills.length
                    ? `! Skill removed: ${removedNames} (${r.scope}). ${baseDesc} Space marks to clean up, or Enter for actions.`
                    : `${baseDesc} (${r.scope}) Space marks to remove, or Enter to ${r.ready ? 're-enter or remove' : 'setup or remove'}.`;
                  return {
                    value: `${r.scope}:${r.profile}`,
                    label: r.scope === 'global' ? r.profile : `${r.profile} [${r.scope}]`,
                    badge,
                    badgeTone,
                    mode: 'confirm',
                    description,
                    searchTerms: [
                      r.scope,
                      ...(r.skills ?? []),
                      ...(r.items ?? []).map(i => i.name),
                      ...(missingSkills.length ? ['removed', 'deleted', 'dangling', 'stale'] : []),
                    ],
                    report: r,
                    missingSkills,
                  };
                }),
                {
                  value: '__back__',
                  label: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
                  mode: 'read-only',
                  description: enteredFromSettings ? 'Return to Settings & Tools.' : 'Return to dashboard.',
                  pinned: true,
                },
              ],
              searchable: true,
              multiMark: true,
              markBadge: 'marked',
              markedHint: 'marked for removal',
              submitMarkedLabel: n => `Enter Remove ${n} marked`,
              submitCurrentLabel: 'Enter Actions',
              initialQuery: envQuery,
              initialMarked: markedValues,
              statusBanner,
              io,
            });
            if (envPick.type === 'quit') return { text: '' };
            if (envPick.type === 'cancel' || (envPick.type === 'select' && envPick.value === '__back__')) break;

            envQuery = envPick.query ?? envQuery;
            markedValues = envPick.type === 'submit-marked'
              ? envPick.values
              : (envPick.markedValues ?? []);
            statusBanner = '';

            if (envPick.type === 'submit-marked') {
              const targets = envPick.items.map(it => ({
                profile: it.report.profile,
                scope: it.report.scope,
              }));
              if (!targets.length) continue;

              let effectiveTargets = targets;
              let plan;
              try {
                plan = planEnvProfileRemoval(state.cfg.repoPath, effectiveTargets, envOpts);
              } catch (err) {
                if (err.code !== 'SHARED_PROFILE_ACTIVE') throw err;
                effectiveTargets = targets.map(tItem => ({ ...tItem, forceDeleteProfile: true }));
                plan = planEnvProfileRemoval(state.cfg.repoPath, effectiveTargets, envOpts);
              }
              const labels = effectiveTargets.map(tItem => (tItem.scope === 'global' ? tItem.profile : `${tItem.profile} [${tItem.scope}]`));
              const isBatch = labels.length > 1;
              const summary = isBatch ? `${labels.length} env profiles` : labels[0];
              const okRm = await confirmAction({
                title: isBatch
                  ? `Confirm Removal (${labels.length} env profiles)`
                  : `Confirm Removal: ${labels[0]}`,
                willDo: plan.willDo,
                willNotTouch: plan.willNotTouch,
                previewText: plan.previewText,
                confirmLabel: `Remove ${summary}`,
                cancelLabel: 'Cancel (stay in list)',
                dangerous: true,
                io,
              });
              if (okRm) {
                const res = executeEnvProfileRemoval(state.cfg.repoPath, effectiveTargets, envOpts);
                const removedSet = new Set(effectiveTargets.map(tItem => `${tItem.scope}:${tItem.profile}`));
                markedValues = markedValues.filter(v => !removedSet.has(v));
                statusBanner = `${icon.ok()} ${t.ok(res.summary)}`;
              }
              continue;
            }

            const r = envPick.item.report;
            const missingSkills = envPick.item.missingSkills ?? [];
            const missingSkillIds = missingSkills.map(d => d.skill_id);
            const missingSet = new Set(missingSkillIds);
            const removedList = missingSkillIds.join(', ');
            const remainingSkills = (r.skills ?? []).filter(id => !missingSet.has(id));
            const allRemoved = missingSkills.length > 0 && remainingSkills.length === 0;
            const isSharedWithRemoved = missingSkills.length > 0 && remainingSkills.length > 0;

            const actionItems = [];
            if (isSharedWithRemoved) {
              actionItems.push({
                value: 'prune',
                label: `Prune removed skill(s) from "${r.profile}"`,
                badge: 'cleanup',
                badgeTone: 'warn',
                mode: 'confirm',
                description: `Remove only [${removedList}] from "${r.profile}" while keeping active skill(s): ${remainingSkills.join(', ')}.`,
                safetyNote: `Keeps values in ${lookup.primaryPath} for active skill(s).`,
              });
              actionItems.push({
                value: 'remove',
                label: `Remove entire profile "${r.profile}" & clear local secrets`,
                badge: 'remove',
                badgeTone: 'err',
                mode: 'confirm',
                description: `Delete "${r.profile}" from ${r.targetFile} and unset exclusive keys from ${lookup.primaryPath}.`,
              });
              actionItems.push({
                value: 'configure',
                label: r.ready ? 'Re-enter variables (--all)' : 'Configure missing variables',
                mode: 'confirm',
                description: 'Keep this profile as-is and run masked variable setup.',
              });
            } else if (allRemoved) {
              actionItems.push({
                value: 'remove',
                label: `Remove stale profile "${r.profile}" & clear local secrets`,
                badge: 'cleanup',
                badgeTone: 'err',
                mode: 'confirm',
                description: `Delete "${r.profile}" from ${r.targetFile} and unset exclusive keys from ${lookup.primaryPath}.`,
              });
              actionItems.push({
                value: 'configure',
                label: r.ready ? 'Re-enter variables (--all)' : 'Configure missing variables',
                mode: 'confirm',
                description: 'Keep this profile as-is and run masked variable setup.',
              });
            } else {
              actionItems.push({
                value: 'configure',
                label: r.ready ? 'Re-enter variables (--all)' : 'Configure missing variables',
                mode: 'confirm',
                description: r.ready
                  ? `Overwrite existing values for "${r.profile}" via masked TTY input.`
                  : `Prompt for missing variables (${r.missingRequired.join(', ')}) via masked TTY input.`,
              });
              actionItems.push({
                value: 'remove',
                label: r.fromFrontmatter
                  ? `Clear local secret values for "${r.profile}"`
                  : `Remove profile "${r.profile}" & clear local secrets`,
                badge: 'remove',
                badgeTone: 'err',
                mode: 'confirm',
                description: r.fromFrontmatter
                  ? `Unset exclusive keys from ${lookup.primaryPath} (frontmatter stays in SKILL.md).`
                  : `Delete "${r.profile}" from ${r.targetFile} and unset exclusive keys from ${lookup.primaryPath}.`,
              });
            }
            actionItems.push({
              value: '__back__',
              label: 'Back to secrets list',
              mode: 'read-only',
              description: 'Return without making changes.',
            });

            const profileHeader = [
              `  ${t.heading(`Env Profile "${r.profile}" (${r.scope})`)}`,
              ...(missingSkills.length
                ? [`  ${icon.warn()} ${t.warn(`Referenced skill(s) already removed from repo: ${removedList}`)}`]
                : []),
              ...(isSharedWithRemoved
                ? [`  ${t.muted(`Active skill(s) still using this profile: ${remainingSkills.join(', ')}`)}`]
                : []),
            ];

            const actionPick = await selectMenu({
              headerLines: profileHeader,
              items: actionItems,
              footerHint: '↑/↓ Move · Enter Select · Esc Back',
              io,
            });
            if (actionPick.type === 'quit') return { text: '' };
            if (actionPick.type !== 'select' || actionPick.value === '__back__') continue;

            if (actionPick.value === 'prune' || actionPick.value === 'remove') {
              const forceDeleteProfile = actionPick.value === 'remove';
              const target = [{ profile: r.profile, scope: r.scope, forceDeleteProfile }];
              const plan = planEnvProfileRemoval(state.cfg.repoPath, target, envOpts);
              const entry = plan.entries[0];
              const title = entry.kind === 'prune-skills'
                ? `Prune Removed Skill(s) from "${r.profile}"`
                : entry.kind === 'clear-secrets'
                  ? `Clear Local Secrets for "${r.profile}"`
                  : `Confirm Removal: ${r.profile}`;
              const confirmLabel = entry.kind === 'prune-skills'
                ? `Prune ${missingSkillIds.length} skill(s)`
                : entry.kind === 'clear-secrets'
                  ? `Clear local secrets`
                  : `Remove "${r.profile}"`;
              const okRm = await confirmAction({
                title,
                willDo: plan.willDo,
                willNotTouch: plan.willNotTouch,
                previewText: plan.previewText,
                confirmLabel,
                cancelLabel: 'Cancel (stay in list)',
                dangerous: entry.kind !== 'prune-skills',
                io,
              });
              if (okRm) {
                const res = executeEnvProfileRemoval(state.cfg.repoPath, target, envOpts);
                markedValues = markedValues.filter(v => v !== `${r.scope}:${r.profile}`);
                statusBanner = `${icon.ok()} ${t.ok(res.summary)}`;
              }
              continue;
            }

            const scopedProject = r.scope.startsWith('project/') ? r.scope.slice('project/'.length) : undefined;
            const checkOut = await runEnv(['check', r.profile], {
              ...envOpts,
              ...(scopedProject ? { project: scopedProject } : {}),
              columns: viewerCols,
              noExitCode: true,
            });
            const okSetup = await confirmAction({
              title: r.ready ? `Reconfigure Env Profile "${r.profile}"` : `Configure Missing Vars for "${r.profile}"`,
              willDo: [
                `Prompt interactively for ${r.ready ? 'all' : 'missing'} variables in "${r.profile}" (masked input for secrets)`,
                `Save to local ${lookup.primaryPath} (mode 0600)`,
              ],
              willNotTouch: ['Your Git sync repository (secrets never enter Git)'],
              previewText: checkOut.text,
              confirmLabel: r.ready ? 'Re-enter variables (--all)' : 'Run masked setup',
              io,
            });
            if (okSetup) {
              io.exitRaw();
              let setupOut;
              try {
                io.clear();
                setupOut = await runEnv(['setup', r.profile], {
                  ...envOpts,
                  ...(scopedProject ? { project: scopedProject } : {}),
                  all: r.ready,
                  promptVisible: opts.promptVisible,
                  promptSecret: opts.promptSecret,
                });
              } finally {
                io.enterRaw();
              }
              const v = await outputViewer({
                title: `Env Setup: ${r.profile}`,
                content: setupOut.text,
                tone: 'ok',
                backLabel: 'Back to secrets list',
                io,
              });
              if (v.action === 'quit') return { text: '' };
              statusBanner = `${icon.ok()} ${t.ok(`Updated env profile "${r.profile}"`)}`;
            }
          }
          if (enteredFromSettings) pendingSubAction = 'settings';
          continue;
        }

        if (action === 'settings') {
          cachedState = null;
          while (true) {
            const freshState = buildDashboardState(envOpts);
            const activeTools = inferSelectedAiTools(freshState.cfg);
            const unenabledCount = freshState.onboarding.unenabledTargets.length;
            const missingEnvCount = freshState.onboarding.missingEnvProfiles.length;
            const staleEnvCount = freshState.counts.danglingEnvProfiles ?? 0;
            const aiToolsBadge = unenabledCount > 0
              ? `${activeTools.length} active · ${unenabledCount} unenabled`
              : (activeTools.length ? activeTools.join(', ') : 'auto');
            const envBadgeParts = [
              ...(missingEnvCount ? [`${missingEnvCount} missing`] : []),
              ...(staleEnvCount ? [`${staleEnvCount} removed`] : []),
            ];
            const pick = await selectMenu({
              headerLines: [
                `  ${t.heading('Settings & Tools')}`,
                `  ${t.muted('Configure your AI tools, manage secrets, batch-remove items, or run diagnostics.')}`,
              ],
              initialIndex: settingsCursor,
              items: [
                {
                  value: 'ai-tools',
                  label: 'AI tools',
                  badge: aiToolsBadge,
                  badgeTone: unenabledCount ? 'warn' : 'muted',
                  mode: 'confirm',
                  description: unenabledCount > 0
                    ? `Detected tools not enabled yet: ${freshState.onboarding.unenabledTargets.map(u => u.alias).join(', ')}. Select to update your AI tools.`
                    : 'Pick which AI tools you use once (Claude Code, Codex, OpenCode, Cursor, OMP...); agear derives dirs & hosts.',
                },
                {
                  value: 'env',
                  label: 'Local secrets (env)',
                  ...(envBadgeParts.length
                    ? { badge: envBadgeParts.join(' · '), badgeTone: 'warn' }
                    : {}),
                  mode: 'confirm',
                  description: 'Search & mark profiles with Space (a for all) to remove/clean up, or configure masked local secrets.',
                },
                {
                  value: 'remove',
                  label: 'Batch remove skills / extensions',
                  mode: 'confirm',
                  description: 'Live search, mark items with Space (a for all), and delete in two Enters.',
                },
                {
                  value: 'update',
                  label: 'Check upstream updates',
                  ...(freshState.counts.upstreamUpdates
                    ? { badge: `${freshState.counts.upstreamUpdates} ${freshState.counts.upstreamUpdates === 1 ? 'update' : 'updates'}`, badgeTone: 'warn' }
                    : {}),
                  mode: 'read-only',
                  description: 'Check tracked GitHub skill repos for newer commits and pull updates.',
                },
                {
                  value: 'diff',
                  label: 'View pending diffs',
                  mode: 'read-only',
                  description: 'Inspect colored diffs of uncommitted workspace and bound-project changes.',
                },
                {
                  value: 'doctor',
                  label: 'Health check (doctor)',
                  ...(freshState.totalConflicts
                    ? { badge: `${freshState.totalConflicts} ${freshState.totalConflicts === 1 ? 'conflict' : 'conflicts'}`, badgeTone: 'err' }
                    : {}),
                  mode: 'read-only',
                  description: 'Inspect runtime, Git/gh auth, AI tools, projects, and secrets.',
                },
                {
                  value: 'onboard',
                  label: 'Setup wizard (onboard)',
                  mode: 'wizard',
                  description: 'Re-run 2-step setup for Git remote, GitHub auth, and AI tools.',
                },
                {
                  value: 'self-update',
                  label: 'Check CLI update',
                  mode: 'read-only',
                  description: 'Check if a newer agear CLI version is available.',
                },
                {
                  value: '__back__',
                  label: 'Back to dashboard',
                  mode: 'read-only',
                  description: 'Return to the main dashboard.',
                  pinned: true,
                },
              ],
              footerHint: '↑/↓ Move · Enter Select · Esc Back',
              io,
            });
            if (typeof pick.index === 'number' && pick.index >= 0) {
              settingsCursor = pick.index;
            }
            if (pick.type === 'quit') return { text: '' };
            if (pick.type !== 'select' || pick.value === '__back__') break;

            if (pick.value === 'ai-tools') {
              const catalog = knownAiTools();
              const current = new Set(inferSelectedAiTools(freshState.cfg, catalog));
              const picked = await multiSelect({
                title: 'Select AI Tools You Use',
                subtitle: 'Choose once: agear derives global skill dirs, project skill dirs, and extension hosts automatically.',
                minSelected: 1,
                items: catalog.map(c => ({
                  value: c.id,
                  label: `${c.name} (${c.id})`,
                  hint: `${c.detected ? 'detected' : 'not found'}${c.projectRel ? ` · ${c.projectRel}` : ''}${c.host ? ` · ext:${c.host}` : ''}`,
                  checked: current.has(c.id),
                })),
                io,
              });
              if (!picked.cancelled) {
                const derived = deriveTargetsFromTools(picked.values, catalog);
                const okSave = await confirmAction({
                  title: 'Save AI Tool Selection',
                  willDo: [
                    `AI tools: ${derived.tools.join(', ')}`,
                    `Global skill dirs: ${derived.skillTargets.join(', ')}`,
                    `Extension hosts: ${derived.hosts.join(', ') || '(none)'}`,
                  ],
                  willNotTouch: ['Your Git commits or local secrets'],
                  confirmLabel: 'Save & apply',
                  io,
                });
                if (okSave) {
                  const latest = loadConfig();
                  saveConfig({
                    ...latest,
                    tools: derived.tools,
                    skillTargets: derived.skillTargets,
                    hosts: derived.hosts,
                  });
                  const applied = await runApply({ columns: viewerCols, ...envOpts });
                  const v = await outputViewer({ title: 'AI Tools Updated', content: applied.text, tone: 'ok', io });
                  if (v.action === 'quit') return { text: '' };
                }
              }
              continue;
            }

            pendingSubAction = pick.value;
            returnToSettings = true;
            break;
          }
          continue;
        }

        if (action === 'self-update') {
          cachedState = null;
          io.render(`  ${t.heading('Checking for agear CLI Updates')}\n\n  ${t.muted('Querying latest version...')}`);
          const chk = await runSelfUpdate({ check: true, ...opts.selfUpdateDeps, ...envOpts });
          if (chk.status === 'update-available' || chk.updateAvailable) {
            const okUp = await confirmAction({
              title: 'Upgrade agear CLI',
              willDo: ['Upgrade your installed `agear` CLI to the latest version'],
              willNotTouch: ['Your sync repository, skills, or local secrets'],
              previewText: chk.text,
              confirmLabel: 'Upgrade now',
              io,
            });
            if (okUp) {
              const upgraded = await runSelfUpdate({ ...opts.selfUpdateDeps, ...envOpts });
              const v = await outputViewer({ title: 'agear Upgraded', content: upgraded.text, tone: 'ok', io });
              if (v.action === 'quit') return { text: '' };
            }
          } else {
            const v = await outputViewer({ title: 'agear Self-Update Check', content: chk.text, tone: 'ok', io });
            if (v.action === 'quit') return { text: '' };
          }
          if (enteredFromSettings) pendingSubAction = 'settings';
          continue;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const v = await outputViewer({
          title: 'Action Failed',
          content: `${icon.err()} ${msg}`,
          tone: 'err',
          io,
        });
        if (v.action === 'quit') return { text: '' };
      }
    }
  } finally {
    io.exitRaw();
  }
}
