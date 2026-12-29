import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { BUILTIN_AGEAR_ID, BUILTIN_AGEAR_SOURCE } from '../core/builtin-skill.mjs';
import {
  configFile,
  deriveTargetsFromTools,
  isSkillIgnored,
  knownAiTools,
  loadApplied,
  loadConfig,
  resolvePathArg,
  saveConfig,
  skillsTargetDir,
  SUPPORTED_HOSTS,
} from '../core/config.mjs';
import { AgearError, EXIT_CODES } from '../core/errors.mjs';
import {
  cloneRepo,
  commit,
  currentBranch,
  dirtyPaths,
  ensureGitIdentity,
  getRemoteUrl,
  hasHead,
  initRepo,
  invalidateGitCache,
  isGhAuthenticated,
  isGhInstalled,
  isGitAuthError,
  isGitRepo,
  isHttpsGitHubUrl,
  redactGitCredentials,
  runGhAuthLogin,
  setRemoteUrl,
  stageAll,
  validateGitRefName,
  validateGitRemoteUrl,
} from '../core/git.mjs';
import { formatOnboardingNotices, inspectOnboarding } from '../core/onboarding.mjs';
import { callout, formatInlineOrBulletList, getTerminalWidth, icon, kv, style } from '../core/ui.mjs';
import { installBuiltinAgearSkill } from '../core/upstream.mjs';
import { auditLocalSkills, uniqueUntrackedSkills } from '../hosts/skills.mjs';
import { runApply } from './apply.mjs';
const DEFAULT_GITIGNORE = `# OS & editor noise
.DS_Store
Thumbs.db
*.swp

# Dependencies & build caches
node_modules/

# Local secrets & runtime state (never commit)
.env
.env.*
*.pem
*.key
*.p12
*.pfx
*.sqlite
*.sqlite3
device.json
credentials.json

# Auto-generated Codex local marketplace manifest
extensions/codex/.agents/plugins/marketplace.json
`;

export function scaffoldWorkspace(repoDir) {
  mkdirSync(join(repoDir, 'skills'), { recursive: true });
  for (const host of SUPPORTED_HOSTS) {
    mkdirSync(join(repoDir, 'extensions', host), { recursive: true });
  }
  const gitignorePath = join(repoDir, '.gitignore');
  if (!existsSync(gitignorePath)) {
    writeFileSync(gitignorePath, DEFAULT_GITIGNORE, 'utf8');
  }
  const manifestPath = join(repoDir, 'sync.json');
  if (!existsSync(manifestPath)) {
    const manifest = {
      version: 2,
      layout: {
        skills: 'skills',
        extensions: 'extensions',
      },
    };
    writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  }
}

