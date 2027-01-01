import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runDiff } from '../commands/inspect.mjs';
import { runList } from '../commands/list.mjs';
import { runProjectMove } from '../commands/project-move.mjs';
import { runRemove } from '../commands/remove.mjs';
import { runSharePull, runSharePush, runShareRemove, runShareWizard } from '../commands/share.mjs';
import { runUpdateSkills } from '../commands/update.mjs';
import { loadConfig } from '../core/config.mjs';
import { loadShares } from '../core/shares.mjs';
import { loadAllowSecretRules, scanBufferForSecrets } from '../core/safety.mjs';
import { estimateSkillMetadataTokens, parseSkillFrontmatterMeta } from '../core/skill-meta.mjs';
import {
  displayPath,
  icon,
  matchesQuery,
  padVisible,
  plural,
  stripControlChars,
  truncateVisible as clipVisible,
  visibleLength,
} from '../core/ui.mjs';
import { discoverRepoProjects } from '../hosts/projects.mjs';
import { editTextWithExternalEditor, openTextInDefaultAppAndWait } from './external-edit.mjs';
import {
  confirmAction,
  divider,
  outputViewer,
  selectMenu,
} from './terminal.mjs';
import { t } from './theme.mjs';

const FILTER_MODES = [
  { id: 'all', label: 'All' },
  { id: 'skills', label: 'Skills' },
  { id: 'extensions', label: 'Extensions' },
  { id: 'projects', label: 'Projects' },
  { id: 'issues', label: 'Issues' },
];

function matchesCategory(item, modeId) {
  if (modeId === 'skills') return item.kind === 'skill';
  if (modeId === 'extensions') return item.kind === 'extension';
  if (modeId === 'projects') return item.kind === 'project-skill';
  if (modeId === 'issues') return item.status !== 'synced';
  return true;
}

function itemRemoveArgs(item) {
  if (item.kind === 'skill') return ['skill', item.id];
  if (item.kind === 'project-skill') return ['project', `${item.project}/${item.id}`];
  return ['extension', `${item.host}/${item.id}`];
}

function shortenPathForTui(p) {
  return displayPath(p, process.env.HOME || process.env.USERPROFILE || '', 48);
}

/**
 * Translate raw engine skill status enums into the unified 5-word TUI vocabulary.
 * Keeps CLI JSON outputs unchanged for scripts.
 */
export function formatSkillStatusForTui(rawStatus) {
  const s = String(rawStatus ?? '').trim().toLowerCase();
  if (!s || s === 'synced' || s === 'ok') {
    return { label: '● synced', tone: 'ok' };
  }
  if (s.includes('conflict') || s === 'project-unmanaged' || s === 'symlink-escape') {
    return { label: '● conflict', tone: 'err' };
  }
  if (s === 'stale-removed') {
    return { label: '● removed', tone: 'muted' };
  }
  if (s.includes('needs-') || s.includes('pending')) {
    return { label: '● to sync', tone: 'warn' };
  }
  if (s === 'adoptable' || s === 'untracked' || s === 'adoptable-symlink' || s === 'legacy-dir-symlink') {
    return { label: '● local only', tone: 'info' };
  }
  return { label: `● ${s.replace(/[-_]+/gu, ' ')}`, tone: 'warn' };
}

/**
 * Interactive searchable browser for managed Skills, Extensions, and Project Skills.
 * Supports live `/` search, `←/→/Tab` category tabs, `Space`/`a`/`u` multi-mark removal,
 * detail actions, upstream checks, diffs, and unified confirmation.
 */
