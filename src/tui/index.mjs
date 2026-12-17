import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runApply } from '../commands/apply.mjs';
import { runDoctor } from '../commands/doctor.mjs';
import { runEnv } from '../commands/env.mjs';
import { runImport } from '../commands/import.mjs';
import { runDiff } from '../commands/inspect.mjs';
import { runList } from '../commands/list.mjs';
import { runRemove } from '../commands/remove.mjs';
import { runSelfUpdate } from '../commands/self-update.mjs';
import { runSync } from '../commands/sync.mjs';
import { inspectLocalChangeUnits } from '../commands/status.mjs';
import { runAddSkill, runUpdateSkills } from '../commands/update.mjs';
import { adoptionIgnoreEntry, adoptionLabel, planAdoption } from '../core/adopt.mjs';
import {
  deriveTargetsFromTools,
  inferSelectedAiTools,
  knownAiTools,
  loadApplied,
  loadConfig,
  saveConfig,
  skillsTargetDir,
} from '../core/config.mjs';
import { deletionLabel, planLocalDeletions } from '../core/deletions.mjs';
import { redactDetectedSecrets } from '../core/safety.mjs';
import {
  buildEnvLookup,
  evaluateProfile,
  executeEnvProfileRemoval,
  inspectDanglingProfileSkills,
  loadAllEnvProfiles,
  planEnvProfileRemoval,
} from '../core/env.mjs';
import { icon } from '../core/ui.mjs';
import { getKnownUpstreamUpdates, refreshUpstreamUpdateCache } from '../core/upstream.mjs';
import { auditLocalSkills } from '../hosts/skills.mjs';
import { runSkillBrowser } from './browser.mjs';
import {
  buildDashboardMenuItems,
  buildDashboardState,
  renderDashboardHeader,
} from './dashboard.mjs';
import { runOnboardWizard } from './onboard.mjs';
import { runProjectsManager } from './projects.mjs';
import {
  confirmAction,
  createTuiIO,
  multiSelect,
  outputViewer,
  selectMenu,
  textPrompt,
} from './terminal.mjs';
import { t } from './theme.mjs';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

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

  let pendingSubAction = null;
  let returnToSettings = false;
  let settingsCursor = 0;
  let attemptedAutoSetup = false;
  try {
    while (true) {
      const state = buildDashboardState(envOpts);
      if (!state.initialized && !pendingSubAction && !attemptedAutoSetup && opts.autoSetup !== false) {
        attemptedAutoSetup = true;
        const wiz = await runOnboardWizard({ ...opts, io, sharedIO: true });
        if (wiz.completed) continue;
      }
      let action;
      let enteredFromSettings = false;
      if (pendingSubAction) {
        action = pendingSubAction;
        pendingSubAction = null;
        enteredFromSettings = action !== 'settings' && returnToSettings;
        if (action === 'settings') returnToSettings = false;
      } else {
        const headerLines = renderDashboardHeader(state, pkg.version, { columns: io.columns });
        const items = buildDashboardMenuItems(state);
        const pick = await selectMenu({
          headerLines,
          items,
          footerHint: '↑/↓ Move · Enter Select · Esc Exit',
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
          const res = runApply({ dryRun: true, ...envOpts });
          const v = await outputViewer({ title: 'Unmanaged Conflicts Preview (Read-Only)', content: res.text, tone: 'warn', io });
          if (v.action === 'quit') return { text: '' };
          continue;
        }

        if (action === 'conflicts') {
          const mergePick = await selectMenu({
            headerLines: [
              `  ${t.err('Merge Conflict In Progress')}`,
              `  ${t.muted(`Unresolved file(s): ${state.conflicts.join(', ') || '(none)'}`)}`,
              `  ${t.muted('Ask AI: "Run agear resolve -j, merge the conflicting changes, then run agear sync -j."')}`,
            ],
            items: [
              {
                value: 'continue',
                label: 'Continue merge if resolved (or inspect conflicts)',
                mode: 'confirm',
                description: 'Auto-stages files without conflict markers and finishes sync, or lists remaining `agear resolve` targets.',
              },
              {
                value: 'abort',
                label: 'Abort in-progress merge',
                mode: 'confirm',
                description: 'Cancels the paused merge and restores the local Git working tree.',
              },
              {
                value: 'back',
                label: 'Back to dashboard',
                mode: 'read-only',
                description: 'Return without changing merge state.',
              },
            ],
            footerHint: '↑/↓ Move · Enter Select · Esc Back',
            io,
          });
          if (mergePick.type === 'quit') return { text: '' };
          if (mergePick.type !== 'select' || mergePick.value === 'back') continue;

          if (mergePick.value === 'abort') {
            const ok = await confirmAction({
              title: 'Confirm Merge Abort',
              willDo: ['Abort the paused Git merge and restore pre-merge working tree'],
              willNotTouch: ['Remote repository'],
              confirmLabel: 'Abort merge',
              dangerous: true,
              io,
            });
            if (ok) {
              const out = await runSync({ abort: true, ...envOpts });
              await outputViewer({ title: 'Merge Aborted', content: out.text, tone: 'warn', io });
            }
          } else {
            const ok = await confirmAction({
              title: 'Continue Merge',
              willDo: [
                'Auto-stage conflicted files that no longer contain conflict markers',
                'Scan for secrets, complete the merge commit, push, and apply',
              ],
              willNotTouch: ['Files that still contain conflict markers'],
              confirmLabel: 'Run sync now',
              io,
            });
            if (ok) {
              io.exitRaw();
              let out;
              try {
                io.clear();
                out = await runSync({ ...envOpts });
              } finally {
                io.enterRaw();
              }
              await outputViewer({ title: 'Sync Result', content: out.text, tone: out.status === 'conflicts' ? 'warn' : 'ok', io });
            }
          }
          continue;
        }

        if (action === 'sync') {
          const deletionPlan = planLocalDeletions(state.cfg.repoPath, state.cfg, loadApplied());
          const deletedItems = [...deletionPlan.global, ...deletionPlan.projects];
          let toDelete = deletedItems;
          let toRestore = [];
          if (deletedItems.length) {
            const delPick = await selectMenu({
              headerLines: [
                `  ${t.heading(`Locally deleted skill(s) detected (${deletedItems.length})`)}`,
                `  ${t.muted('Removed on this machine. Enter confirms removing from repo & other machines; Space marks any to restore (a for all).')}`,
              ],
              items: [
                ...deletedItems.map(i => ({
                  value: deletionLabel(i),
                  label: deletionLabel(i),
                  badge: i.scope === 'project' ? 'project' : 'global',
                  badgeTone: 'warn',
                  mode: 'confirm',
                  description: `Deleted locally from ${i.deletedFrom.join(', ')} -> will remove <repo>/${i.repoRel}`,
                  searchTerms: [i.id, i.project ?? '', ...i.deletedFrom],
                })),
                {
                  value: '__back__',
                  label: 'Cancel sync',
                  mode: 'read-only',
                  description: 'Return to the dashboard without deleting or restoring anything.',
                  pinned: true,
                },
              ],
              multiMark: true,
              markBadge: 'restore',
              markedHint: 'will be restored locally',
              submitMarkedLabel: n => `Enter Confirm (restore ${n})`,
              submitCurrentLabel: 'Enter Confirm (delete from repo)',
              io,
            });
            if (delPick.type === 'quit') return { text: '' };
            if (delPick.type === 'cancel') continue;
            if (delPick.type === 'submit-marked') {
              const restoreSet = new Set(delPick.values);
              toRestore = deletedItems.filter(i => restoreSet.has(deletionLabel(i)));
              toDelete = deletedItems.filter(i => !restoreSet.has(deletionLabel(i)));
            }
          }
          const adoptPlan = planAdoption(state.cfg.repoPath, state.cfg);
          const adoptItems = [...adoptPlan.global, ...adoptPlan.projects];
          const localChangeUnits = inspectLocalChangeUnits(state.cfg.repoPath);
          const projectLocalEdits = (state.projectReports ?? []).flatMap(r =>
            (r.items ?? [])
              .filter(it => it.status === 'local-modified')
              .map(it => ({
                project: r.name,
                label: `project/${r.name}/${it.id}`,
                path: it.destPath || it.relPath || it.id,
              }))
          );
          const totalLocalPending = localChangeUnits.length + projectLocalEdits.length;
          let toAdopt = adoptItems;
          let newlyIgnored = [];
          if (adoptItems.length || totalLocalPending > 0) {
            const hasAdopt = adoptItems.length > 0;
            const hasLocalChanges = totalLocalPending > 0;
            const headerTitle = hasAdopt && hasLocalChanges
              ? `Sync Review: ${adoptItems.length} new skill(s) · ${totalLocalPending} local change(s)`
              : hasAdopt
                ? `Sync will adopt ${adoptItems.length} new skill(s)`
                : `Sync Review: ${totalLocalPending} local change(s)`;
            const headerSub = hasAdopt && hasLocalChanges
              ? 'New skills: Space ignores on this machine. Local uncommitted changes (staged/modified) are shown below; Enter continues.'
              : hasAdopt
                ? 'Found in managed skill dirs. Space marks a skill to ignore on this machine; Enter confirms.'
                : 'Local uncommitted changes (staged/modified) will be committed & pushed. Enter continues; Esc cancels.';
            const adoptMenuItems = [
              ...(hasAdopt && hasLocalChanges ? [{ separator: `New skills to adopt (${adoptItems.length}) — Space to ignore` }] : []),
              ...adoptItems.map(i => ({
                value: adoptionIgnoreEntry(i),
                label: adoptionLabel(i),
                badge: hasLocalChanges
                  ? (i.scope === 'project' ? 'new · project' : 'new · global')
                  : (i.scope === 'project' ? 'project' : 'global'),
                badgeTone: hasLocalChanges ? 'warn' : 'muted',
                mode: 'confirm',
                description: `Will adopt ${i.sourcePath} -> <repo>/${i.repoRel}`,
                searchTerms: [i.id, i.project ?? '', i.sourcePath],
              })),
              ...(hasLocalChanges
                ? [
                    { separator: `Local uncommitted changes (${totalLocalPending}) — will commit & push` },
                    ...localChangeUnits.map(u => ({
                      value: `__local__:${u.unit}`,
                      label: u.unit,
                      badge: u.status,
                      badgeTone: u.tone,
                      mode: 'confirm',
                      pinned: true,
                      description: `Git ${u.status} in sync repo (${u.files.length} file${u.files.length === 1 ? '' : 's'}): ${u.files.slice(0, 4).join(', ')}${u.files.length > 4 ? ', ...' : ''}`,
                    })),
                    ...projectLocalEdits.map(p => ({
                      value: `__projmod__:${p.label}`,
                      label: p.label,
                      badge: 'project-mod',
                      badgeTone: 'warn',
                      mode: 'confirm',
                      pinned: true,
                      description: `Edited inside bound project "${p.project}" -> will harvest into sync repo before committing.`,
                    })),
                  ]
                : []),
              ...(hasLocalChanges ? [{ separator: 'Actions' }] : []),
              {
                value: '__back__',
                label: 'Cancel sync',
                mode: 'read-only',
                description: 'Return to the dashboard without syncing or ignoring anything.',
                pinned: true,
              },
            ];
            const adoptPick = await selectMenu({
              headerLines: [
                `  ${t.heading(headerTitle)}`,
                `  ${t.muted(headerSub)}`,
                ...(adoptPlan.conflicts.length
                  ? [
                      `  ${t.warn(`Not adopted — local copies differ: ${adoptPlan.conflicts.map(adoptionLabel).join(', ')}`)}`,
                      `  ${t.muted('Ask AI: "Run agear status --no-fetch -j, merge adopt_conflicts so local copies match, then run agear sync -j."')}`,
                    ]
                  : []),
              ],
              items: adoptMenuItems,
              multiMark: hasAdopt,
              markBadge: 'ignore',
              markedHint: 'will be ignored on this machine',
              submitMarkedLabel: n => `Enter Confirm (ignore ${n})`,
              submitCurrentLabel: 'Enter Continue to Sync Preview',
              footerHint: hasAdopt ? undefined : '↑/↓ Inspect · Enter Continue to Sync Preview · Esc Cancel',
              io,
            });
            if (adoptPick.type === 'quit') return { text: '' };
            if (adoptPick.type === 'cancel' || adoptPick.value === '__back__') continue;
            if (adoptPick.type === 'submit-marked') {
              newlyIgnored = adoptPick.values;
              const fresh = loadConfig();
              saveConfig({ ...fresh, ignoredSkills: [...(fresh.ignoredSkills ?? []), ...newlyIgnored] });
              toAdopt = adoptItems.filter(i => !newlyIgnored.includes(adoptionIgnoreEntry(i)));
            }
          }
          if (!opts.offlineUpstreamCheck) {
            await refreshUpstreamUpdateCache(state.cfg.repoPath, { env: opts.env, timeout: 4000 });
          }
          const knownUpdates = getKnownUpstreamUpdates(state.cfg.repoPath);
          let includeUpstreamUpdates = false;
          if (knownUpdates.length > 0) {
            const upPick = await selectMenu({
              headerLines: [
                `  ${t.heading(`Upstream Updates Available (${knownUpdates.length})`)}`,
                `  ${t.muted(`Updatable skills: ${knownUpdates.slice(0, 6).map(u => u.id).join(', ')}${knownUpdates.length > 6 ? ', ...' : ''}`)}`,
              ],
              items: [
                {
                  value: 'include',
                  label: `Sync + pull ${knownUpdates.length} upstream update(s)`,
                  badge: 'recommended',
                  badgeTone: 'ok',
                  mode: 'confirm',
                  description: 'Pull upstream skill updates first, then commit, merge, push, and apply.',
                },
                {
                  value: 'skip',
                  label: 'Skip upstream updates (sync local & remote only)',
                  mode: 'confirm',
                  description: 'Keep current pinned upstream versions and only sync your own changes.',
                },
                {
                  value: 'cancel',
                  label: 'Cancel sync',
                  mode: 'read-only',
                  description: 'Return to the dashboard without syncing.',
                },
              ],
              footerHint: '↑/↓ Move · Enter Select · Esc Cancel',
              io,
            });
            if (upPick.type === 'quit') return { text: '' };
            if (upPick.type !== 'select' || upPick.value === 'cancel') continue;
            includeUpstreamUpdates = upPick.value === 'include';
          }
          const diffPreview = runDiff([]);
          const willDo = [
            ...(toDelete.length
              ? [`Remove ${toDelete.length} locally deleted skill(s) from repo: ${toDelete.slice(0, 6).map(deletionLabel).join(', ')}${toDelete.length > 6 ? ', ...' : ''}`]
              : []),
            ...(toRestore.length
              ? [`Restore ${toRestore.length} locally deleted skill(s): ${toRestore.slice(0, 6).map(deletionLabel).join(', ')}${toRestore.length > 6 ? ', ...' : ''}`]
              : []),
            ...(toAdopt.length
              ? [`Adopt ${toAdopt.length} new skill(s): ${toAdopt.slice(0, 6).map(adoptionLabel).join(', ')}${toAdopt.length > 6 ? ', ...' : ''}`]
              : []),
            ...(localChangeUnits.length
              ? [`Commit ${localChangeUnits.length} local repo change(s): ${localChangeUnits.slice(0, 6).map(u => `${u.unit} [${u.status}]`).join(', ')}${localChangeUnits.length > 6 ? ', ...' : ''}`]
              : []),
            ...(projectLocalEdits.length
              ? [`Harvest ${projectLocalEdits.length} bound-project edit(s): ${projectLocalEdits.slice(0, 6).map(p => p.label).join(', ')}${projectLocalEdits.length > 6 ? ', ...' : ''}`]
              : []),
            ...(includeUpstreamUpdates
              ? [`Pull ${knownUpdates.length} upstream skill update(s): ${knownUpdates.slice(0, 6).map(u => u.id).join(', ')}${knownUpdates.length > 6 ? ', ...' : ''}`]
              : []),
            ...(newlyIgnored.length ? [`Ignored on this machine (saved): ${newlyIgnored.join(', ')}`] : []),
            'Harvest one-sided edits from bound projects into your sync repo',
            'Scan changed files for accidental secrets before committing',
            state.remoteUrl
              ? `Commit local changes, fetch/merge from ${state.remoteName}, push to ${state.remoteName}, and apply to your AI tools`
              : 'Commit local changes locally and apply to your AI tools (no Git remote configured)',
          ];
          const ok = await confirmAction({
            title: 'Confirm Sync',
            willDo,
            willNotTouch: [
              'Local secrets in secrets.env (never committed to Git)',
              'Unmanaged conflicting local files (protected, never overwritten)',
            ],
            previewText: redactDetectedSecrets(diffPreview.text),
            confirmLabel: 'Run sync now',
            io,
          });
          if (ok) {
            io.exitRaw();
            let res;
            try {
              io.clear();
              res = await runSync({
                ...envOpts,
                ...opts.syncDeps,
                ...(includeUpstreamUpdates ? { withUpdates: true } : {}),
                ...(deletedItems.length
                  ? {
                      confirmDeletions: toDelete.map(deletionLabel),
                      restoreRemoved: toDelete.length === 0,
                    }
                  : {}),
              });
            } finally {
              io.enterRaw();
            }
            const v = await outputViewer({ title: 'Sync Complete', content: res.text, tone: res.status === 'conflicts' ? 'warn' : 'ok', io });
            if (v.action === 'quit') return { text: '' };
          }
          continue;
        }

        if (action === 'apply') {
          const useAdopt = state.hasAdoptOrLegacy;
          const dryRes = runApply({
            dryRun: true,
            adopt: useAdopt,
            migrateLegacy: useAdopt,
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
            const res = runApply({ adopt: useAdopt, migrateLegacy: useAdopt, ...envOpts });
            const v = await outputViewer({ title: 'Apply Result', content: res.text, tone: 'ok', io });
            if (v.action === 'quit') return { text: '' };
          }
          continue;
        }

        if (action === 'browse') {
          const res = await runSkillBrowser({ io, envOpts });
          if (res.quit) return { text: '' };
          continue;
        }

        if (action === 'update') {
          io.render(`  ${t.heading('Checking Upstream GitHub Skills')}\n\n  ${t.muted('Fetching latest commit hashes from tracked repositories...')}`);
          const checkRes = await runUpdateSkills([], { check: true, ...envOpts });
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
              const pulled = await runUpdateSkills([], { ...envOpts });
              const v = await outputViewer({
                title: 'Upstream Updates Pulled',
                content: pulled.text,
                tone: 'ok',
                backLabel: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
                io,
              });
              if (v.action === 'quit') return { text: '' };
            }
          } else {
            const v = await outputViewer({
              title: 'Upstream Update Check',
              content: checkRes.text,
              tone: 'ok',
              backLabel: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
              io,
            });
            if (v.action === 'quit') return { text: '' };
          }
          if (enteredFromSettings) pendingSubAction = 'settings';
          continue;
        }

        if (action === 'add') {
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
            const res = runAddSkill([rawInput], { ...envOpts });
            const v = await outputViewer({ title: 'Added', content: res.text, tone: 'ok', io });
            if (v.action === 'quit') return { text: '' };
          }
          continue;
        }

        if (action === 'import-skills') {
          const sourceDir = skillsTargetDir();
          const audit = auditLocalSkills(state.cfg.repoPath, [sourceDir], { ignoredSkills: state.cfg.ignoredSkills });
          const previewLines = [
            `Source directory: ${sourceDir}`,
            `Target sync repo: ${join(state.cfg.repoPath, 'skills')}`,
            '',
            audit.untrackedSkills.length
              ? `Valid untracked skills (${audit.untrackedSkills.length}): ${audit.untrackedSkills.map(s => s.id).join(', ')}`
              : 'Valid untracked skills: none (all valid skills are already in the sync repo)',
            ...(audit.invalidEntries.length
              ? [
                  `Skipped / messy entries (${audit.invalidEntries.length}): ${audit.invalidEntries.map(e => `${e.name} (${e.reason})`).join(', ')}`,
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
                  ? `${statusBanner}\n\nNo remaining managed skills or extensions in the sync repo.`
                  : 'No managed skills or extensions found in the sync repo.',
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
        if (action === 'doctor') {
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
            io.render(`  ${t.heading('Running Full Health Check')}\n\n  ${t.muted('Probing Git remote reachability and local environment...')}`);
          }
          const doc = runDoctor({ noFetch: modePick.value === 'offline', noExitCode: true, ...envOpts });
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
          const res = await runProjectsManager({ io, envOpts });
          if (res.quit) return { text: '' };
          continue;
        }

        if (action === 'env') {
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
                  ? `${statusBanner}\n\nNo env profiles declared in ${state.cfg.repoPath} (env-profiles.json / projects/*/env-profiles.json).`
                  : `No env profiles declared in ${state.cfg.repoPath} (env-profiles.json / projects/*/env-profiles.json).`,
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
                  ? [`  ${t.warn(`! ${danglingProfileCount} profile(s) reference skill(s) that were already removed — mark with Space (or search "removed" + a) and press Enter twice to clean up.`)}`]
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
                    ? `⚠ Skill removed: ${removedNames} (${r.scope}). ${baseDesc} Space marks to clean up, or Enter for actions.`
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
                ? [`  ${t.warn(`! Referenced skill(s) already removed from repo: ${removedList}`)}`]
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
                    ? { badge: `${freshState.counts.upstreamUpdates} updates`, badgeTone: 'warn' }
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
                    ? { badge: `${freshState.totalConflicts} conflict`, badgeTone: 'err' }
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
                  const applied = runApply({ ...envOpts });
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
