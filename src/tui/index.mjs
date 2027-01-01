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
import { runAddSkill, runUpdateSkills, runUpstream } from '../commands/update.mjs';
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
import { formatSecretFindings, loadAllowSecretRules, scanMappedFilesForSecrets } from '../core/safety.mjs';
import { callout, displayPath, formatInlineOrBulletList, formatNextSteps, icon, plural, stripAnsi, truncateVisible, wrapVisible } from '../core/ui.mjs';
import { checkForStartupUpdate, getCachedUpdate, readUpdateCheckCache, shouldSkipUpdateCheck } from '../core/update-check.mjs';
import { auditLocalSkills } from '../hosts/skills.mjs';
import { runSkillBrowser } from './browser.mjs';
import { buildAiConflictAction, buildAiSecretAction } from './ai-assist.mjs';
import { runConflictResolver } from './conflict-flow.mjs';
import {
  buildDashboardMenuItems,
  buildDashboardState,
  computeState,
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
    const primaryFinding = currentFindings[0];
    const targetRel = primaryFinding.file;
    const targetAbs = primaryFinding.path || join(repoPath, targetRel);
    const hasSensitiveFilename = currentFindings.some(f => f.rule === 'sensitive-filename');
    const rules = [...new Set(currentFindings.map(f => f.rule).filter(Boolean))];
    const findingSummary = String(formatSecretFindings(currentFindings, { repoDir: repoPath }) || '')
      .split(/\r?\n/u)
      .filter(Boolean)
      .slice(0, 6);

    const headerLines = [
      `  ${icon.err()} ${t.heading('Sync Blocked — Secret Detected')}`,
      `  ${t.muted(`${plural(rules.length, 'Rule')}: ${rules.join(', ') || 'secret'} · ${flaggedFiles.length} flagged ${plural(flaggedFiles.length, 'file')}`)}`,
      ...(hasSensitiveFilename
        ? [`  ${t.warn('!')} ${t.warn('Sensitive filename detected (e.g. .env, id_rsa) — editing contents cannot clear it; rename or remove the file.')}`]
        : []),
      '',
      ...findingSummary.map(line => `  ${t.warn(line)}`),
    ];
    const items = buildSecretRecoveryItems(flaggedFiles, { extraActions: extraSecretActions });
    const hotkeys = { e: 'edit', o: 'open' };
    for (const extra of (Array.isArray(extraSecretActions) ? extraSecretActions : [])) {
      if (extra?.hotkey && extra?.value) {
        const hk = String(extra.hotkey).toLowerCase();
        if (!Object.prototype.hasOwnProperty.call(hotkeys, hk)) hotkeys[hk] = extra.value;
      }
    }
    const hasAi = (Array.isArray(extraSecretActions) ? extraSecretActions : []).some(a => String(a?.hotkey || '').toLowerCase() === 'a');
    const pick = await selectMenu({
      headerLines,
      items,
      statusBanner,
      footerHint: hasAi
        ? '↑/↓ Move · Enter Select · a AI · e Edit · o Open · Esc Cancel'
        : '↑/↓ Move · Enter Select · e Edit · o Open · Esc Cancel',
      hotkeys,
      io,
    });
    statusBanner = '';
    if (pick.type === 'quit') return { resolved: false, quit: true };
    if (pick.type === 'cancel' || pick.value === 'cancel') return { resolved: false, quit: false };

    if (typeof pick.item?.onSelect === 'function') {
      const outcome = await pick.item.onSelect({
        scope: 'secret-block',
        findings: currentFindings,
        flaggedFiles,
        targetRel,
        targetAbs,
        repoPath,
        io,
        envOpts,
      });
      if (outcome?.quit || outcome?.status === 'quit') return { resolved: false, quit: true };
      if (outcome?.status === 'cancelled') return { resolved: false, quit: false };
      if (outcome?.status === 'resolved') {
        const allowRules = loadAllowSecretRules(repoPath);
        const dedupEntries = [...new Map(
          currentFindings.map(f => [f.file, { fullPath: f.path || join(repoPath, f.file), relativePath: f.file }]),
        ).values()];
        const rescanned = scanMappedFilesForSecrets(dedupEntries, allowRules);
        if (rescanned.length === 0) return { resolved: true, quit: false };
        currentFindings = rescanned;
        statusBanner = `${icon.warn()} ${t.warn(`${rescanned.length} secret ${plural(rescanned.length, 'finding')} still remain — resolve again.`)}`;
        continue;
      }
      if (outcome?.message) {
        statusBanner = outcome.kind === 'error'
          ? `${icon.err()} ${t.err(outcome.message)}`
          : `${icon.warn()} ${t.warn(outcome.message)}`;
      }
      continue;
    }

    if (pick.value === 'edit' || pick.value === 'open') {
      if (hasSensitiveFilename && primaryFinding.rule === 'sensitive-filename') {
        statusBanner = `${icon.warn()} ${t.warn(`Cannot clear sensitive filename "${targetRel}" by editing contents — rename or remove ${targetAbs}.`)}`;
        continue;
      }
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
      const dedupEntries = [...new Map(
        currentFindings.map(f => [f.file, { fullPath: f.path || join(repoPath, f.file), relativePath: f.file }]),
      ).values()];
      const rescanned = scanMappedFilesForSecrets(dedupEntries, allowRules);
      if (rescanned.length === 0) {
        return { resolved: true, quit: false };
      }
      currentFindings = rescanned;
      statusBanner = `${icon.warn()} ${t.warn(`${rescanned.length} secret ${plural(rescanned.length, 'finding')} still remain — edit again and save.`)}`;
    }
  }
}

