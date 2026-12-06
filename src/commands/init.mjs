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

  const lines = [
    `Workspace ${action}: ${saved.repoPath}`,
    `Branch: ${saved.branch}`,
    `Remote (${saved.remote}): ${effectiveRemote ?? '(not set)'}`,
    '',
    'Next steps:',
  ];
  if (action === 'cloned') {
    lines.push('  1. Run `agent-sync apply` to link skills and register extensions on this machine.');
    lines.push('  2. Run `agent-sync status` anytime to check local and remote changes.');
  } else {
    lines.push('  1. Import existing skills: `agent-sync import skills`');
    if (!effectiveRemote) {
      lines.push('  2. Connect a Git remote: `agent-sync config set remote <git-url>`');
      lines.push('  3. Sync & project locally: `agent-sync sync`');
    } else {
      lines.push('  2. Sync & project locally: `agent-sync sync`');
    }
  }
  return { text: lines.join('\n'), config: saved, action };
}
