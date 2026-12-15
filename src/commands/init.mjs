import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, resolvePathArg, saveConfig, SUPPORTED_HOSTS } from '../core/config.mjs';
import {
  cloneRepo,
  currentBranch,
  ensureGitIdentity,
  getRemoteUrl,
  hasHead,
  initRepo,
  isGitRepo,
  setRemoteUrl,
} from '../core/git.mjs';
import { formatOnboardingNotices, inspectOnboarding } from '../core/onboarding.mjs';
import { callout, icon, kv, style } from '../core/ui.mjs';
import { auditLocalSkills } from '../hosts/skills.mjs';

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

export function runInit(opts = {}) {
  const cfg = loadConfig();
  const repoPath = opts.path ? resolvePathArg(opts.path) : cfg.repoPath;
  const branch = opts.branch || cfg.branch || 'main';
  const remoteUrl = opts.remoteUrl || null;
  let action;

  if (remoteUrl && !existsSync(repoPath)) {
    mkdirSync(join(repoPath, '..'), { recursive: true });
    cloneRepo(remoteUrl, repoPath);
    scaffoldWorkspace(repoPath);
    ensureGitIdentity(repoPath);
    action = hasHead(repoPath) ? 'cloned' : 'cloned-empty';
  } else if (isGitRepo(repoPath)) {
    scaffoldWorkspace(repoPath);
    if (remoteUrl) {
      setRemoteUrl(repoPath, cfg.remote || 'origin', remoteUrl);
    }
    action = 'reused';
  } else {
    mkdirSync(repoPath, { recursive: true });
    initRepo(repoPath, branch);
    scaffoldWorkspace(repoPath);
    ensureGitIdentity(repoPath);
    if (remoteUrl) {
      setRemoteUrl(repoPath, cfg.remote || 'origin', remoteUrl);
    }
    action = 'initialized';
  }

  const detectedBranch = currentBranch(repoPath) || branch;
  const saved = saveConfig({
    ...cfg,
    repoPath,
    branch: detectedBranch,
  });
  const effectiveRemote = getRemoteUrl(repoPath, saved.remote);
  const audit = auditLocalSkills(repoPath, saved.skillTargets);
  const onboarding = inspectOnboarding(saved, repoPath, { env: opts.env, secretsFile: opts.secretsFile });
  const onboardingLines = formatOnboardingNotices(onboarding);
  const repoSkillsDir = join(saved.repoPath, 'skills');

  const lines = [
    `${icon.ok()} ${style.bold(`Workspace ${action}:`)} ${style.path(saved.repoPath)}`,
    `  ${kv('Branch:', style.bold(saved.branch))}  ${style.dim('·')}  ${kv(`Remote (${saved.remote}):`, effectiveRemote ? style.cyan(effectiveRemote) : style.yellow('(not set)'))}`,
  ];

  if (audit.untrackedSkills.length || audit.invalidEntries.length) {
    const auditLines = [];
    if (audit.untrackedSkills.length) {
      const sample = audit.untrackedSkills.slice(0, 5).map(s => style.bold(s.id)).join(style.dim(', '));
      const more = audit.untrackedSkills.length > 5 ? style.dim(` (+${audit.untrackedSkills.length - 5} more)`) : '';
      auditLines.push(
        `${style.yellow(`Found ${audit.untrackedSkills.length} local skill(s) not yet in the sync repo:`)} ${sample}${more}`,
        `${style.dim('You have two ways to organize them:')}`,
        `  ${style.bold('A) Bulk import all valid skills:')} ${style.cmd('agear import skills --link')}`,
        `  ${style.bold('B) Cherry-pick manually:')} copy only the skill folders you want into ${style.path(repoSkillsDir)}`,
        `     ${style.dim('(each skill folder must contain a SKILL.md file), then run')} ${style.cmd('agear sync')}`
      );
    }
    if (audit.invalidEntries.length) {
      if (auditLines.length) auditLines.push('');
      const sample = audit.invalidEntries.slice(0, 5).map(e => `${style.bold(e.name)} ${style.dim(`(${e.reason})`)}`).join(', ');
      const more = audit.invalidEntries.length > 5 ? style.dim(` (+${audit.invalidEntries.length - 5} more)`) : '';
      auditLines.push(
        `${style.yellow(`Found ${audit.invalidEntries.length} non-skill / messy entry(s) in local skills dir:`)} ${sample}${more}`,
        `${style.dim('agear skips entries without SKILL.md, broken symlinks, or invalid folder names.')}`,
        `${style.dim('Clean them up or move valid skills into')} ${style.path(repoSkillsDir)} ${style.dim('so they stay organized.')}`
      );
    }
    lines.push('', callout('Local skills directory notice', auditLines, 'warn'));
  }

  if (onboardingLines.length) {
    lines.push('', callout('Onboarding radar', onboardingLines, 'warn'));
  }

  const nextLines = [];
  if (action === 'cloned') {
    nextLines.push(`${style.bold('1.')} Link skills & register host extensions: ${style.cmd('agear apply --adopt --migrate-legacy')}`);
    nextLines.push(`${style.bold('2.')} Check sync & local directory health:   ${style.cmd('agear status')}`);
  } else {
    nextLines.push(`${style.bold('1.')} Bring in your skills: ${style.cmd('agear import skills --link')} ${style.dim(`(or place folders in ${repoSkillsDir})`)}`);
    if (!effectiveRemote) {
      nextLines.push(`${style.bold('2.')} Connect a Git remote: ${style.cmd('agear config set remote <git-url>')}`);
      nextLines.push(`${style.bold('3.')} Sync & project locally: ${style.cmd('agear sync')}`);
    } else {
      nextLines.push(`${style.bold('2.')} Sync & project locally: ${style.cmd('agear sync')}`);
    }
  }
  lines.push('', callout('Next steps', nextLines, 'info'));
  return { text: lines.join('\n'), config: saved, action, audit, onboarding };
}