export async function runSkillBrowser({
  io,
  envOpts = {},
  onMutated = null,
  initialFilter = 'all',
  initialQuery = '',
  initialCursor = 0,
  editTextFn = editTextWithExternalEditor,
  openTextFn = openTextInDefaultAppAndWait,
}) {
  let query = String(initialQuery ?? '');
  let searching = false;
  let searchEnteredFromTop = false;
  let statusBanner = '';
  let filterIdx = Math.max(0, FILTER_MODES.findIndex(m => m.id === initialFilter));
  let cursor = Math.max(0, Number(initialCursor) || 0);
  let needsReload = true;
  let allItems = [];
  const marked = new Set();

  async function runBatchRemoveFlow(targets) {
    if (!targets.length) return { quit: false };
    const labels = targets.map(it => it.label);
    const isBatch = labels.length > 1;
    const summary = isBatch ? `${labels.length} items` : labels[0];
    const listPreview = labels.slice(0, 6).join(', ')
      + (labels.length > 6 ? ` (+${labels.length - 6} more)` : '');
    const dryPreview = targets
      .map(it => runRemove(itemRemoveArgs(it), { dryRun: true }).text)
      .join('\n\n');
    const okDel = await confirmAction({
      title: isBatch ? `Confirm Removal (${labels.length} items)` : `Confirm Removal: ${labels[0]}`,
      willDo: [
        isBatch
          ? `Delete ${labels.length} selected items from your local sync repo: ${listPreview}`
          : `Delete ${labels[0]} from your local sync repo`,
        'Clean any upstream tracking entry and unlink/uninstall local projection',
      ],
      willNotTouch: [
        'Unmanaged local directories not managed by agear',
        'Remote Git repository until you run `agear sync`',
      ],
      previewText: dryPreview,
      confirmLabel: `Delete ${summary}`,
      cancelLabel: 'Cancel (stay in list)',
      dangerous: true,
      io,
    });
    if (okDel) {
      const succeeded = [];
      const failed = [];
      const errorBlocks = [];
      for (const it of targets) {
        try {
          runRemove(itemRemoveArgs(it), {});
          succeeded.push(it);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          failed.push({ item: it, msg });
          errorBlocks.push(`${icon.err()} ${it.label}: ${msg}`);
        }
      }
      for (const it of succeeded) {
        marked.delete(it.label);
      }
      if (succeeded.length > 0) {
        needsReload = true;
        if (onMutated) onMutated();
      }
      if (failed.length > 0) {
        const v = await outputViewer({
          title: `Removed ${succeeded.length}/${targets.length} ${plural(targets.length, 'item')} (${failed.length} failed)`,
          content: errorBlocks.join('\n\n'),
          tone: 'warn',
          backLabel: 'Back to search results',
          io,
        });
        if (v.action === 'quit') return { quit: true };
      }
      if (succeeded.length > 0) {
        statusBanner = succeeded.length === 1
          ? `${icon.ok()} ${t.ok(`Removed ${succeeded[0].label}`)}`
          : `${icon.ok()} ${t.ok(`Removed ${succeeded.length} ${plural(succeeded.length, 'item')}`)}`;
      }
    }
    return { quit: false };
  }

  function atomicWriteFile(filePath, content) {
    const tmpPath = join(dirname(filePath), `.agear-tmp-${process.pid}-${Date.now()}`);
    try {
      writeFileSync(tmpPath, content, 'utf8');
      renameSync(tmpPath, filePath);
    } catch (err) {
      try { unlinkSync(tmpPath); } catch {}
      throw err;
    }
  }

  function isMoveOk(res) {
    const dataOk = res?.ok !== undefined
      ? Boolean(res.ok)
      : (res?.data?.ok !== undefined ? Boolean(res.data.ok) : true);
    return dataOk && (res?.exitCode ?? 0) === 0;
  }

  async function executeMoveWithChecks({ args, moveOpts, confirmTitle, willDo, confirmLabel, successTitle, successBanner }) {
    const dry = await runProjectMove(args, loadConfig(), { ...moveOpts, dryRun: true, ...envOpts });
    if (!isMoveOk(dry)) {
      statusBanner = `${icon.warn()} ${t.warn(`Move blocked (exit ${dry.exitCode ?? 1}) — see details.`)}`;
      const v = await outputViewer({
        title: `Cannot ${confirmTitle}`,
        content: dry.text || 'Move preview reported a conflict or error.',
        tone: 'warn',
        backLabel: 'Back to skills',
        io,
      });
      return { quit: v.action === 'quit' };
    }
    const ok = await confirmAction({
      title: confirmTitle,
      willDo,
      willNotTouch: ['Remote Git repository until you run `agear sync`'],
      previewText: dry.text,
      confirmLabel,
      cancelLabel: 'Cancel (stay in list)',
      io,
    });
    if (!ok) return { quit: false };
    const res = await runProjectMove(args, loadConfig(), { ...moveOpts, yes: true, ...envOpts });
    if (!isMoveOk(res)) {
      statusBanner = `${icon.warn()} ${t.warn(`Move failed (exit ${res.exitCode ?? 1}) — see details.`)}`;
      const v = await outputViewer({
        title: `Move Failed (exit ${res.exitCode ?? 1})`,
        content: res.text || 'Move did not complete cleanly.',
        tone: 'warn',
        backLabel: 'Back to skills',
        io,
      });
      return { quit: v.action === 'quit' };
    }
    needsReload = true;
    if (onMutated) onMutated();
    statusBanner = `${icon.ok()} ${t.ok(successBanner)}`;
    const v = await outputViewer({
      title: successTitle,
      content: res.text,
      tone: 'ok',
      backLabel: 'Back to skills',
      io,
    });
    return { quit: v.action === 'quit' };
  }

  async function runEditSkillFlow(item, mode = 'editor') {
    if (!item || (item.kind !== 'skill' && item.kind !== 'project-skill')) {
      statusBanner = `${icon.warn()} ${t.warn('Direct SKILL.md editing is available for skills and project skills.')}`;
      return { quit: false };
    }
    const cfg = loadConfig();
    if (cfg.syncMode === 'read-only') {
      statusBanner = `${icon.warn()} ${t.warn('Cannot edit SKILL.md in read-only mode.')}`;
      return { quit: false };
    }
    const skillMdPath = join(item.path, 'SKILL.md');
    let originalText = '';
    try {
      originalText = readFileSync(skillMdPath, 'utf8');
    } catch (err) {
      statusBanner = `${icon.err()} ${t.err(`Cannot read ${item.label}/SKILL.md: ${err.message}`)}`;
      return { quit: false };
    }
    const repoRelPath = item.kind === 'project-skill'
      ? `projects/${item.project}/skills/${item.id}/SKILL.md`
      : `skills/${item.id}/SKILL.md`;
    const allowRules = loadAllowSecretRules(cfg.repoPath);
    const isAllowed = finding => allowRules.some(entry => (
      entry && entry.file === finding.file && (!entry.rule || entry.rule === finding.rule)
    ));
    const validateSkillMd = (text) => {
      const rawFindings = scanBufferForSecrets(repoRelPath, Buffer.from(text, 'utf8'));
      const findings = rawFindings.filter(f => !isAllowed(f));
      if (findings.length > 0) {
        const rules = [...new Set(findings.map(f => f.rule).filter(Boolean))].join(', ');
        throw new Error(`SECRET_DETECTED: ${findings.length} potential ${plural(findings.length, 'secret')} [${rules || 'secret'}] in ${repoRelPath}.`);
      }
      const trimmed = String(text ?? '').replace(/^\uFEFF/u, '');
      if (trimmed.startsWith('---')) {
        const hasClose = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/u.test(trimmed);
        if (!hasClose) {
          throw new Error('Invalid YAML frontmatter: missing closing `---` delimiter.');
        }
      }
    };
    const editRes = mode === 'open'
      ? await openTextFn(io, originalText, {
          title: `Edit ${item.label}/SKILL.md`,
          validate: validateSkillMd,
          fileExtension: '.md',
          env: envOpts.env,
        })
      : await editTextFn(io, originalText, {
          validate: validateSkillMd,
          fileExtension: '.md',
          env: envOpts.env,
        });
    if (editRes.quit) return { quit: true };
    if (!editRes.ok) {
      statusBanner = editRes.kind === 'notice'
        ? `${icon.warn()} ${t.warn(editRes.message)}`
        : `${icon.err()} ${t.err(editRes.message)}`;
      return { quit: false };
    }
    if (typeof editRes.text === 'string' && editRes.text !== originalText) {
      atomicWriteFile(skillMdPath, editRes.text);
      needsReload = true;
      if (onMutated) onMutated();
      const meta = parseSkillFrontmatterMeta(skillMdPath);
      const nextTokens = estimateSkillMetadataTokens({ id: item.id, name: meta.name, description: meta.description });
      statusBanner = `${icon.ok()} ${t.ok(`Saved ${item.label}/SKILL.md (~${nextTokens} tokens)`)}`;
    } else {
      statusBanner = `${t.muted(`No changes in ${item.label}/SKILL.md.`)}`;
    }
    return { quit: false };
  }

  async function runMoveSkillFlow(item) {
    if (!item || (item.kind !== 'skill' && item.kind !== 'project-skill')) {
      statusBanner = `${icon.warn()} ${t.warn('Move is available for global skills and project skills.')}`;
      return { quit: false };
    }
    const cfg = loadConfig();
    if (cfg.syncMode === 'read-only') {
      statusBanner = `${icon.warn()} ${t.warn('Cannot move skills in read-only mode.')}`;
      return { quit: false };
    }
    if (item.kind === 'project-skill') {
      return executeMoveWithChecks({
        args: [item.project, item.id],
        moveOpts: { toGlobal: true },
        confirmTitle: `Move ${item.label} → global`,
        willDo: [
          `Move skill/${item.id} from project/${item.project} to global skills/`,
          'Migrate upstream list, secret settings, and local links',
        ],
        confirmLabel: 'Move to global',
        successTitle: `Moved ${item.id} → global`,
        successBanner: `Moved ${item.id} → global`,
      });
    }

    const projects = [...new Set([
      ...discoverRepoProjects(cfg.repoPath).map(p => p.name),
      ...Object.keys(cfg.projects ?? {}),
    ])].sort();
    if (!projects.length) {
      statusBanner = `${icon.warn()} ${t.warn('No projects configured yet. Add a project under Projects first.')}`;
      return { quit: false };
    }
    const projPick = await selectMenu({
      headerLines: [
        `  ${t.heading(`Move ${item.label} to Project`)}`,
        `  ${t.muted('Select the target project folder (previews before moving).')}`,
      ],
      items: [
        ...projects.map(p => ({
          value: p,
          label: p,
          mode: 'confirm',
          description: `Move skill/${item.id} into projects/${p}/skills/${item.id}.`,
        })),
        { value: '__back__', label: 'Cancel', mode: 'read-only', pinned: true },
      ],
      footerHint: '↑/↓ Move · Enter Preview · Esc Cancel',
      io,
    });
    if (projPick.type === 'quit') return { quit: true };
    if (projPick.type !== 'select' || projPick.value === '__back__') return { quit: false };

    const targetProject = projPick.value;
    return executeMoveWithChecks({
      args: [targetProject, item.id],
      moveOpts: {},
      confirmTitle: `Move ${item.label} → project/${targetProject}`,
      willDo: [
        `Move skill/${item.id} from global skills/ into projects/${targetProject}/skills/${item.id}`,
        'Migrate upstream list, secret settings, and local links',
      ],
      confirmLabel: `Move to ${targetProject}`,
      successTitle: `Moved ${item.id} → project/${targetProject}`,
      successBanner: `Moved ${item.id} → project/${targetProject}`,
    });
  }

  async function runShareMenuFlow() {
    const cfg = loadConfig();
    if (marked.size > 0) {
      const markedItems = allItems.filter(it => marked.has(it.label) && (it.kind === 'skill' || it.kind === 'project-skill'));
      if (!markedItems.length) {
        statusBanner = `${icon.warn()} ${t.warn('Only skills and project skills can be shared.')}`;
        return { quit: false };
      }
      const projects = [...new Set(markedItems.filter(it => it.kind === 'project-skill').map(it => it.project))];
      const hasGlobal = markedItems.some(it => it.kind === 'skill');
      if ((hasGlobal && projects.length > 0) || projects.length > 1) {
        statusBanner = `${icon.warn()} ${t.warn('Mark skills from a single scope (all global, or one project) before pressing s.')}`;
        return { quit: false };
      }
      const preselectedSource = (!hasGlobal && projects.length === 1)
        ? { kind: 'project', project: projects[0] }
        : { kind: 'global' };
      const preselectedSkills = [...new Set(markedItems.map(it => it.id))].sort();
      const wiz = await runShareWizard({
        io,
        env: envOpts.env,
        cfg,
        preselectedSkills,
        preselectedSource,
      });
      if (wiz.quit) return { quit: true };
      if (!wiz.cancelled && wiz.result) {
        marked.clear();
        needsReload = true;
        if (onMutated) onMutated();
        const v = await outputViewer({ title: 'Share Published', content: wiz.result.text, tone: 'ok', backLabel: 'Back to skills', io });
        if (v.action === 'quit') return { quit: true };
        statusBanner = `${icon.ok()} ${t.ok(`Shared ${wiz.result.data?.name || 'skills'}`)}`;
      }
      return { quit: false };
    }

    while (true) {
      const sharesData = loadShares(cfg, { env: envOpts.env });
      const names = Object.keys(sharesData.shares).sort();
      const menuItems = [
        { value: '__create__', label: 'Create new share…', mode: 'confirm', description: 'Select scope, skills, name, and target Git repository.' },
        ...names.map(name => {
          const s = sharesData.shares[name];
          const scope = s.source.kind === 'project' ? `project/${s.source.project}` : 'global';
          return {
            value: `share:${name}`,
            label: `${name} (${s.skills.length} · ${scope})`,
            mode: 'confirm',
            description: s.repo,
          };
        }),
        { value: '__back__', label: 'Back to skills', mode: 'read-only', pinned: true },
      ];
      const pick = await selectMenu({
        headerLines: [`  ${t.heading('Shares')}`, `  ${t.muted('Publish selective subsets for teammates via `agear join`.')}`],
        items: menuItems,
        footerHint: '↑/↓ Move · Enter Select · Esc Back',
        io,
      });
      if (pick.type === 'quit') return { quit: true };
      if (pick.type !== 'select' || pick.value === '__back__') return { quit: false };

      if (pick.value === '__create__') {
        const wiz = await runShareWizard({ io, env: envOpts.env, cfg });
        if (wiz.quit) return { quit: true };
        if (!wiz.cancelled && wiz.result) {
          const v = await outputViewer({ title: 'Share Published', content: wiz.result.text, tone: 'ok', backLabel: 'Back to shares', io });
          if (v.action === 'quit') return { quit: true };
        }
        continue;
      }

      const shareName = pick.value.slice('share:'.length);
      const actionPick = await selectMenu({
        headerLines: [`  ${t.heading(`Share: ${shareName}`)}`, `  ${t.muted(sharesData.shares[shareName]?.repo || '')}`],
        items: [
          { value: 'push', label: 'Push updates', mode: 'confirm', description: 'Secret-scan and push selected skills & tombstones.' },
          { value: 'pull', label: 'Pull remote changes', mode: 'confirm', description: 'Pull and secret-scan updates back into local scope.' },
          { value: 'remove', label: 'Remove share config', mode: 'confirm', description: 'Delete from shares.json and clean local cache (remote untouched).' },
          { value: 'back', label: 'Back', mode: 'read-only', pinned: true },
        ],
        footerHint: '↑/↓ Move · Enter Select · Esc Back',
        io,
      });
      if (actionPick.type === 'quit') return { quit: true };
      if (actionPick.type !== 'select' || actionPick.value === 'back') continue;

      try {
        let res;
        if (actionPick.value === 'push') {
          res = await runSharePush([shareName], {
            cfg,
            env: envOpts.env,
            interactive: true,
            confirmFn: (ownerRepo) => confirmAction({
              title: `Create Private Repo: ${ownerRepo}?`,
              willDo: [`Run gh repo create ${ownerRepo} --private`],
              willNotTouch: ['Any existing repositories'],
              confirmLabel: 'Create private repo',
              cancelLabel: 'Cancel',
              io,
            }),
          });
        } else if (actionPick.value === 'pull') {
          res = await runSharePull([shareName], { cfg, env: envOpts.env });
        } else if (actionPick.value === 'remove') {
          const okRemove = await confirmAction({
            title: `Remove Share Config: ${shareName}?`,
            willDo: [
              `Delete "${shareName}" from shares.json`,
              'Remove its local share push cache directory',
            ],
            willNotTouch: [
              'Remote Git repository or its commits',
              'Your global or project skill files',
            ],
            confirmLabel: 'Remove share config',
            cancelLabel: 'Cancel',
            dangerous: true,
            io,
          });
          if (!okRemove) continue;
          res = runShareRemove([shareName], { cfg, env: envOpts.env });
        }
        if (res) {
          needsReload = true;
          if (onMutated) onMutated();
          const v = await outputViewer({ title: `Share ${actionPick.value}: ${shareName}`, content: res.text, tone: 'ok', backLabel: 'Back to shares', io });
          if (v.action === 'quit') return { quit: true };
        }
      } catch (err) {
        const v = await outputViewer({ title: `Share ${actionPick.value} failed`, content: err.message, tone: 'err', backLabel: 'Back to shares', io });
        if (v.action === 'quit') return { quit: true };
      }
    }
  }

  while (true) {
    const mode = FILTER_MODES[filterIdx];
    if (needsReload) {
      const listed = runList([], {});
      allItems = [
        ...(listed.skills ?? []).map(s => {
          const meta = parseSkillFrontmatterMeta(join(s.path, 'SKILL.md'));
          return {
            kind: 'skill',
            id: s.id,
            scope: 'global',
            tokens: estimateSkillMetadataTokens({ id: s.id, name: meta.name, description: meta.description }),
            label: `skill/${s.id}`,
            status: s.status,
            upstream: s.upstream ? stripControlChars(s.upstream) : null,
            description: stripControlChars(s.description),
            path: s.path,
          };
        }),
        ...(listed.extensions ?? []).map(e => ({
          kind: 'extension',
          host: e.host,
          id: e.id,
          scope: `ext:${e.host}`,
          tokens: null,
          version: e.version,
          label: `extension/${e.host}/${e.id}`,
          status: e.status,
          upstream: e.upstream ? stripControlChars(e.upstream) : null,
          description: stripControlChars(e.description || ''),
          path: e.path,
        })),
        ...(listed.projectSkills ?? []).map(ps => {
          const meta = parseSkillFrontmatterMeta(join(ps.path, 'SKILL.md'));
          return {
            kind: 'project-skill',
            project: ps.project,
            id: ps.id,
            scope: ps.project,
            tokens: estimateSkillMetadataTokens({ id: ps.id, name: meta.name, description: meta.description }),
            label: `project/${ps.project}/${ps.id}`,
            status: ps.status,
            upstream: ps.upstream ? stripControlChars(ps.upstream) : null,
            description: stripControlChars(ps.description || ''),
            path: ps.path,
          };
        }),
      ];
      needsReload = false;
    }

    const validLabels = new Set(allItems.map(it => it.label));
    for (const key of [...marked]) {
      if (!validLabels.has(key)) marked.delete(key);
    }

    const queryMatched = allItems.filter(it => (
      matchesQuery(query, [it.id, it.label, it.kind, it.host, it.project, it.description, it.upstream, it.status])
    ));
    const filtered = queryMatched.filter(it => matchesCategory(it, mode.id));

    if (cursor >= filtered.length) cursor = Math.max(0, filtered.length - 1);

    const maxWidth = Math.max(24, io.columns - 2);
    const viewHeight = Math.max(3, io.rows - 14);
    let start = Math.max(0, cursor - Math.floor(viewHeight / 2));
    if (start + viewHeight > filtered.length) start = Math.max(0, filtered.length - viewHeight);
    const end = Math.min(filtered.length, start + viewHeight);

    const statusBadge = st => {
      const info = formatSkillStatusForTui(st);
      return t.badge(info.label, info.tone);
    };
    const statusText = st => formatSkillStatusForTui(st).label;

    const categoryTabs = FILTER_MODES.map((m, idx) => {
      const count = queryMatched.filter(it => matchesCategory(it, m.id)).length;
      const text = `${m.label} (${count})`;
      if (idx === filterIdx) return t.focus(`[${text}]`);
      if (m.id === 'issues' && count > 0) return t.warn(text);
      return t.muted(text);
    }).join('  ');

    const rows = [];
    if (!filtered.length) {
      rows.push(`  ${t.muted(query ? `No items match "${query}" in ${mode.label}.` : `No items in ${mode.label}.`)}`);
    } else {
      const nameCap = Math.max(12, Math.min(40, maxWidth - 22));
      const nameWidth = Math.min(
        nameCap,
        Math.max(...filtered.map(it => visibleLength(it.label))),
      );
      const statusWidth = Math.max(
        'marked'.length,
        ...filtered.map(it => statusText(it.status).length),
      );
      if (start > 0) rows.push(t.muted(`  ↑ ${start} more above`));
      for (let i = start; i < end; i++) {
        const it = filtered[i];
        const sel = !searching && i === cursor;
        const isMarked = marked.has(it.label);
        const pointer = sel ? t.focus('❯') : (searching && i === 0 ? t.muted('·') : ' ');
        const markPrefix = isMarked ? `${t.muted('×')} ` : '  ';
        const fittedName = visibleLength(it.label) > nameWidth
          ? clipVisible(it.label, nameWidth)
          : it.label;
        const nameStyled = isMarked
          ? t.muted(padVisible(fittedName, nameWidth))
          : sel
            ? t.focus(padVisible(fittedName, nameWidth))
            : padVisible(fittedName, nameWidth);
        const statusStyled = padVisible(isMarked ? t.muted('marked') : statusBadge(it.status), statusWidth);
        const metaSummary = it.tokens !== null
          ? `${it.scope} · ~${it.tokens}t`
          : it.scope;
        const source = t.muted(`${metaSummary} · ${it.upstream || 'local'}`);
        let row = `  ${pointer} ${markPrefix}${nameStyled}   ${statusStyled}   ${source}`;
        if (visibleLength(row) > maxWidth) row = clipVisible(row, maxWidth);
        rows.push(row);
      }
      if (end < filtered.length) rows.push(t.muted(`  ↓ ${filtered.length - end} more below`));
    }

    const current = searching ? filtered[0] : filtered[cursor];
    const detailLines = current
      ? [
          marked.has(current.label)
            ? `${t.muted(current.label)}  ${t.muted('marked for removal (press Space to unmark)')}`
            : `${t.heading(current.label)}  ${statusBadge(current.status)}${current.tokens !== null ? `  ${t.muted(`(${current.scope} · ~${current.tokens} tokens)`)}` : `  ${t.muted(`(${current.scope})`)}`}`,
          ...(current.description ? [t.muted(current.description)] : []),
          `${t.muted('Source')} ${current.upstream || 'local'}  ${t.muted('·')}  ${t.muted('Path')} ${t.muted(shortenPathForTui(current.path))}`,
        ]
      : [t.muted('Press `/` to search, `←/→` or `Tab` to switch category, or `Esc` to return to the dashboard.')];

    if (marked.size > 0) {
      const markedLabels = allItems.filter(it => marked.has(it.label)).map(it => it.label);
      const preview = markedLabels.slice(0, 3).join(', ')
        + (markedLabels.length > 3 ? ` (+${markedLabels.length - 3} more)` : '');
      detailLines.push(`${t.warn(`Marked (${marked.size}):`)} ${t.muted(preview)}`);
    }

    const searchPointer = searching ? t.focus('❯') : ' ';
    const searchLabel = searching ? t.focus('Search') : t.muted('Search');
    const markCountText = marked.size > 0 ? t.warn(`${marked.size} selected`) : t.muted('0');
    const searchDisplay = (searching
      ? `${query ? t.heading(query) : ''}${t.accent('▏')}  ${t.muted(`(${filtered.length}/${allItems.length})`)}`
      : query
        ? `${t.heading(query)}  ${t.muted(`(${filtered.length}/${allItems.length} — / or Backspace to edit)`)}`
        : t.muted(`(${filtered.length} — press / or ↑ at top to search)`))
      + `   ${t.muted('Marked')}  ${markCountText}`;

    const footerHint = searching
      ? 'Type to filter · ↓/Enter Focus list · Tab Category · Esc Leave'
      : marked.size > 0
        ? `Space Mark · a All · u Unmark · s Share · Enter Del ${marked.size}`
        : 'a Add · e Edit · o Open · m Move · s Share · / · Esc';

    const clippedDetails = (io.rows <= 15 ? detailLines.slice(0, 2) : detailLines)
      .map(l => `  ${visibleLength(l) > maxWidth ? clipVisible(l, maxWidth) : l}`);
    const screen = [
      `  ${t.heading('Browse Skills & Extensions')}  ${t.muted(`(${filtered.length}/${allItems.length})`)}`,
      ...(statusBanner ? [`  ${statusBanner}`] : []),
      clipVisible(`  ${categoryTabs}`, maxWidth + 2),
      clipVisible(`  ${searchPointer} ${searchLabel}  ${searchDisplay}`, maxWidth + 2),
      '',
      ...rows,
      '',
      `  ${divider(Math.max(4, maxWidth - 2))}`,
      ...clippedDetails,
      '',
      `  ${t.muted(visibleLength(footerHint) > maxWidth ? clipVisible(footerHint, maxWidth) : footerHint)}`,
    ].join('\n');

    io.render(screen);
    const key = await io.readKey();

    if (key.name === 'ctrl-c') return { quit: true };

    let openCurrentActions = false;
    if (searching) {
      if (key.name === 'escape') {
        searching = false;
        searchEnteredFromTop = false;
        continue;
      }
      if (key.name === 'enter' || key.name === 'down') {
        searching = false;
        searchEnteredFromTop = false;
        cursor = 0;
        continue;
      }
      if (key.name === 'up') {
        if (searchEnteredFromTop) {
          continue;
        }
        searching = false;
        cursor = Math.max(0, filtered.length - 1);
        continue;
      }
      if (key.name === 'tab') {
        filterIdx = (filterIdx + 1) % FILTER_MODES.length;
        cursor = 0;
        statusBanner = '';
        continue;
      }
      if (key.name === 'backspace') {
        query = query.slice(0, -1);
        searchEnteredFromTop = false;
        cursor = 0;
        statusBanner = '';
        continue;
      }
      if (key.name === 'space') {
        query += ' ';
        searchEnteredFromTop = false;
        cursor = 0;
        statusBanner = '';
        continue;
      }
      if (key.name === 'char' && key.char) {
        query += key.char;
        searchEnteredFromTop = false;
        cursor = 0;
        statusBanner = '';
        continue;
      }
      continue;
    }

    if (key.name === 'escape') {
      return { quit: false };
    }
    if (key.name === 'up') {
      if (!filtered.length || cursor <= 0) {
        searching = true;
        searchEnteredFromTop = true;
        statusBanner = '';
      } else {
        cursor -= 1;
      }
      continue;
    }
    if (key.name === 'down') {
      if (filtered.length && cursor < filtered.length - 1) {
        cursor += 1;
      }
      continue;
    }
    if (key.name === 'right' || key.name === 'tab') {
      filterIdx = (filterIdx + 1) % FILTER_MODES.length;
      cursor = 0;
      statusBanner = '';
      continue;
    }
    if (key.name === 'left') {
      filterIdx = (filterIdx - 1 + FILTER_MODES.length) % FILTER_MODES.length;
      cursor = 0;
      statusBanner = '';
      continue;
    }
    if (key.name === 'char' && key.char === '/') {
      searching = true;
      searchEnteredFromTop = false;
      statusBanner = '';
      continue;
    }
    if (query && key.name === 'backspace') {
      query = query.slice(0, -1);
      searching = true;
      searchEnteredFromTop = false;
      cursor = 0;
      statusBanner = '';
      continue;
    }
    if (key.name === 'space') {
      if (current) {
        if (marked.has(current.label)) marked.delete(current.label);
        else marked.add(current.label);
      }
      continue;
    }
    if (key.name === 'char' && key.char === 'a') {
      if (marked.size > 0) {
        if (filtered.length > 0) {
          const allMarked = filtered.every(it => marked.has(it.label));
          for (const it of filtered) {
            if (allMarked) marked.delete(it.label);
            else marked.add(it.label);
          }
        }
        continue;
      }
      return {
        quit: false,
        navigateTo: 'add',
        browserState: { filter: mode.id, query, cursor },
      };
    }
    if (marked.size > 0 && key.name === 'char' && key.char === 'u') {
      marked.clear();
      continue;
    }
    if (key.name === 'char' && key.char === 'e' && current) {
      const res = await runEditSkillFlow(current, 'editor');
      if (res.quit) return { quit: true };
      continue;
    }
    if (key.name === 'char' && key.char === 'o' && current) {
      const res = await runEditSkillFlow(current, 'open');
      if (res.quit) return { quit: true };
      continue;
    }
    if (key.name === 'char' && key.char === 'm' && current) {
      const res = await runMoveSkillFlow(current);
      if (res.quit) return { quit: true };
      continue;
    }
    if (key.name === 'char' && key.char === 's') {
      const res = await runShareMenuFlow();
      if (res.quit) return { quit: true };
      continue;
    }
    if (key.name === 'enter') {
      if (marked.size > 0) {
        statusBanner = '';
        const targets = allItems.filter(it => marked.has(it.label));
        const res = await runBatchRemoveFlow(targets);
        if (res.quit) return { quit: true };
        continue;
      }
      if (current) {
        openCurrentActions = true;
      }
    }

    if (openCurrentActions && current) {
      statusBanner = '';
      const targetLabel = current.label;
      let detailBanner = '';
      // Inner loop keeps the user strictly on Skill detail after every non-destructive action.
      while (true) {
        if (needsReload) {
          const listed = runList([], {});
          allItems = [
            ...(listed.skills ?? []).map(s => {
              const meta = parseSkillFrontmatterMeta(join(s.path, 'SKILL.md'));
              return {
                kind: 'skill',
                id: s.id,
                scope: 'global',
                tokens: estimateSkillMetadataTokens({ id: s.id, name: meta.name, description: meta.description }),
                label: `skill/${s.id}`,
                status: s.status,
                upstream: s.upstream ? stripControlChars(s.upstream) : null,
                description: stripControlChars(s.description),
                path: s.path,
              };
            }),
            ...(listed.extensions ?? []).map(e => ({
              kind: 'extension',
              host: e.host,
              id: e.id,
              scope: `ext:${e.host}`,
              tokens: null,
              version: e.version,
              label: `extension/${e.host}/${e.id}`,
              status: e.status,
              upstream: e.upstream ? stripControlChars(e.upstream) : null,
              description: stripControlChars(e.description || ''),
              path: e.path,
            })),
            ...(listed.projectSkills ?? []).map(ps => {
              const meta = parseSkillFrontmatterMeta(join(ps.path, 'SKILL.md'));
              return {
                kind: 'project-skill',
                project: ps.project,
                id: ps.id,
                scope: ps.project,
                tokens: estimateSkillMetadataTokens({ id: ps.id, name: meta.name, description: meta.description }),
                label: `project/${ps.project}/${ps.id}`,
                status: ps.status,
                upstream: ps.upstream ? stripControlChars(ps.upstream) : null,
                description: stripControlChars(ps.description || ''),
                path: ps.path,
              };
            }),
          ];
          needsReload = false;
        }
        const detailItem = allItems.find(it => it.label === targetLabel);
        if (!detailItem) break;

        const isSkillLike = detailItem.kind === 'skill' || detailItem.kind === 'project-skill';
        const hasDiff = detailItem.status !== 'synced';
        const detailTitle = detailItem.kind === 'skill'
          ? detailItem.id
          : (detailItem.kind === 'project-skill' ? `${detailItem.project}/${detailItem.id}` : detailItem.label);
        const toolNames = (() => {
          try {
            const cfg = loadConfig();
            const targets = Array.isArray(cfg.skillTargets) ? cfg.skillTargets : [];
            const names = [...new Set(targets.map(p => {
              const norm = String(p).replace(/\\/gu, '/');
              if (norm.includes('/.claude/')) return 'Claude Code';
              if (norm.includes('/.codex/')) return 'Codex';
              if (norm.includes('/.opencode/') || norm.includes('/opencode/')) return 'OpenCode';
              if (norm.includes('/.cursor/')) return 'Cursor';
              if (norm.includes('/.agents/')) return 'all tools (shared)';
              if (norm.includes('/.cline/')) return 'Cline';
              if (norm.includes('/.github/')) return 'GitHub Copilot';
              if (norm.includes('/.roo/')) return 'Roo Code';
              if (norm.includes('/.codebuddy/')) return 'CodeBuddy';
              return null;
            }).filter(Boolean))];
            return names.join(' · ');
          } catch {
            return '';
          }
        })();
        const actions = [
          ...(isSkillLike ? [
            {
              value: 'edit',
              label: '[e] Edit',
              description: 'Open SKILL.md in your editor.',
            },
            {
              value: 'open',
              label: '[o] Open folder',
              description: 'Open SKILL.md in your default app.',
            },
            {
              value: 'move',
              label: detailItem.kind === 'skill'
                ? '[m] Move to project…'
                : `[m] Move to global (from ${detailItem.project})`,
              mode: 'confirm',
              description: 'Move this skill between global and project scope.',
            },
          ] : []),
          ...(hasDiff ? [{
            value: 'diff',
            label: 'View diff',
            mode: 'read-only',
            description: 'Show uncommitted changes for this item.',
          }] : []),
          ...(detailItem.upstream && isSkillLike ? [{
            value: 'check-update',
            label: detailItem.upstream === 'builtin:agear'
              ? 'Check built-in update'
              : 'Check update',
            mode: 'read-only',
            description: detailItem.upstream === 'builtin:agear'
              ? 'Check for a newer bundled version.'
              : `Check ${detailItem.upstream} for newer commits.`,
          }] : []),
          {
            value: 'remove',
            label: 'Remove',
            mode: 'confirm',
            description: 'Preview and remove from repo and tools.',
          },
        ];

        const detailHeader = [
          `  ${t.heading(detailTitle)}  ${statusBadge(detailItem.status)}`,
          ...(detailItem.description ? [`  ${t.muted(detailItem.description)}`] : []),
          `  ${t.muted('Source')}  ${detailItem.upstream || 'local'}`,
          `  ${t.muted('Path')}    ${t.muted(shortenPathForTui(detailItem.path))}`,
          ...(isSkillLike && toolNames ? [`  ${t.muted('Tools')}   ${toolNames}`] : []),
          '',
        ];

        const pick = await selectMenu({
          headerLines: detailHeader,
          items: actions,
          statusBanner: detailBanner,
          hotkeys: { e: 'edit', o: 'open', m: 'move' },
          footerHint: '↑/↓ Move · Enter Select · Esc Back',
          io,
        });
        detailBanner = '';
        if (pick.type === 'quit') return { quit: true };
        if (pick.type !== 'select') break;

        if (pick.value === 'edit') {
          const res = await runEditSkillFlow(detailItem, 'editor');
          if (res.quit) return { quit: true };
          if (statusBanner) { detailBanner = statusBanner; statusBanner = ''; }
        } else if (pick.value === 'open') {
          const res = await runEditSkillFlow(detailItem, 'open');
          if (res.quit) return { quit: true };
          if (statusBanner) { detailBanner = statusBanner; statusBanner = ''; }
        } else if (pick.value === 'move') {
          const res = await runMoveSkillFlow(detailItem);
          if (res.quit) return { quit: true };
          if (statusBanner) { detailBanner = statusBanner; statusBanner = ''; }
        } else if (pick.value === 'diff') {
          const diffFilter = detailItem.kind === 'project-skill'
            ? `${detailItem.project}/${detailItem.id}`
            : detailItem.id;
          const diffRes = runDiff([diffFilter]);
          const v = await outputViewer({
            title: `Diff: ${detailItem.label}`,
            content: diffRes.text,
            backLabel: 'Back',
            io,
          });
          if (v.action === 'quit') return { quit: true };
        } else if (pick.value === 'check-update') {
          const updateTargetId = detailItem.kind === 'project-skill'
            ? `project/${detailItem.project}/${detailItem.id}`
            : detailItem.id;
          const viewerCols = Math.max(24, Math.min((io?.columns || 80) - 4, 88));
          const chk = await runUpdateSkills([updateTargetId], { check: true, columns: viewerCols, ...envOpts });
          if (chk.available?.length > 0) {
            const okPull = await confirmAction({
              title: `Pull Update for ${detailItem.label}`,
              willDo: [
                `Fetch latest from ${detailItem.upstream}`,
                'Update upstream list metadata',
              ],
              willNotTouch: ['Other skills', 'Your Git remote until sync'],
              previewText: chk.text,
              confirmLabel: 'Pull update now',
              io,
            });
            if (okPull) {
              const pulled = await runUpdateSkills([updateTargetId], { columns: viewerCols, ...envOpts });
              const pullTone = pulled.errors?.length ? 'err' : (pulled.skippedModified?.length ? 'warn' : 'ok');
              needsReload = true;
              if (onMutated) onMutated();
              const v = await outputViewer({
                title: pulled.updated?.length ? `Updated ${detailItem.label}` : `Update Result: ${detailItem.label}`,
                content: pulled.text,
                tone: pullTone,
                backLabel: 'Back',
                io,
              });
              if (v.action === 'quit') return { quit: true };
              if (pulled.updated?.length) {
                detailBanner = `${icon.ok()} ${t.ok(`Updated ${detailItem.label}`)}`;
              }
            }
          } else {
            const v = await outputViewer({
              title: `Update Check: ${detailItem.label}`,
              content: chk.text,
              tone: 'ok',
              backLabel: 'Back',
              io,
            });
            if (v.action === 'quit') return { quit: true };
          }
        } else if (pick.value === 'remove') {
          const res = await runBatchRemoveFlow([detailItem]);
          if (res.quit) return { quit: true };
          if (needsReload) {
            // Confirmed removal deleted this item — pop cleanly 1 level to Skills list!
            break;
          }
          if (statusBanner) { detailBanner = statusBanner; statusBanner = ''; }
        }
      }
    }
  }
}