export async function runInit(opts = {}) {
  const isFreshConfig = !existsSync(configFile());
  const cfg = loadConfig();
  const repoPath = opts.path ? resolvePathArg(opts.path) : cfg.repoPath;
  const branch = opts.branch ? validateGitRefName(opts.branch, 'Git branch') : (cfg.branch || 'main');
  const readOnly = Boolean(opts.readOnly);
  const nextSyncMode = readOnly ? 'read-only' : cfg.syncMode;
  const effectiveReadOnly = nextSyncMode === 'read-only';
  const remoteUrl = opts.remoteUrl ? validateGitRemoteUrl(opts.remoteUrl) : null;
  let action;

  if (remoteUrl && existsSync(repoPath) && !isGitRepo(repoPath, { env: opts.env })) {
    const leftovers = readdirSync(repoPath);
    if (leftovers.length > 0) {
      throw new AgearError(
        `Cannot clone into "${repoPath}": directory already exists and is not a Git repository.`,
        { exitCode: EXIT_CODES.ERROR, code: 'TARGET_NOT_EMPTY' },
      );
    }
    rmSync(repoPath, { recursive: true, force: true });
  }

  if (remoteUrl && !existsSync(repoPath)) {
    mkdirSync(join(repoPath, '..'), { recursive: true });
    const cloneFn = opts.cloneRepo ?? cloneRepo;
    try {
      cloneFn(remoteUrl, repoPath, { env: opts.env, checkGhAuth: opts.checkGhAuth, branch: opts.branch });
    } catch (err) {
      const canAutoAuth = opts.autoAuth !== false
        && opts.checkGhAuth !== false
        && isHttpsGitHubUrl(remoteUrl)
        && isGitAuthError(err?.message || String(err), remoteUrl)
        && (opts.isTTY ?? (Boolean(process.stdin.isTTY) && Boolean(process.stdout.isTTY)));
      const ghInstalled = canAutoAuth && (opts.isGhInstalled ?? isGhInstalled)({ env: opts.env });
      const ghAuthed = ghInstalled && (opts.isGhAuthenticated ?? isGhAuthenticated)({ env: opts.env });
      if (ghInstalled && !ghAuthed && (opts.runGhAuthLogin ?? runGhAuthLogin)({ env: opts.env })) {
        cloneFn(remoteUrl, repoPath, { env: opts.env, checkGhAuth: opts.checkGhAuth, branch: opts.branch });
      } else {
        throw err;
      }
    }
    invalidateGitCache();
    if (!effectiveReadOnly) {
      scaffoldWorkspace(repoPath);
    }
    ensureGitIdentity(repoPath);
    action = hasHead(repoPath, { env: opts.env }) ? 'cloned' : 'cloned-empty';
  } else if (isGitRepo(repoPath, { env: opts.env })) {
    if (!effectiveReadOnly) {
      scaffoldWorkspace(repoPath);
    }
    if (remoteUrl) {
      setRemoteUrl(repoPath, cfg.remote || 'origin', remoteUrl);
    }
    action = 'reused';
  } else {
    mkdirSync(repoPath, { recursive: true });
    initRepo(repoPath, branch);
    invalidateGitCache();
    scaffoldWorkspace(repoPath);
    ensureGitIdentity(repoPath);
    if (remoteUrl) {
      setRemoteUrl(repoPath, cfg.remote || 'origin', remoteUrl);
    }
    action = 'initialized';
  }

  let companionSkillInstalled = false;
  let companionSkillSkipReason = null;
  const isFreshRepo = action === 'initialized' || action === 'cloned-empty';
  if (isFreshRepo) {
    const skillDir = join(repoPath, 'skills', BUILTIN_AGEAR_ID);
    if (readOnly) {
      companionSkillSkipReason = 'read-only';
    } else if (opts.noAgearSkill) {
      companionSkillSkipReason = 'flag';
    } else if (isSkillIgnored(cfg.ignoredSkills, { id: BUILTIN_AGEAR_ID })) {
      companionSkillSkipReason = 'ignored';
    } else if (existsSync(skillDir)) {
      companionSkillSkipReason = 'exists';
    } else {
      installBuiltinAgearSkill(repoPath);
      companionSkillInstalled = true;
    }
    if (companionSkillInstalled && !hasHead(repoPath) && dirtyPaths(repoPath).length > 0) {
      stageAll(repoPath);
      commit(repoPath, 'init: initialize agear workspace');
    }
  }

  const detectedBranch = currentBranch(repoPath) || branch;
  let nextTools = cfg.tools;
  let nextSkillTargets = cfg.skillTargets;
  let nextHosts = cfg.hosts;
  const hasEnvSkillsOverride = Boolean(process.env.AGEAR_SKILLS_DIR);
  if (isFreshConfig && !opts.preserveDefaultTools && !hasEnvSkillsOverride) {
    const detected = knownAiTools().filter(tool => tool.detected).map(tool => tool.id);
    if (detected.length > 0) {
      const derived = deriveTargetsFromTools(detected);
      const defaultAgentsDir = skillsTargetDir();
      const mergedTargets = derived.skillTargets.includes(defaultAgentsDir)
        ? derived.skillTargets
        : [defaultAgentsDir, ...derived.skillTargets];
      nextTools = derived.tools;
      nextSkillTargets = mergedTargets;
      nextHosts = derived.hosts;
    }
  }

  const saved = saveConfig({
    ...cfg,
    repoPath,
    branch: detectedBranch,
    syncMode: nextSyncMode,
    tools: nextTools,
    skillTargets: nextSkillTargets,
    hosts: nextHosts,
  });
  const effectiveRemote = getRemoteUrl(repoPath, saved.remote, { env: opts.env });
  const safeEffectiveRemote = effectiveRemote ? redactGitCredentials(effectiveRemote) : null;

  let applyResult = null;
  if (action === 'cloned' && !opts.noApply) {
    applyResult = await runApply({
      env: opts.env,
      secretsFile: opts.secretsFile,
      checkGhAuth: opts.checkGhAuth,
    });
  }

  const audit = auditLocalSkills(repoPath, saved.skillTargets, { recordedSkills: loadApplied().skills });
  const uniqueUntracked = uniqueUntrackedSkills(audit.untrackedSkills);
  const onboarding = inspectOnboarding(saved, repoPath, {
    env: opts.env,
    secretsFile: opts.secretsFile,
    checkGhAuth: opts.checkGhAuth,
  });
  const onboardingLines = formatOnboardingNotices(onboarding, {
    width: Math.max(20, getTerminalWidth({ columns: opts.columns }) - 2),
    includeCompanionSkill: false,
  });
  const repoSkillsDir = join(saved.repoPath, 'skills');

  const lines = [
    `${icon.ok()} ${style.white(`Workspace ${action}:`)} ${style.path(saved.repoPath)}`,
    `  ${kv('Branch:', style.white(saved.branch))}  ${style.dim('·')}  ${kv(`Remote (${saved.remote}):`, safeEffectiveRemote ? style.white(safeEffectiveRemote) : style.yellow('(not set)'))}`,
  ];
  if (readOnly) {
    lines.push(`${icon.ok()} ${style.green('Read-only mode enabled for this machine: sync pulls and applies changes only.')}`);
  }
  if (companionSkillInstalled) {
    lines.push(`  ${icon.ok()} ${style.dim('Installed built-in companion skill:')} ${style.white(`skill/${BUILTIN_AGEAR_ID}`)} ${style.dim(`(${BUILTIN_AGEAR_SOURCE})`)}`);
  } else if (companionSkillSkipReason === 'flag') {
    lines.push(`  ${icon.info()} ${style.dim('Skipped built-in companion skill (--no-agear-skill). Install anytime with')} ${style.cmd('agear add agear')}`);
  } else if (companionSkillSkipReason === 'ignored') {
    lines.push(`  ${icon.info()} ${style.dim('Skipped built-in companion skill (agear is ignored on this machine).')}`);
  }
  if (applyResult?.text) {
    lines.push('', applyResult.text);
  }
  if (uniqueUntracked.length || audit.invalidEntries.length) {
    const width = getTerminalWidth({ columns: opts.columns });
    const auditLines = [];
    if (uniqueUntracked.length) {
      auditLines.push(
        ...formatInlineOrBulletList(
          style.yellow(`Found ${uniqueUntracked.length} local skill(s) not yet in the sync repo:`),
          uniqueUntracked,
          { width: null, limit: 6, inlineMax: 1, formatItem: s => style.white(s.id) },
        ),
        ...(effectiveReadOnly
          ? [`  ${style.dim('Read-only mode is active:')} ${style.cmd('agear sync')} ${style.dim('will not adopt local private skills into the sync repo.')}`]
          : [
              `  ${style.dim('The next')} ${style.cmd('agear sync')} ${style.dim('adopts them automatically (copies into the repo and links them back).')}`,
              `  ${style.dim('Keep any of them local-only with')} ${style.cmd('agear ignore <id>')} ${style.dim('first.')}`,
            ]),
      );
    }
    if (audit.invalidEntries.length) {
      if (auditLines.length) auditLines.push('');
      auditLines.push(
        ...formatInlineOrBulletList(
          style.yellow(`Found ${audit.invalidEntries.length} non-skill / messy entry(s) in local skills dir:`),
          audit.invalidEntries,
          { width: null, limit: 6, inlineMax: 1, formatItem: e => `${style.white(e.name)} ${style.dim(`(${e.reason})`)}` },
        ),
        `${style.dim('agear skips entries without SKILL.md, broken symlinks, or invalid folder names.')}`,
        `${style.dim('Clean them up or move valid skills into')} ${style.path(repoSkillsDir)} ${style.dim('so they stay organized.')}`
      );
    }
    lines.push('', callout('Local skills directory notice', auditLines, 'warn', { width }));
  }

  if (onboardingLines.length) {
    lines.push('', callout('Onboarding radar', onboardingLines, 'warn'));
  }

  const nextLines = [];
  if (action === 'cloned') {
    if (opts.noApply) {
      nextLines.push(`${style.dim('1.')} Link skills & register host extensions: ${style.cmd('agear sync')}`);
      nextLines.push(`${style.dim('2.')} Check workspace & AI tools health:     ${style.cmd('agear status')}`);
    } else if (effectiveReadOnly) {
      nextLines.push(`${style.dim('1.')} Check workspace & AI tools health: ${style.cmd('agear status')}`);
      nextLines.push(`${style.dim('2.')} Daily workflow — pull and apply remote updates with ${style.cmd('agear sync')} (read-only)`);
    } else {
      nextLines.push(`${style.dim('1.')} Check workspace & AI tools health: ${style.cmd('agear status')}`);
      nextLines.push(`${style.dim('2.')} Daily workflow — edit or add skills, then run ${style.cmd('agear sync')}`);
    }
  } else if (effectiveReadOnly) {
    nextLines.push(`${style.dim('1.')} Read-only mode: ${style.cmd('agear sync')} pulls and applies remote updates only (local private skills are never adopted).`);
    if (!effectiveRemote) {
      nextLines.push(`${style.dim('2.')} Connect a Git remote: ${style.cmd('agear config set remote <git-url>')}`);
      nextLines.push(`${style.dim('3.')} Pull & apply locally: ${style.cmd('agear sync')}`);
    } else {
      nextLines.push(`${style.dim('2.')} Pull & apply locally: ${style.cmd('agear sync')}`);
    }
  } else {
    nextLines.push(`${style.dim('1.')} Your skills are adopted on sync: ${style.cmd('agear status')} ${style.dim('previews what')} ${style.cmd('agear sync')} ${style.dim(`will adopt (or place folders in ${repoSkillsDir})`)}`);
    if (!effectiveRemote) {
      nextLines.push(`${style.dim('2.')} Connect a Git remote: ${style.cmd('agear config set remote <git-url>')}`);
      nextLines.push(`${style.dim('3.')} Sync & apply locally: ${style.cmd('agear sync')}`);
    } else {
      nextLines.push(`${style.dim('2.')} Sync & apply locally: ${style.cmd('agear sync')}`);
    }
  }
  lines.push('', callout('Next steps', nextLines, 'info'));
  return {
    text: lines.join('\n'),
    config: saved,
    action,
    sync_mode: saved.syncMode,
    audit,
    onboarding,
    applyResult,
    companion_skill_installed: companionSkillInstalled,
  };
}
