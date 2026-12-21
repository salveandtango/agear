import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { assertWorkspaceInitialized, loadApplied, loadConfig, resolvePathArg, saveApplied, skillsTargetDir, SUPPORTED_HOSTS } from '../core/config.mjs';
import { dirtyPaths, isGitRepo } from '../core/git.mjs';
import {
  assertDirectoryHasNoSecrets,
  formatSecretFindings,
  IGNORED_DIR_NAMES,
  isValidId,
  isValidProjectName,
  loadAllowSecretRules,
  scanDirectoryTreeForSecrets,
  scanFilesForSecrets,
} from '../core/safety.mjs';
import { callout, formatInlineOrBulletList, getTerminalWidth, icon, style } from '../core/ui.mjs';
import { applyProjects, importProjectSkills } from '../hosts/projects.mjs';
import { applySkills, importSkills } from '../hosts/skills.mjs';
import { inheritUpstreamsFromLock } from '../core/upstream.mjs';

function copyExtensionDir(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true, mode: 0o755 });
  for (const name of readdirSync(srcDir).sort()) {
    if (IGNORED_DIR_NAMES.has(name)) continue;
    const src = join(srcDir, name);
    const dst = join(dstDir, name);
    const info = lstatSync(src);
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      copyExtensionDir(src, dst);
    } else if (info.isFile()) {
      copyFileSync(src, dst);
      if (info.mode & 0o100) chmodSync(dst, 0o755);
    }
  }
}

