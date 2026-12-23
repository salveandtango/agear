import { existsSync, readFileSync } from 'node:fs';
import { runApply } from '../commands/apply.mjs';
import { runInit } from '../commands/init.mjs';
import { BUILTIN_AGEAR_ID } from '../core/builtin-skill.mjs';
import {
  deriveTargetsFromTools,
  inferSelectedAiTools,
  knownAiTools,
  loadConfig,
  saveConfig,
  skillsTargetDir,
} from '../core/config.mjs';
import {
  getRemoteUrl,
  isGhAuthenticated,
  isGhInstalled,
  isGitAuthError,
  isGitRepo,
  isHttpsGitHubUrl,
  redactGitCredentials,
  runGhAuthLogin,
  setRemoteUrl,
  validateGitRemoteUrl,
} from '../core/git.mjs';
import { icon, renderAsciiBrandLines, style } from '../core/ui.mjs';
import {
  confirmAction,
  createTuiIO,
  multiSelect,
  outputViewer,
  textPrompt,
} from './terminal.mjs';
import { t } from './theme.mjs';

const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

/**
 * Streamlined 2-step onboarding & reconfiguration flow:
 *   Step 1/2: Sync repository (owner/repo shorthand or URL, with inline `gh auth login` when needed)
 *   Step 2/2: AI tools on this machine (detected tools pre-selected) -> single apply pass
 *
 * Projects and local secrets stay non-blocking (available from Dashboard / Settings / on-demand `agear run`).
 */
