import { existsSync, readFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import {
  buildConflictMergePrompt,
  buildSecretRefactorPrompt,
  detectLocalAiClis,
  invokeLocalAiCli,
} from '../core/ai-cli.mjs';
import {
  applySecretRefactor,
  assertZeroSecretEgress,
  redactSecretsToPlaceholders,
  validateRefactoredSecretOutput,
} from '../core/ai-secret-refactor.mjs';
import { loadApplied, loadConfig } from '../core/config.mjs';
import { hasConflictMarkers, hasNonSkillMdDivergence, resolveConflictById } from '../core/conflicts.mjs';
import { formatUnifiedDiff } from '../core/diff.mjs';
import { safeRealpath } from '../hosts/common.mjs';
import { loadAllowSecretRules, scanBufferForSecrets } from '../core/safety.mjs';
import { callout, icon, stripAnsi, truncateVisible } from '../core/ui.mjs';
import { editTextWithExternalEditor } from './external-edit.mjs';
import { runTuiTask, selectMenu } from './terminal.mjs';
import { t } from './theme.mjs';

function isSkillMdPath(filePath) {
  return basename(String(filePath ?? '')).toLowerCase() === 'skill.md';
}

function validateSkillMdFrontmatter(text) {
  const normalized = String(text ?? '').replace(/^\uFEFF/u, '');
  const fmMatch = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(normalized);
  if (!fmMatch) {
    return { ok: false, detail: 'Missing valid YAML frontmatter block (--- ... ---)' };
  }
  const hasKey = /^[A-Za-z0-9_.-]+[ \t]*:/mu.test(fmMatch[1]);
  if (!hasKey) {
    return { ok: false, detail: 'Frontmatter block has no valid key: value entries' };
  }
  return { ok: true, detail: 'Valid YAML frontmatter' };
}

function filterAllowedFindings(findings, relativePath, allowRules = []) {
  return findings.filter(finding => !allowRules.some(entry =>
    entry && entry.file === (finding.file || relativePath) && (!entry.rule || entry.rule === finding.rule),
  ));
}

/**
 * Three deterministic hard validation gates required before offering Apply for AI-merged text:
 *   1. Zero residual conflict markers (<<<<<<<, =======, >>>>>>>)
 *   2. Valid SKILL.md frontmatter (when target is SKILL.md and checkFrontmatter is true)
 *   3. Zero secret findings via scanBufferForSecrets (respecting allowRules)
 */
export function validateAiMergedContent(text, targetRel, repoPath = null, { checkFrontmatter = null, fullTextForFrontmatter = null } = {}) {
  const content = String(text ?? '');
  const rel = String(targetRel ?? 'file.txt');
  const shouldCheckFm = checkFrontmatter === null ? isSkillMdPath(rel) : Boolean(checkFrontmatter);
  const allowRules = repoPath ? loadAllowSecretRules(repoPath) : [];

  const gates = [];

  const hasMarkers = hasConflictMarkers(content);
  gates.push({
    name: 'No conflict markers',
    ok: !hasMarkers,
    detail: hasMarkers ? 'Residual conflict markers found (<<<<<<< / ======= / >>>>>>>)' : '0 conflict markers',
  });

  if (shouldCheckFm) {
    const fm = validateSkillMdFrontmatter(fullTextForFrontmatter ?? content);
    gates.push({
      name: 'Valid SKILL.md frontmatter',
      ok: fm.ok,
      detail: fm.detail,
    });
  } else {
    gates.push({
      name: 'Valid SKILL.md frontmatter',
      ok: true,
      detail: 'N/A (not a SKILL.md file)',
    });
  }

  const secretFindings = filterAllowedFindings(
    scanBufferForSecrets(rel, Buffer.from(content, 'utf8')),
    rel,
    allowRules,
  );
  gates.push({
    name: 'No secrets',
    ok: secretFindings.length === 0,
    detail: secretFindings.length === 0
      ? '0 secret findings'
      : `${secretFindings.length} finding(s) [${[...new Set(secretFindings.map(f => f.rule))].join(', ')}]`,
  });

  return {
    ok: gates.every(g => g.ok),
    gates,
  };
}

function colorizeDiffLines(beforeText, afterText, { oldLabel = 'before', newLabel = 'after', maxLines = 18, maxWidth = 100 } = {}) {
  const diff = formatUnifiedDiff(String(beforeText ?? ''), String(afterText ?? ''), {
    oldLabel,
    newLabel,
    context: 2,
  });
  const rawLines = diff
    .split('\n')
    .filter(line => !/^(?:---|\+\+\+|@@|diff --git |index )/u.test(stripAnsi(line).trimStart()));
  const rendered = rawLines.slice(0, maxLines).map(raw => {
    const clipped = truncateVisible(raw, maxWidth);
    if (raw.startsWith('+')) return t.ok(clipped);
    if (raw.startsWith('-')) return t.err(clipped);
    return clipped;
  });
  if (rawLines.length > maxLines) {
    const more = rawLines.length - maxLines;
    rendered.push(t.muted(`... (${more} more diff ${more === 1 ? 'line' : 'lines'})`));
  }
  return rendered;
}

function renderGateLines(gates, { envCount = null } = {}) {
  if (gates.length > 0 && gates.every(g => g.ok)) {
    const envPart = Number.isFinite(envCount) && envCount > 0 ? ` · ${envCount} env mapped` : '';
    return [`  ${t.ok('✓')} ${t.ok(`Checks passed · no secrets · no placeholders${envPart}`)}`];
  }
  return gates.map(g =>
    g.ok
      ? `  ${t.ok('✓')} ${t.ok(g.name)}`
      : `  ${icon.err()} ${t.err(g.name)} ${t.muted(`— ${g.detail}`)}`,
  );
}

function humanizeConflictScope(scope) {
  if (scope === 'git-hunk') return 'this hunk';
  if (scope === 'git-whole-file') return 'full file';
  if (scope === 'projection') return 'local vs repo';
  return String(scope ?? 'file');
}

/**
 * Single-screen context-first AI consent + CLI selection.
 * Shows what will be sent & safety guarantees FIRST at the top, then lets the user
 * pick which CLI to run (or confirm/cancel) right below — zero redundant double-confirm screen.
 */
async function confirmAndChooseAiCli({
  title,
  willDo = [],
  willNotTouch = [],
  previewText = '',
  clis = [],
  io,
}) {
  if (!Array.isArray(clis) || !clis.length) return null;

  const preferred = clis.find(c => c.preferred) ?? null;
  const headerLines = [
    `  ${icon.info()} ${t.heading(title)}`,
    '',
    `  ${t.muted('What will be sent')}`,
    ...willDo.map(l => `    ${icon.bullet()} ${l}`),
    '',
    `  ${t.muted('Safety guarantees')}`,
    ...willNotTouch.map(l => `    ${icon.ok()} ${l}`),
    ...(previewText
      ? ['', ...callout('Redacted Snippet (sent via stdin)', previewText.split(/\r?\n/u), 'info').split('\n').map(l => `  ${l}`)]
      : []),
  ];

  // Single CLI or locked preferredCli: direct [y] Yes / [n] No (+ [c] Switch when multiple exist).
  if (clis.length === 1 || preferred) {
    const active = preferred ?? clis[0];
    const items = [
      {
        value: `cli:${active.id}`,
        label: `[y] Yes, ask ${active.label}`,
        badge: active.preferred ? 'preferred' : active.active ? 'active host' : 'on PATH',
        badgeTone: active.preferred || active.active ? 'ok' : 'muted',
        recommended: true,
        description: `Invoke \`${active.bin}\` read-only over stdin.`,
      },
      ...(clis.length > 1
        ? [{
            value: 'switch',
            label: '[c] Switch AI CLI',
            description: `Choose from ${clis.length} detected local AI CLIs.`,
          }]
        : []),
      {
        value: 'cancel',
        label: '[n] No, return to manual options',
      },
    ];
    const hotkeys = { y: `cli:${active.id}`, n: 'cancel', ...(clis.length > 1 ? { c: 'switch' } : {}) };
    const pick = await selectMenu({
      headerLines,
      items,
      footerHint: clis.length > 1
        ? 'y Yes · c Switch · n No · ↑/↓ Move · Enter Select · Esc Cancel'
        : 'y Yes · n No · ↑/↓ Move · Enter Select · Esc Cancel',
      hotkeys,
      io,
    });
    if (pick.type === 'quit') return { quit: true };
    if (pick.type !== 'select' || pick.value === 'cancel') return null;
    if (pick.value === `cli:${active.id}`) return active;
    // Fall through to multi-CLI picker on [c] Switch
  }

  // Multiple CLIs: selecting a CLI directly confirms & runs it on this single screen.
  const items = [
    ...clis.map(cli => ({
      value: cli.id,
      label: `Ask ${cli.label}`,
      badge: cli.preferred ? 'preferred' : cli.active ? 'active host' : 'on PATH',
      badgeTone: cli.preferred || cli.active ? 'ok' : 'muted',
      recommended: cli.recommended,
      description: `Confirm & invoke \`${cli.bin}\` read-only over stdin.`,
    })),
    {
      value: 'cancel',
      label: '[n] Cancel (back to manual options)',
    },
  ];
  const pick = await selectMenu({
    headerLines,
    items,
    footerHint: '↑/↓ Move · Enter Confirm & Ask · n/Esc Cancel',
    hotkeys: { n: 'cancel' },
    io,
  });
  if (pick.type === 'quit') return { quit: true };
  if (pick.type !== 'select' || pick.value === 'cancel') return null;
  return clis.find(c => c.id === pick.value) ?? null;
}

function readTextIfExists(filePath) {
  try {
    if (filePath && existsSync(filePath)) return readFileSync(filePath, 'utf8');
  } catch {
    // ignore
  }
  return '';
}

function getConflictTexts(actionCtx) {
  const { scope, conflict, hunk, localFile } = actionCtx;
  if (scope === 'git-hunk' && hunk) {
    return {
      targetRel: conflict.file || conflict.id,
      localContent: hunk.local ?? '',
      remoteContent: hunk.remote ?? '',
      workingContent: `${hunk.local ?? ''}\n${hunk.remote ?? ''}`,
      baseContent: null,
      diffBefore: hunk.local ?? '',
      checkFrontmatter: isSkillMdPath(conflict.file),
    };
  }
  if (scope === 'projection') {
    const repoCandidate = conflict.entryKind === 'file'
      ? conflict.repoPath
      : join(conflict.repoPath, 'SKILL.md');
    const localCandidate = localFile
      || (conflict.entryKind === 'file'
        ? conflict.localPaths?.[0]
        : (conflict.localPaths?.[0] ? join(conflict.localPaths[0], 'SKILL.md') : null));
    const repoContent = readTextIfExists(repoCandidate);
    const localContent = readTextIfExists(localCandidate);
    const targetRel = conflict.kind === 'skill-unmanaged'
      ? `skills/${conflict.itemId}/SKILL.md`
      : conflict.entryKind === 'dir'
        ? `${conflict.repoRel || conflict.id}/SKILL.md`
        : (conflict.repoRel || conflict.file || conflict.id);
    return {
      targetRel,
      localContent,
      remoteContent: repoContent,
      workingContent: '',
      baseContent: null,
      diffBefore: localContent || repoContent,
      checkFrontmatter: isSkillMdPath(targetRel),
    };
  }
  // git-whole-file
  const stages = conflict.stages ?? {};
  return {
    targetRel: conflict.file || conflict.id,
    localContent: stages.ours ?? '',
    remoteContent: stages.theirs ?? '',
    workingContent: stages.working ?? '',
    baseContent: stages.base ?? null,
    diffBefore: stages.ours ?? stages.working ?? '',
    checkFrontmatter: isSkillMdPath(conflict.file),
  };
}

async function reviewAiCandidateLoop({
  io,
  title,
  summary,
  cliLabel,
  beforeText,
  initialText,
  targetRel,
  validateFn,
  editFn,
  extraMetaLines = [],
  envCount = null,
  env = undefined,
}) {
  let candidate = initialText;
  let statusBanner = '';

  while (true) {
    const validation = validateFn(candidate);
    const isCompact = (Number(io?.rows) || 30) <= 24;
    const diffLines = colorizeDiffLines(beforeText, candidate, {
      oldLabel: `before/${targetRel}`,
      newLabel: `ai/${targetRel}`,
      maxLines: isCompact ? 5 : Math.max(6, Math.min(18, (Number(io?.rows) || 30) - 18)),
      maxWidth: Math.max(30, Math.min((Number(io?.columns) || 80) - 8, 82)),
    });

    const headerLines = [
      `  ${icon.info()} ${t.heading(title)}`,
      `  ${t.muted(`Source: ${cliLabel}`)}`,
      `  ${t.heading('Summary:')} ${summary}`,
      ...(isCompact ? [] : extraMetaLines),
      ...renderGateLines(validation.gates, { envCount }),
      '',
      ...callout('Diff Preview', diffLines, validation.ok ? 'info' : 'warn').split('\n').map(l => `  ${l}`),
      '',
    ];

    const items = [
      {
        value: 'apply',
        label: '[y] Confirm & apply',
        disabled: !validation.ok,
        recommended: validation.ok,
        description: validation.ok
          ? 'Apply this validated result and continue.'
          : 'Blocked until all validation checks pass — tweak with [e] or discard.',
      },
      {
        value: 'edit',
        label: '[e] Tweak in external editor first',
        description: 'Open AI result in your external editor and re-validate on save.',
      },
      {
        value: 'discard',
        label: '[n] Discard & return',
        description: 'Leave files unchanged and return to the previous menu.',
      },
    ];

    const pick = await selectMenu({
      headerLines,
      items,
      statusBanner,
      footerHint: 'y Apply · e Edit first · n Discard · Esc Cancel',
      hotkeys: { y: 'apply', e: 'edit', n: 'discard' },
      io,
    });
    statusBanner = '';

    if (pick.type === 'quit') return { status: 'quit' };
    if (pick.type === 'cancel' || pick.value === 'discard') return { status: 'discard' };

    if (pick.value === 'edit') {
      const editRes = await editFn(io, candidate, {
        fileExtension: extname(targetRel),
        env,
      });
      if (editRes?.quit) return { status: 'quit' };
      if (!editRes?.ok) {
        statusBanner = editRes?.kind === 'notice'
          ? `${icon.warn()} ${t.warn(editRes.message)}`
          : `${icon.err()} ${t.err(editRes?.message || 'Could not edit AI result.')}`;
        continue;
      }
      candidate = editRes.text;
      continue;
    }

    if (pick.value === 'apply' && validation.ok) {
      return { status: 'apply', text: candidate };
    }
  }
}

/**
 * Build the PR-1 `extraConflictActions` hook entry for local AI CLI conflict assistance.
 * Returns `[]` when no local AI CLI is detected.
 */
export function buildAiConflictAction({
  env = process.env,
  platform = process.platform,
  whichFn = null,
  preferredCli = null,
  invokeFn = invokeLocalAiCli,
  editFn = editTextWithExternalEditor,
} = {}) {
  const clis = detectLocalAiClis({ env, platform, whichFn, preferredCli });
  if (!clis.length) return [];
  const lead = clis[0];
  const hasPreferred = Boolean(clis.find(c => c.preferred));
  const actionLabel = clis.length > 1 && !hasPreferred
    ? `[a] Ask local AI CLI to assist (${lead.label}…)`
    : `[a] Ask ${lead.label} to assist (preview before applying)`;

  return [{
    value: 'ai-assist',
    hotkey: 'a',
    label: actionLabel,
    description: clis.length > 1
      ? `Draft a merge using a local AI CLI (${clis.length} detected) with consent & diff preview.`
      : `Draft a merge using local \`${lead.bin}\` over stdin with consent & diff preview.`,
    safetyNote: 'Read-only stdin call; asks consent first and never writes without your confirmation.',
    async onSelect(actionCtx) {
      const { io, conflict, scope, envOpts, assembleFullText } = actionCtx;
      const cfg = loadConfig();
      const readOnly = cfg?.syncMode === 'read-only';
      if (readOnly && scope === 'projection') {
        return {
          status: 'error',
          kind: 'error',
          message: 'Read-only mode cannot write AI-merged projection resolutions back into the sync repo.',
        };
      }

      const texts = getConflictTexts(actionCtx);

      // P1-4: Pre-check multi-file directory divergence or identical SKILL.md before prompting consent / calling AI.
      if (scope === 'projection' && (conflict.kind === 'skill-unmanaged' || conflict.entryKind === 'dir')) {
        const rawLocal = conflict.localPaths?.[0];
        const leadLocal = rawLocal ? (safeRealpath(rawLocal) ?? rawLocal) : null;
        if (leadLocal && hasNonSkillMdDivergence(leadLocal, conflict.repoPath)) {
          return {
            status: 'warn',
            kind: 'notice',
            message: 'Conflict also has differing files outside SKILL.md. Use [1] Keep local, [2] Use repo, or merge the folder manually.',
          };
        }
        if (texts.localContent && texts.remoteContent && texts.localContent === texts.remoteContent) {
          return {
            status: 'warn',
            kind: 'notice',
            message: 'SKILL.md is identical on both sides. Choose [1] Keep local or [2] Use repo to finish.',
          };
        }
      }

      const chosen = await confirmAndChooseAiCli({
        title: `AI Conflict Assist · ${texts.targetRel}`,
        willDo: [
          `Send ${texts.targetRel} (${humanizeConflictScope(scope)}) via stdin`,
          'Show summary, 3 validation checks, and diff preview before applying',
        ],
        willNotTouch: [
          'Zero disk-write access for the AI CLI',
          'No files are modified unless you confirm [y] Apply after review',
        ],
        clis,
        io,
      });
      if (chosen?.quit) return { status: 'quit' };
      if (!chosen) return { status: 'stay' };

      const prompt = buildConflictMergePrompt({
        filePath: texts.targetRel,
        conflictScope: scope,
        localContent: texts.localContent,
        remoteContent: texts.remoteContent,
        workingContent: texts.workingContent,
        baseContent: texts.baseContent,
      });

      const aiRes = await runTuiTask({
        io,
        title: `Asking ${chosen.label}`,
        initialMessage: `Drafting merge for ${texts.targetRel}…`,
        task: () => invokeFn(chosen.id, prompt, {
          schema: 'conflict-merge',
          env: envOpts?.env ?? env,
          platform,
          binPath: chosen.binPath,
        }),
      });

      if (!aiRes?.ok) {
        return {
          status: 'error',
          kind: 'error',
          message: aiRes?.message || `${chosen.label} failed to produce a merge.`,
        };
      }

      const review = await reviewAiCandidateLoop({
        io,
        title: `AI Merge Preview · ${texts.targetRel}`,
        summary: aiRes.data.summary,
        cliLabel: chosen.label,
        beforeText: texts.diffBefore,
        initialText: aiRes.data.mergedContent,
        targetRel: texts.targetRel,
        validateFn: (text) => validateAiMergedContent(text, texts.targetRel, cfg.repoPath, {
          checkFrontmatter: texts.checkFrontmatter,
          fullTextForFrontmatter: typeof assembleFullText === 'function' ? assembleFullText(text) : null,
        }),
        editFn,
        env: envOpts?.env ?? env,
      });

      if (review.status === 'quit') return { status: 'quit' };
      if (review.status !== 'apply') return { status: 'stay' };

      // CRITICAL: For projection conflicts, conflict-flow.mjs marks the entry resolved immediately
      // when onSelect returns { status: 'resolved' }. Persist & reconcile atomically BEFORE returning.
      if (scope === 'projection') {
        try {
          const freshCfg = loadConfig();
          const freshLedger = loadApplied();
          resolveConflictById(freshCfg, freshLedger, conflict.id, '-', {
            snapshot: conflict,
            stdinText: review.text,
          });
        } catch (err) {
          return {
            status: 'error',
            kind: 'error',
            message: err?.message || 'Failed to apply AI-merged projection conflict.',
          };
        }
        return { status: 'resolved', summary: 'ai-merged' };
      }

      return { status: 'resolved', text: review.text, summary: 'ai-merged' };
    },
  }];
}

/**
 * Build the PR-1 `extraSecretActions` hook entry for zero-egress local AI secret refactoring.
 * Returns `[]` when no local AI CLI is detected.
 */
export function buildAiSecretAction({
  env = process.env,
  platform = process.platform,
  whichFn = null,
  preferredCli = null,
  invokeFn = invokeLocalAiCli,
  editFn = editTextWithExternalEditor,
} = {}) {
  const clis = detectLocalAiClis({ env, platform, whichFn, preferredCli });
  if (!clis.length) return [];
  const lead = clis[0];
  const hasPreferred = Boolean(clis.find(c => c.preferred));
  const secretLabel = clis.length > 1 && !hasPreferred
    ? `[a] Ask local AI CLI to assist (${lead.label}…)`
    : `[a] Ask ${lead.label} to refactor secrets (zero-egress)`;

  return [{
    value: 'ai-secret-refactor',
    hotkey: 'a',
    label: secretLabel,
    description: 'Replace detected secrets locally with placeholders first; never sends real secret characters.',
    safetyNote: 'Zero real secret chars leave Node.js; asks consent with redacted snippet first.',
    async onSelect(actionCtx) {
      const { io, findings = [], targetRel, targetAbs, repoPath, envOpts } = actionCtx;
      const primaryFinding = findings[0];
      if (primaryFinding?.rule === 'sensitive-filename') {
        return {
          status: 'error',
          kind: 'error',
          message: `Cannot refactor sensitive filename "${targetRel}" — rename or remove it manually.`,
        };
      }

      const allowRules = repoPath ? loadAllowSecretRules(repoPath) : [];
      const originalText = readTextIfExists(targetAbs);
      if (!originalText) {
        return {
          status: 'error',
          kind: 'error',
          message: `Could not read flagged file "${targetRel}".`,
        };
      }

      const redacted = redactSecretsToPlaceholders(originalText, targetRel, { allowRules });
      if (!redacted.ok) {
        return {
          status: 'error',
          kind: 'error',
          message: redacted.message,
        };
      }

      const prompt = buildSecretRefactorPrompt({
        filePath: targetRel,
        redactedContent: redacted.redactedText,
        placeholders: redacted.placeholders,
      });

      // Mandatory pre-send zero-egress safety guard before showing consent / calling AI.
      const egressCheck = assertZeroSecretEgress(prompt, targetRel, {
        allowRules,
        knownSecretValues: redacted.knownSecretValues,
      });
      if (!egressCheck.ok) {
        return {
          status: 'error',
          kind: 'error',
          message: egressCheck.message,
        };
      }

      const snippetLines = redacted.redactedText
        .split(/\r?\n/u)
        .filter(line => /<SECRET_PLACEHOLDER_\d+>/u.test(line))
        .slice(0, 6)
        .map(line => truncateVisible(line, Math.max(30, (Number(io?.columns) || 80) - 10)));

      const chosen = await confirmAndChooseAiCli({
        title: `Zero-Egress Secret Refactor · ${targetRel}`,
        willDo: [
          `Send REDACTED ${targetRel} (${redacted.placeholders.length} placeholder(s)) via stdin`,
          'Preview refactored code and env var mapping before applying',
        ],
        willNotTouch: [
          '0 characters of any real secret will be transmitted',
          'Real secret values stay in memory and are saved to local 0600 secrets.env only after you confirm',
        ],
        previewText: snippetLines.join('\n') || '(redacted)',
        clis,
        io,
      });
      if (chosen?.quit) return { status: 'quit' };
      if (!chosen) return { status: 'stay' };

      // Defense-in-depth: verify again right before spawning AI CLI.
      const secondCheck = assertZeroSecretEgress(prompt, targetRel, {
        allowRules,
        knownSecretValues: redacted.knownSecretValues,
      });
      if (!secondCheck.ok) {
        return {
          status: 'error',
          kind: 'error',
          message: secondCheck.message,
        };
      }

      const aiRes = await runTuiTask({
        io,
        title: `Asking ${chosen.label}`,
        initialMessage: `Refactoring redacted ${targetRel}…`,
        task: () => invokeFn(chosen.id, prompt, {
          schema: 'secret-refactor',
          env: envOpts?.env ?? env,
          platform,
          binPath: chosen.binPath,
        }),
      });

      if (!aiRes?.ok) {
        return {
          status: 'error',
          kind: 'error',
          message: aiRes?.message || `${chosen.label} failed to refactor ${targetRel}.`,
        };
      }

      const envMetaLines = aiRes.data.envVars.length
        ? ['', ...aiRes.data.envVars.map(ev => `  ${t.accent(ev.name)} ${t.muted(`← ${ev.placeholder}${ev.description ? ` (${ev.description})` : ''}`)}`)]
        : [];

      const review = await reviewAiCandidateLoop({
        io,
        title: `AI Secret Refactor Preview · ${targetRel}`,
        summary: aiRes.data.summary,
        cliLabel: chosen.label,
        beforeText: redacted.redactedText,
        initialText: aiRes.data.refactoredContent,
        targetRel,
        envCount: aiRes.data.envVars.length,
        extraMetaLines: envMetaLines,
        validateFn: (text) => validateRefactoredSecretOutput(
          { refactoredContent: text, envVars: aiRes.data.envVars },
          targetRel,
          redacted.placeholderMap,
          { allowRules },
        ),
        editFn,
        env: envOpts?.env ?? env,
      });

      if (review.status === 'quit') return { status: 'quit' };
      if (review.status !== 'apply') return { status: 'stay' };

      try {
        applySecretRefactor({
          targetAbs,
          targetRel,
          repoPath,
          refactoredContent: review.text,
          envVars: aiRes.data.envVars,
          placeholderMap: redacted.placeholderMap,
          secretsFile: envOpts?.secretsFile,
        });
      } catch (err) {
        return {
          status: 'error',
          kind: 'error',
          message: err?.message || 'Failed to apply refactored file.',
        };
      }

      return { status: 'resolved', summary: 'ai-refactored' };
    },
  }];
}