/**
 * Paren-depth-aware splitter for Doctor check detail strings so e.g.
 * `(offline check, --no-fetch)` is never split mid-parenthesis.
 */
export function splitDoctorDetailItems(detail) {
  const raw = String(detail ?? '').trim();
  if (!raw) return [];
  const parts = [];
  let current = '';
  let depth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '(') depth += 1;
    else if (ch === ')' && depth > 0) depth -= 1;
    if (depth === 0 && (ch === ';' || ch === ',')) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }
  const tail = current.trim();
  if (tail) parts.push(tail);
  return parts.length > 1 ? parts : [];
}

function doctorStatusGlyph(status) {
  if (status === 'pass' || status === 'ok') return { text: '✓', tone: 'ok' };
  if (status === 'fail' || status === 'err') return { text: '×', tone: 'err' };
  if (status === 'warn') return { text: '!', tone: 'warn' };
  return { text: '•', tone: 'muted' };
}

/**
 * Interactive vertical Doctor summary view (FIX 2 / P1-3).
 * Uses paren-aware splitting and structured fields from runDoctorAsync for
 * Context token footprint and Duplicate skills vertical sub-lists.
 */
export async function runInteractiveDoctor({
  io,
  envOpts = {},
  noFetch = true,
  backLabel = 'Back',
} = {}) {
  let currentNoFetch = noFetch;
  let doc = await runDoctorAsync({ noFetch: currentNoFetch, noExitCode: true, columns: Math.max(40, (io?.columns || 80) - 4), ...envOpts });

  while (true) {
    const checks = Array.isArray(doc?.checks) ? doc.checks : [];
    const isLocalOnlyRemote = c => (c.id === 'workspace.remote' || c.title === 'Git remote')
      && /No ".*" remote URL configured|local-only/iu.test(String(c.detail || ''));
    const passedChecks = checks.filter(c => c.status === 'pass' || c.status === 'ok');
    const infoRemoteChecks = checks.filter(c => c.status !== 'pass' && c.status !== 'ok' && isLocalOnlyRemote(c));
    const attentionChecks = checks.filter(c => c.status !== 'pass' && c.status !== 'ok' && !isLocalOnlyRemote(c));
    const passCount = passedChecks.length;
    const needAttn = attentionChecks.length;
    const summaryText = needAttn > 0
      ? `${t.ok(`✓ ${passCount} passed`)} · ${t.warn(`! ${needAttn} need attention`)}`
      : `${t.ok(`✓ ${passCount} passed`)}`;

    let dashState = null;
    try {
      dashState = computeState(buildDashboardState({ ...envOpts, checkGhAuth: false }));
    } catch {
      dashState = null;
    }

    const items = attentionChecks.map((chk, idx) => {
      const glyph = doctorStatusGlyph(chk.status);
      const subItems = splitDoctorDetailItems(chk.detail);
      let label = `${glyph.text} ${chk.title}`;
      let badgeText = subItems.length > 1
        ? `${subItems.length} items ›`
        : truncateVisible(String(chk.detail || ''), 36);
      if (chk.id === 'workspace.sync' || chk.id === 'skills.projections') {
        label = `${glyph.text} Sync`;
        const n = dashState?.toSync ?? subItems.length;
        badgeText = `${n} to sync`;
      } else if (chk.id === 'env.credentials' || chk.title === 'Env credentials') {
        label = `${glyph.text} Secrets`;
        const n = dashState?.missingSecrets ?? Math.max(1, subItems.length);
        badgeText = `${n} missing`;
      } else if (chk.id === 'mcp.configs' || chk.title === 'MCP configs') {
        label = `${glyph.text} MCP`;
        const mcpParts = [];
        if (dashState) {
          if (dashState.mcp.toSync > 0) mcpParts.push(`${dashState.mcp.toSync} to sync`);
          if (dashState.mcp.missingSecrets > 0) mcpParts.push(`${dashState.mcp.missingSecrets} missing`);
          badgeText = mcpParts.length ? mcpParts.join(' · ') : `${dashState.mcp.total} configured`;
        } else {
          badgeText = `${subItems.length} items ›`;
        }
      }
      return {
        value: `attn:${idx}`,
        label,
        badge: badgeText,
        badgeTone: glyph.tone,
        description: chk.fix ? `Fix  ${chk.fix}` : (chk.detail || chk.title),
        subItems,
        check: chk,
      };
    });

    for (let i = 0; i < infoRemoteChecks.length; i += 1) {
      const chk = infoRemoteChecks[i];
      items.push({
        value: `info:remote:${i}`,
        label: '• Git remote',
        badge: 'local only',
        badgeTone: 'muted',
        description: 'Local-only workspace (no remote configured).',
        subItems: ['No Git remote configured — workspace stays local on this machine.'],
        check: { ...chk, status: 'info', fix: undefined },
      });
    }

    if (passedChecks.length > 0) {
      items.push({
        value: 'passed',
        label: '✓ Passed',
        badge: `${passedChecks.length} ›`,
        badgeTone: 'ok',
        description: 'Inspect passing health checks.',
        subItems: passedChecks.map(c => `✓ ${c.title} — ${c.detail || 'ok'}`),
        check: { title: `${passedChecks.length} passed`, status: 'pass', detail: '' },
      });
    }

    // Structured sub-view: Duplicate skills (when present)
    const dupGroups = [
      ...(Array.isArray(doc.duplicateWorkspaceSkills) ? doc.duplicateWorkspaceSkills : []),
      ...(Array.isArray(doc.shadowedGlobalSkills) ? doc.shadowedGlobalSkills : []),
    ];
    if (dupGroups.length > 0) {
      const dupRows = dupGroups.map(g => {
        if (typeof g === 'string') return g;
        const id = g.id || g.skill || 'skill';
        const where = Array.isArray(g.paths) ? g.paths.map(p => displayPath(p)).join(' · ') : (g.locations || g.project || '');
        return where ? `${id} — ${where}` : id;
      });
      items.push({
        value: 'dups',
        label: '! Duplicate skills',
        badge: `${dupRows.length} ${plural(dupRows.length, 'group')} ›`,
        badgeTone: 'warn',
        description: `View ${dupRows.length} duplicate ${plural(dupRows.length, 'group')}.`,
        subItems: dupRows,
        check: { title: 'Duplicate skills', status: 'warn', detail: '' },
      });
    }

    // Structured sub-view: Tokens
    const tokenEst = doc.skillsTokenEstimate ?? null;
    const totalTokens = tokenEst?.estimated_metadata_tokens ?? null;
    const topHeavy = Array.isArray(tokenEst?.top_heavy_skills) ? tokenEst.top_heavy_skills : [];
    if (totalTokens !== null) {
      const tokenRows = topHeavy.length > 0
        ? topHeavy.map(s => `${s.id} — ~${s.estimated_tokens}t`)
        : [`~${totalTokens} tokens / session`];
      items.push({
        value: 'tokens',
        label: '• Tokens',
        badge: `~${totalTokens}t ›`,
        badgeTone: 'muted',
        description: 'Per-skill metadata token estimates.',
        subItems: tokenRows,
        check: { title: 'Tokens', status: 'info', detail: '' },
      });
    }

    if (currentNoFetch) {
      items.push({
        value: 'check-remote',
        label: 'Check remote too',
        mode: 'read-only',
        description: 'Verify Git remote connectivity and auth.',
      });
    }

    const pick = await selectMenu({
      headerLines: [
        `  ${icon.info()} ${t.heading(currentNoFetch ? 'Doctor (offline)' : 'Doctor (full check)')}`,
        `  ${summaryText}`,
      ],
      items,
      footerHint: '↑/↓ Move · Enter Open · Esc Back',
      io,
    });
    if (pick.type === 'quit') return { quit: true };
    if (pick.type === 'cancel' || pick.type !== 'select' || pick.value === 'back') {
      return { quit: false };
    }
    if (pick.value === 'check-remote') {
      currentNoFetch = false;
      io.render(`  ${t.heading('Checking Remote')}\n\n  ${t.muted('Probing Git remote reachability…')}`);
      doc = await runDoctorAsync({ noFetch: false, noExitCode: true, columns: Math.max(40, (io?.columns || 80) - 4), ...envOpts });
      continue;
    }

    const selected = pick.item;
    if (!selected?.check) continue;
    const chk = selected.check;
    const detailRows = selected.subItems?.length > 0
      ? selected.subItems
      : [String(chk.detail || '(no details)')];

    while (true) {
      const subPick = await selectMenu({
        headerLines: [
          `  ${icon.info()} ${t.heading(chk.title)}`,
          `  ${t.muted(`Status: ${chk.status}`)}`,
          ...(chk.fix ? [`  ${t.warn(`Fix: ${chk.fix}`)}`] : []),
        ],
        items: [
          ...detailRows.map((row, idx) => ({
            value: `row:${idx}`,
            label: row,
            mode: 'read-only',
            description: row,
          })),
          {
            value: 'back',
            label: 'Back to Doctor summary',
            mode: 'read-only',
          },
        ],
        footerHint: '↑/↓ Move · Esc Back to Doctor summary',
        io,
      });
      if (subPick.type === 'quit') return { quit: true };
      if (subPick.type === 'cancel' || subPick.type !== 'select' || subPick.value === 'back') {
        break;
      }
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
  let pendingEnvQuery = '';
  let cachedState = null;
  let startupUpdate = null;
  let enteredFromSettings = false;
  let enteredJoinFromSources = false;
  let lastBrowserState = null;
  let enteredAddFromBrowse = false;
  const updateEnv = opts.env ?? process.env;
  const updateCurrentVersion = opts.updateCheck?.currentVersion ?? pkg.version;
  try {
    while (true) {
      const state = cachedState ?? buildDashboardState(envOpts);
      cachedState = state;
      // Strict zero-write invariant: never spawn startup update check until initialized.
      if (state.initialized && startupUpdate === null) {
        startupUpdate = checkForStartupUpdate({
          argv: ['tui'],
          mode: 'tui',
          currentVersion: updateCurrentVersion,
          env: updateEnv,
          stderr: opts.stderr ?? process.stderr,
          ...(opts.updateCheck ?? {}),
        });
      }
      let action;
      if (pendingSubAction) {
        action = pendingSubAction;
        pendingSubAction = null;
      } else {
        enteredFromSettings = false;
        const skipUpdate = opts.updateCheck?.skip
          || (startupUpdate
            ? startupUpdate.skipped
            : shouldSkipUpdateCheck({
              argv: ['tui'],
              mode: 'tui',
              env: updateEnv,
              stderr: opts.stderr ?? process.stderr,
              ...(opts.updateCheck ?? {}),
            }).skip);
        const updateInfo = skipUpdate
          ? null
          : getCachedUpdate(
            readUpdateCheckCache({ cacheFile: opts.updateCheck?.cacheFile, env: updateEnv }),
            updateCurrentVersion,
          );
        const headerLines = renderDashboardHeader(state, pkg.version, { columns: io.columns, rows: io.rows, updateInfo });
        const items = buildDashboardMenuItems(state);
        const defaultIdx = !state.initialized ? items.findIndex(it => it.value === 'onboard') : -1;
        const pick = await selectMenu({
          headerLines,
          items,
          initialIndex: defaultIdx,
          footerHint: state.cfg?.syncMode === 'read-only'
            ? 'read-only · ↑↓ move · Enter open · ? help'
            : '↑↓ move · Enter open · ? help',
          helpLines: DASHBOARD_HELP_LINES,
          showDetailBox: false,
          highlightRow: true,
          io,
        });

        if (pick.type === 'quit' || pick.type === 'cancel' || pick.value === 'quit') {
          io.clear();
          return { text: '' };
        }
        action = pick.value;
      }

      try {
        if (action === 'settings') {
          const unenabledCount = state.onboarding?.unenabledTargets?.length ?? 0;
          const settingsPick = await selectMenu({
            headerLines: [
              `  ${t.heading('Settings')}`,
              `  ${t.muted('Configure AI tools, repository connection, shell completion, and updates.')}`,
            ],
            items: [
              {
                value: 'ai-tools',
                label: 'AI tools',
                ...(unenabledCount
                  ? { badge: `${unenabledCount} unenabled`, badgeTone: 'warn' }
                  : { badge: `${state.counts.hostCount} host${state.counts.hostCount === 1 ? '' : 's'}`, badgeTone: 'muted' }),
                description: 'Toggle which AI hosts agear projects skills and extensions to.',
              },
              {
                value: 'onboard',
                label: 'Repo setup',
                description: 'Re-run the 2-step wizard to update your Git repository connection or AI tools.',
              },
              {
                value: 'completion',
                label: 'Shell completion',
                description: 'Check or install fast Tab completion for zsh, bash, fish, or PowerShell.',
              },
              {
                value: 'self-update',
                label: 'Check for updates',
                description: `Currently v${pkg.version} — check npm for a newer Agear release.`,
              },
              {
                value: 'joined-sources',
                label: 'Joined sources',
                ...(Object.keys(state.cfg?.sources ?? {}).length > 0
                  ? { badge: `${Object.keys(state.cfg.sources).length} source${Object.keys(state.cfg.sources).length === 1 ? '' : 's'}`, badgeTone: 'muted' }
                  : {}),
                description: 'Inspect joined external team/project repos or leave a source.',
              },
              {
                value: 'back',
                label: 'Back to dashboard',
                mode: 'read-only',
                description: 'Return to Home.',
              },
            ],
            footerHint: '↑/↓ Move · Enter Select · Esc Back to dashboard',
            io,
          });
          if (settingsPick.type === 'quit') return { text: '' };
          if (settingsPick.type !== 'select' || settingsPick.value === 'back') {
            enteredFromSettings = false;
            continue;
          }
          enteredFromSettings = true;
          pendingSubAction = settingsPick.value;
          continue;
        }
        if (action === 'join') {
          cachedState = null;
          const urlPrompt = await textPrompt({
            title: 'Join External Repo',
            promptLabel: 'Repo URL / path:',
            placeholder: 'https://github.com/team/skills.git',
            allowEmpty: false,
            io,
          });
          if (urlPrompt.cancelled) {
            if (enteredJoinFromSources) {
              enteredJoinFromSources = false;
              pendingSubAction = 'joined-sources';
            } else if (enteredFromSettings) {
              pendingSubAction = 'settings';
            }
            continue;
          }
          const dirPrompt = await textPrompt({
            title: 'Optional Project Directory',
            promptLabel: 'Project dir (optional):',
            placeholder: '(blank = global)',
            allowEmpty: true,
            io,
          });
          if (dirPrompt.cancelled) {
            if (enteredJoinFromSources) {
              enteredJoinFromSources = false;
              pendingSubAction = 'joined-sources';
            } else if (enteredFromSettings) {
              pendingSubAction = 'settings';
            }
            continue;
          }
          const { runJoin } = await import('../commands/sources.mjs');
          try {
            const jRes = await runJoin([urlPrompt.value], {
              project: dirPrompt.value.trim() || undefined,
              env: opts.env,
              checkGhAuth: opts.checkGhAuth,
            });
            await outputViewer({
              title: 'Join External Repo',
              content: jRes.text,
              backLabel: 'Back',
              io,
            });
          } catch (err) {
            await outputViewer({
              title: 'Join External Repo',
              content: `Error: ${err.message}`,
              backLabel: 'Back',
              io,
            });
          }
          if (enteredJoinFromSources) {
            enteredJoinFromSources = false;
            pendingSubAction = 'joined-sources';
          } else if (enteredFromSettings) {
            pendingSubAction = 'settings';
          }
          continue;
        }
        if (action === 'joined-sources') {
          const cfgNow = loadConfig();
          const entries = Object.values(cfgNow.sources ?? {});
          const srcPick = await selectMenu({
            title: `Joined sources (${entries.length})`,
            headerLines: [
              entries.length
                ? `Select a source to leave, or press Esc to go back.`
                : 'No external sources joined yet. Run `agear join <repo-url>` to join one.',
            ],
            items: [
              ...entries.map(e => ({
                value: e.id,
                label: `${e.id}  ${e.mode === 'read-write' ? '[ext · rw]' : '[ext · ro]'}`,
                description: `${e.scope}${e.project ? `:${e.project}` : ''} → ${e.repo}`,
              })),
              { value: 'join', label: 'Join external project/team repo…', description: 'Join a standalone project or team skills repo.' },
              { value: 'back', label: 'Back', mode: 'read-only' },
            ],
            footerHint: '↑/↓ Move · Enter Select · Esc Back',
            io,
          });
          if (srcPick.type === 'quit') return { text: '' };
          if (srcPick.type === 'select' && srcPick.value === 'join') {
            enteredJoinFromSources = true;
            pendingSubAction = 'join';
            continue;
          }
          if (srcPick.type === 'select' && srcPick.value !== 'back') {
            const { runLeave } = await import('../commands/sources.mjs');
            const lRes = runLeave([srcPick.value], { env: opts.env });
            cachedState = null;
            await outputViewer({
              title: 'Left External Source',
              content: lRes.text,
              backLabel: 'Back to settings',
              io,
            });
            pendingSubAction = 'joined-sources';
            continue;
          }
          if (enteredFromSettings) pendingSubAction = 'settings';
          continue;
        }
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
          const extraConflictActions = opts.extraConflictActions ?? buildAiConflictAction({
            env: opts.env ?? process.env,
            preferredCli: state.cfg?.aiAssist?.preferredCli ?? null,
          });
          const flow = await runConflictResolver({
            io,
            envOpts,
            syncDeps: opts.syncDeps,
            extraConflictActions,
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
          let ok = false;
          const homeDir = process.env.HOME || process.env.USERPROFILE || '';
          const wrapSyncLine = (line) => wrapVisible(line, Math.max(24, Math.min((Number(io?.columns) || 80) - 8, 82)));
          const willDoLines = plan.willDo.slice(0, 3).flatMap(l => {
            const wrapped = wrapSyncLine(l);
            return wrapped.map((w, idx) => (idx === 0 ? `    ${icon.bullet()} ${w}` : `      ${w}`));
          });
          const noticeLines = plan.notices?.length
            ? ['', ...plan.notices.slice(0, 2).flatMap(n => {
              const wrapped = wrapSyncLine(n);
              return wrapped.map((w, idx) => (idx === 0 ? `    ${icon.warn()} ${t.warn(w)}` : `      ${t.warn(w)}`));
            })]
            : [];
          // Dynamically budget preview rows so 80x24 NEVER overflows vertically.
          const termRows = Number(io?.rows) || 30;
          const fixedOverhead = 1 + willDoLines.length + noticeLines.length + 2 + 3 + (termRows <= 25 ? 4 : 6) + 2;
          const maxPreviewRows = Math.max(1, Math.min(8, termRows - fixedOverhead));
          const compactPreviewLines = plan.previewText
            ? plan.previewText
              .split(/\r?\n/u)
              .map(line => {
                let s = displayPath(line, homeDir, 72);
                s = s.replace(/\s+·\s*$/u, '');
                s = s.replace(/\(\s*1 file\(s\)\s*\):\s*·\s*/u, '(1 file): ');
                s = s.replace(/\(\s*(\d+) file\(s\)\s*\):\s*·\s*/u, '($1 files): ');
                s = s.replace(/\(\s*1 files\s*\)/u, '(1 file)');
                return s;
              })
              .filter(line => !/^(?:---|\+\+\+|@@|diff --git |index )/u.test(stripAnsi(line).trimStart()))
              .slice(0, maxPreviewRows)
            : [];
          while (true) {
            const syncPick = await selectMenu({
              headerLines: [
                `  ${icon.info()} ${t.heading(plan.title)}`,
                ...willDoLines,
                ...noticeLines,
                ...(compactPreviewLines.length
                  ? ['', ...callout('Preview', compactPreviewLines, 'info').split('\n').map(l => `  ${l}`), '']
                  : []),
              ],
              items: [
                {
                  value: 'sync',
                  label: `[y] ${plan.confirmLabel}`,
                  recommended: true,
                  description: 'Proceed with this sync.',
                },
                {
                  value: 'diff',
                  label: '[d] View full diff',
                  mode: 'read-only',
                  description: 'Inspect pending workspace & bound-project diffs before syncing.',
                },
                {
                  value: 'cancel',
                  label: `[n] ${plan.cancelLabel}`,
                  description: 'Leave everything unchanged and return to dashboard.',
                },
              ],
              footerHint: 'y Sync · d Full diff · n/Esc Cancel',
              hotkeys: { y: 'sync', d: 'diff', n: 'cancel' },
              io,
            });
            if (syncPick.type === 'quit') return { text: '' };
            if (syncPick.type !== 'select' || syncPick.value === 'cancel') {
              ok = false;
              break;
            }
            if (syncPick.value === 'diff') {
              const diffRes = runDiff([]);
              const v = await outputViewer({
                title: 'Pending Diffs (Workspace & Bound Projects)',
                content: diffRes.text,
                backLabel: 'Back to sync preview',
                io,
              });
              if (v.action === 'quit') return { text: '' };
              continue;
            }
            ok = true;
            break;
          }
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
                  const extraSecretActions = opts.extraSecretActions ?? buildAiSecretAction({
                    env: opts.env ?? process.env,
                    preferredCli: state.cfg?.aiAssist?.preferredCli ?? null,
                  });
                  const rec = await runSecretRecoveryLoop({
                    io,
                    repoPath: loadConfig().repoPath,
                    findings,
                    envOpts,
                    extraSecretActions,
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
              const extraConflictActions = opts.extraConflictActions ?? buildAiConflictAction({
                env: opts.env ?? process.env,
                preferredCli: state.cfg?.aiAssist?.preferredCli ?? null,
              });
              const flow = await runConflictResolver({
                io,
                envOpts,
                syncDeps: opts.syncDeps,
                extraConflictActions,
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
            initialFilter: lastBrowserState?.filter ?? 'all',
            initialQuery: lastBrowserState?.query ?? '',
            initialCursor: lastBrowserState?.cursor ?? 0,
            onMutated: () => { cachedState = null; },
          });
          if (res.quit) return { text: '' };
          if (res.navigateTo === 'add') {
            lastBrowserState = res.browserState ?? null;
            enteredAddFromBrowse = true;
            pendingSubAction = 'add';
          } else {
            lastBrowserState = null;
          }
          continue;
        }

        if (action === 'update') {
          cachedState = null;
          io.render(`  ${t.heading('Checking Upstream GitHub Skills')}\n\n  ${t.muted('Fetching latest commit hashes from tracked repositories...')}`);
          const checkRes = await runUpdateSkills([], { check: true, columns: viewerCols, ...envOpts });
          if (checkRes.available?.length > 0) {
            const okPull = await confirmAction({
              title: `Pull ${checkRes.available.length} Upstream Skill ${plural(checkRes.available.length, 'Update')}`,
              willDo: [
                `Fetch latest code for ${checkRes.available.length} tracked ${plural(checkRes.available.length, 'skill')} into your local sync repo`,
                'Update upstream list metadata and run secret scan',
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
          } else if (!checkRes.upToDate?.length && !checkRes.errors?.length) {
            const emptyPick = await selectMenu({
              headerLines: [
                `  ${t.heading('Upstream GitHub Skills')}`,
                `  ${t.muted('No upstream GitHub skills tracked yet.')}`,
              ],
              items: [
                {
                  value: 'import-lock',
                  label: 'Import from skill lock',
                  description: 'import GitHub sources from ~/.agents/.skill-lock.json',
                },
                {
                  value: 'add',
                  label: 'Add GitHub skill…',
                  description: 'add a skill from owner/repo',
                },
              ],
              footerHint: '↑/↓ Move · Enter Select · Esc Back',
              io,
            });
            if (emptyPick.type === 'quit') return { text: '' };
            if (emptyPick.type === 'select' && emptyPick.value === 'import-lock') {
              try {
                const imported = runUpstream(['import-lock'], envOpts);
                const v = await outputViewer({
                  title: 'Import from Skill Lock',
                  content: imported.text,
                  tone: 'ok',
                  io,
                });
                if (v.action === 'quit') return { text: '' };
              } catch (err) {
                const v = await outputViewer({
                  title: 'Import Failed',
                  content: err instanceof Error ? err.message : String(err),
                  tone: 'err',
                  io,
                });
                if (v.action === 'quit') return { text: '' };
              }
            } else if (emptyPick.type === 'select' && emptyPick.value === 'add') {
              pendingSubAction = 'add';
              continue;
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
            promptLabel: 'URL, command, or path:',
            placeholder: 'owner/repo or ~/my-app',
            allowEmpty: false,
            io,
          });
          if (specPrompt.cancelled) {
            if (enteredAddFromBrowse) {
              enteredAddFromBrowse = false;
              pendingSubAction = 'browse';
            }
            continue;
          }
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
          if (enteredAddFromBrowse) {
            enteredAddFromBrowse = false;
            pendingSubAction = 'browse';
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
            pendingEnvQuery = res.profile ? String(res.profile) : '';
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
              const v = await outputViewer({
                title: 'AI Tools Updated',
                content: applied.text,
                tone: 'ok',
                backLabel: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
                io,
              });
              if (v.action === 'quit') return { text: '' };
            }
          }
          if (enteredFromSettings) pendingSubAction = 'settings';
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
            backLabel: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
            io,
          });
          if (v.action === 'quit') return { text: '' };
          if (enteredFromSettings) pendingSubAction = 'settings';
          continue;
        }

        if (action === 'doctor') {
          const dr = await runInteractiveDoctor({
            io,
            envOpts,
            noFetch: true,
            backLabel: 'Back',
          });
          if (dr.quit) return { text: '' };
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
          let envQuery = pendingEnvQuery;
          pendingEnvQuery = '';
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
                  ? `${statusBanner}\n\n${t.muted('No secret profiles configured yet.')}`
                  : t.muted('No secret profiles configured yet.'),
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
                `  ${t.muted(`Stored on this machine only (${displayPath(lookup.primaryPath)}).`)}`,
                `  ${t.muted('/ search · Space mark · Enter apply')}`,
                ...(danglingProfileCount > 0
                  ? [`  ${icon.warn()} ${t.warn(`${danglingProfileCount} ${plural(danglingProfileCount, 'profile')} reference removed skills — Space to mark, Enter twice to clean up.`)}`]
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
                `Save to local ${displayPath(lookup.primaryPath)} (this machine only)`,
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
              const v = await outputViewer({
                title: 'agear Upgraded',
                content: upgraded.text,
                tone: 'ok',
                backLabel: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
                io,
              });
              if (v.action === 'quit') return { text: '' };
            }
          } else {
            const v = await outputViewer({
              title: 'agear Self-Update Check',
              content: chk.text,
              tone: 'ok',
              backLabel: enteredFromSettings ? 'Back to settings' : 'Back to dashboard',
              io,
            });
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