export async function runOnboardWizard(opts = {}) {
  const io = opts.io ?? createTuiIO();
  if (!io.interactive) {
    throw new Error(
      'Interactive setup wizard requires a TTY terminal. Use `agear init <owner/repo>` for non-interactive setup.',
    );
  }

  const ownsRaw = !opts.sharedIO;
  const envOpts = {
    env: opts.env,
    secretsFile: opts.secretsFile,
    checkGhAuth: opts.checkGhAuth,
  };
  const checkGhInstalled = opts.isGhInstalled ?? isGhInstalled;
  const checkGhAuthed = opts.isGhAuthenticated ?? isGhAuthenticated;
  const runGhLogin = opts.runGhAuthLogin ?? runGhAuthLogin;
  const summarySteps = [];

  try {
    let cfg = loadConfig();
    const alreadyInit = isGitRepo(cfg.repoPath);
    const currentRemote = alreadyInit ? getRemoteUrl(cfg.repoPath, cfg.remote, { env: opts.env }) : null;
    const redactedCurrentRemote = currentRemote ? redactGitCredentials(currentRemote) : '';
    let initialRepoInput = redactedCurrentRemote;

    while (true) {
      const brandHeader = renderAsciiBrandLines([
        t.muted(`${pkg.version}  ·  Guided Setup`),
        t.muted('Git-backed AI Skills & Extensions Sync'),
      ], { columns: io.columns });

      // ── Step 1 / 2: Sync Repository ───────────────────────────────────
      const repoPrompt = await textPrompt({
        headerLines: brandHeader,
        title: 'Step 1/2 — Sync Repository',
        subtitle: alreadyInit
          ? `Workspace: ${cfg.repoPath}. Keep or update your Git remote.`
          : 'Enter owner/repo (e.g. you/agent-skills), a full Git URL, or leave blank for local-only.',
        promptLabel: 'Git repo (owner/repo or URL):',
        defaultValue: initialRepoInput,
        placeholder: 'owner/repo or https://github.com/owner/repo.git (blank = local-only)',
        allowEmpty: true,
        validate: val => {
          if (!val) return null;
          try {
            validateGitRemoteUrl(val);
            return null;
          } catch (err) {
            return err.message.split('\n')[0];
          }
        },
        io,
      });
      if (repoPrompt.cancelled) {
        return { completed: false, cancelled: true, summarySteps, text: '' };
      }

      initialRepoInput = repoPrompt.value;
      const remoteUrl = repoPrompt.value
        ? (repoPrompt.value === redactedCurrentRemote && currentRemote
          ? currentRemote
          : validateGitRemoteUrl(repoPrompt.value))
        : null;
      const safeRemoteUrl = remoteUrl ? redactGitCredentials(remoteUrl) : null;

      // ── Step 2 / 2: AI Tools on This Machine ──────────────────────────
      const toolsCatalog = knownAiTools();
      const detectedIds = toolsCatalog.filter(tool => tool.detected).map(tool => tool.id);
      const currentToolIds = alreadyInit
        ? inferSelectedAiTools(cfg, toolsCatalog)
        : (detectedIds.length ? detectedIds : ['codex']);
      const currentToolSet = new Set(currentToolIds);

      const toolsPick = await multiSelect({
        headerLines: brandHeader,
        title: 'Step 2/2 — AI Tools on This Machine',
        subtitle: 'Detected tools are pre-selected. Press Enter to connect & project immediately (Esc goes back).',
        footerHint: '↑/↓ Move · Space Toggle · a All · u Unmark · Enter Finish & Apply · Esc Back',
        items: toolsCatalog.map(tool => {
          const capabilities = [tool.skillTarget ? 'skills' : null, tool.host ? 'ext' : null]
            .filter(Boolean)
            .join('+');
          const parts = [
            tool.detected ? '[detected]' : null,
            capabilities,
            tool.skillTarget,
          ].filter(Boolean);
          return {
            value: tool.id,
            label: `${tool.name} (${tool.id})`,
            hint: parts.join(' · '),
            checked: currentToolSet.has(tool.id),
          };
        }),
        io,
      });

      if (toolsPick.cancelled) {
        // Esc in Step 2 returns to Step 1 with the previously entered repo URL preserved
        continue;
      }

      const chosenToolIds = toolsPick.values.length ? toolsPick.values : ['codex'];
      const derived = deriveTargetsFromTools(chosenToolIds, toolsCatalog);
      const defaultAgentsDir = skillsTargetDir();
      const effectiveSkillTargets = !alreadyInit
        && existsSync(defaultAgentsDir)
        && !derived.skillTargets.includes(defaultAgentsDir)
        ? [defaultAgentsDir, ...derived.skillTargets]
        : derived.skillTargets;

      // ── Single atomic execution: init/clone (+ auth retry on auth error) + save tools + apply once ─
      const executeSetup = async () => {
        io.render(
          `  ${t.heading('Setting up agear...')}\n\n`
          + `  ${t.muted(safeRemoteUrl ? `Connecting ${safeRemoteUrl} and linking ${derived.tools.join(', ')}...` : `Initializing workspace and linking ${derived.tools.join(', ')}...`)}`,
        );
        if (!alreadyInit) {
          const initRes = await runInit({
            remoteUrl: remoteUrl || undefined,
            noApply: true,
            noAgearSkill: opts.noAgearSkill,
            autoAuth: false,
            preserveDefaultTools: true,
            cloneRepo: opts.cloneRepo,
            ...envOpts,
          });
          summarySteps.push(`Workspace ${initRes.action}: ${initRes.config.repoPath}`);
          if (initRes.companion_skill_installed) {
            summarySteps.push(`Installed built-in companion skill: skill/${BUILTIN_AGEAR_ID}`);
          }
        } else if (remoteUrl && remoteUrl !== currentRemote) {
          setRemoteUrl(cfg.repoPath, cfg.remote, remoteUrl);
          summarySteps.push(`Updated remote → ${safeRemoteUrl}`);
        } else {
          summarySteps.push(`Workspace ready: ${cfg.repoPath}`);
        }

        cfg = saveConfig({
          ...loadConfig(),
          tools: derived.tools,
          skillTargets: effectiveSkillTargets,
          hosts: derived.hosts,
        });
        summarySteps.push(`AI tools: ${derived.tools.join(', ')}`);

        const applyRes = await runApply({ adopt: true, migrateLegacy: true, ...envOpts });
        const appliedCount = applyRes?.skillActions?.filter?.(s => ['link', 'adopt-link', 'migrate-link', 'linked', 'updated', 'adopted'].includes(s.action)).length;
        if (typeof appliedCount === 'number' && appliedCount > 0) {
          summarySteps.push(`Applied ${appliedCount} skill projection(s)`);
        }
      };

      let retriedAuth = false;
      let succeeded = false;
      while (true) {
        try {
          await executeSetup();
          succeeded = true;
          break;
        } catch (err) {
          const needsGhLogin = !retriedAuth
            && Boolean(remoteUrl && isHttpsGitHubUrl(remoteUrl))
            && opts.checkGhAuth !== false
            && isGitAuthError(err?.message || String(err), remoteUrl);
          if (needsGhLogin) {
            const ghPresent = checkGhInstalled({ env: opts.env });
            const ghAuthed = ghPresent && checkGhAuthed({ env: opts.env });
            if (ghPresent && !ghAuthed) {
              retriedAuth = true;
              const okLogin = await confirmAction({
                title: 'GitHub Login Needed',
                willDo: [
                  'Open browser login via `gh auth login --hostname github.com --git-protocol https --web`',
                  `Retry connecting to ${safeRemoteUrl}`,
                ],
                willNotTouch: ['Your local skills or config until login finishes'],
                confirmLabel: 'Log in with GitHub CLI',
                defaultConfirm: true,
                io,
              });
              if (okLogin) {
                io.exitRaw();
                let loggedIn = false;
                try {
                  io.clear();
                  loggedIn = runGhLogin({ env: opts.env });
                } finally {
                  io.enterRaw();
                }
                if (loggedIn) {
                  summarySteps.push('Authenticated with GitHub CLI (`gh`)');
                  continue;
                }
              }
            }
          }

          const errView = await outputViewer({
            title: 'Setup Error — Press Esc/Enter to Retry Step 1',
            content: `${t.err(redactGitCredentials(err.message || String(err)))}\n\n${t.muted('Check your repo name, GitHub login (`gh auth login`), or SSH key, then retry.')}`,
            tone: 'err',
            backLabel: 'Retry Step 1',
            io,
          });
          if (errView.action === 'quit') {
            return { completed: false, cancelled: true, summarySteps, text: '' };
          }
          break;
        }
      }

      if (!succeeded) {
        continue;
      }
      const text = [
        `${icon.ok()} ${style.green('Setup complete')}`,
        ...summarySteps.map(s => `  ${icon.ok()} ${s}`),
        `  ${style.dim('Run')} ${style.cmd('agear')} ${style.dim('to open the TUI or')} ${style.cmd('agear sync')} ${style.dim('to sync anytime.')}`,
      ].join('\n');

      return { completed: true, cancelled: false, summarySteps, text };
    }
  } finally {
    if (ownsRaw) io.exitRaw();
  }
}