export function runImport(args, opts = {}) {
  const cfg = loadConfig();
  assertWorkspaceInitialized(cfg.repoPath);
  const [kind, ...rest] = args;

  if (kind === 'skills' || kind === 'skill') {
    if (opts.project) {
      const projectName = opts.project;
      if (!isValidProjectName(projectName)) {
        throw new Error(`Invalid project name "${projectName}". Use letters, digits, dots, hyphens, or underscores.`);
      }
      const boundDir = cfg.projects?.[projectName] ?? null;
      const explicitSource = rest[0] ? resolvePathArg(rest[0]) : null;
      if (!boundDir && !explicitSource) {
        throw new Error(`Project "${projectName}" is not bound on this machine. Run \`agear project bind ${projectName} <local-dir>\` or pass a source skills directory.`);
      }
      const { imported, skipped, ignored, conflicts, repoSkillsDir } = importProjectSkills(
        cfg.repoPath,
        projectName,
        boundDir,
        {
          sourceDir: explicitSource,
          globalSkillTargets: cfg.skillTargets,
          configuredRels: cfg.projectSkillTargets?.[projectName] ?? null,
          overwrite: Boolean(opts.overwrite),
        },
      );
      const lines = [
        `${icon.ok()} ${style.white(`Imported ${imported.length} project skill(s)`)} ${style.dim('into')} ${style.path(repoSkillsDir)}.`,
      ];
      const width = getTerminalWidth({ columns: opts.columns });
      if (skipped.length) {
        lines.push(...formatInlineOrBulletList(
          style.dim(`Skipped ${skipped.length} skill(s):`),
          skipped,
          { width, indent: '  ', limit: 6, inlineMax: 1, formatItem: s => `${style.white(s.id)} ${style.dim(`(${s.reason})`)}` },
        ));
      }
      if (conflicts.length) {
        lines.push(
          '',
          callout(`Skipped ${conflicts.length} conflicting project skill(s)`, [
            ...formatInlineOrBulletList(
              style.yellow('Conflicting skills:'),
              conflicts,
              { width: null, limit: 6, inlineMax: 1, formatItem: c => `${style.white(c.id)} ${style.dim(`(${c.relDirs.join(' vs ')})`)}` },
            ),
            style.dim('Local copies across project skill directories differ. Reconcile them before importing.'),
          ], 'warn', { width }),
        );
      }
      if (ignored.length) {
        lines.push(
          '',
          callout(`Ignored ${ignored.length} non-skill / messy entry(s)`, [
            ...formatInlineOrBulletList(
              style.yellow('Ignored entries:'),
              ignored,
              { width: null, limit: 6, inlineMax: 1, formatItem: i => `${style.white(i.name)} ${style.dim(`(${i.reason})`)}` },
            ),
            style.dim(`Only valid skill directories containing SKILL.md are imported into ${repoSkillsDir}/<skill-name>/SKILL.md.`),
          ], 'warn', { width }),
        );
      }
      const findings = [];
      for (const imp of imported) {
        findings.push(...scanDirectoryTreeForSecrets(imp.to, `projects/${projectName}/skills/${imp.id}`, cfg.repoPath));
      }
      if (findings.length) {
        lines.push('', `${icon.warn()} ${style.yellow(`Warning: ${findings.length} potential secret match(es) detected (will block sync until reviewed):`)}`);
        lines.push(formatSecretFindings(findings, { repoDir: cfg.repoPath }));
      }
      if (opts.link && boundDir && existsSync(boundDir)) {
        const ledger = loadApplied();
        const applied = applyProjects(cfg.repoPath, cfg, ledger, {
          adopt: true,
          migrateLegacy: true,
          prune: false,
          onlyProject: projectName,
        });
        saveApplied({ ...ledger, projects: applied.nextProjects });
        const projectedCount = applied.actions.filter(a => ['copy', 'update', 'adopt', 'materialize-copy'].includes(a.action)).length;
        lines.push(`${icon.ok()} ${style.green(`Projected ${projectedCount} project skill item(s)`)} ${style.dim(`into ${boundDir}.`)}`);
      }
      lines.push('', callout('Next steps', [
        `Run ${style.cmd('agear status')} to review, then ${style.cmd('agear sync')} to commit and push.`,
      ], 'info'));
      return { text: lines.join('\n'), project: projectName, imported, skipped, ignored, conflicts, findings };
    }

    const sourceDir = rest[0] ? resolvePathArg(rest[0]) : skillsTargetDir();
    const { imported, skipped, ignored } = importSkills(cfg.repoPath, sourceDir, {
      overwrite: Boolean(opts.overwrite),
      skipIds: opts.skipIgnored ? (cfg.ignoredSkills ?? []) : null,
    });
    const repoSkillsDir = join(cfg.repoPath, 'skills');
    const upstreams = inheritUpstreamsFromLock(cfg.repoPath, imported.map(i => i.id), opts.skillLockFile);
    const lines = [
      `${icon.ok()} ${style.white(`Imported ${imported.length} skill(s)`)} ${style.dim('from')} ${style.path(sourceDir)} ${style.dim('into')} ${style.path(repoSkillsDir)}.`,
    ];
    const width = getTerminalWidth({ columns: opts.columns });
    if (upstreams.length) {
      lines.push(...formatInlineOrBulletList(
        style.dim('Tracked upstream from ~/.agents/.skill-lock.json:'),
        upstreams,
        { width, indent: '  ', limit: 6, inlineMax: 1, formatItem: u => `${style.white(u.id)} ${style.dim(`(${u.source})`)}` },
      ));
    }
    if (skipped.length) {
      lines.push(...formatInlineOrBulletList(
        style.dim(`Skipped ${skipped.length} skill(s):`),
        skipped,
        { width, indent: '  ', limit: 6, inlineMax: 1, formatItem: s => `${style.white(s.id)} ${style.dim(`(${s.reason})`)}` },
      ));
    }
    if (ignored.length) {
      lines.push(
        '',
        callout(`Ignored ${ignored.length} non-skill / messy entry(s)`, [
          ...formatInlineOrBulletList(
            style.yellow('Ignored entries:'),
            ignored,
            { width: null, limit: 6, inlineMax: 1, formatItem: i => `${style.white(i.name)} ${style.dim(`(${i.reason})`)}` },
          ),
          style.dim(`Only valid skill directories containing SKILL.md are imported. To include any of these, organize them into ${repoSkillsDir}/<skill-name>/SKILL.md.`),
        ], 'warn', { width })
      );
    }
    // Scan imported skill directories physically so .gitignore never hides .env or key files.
    const findings = [];
    for (const imp of imported) {
      findings.push(...scanDirectoryTreeForSecrets(imp.to, `skills/${imp.id}`, cfg.repoPath));
    }
    if (findings.length) {
      lines.push('', `${icon.warn()} ${style.yellow(`Warning: ${findings.length} potential secret match(es) detected (will block sync until reviewed):`)}`);
      lines.push(formatSecretFindings(findings, { repoDir: cfg.repoPath }));
    }
    if (opts.link) {
      const ledger = loadApplied();
      const applied = applySkills(cfg.repoPath, ledger, { adopt: true, migrateLegacy: true, prune: false, targets: cfg.skillTargets });
      saveApplied({ ...ledger, skills: applied.nextSkills });
      const linkedCount = applied.actions.filter(a => ['link', 'adopt-link', 'migrate-link', 'copy', 'adopt-copy'].includes(a.action)).length;
      lines.push(`${icon.ok()} ${style.green(`Linked ${linkedCount} skill link(s)`)} ${style.dim(`across ${cfg.skillTargets.join(', ')} to the Git workspace.`)}`);
    }
    lines.push('', callout('Next steps', [
      opts.link
        ? `Run ${style.cmd('agear status')} to review, then ${style.cmd('agear sync')} to commit and push.`
        : `Run ${style.cmd('agear status')} to review, then ${style.cmd('agear sync --adopt')} ${style.dim('(or')} ${style.cmd('agear apply --adopt')}${style.dim(')')} to switch ~/.agents/skills to this Git repo.`,
    ], 'info'));
    return { text: lines.join('\n'), imported, skipped, ignored, findings, upstreams };
  }

  if (kind === 'extension' || kind === 'extensions') {
    const [host, sourceArg] = rest;
    if (!host || !SUPPORTED_HOSTS.includes(host) || !sourceArg) {
      throw new Error(`Usage: agear import extension <${SUPPORTED_HOSTS.join('|')}> <directory> [--overwrite]`);
    }
    const sourceDir = realpathSync(resolvePathArg(sourceArg));
    if (!lstatSync(sourceDir).isDirectory()) {
      throw new Error(`Not a directory: ${sourceDir}`);
    }
    let id = basename(sourceDir);
    if (host === 'codex') {
      const manifest = join(sourceDir, '.codex-plugin', 'plugin.json');
      if (!existsSync(manifest)) throw new Error(`Missing .codex-plugin/plugin.json in ${sourceDir}`);
      id = JSON.parse(readFileSync(manifest, 'utf8')).name || id;
    } else {
      const pkg = join(sourceDir, 'package.json');
      if (!existsSync(pkg)) throw new Error(`Missing package.json in ${sourceDir}`);
      id = JSON.parse(readFileSync(pkg, 'utf8')).name || id;
    }
    if (!isValidId(id)) {
      throw new Error(`Invalid extension id "${id}". Use lower-case letters, digits, hyphens, or underscores.`);
    }
    const dest = join(cfg.repoPath, 'extensions', host, id);
    assertDirectoryHasNoSecrets(sourceDir, `extensions/${host}/${id}`, cfg.repoPath);
    if (existsSync(dest)) {
      if (!opts.overwrite) {
        throw new Error(`Extension already exists in workspace: ${dest} (pass --overwrite to replace)`);
      }
      rmSync(dest, { recursive: true, force: true });
    }
    copyExtensionDir(sourceDir, dest);

    const dirty = dirtyPaths(cfg.repoPath).filter(p => p.startsWith(`extensions/${host}/${id}/`));
    const findings = scanFilesForSecrets(cfg.repoPath, dirty, loadAllowSecretRules(cfg.repoPath));
    const lines = [
      `Imported ${host} extension "${id}" into ${dest}.`,
    ];
    if (findings.length) {
      lines.push('', `Warning: ${findings.length} potential secret match(es) detected:`);
      lines.push(formatSecretFindings(findings, { repoDir: cfg.repoPath }));
    }
    lines.push('', 'Next: run `agear sync` to commit, push, and register this extension.');
    return { text: lines.join('\n'), id, host, dest, findings };
  }

  throw new Error(`Usage: agear import skills [directory] [--overwrite] | agear import extension <${SUPPORTED_HOSTS.join('|')}> <directory> [--overwrite]`);
}
