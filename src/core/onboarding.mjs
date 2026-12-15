import { discoverRepoProjects } from '../hosts/projects.mjs';
import { knownSkillTargets } from './config.mjs';
import { buildEnvLookup, evaluateProfile, loadAllEnvProfiles } from './env.mjs';
import { isGitRepo } from './git.mjs';
import { icon, style } from './ui.mjs';

function isApplicableEnvScope(scope, boundProjects) {
  if (scope === 'global') return true;
  if (scope.startsWith('project/')) {
    const projectName = scope.slice('project/'.length);
    return Object.hasOwn(boundProjects, projectName);
  }
  return false;
}

/**
 * Inspect onboarding gaps on this machine:
 * 1. Detected agent tool skill directories not yet enabled in `cfg.skillTargets`.
 * 2. Repo projects under `<repo>/projects/*` not yet bound in `cfg.projects`.
 * 3. Global or bound-project `env-profiles.json` profiles missing required local vars.
 */
export function inspectOnboarding(cfg, repoDir, envOpts = {}) {
  const activeTargets = new Set(cfg?.skillTargets ?? []);
  const boundProjects = cfg?.projects ?? {};
  const repoExists = Boolean(repoDir && isGitRepo(repoDir));

  const unenabledTargets = knownSkillTargets().filter(k => k.detected && !activeTargets.has(k.path));
  const unboundProjects = repoExists
    ? discoverRepoProjects(repoDir).filter(p => !Object.hasOwn(boundProjects, p.name))
    : [];

  const missingEnvProfiles = [];
  if (repoExists) {
    const profiles = loadAllEnvProfiles(repoDir);
    if (profiles.size > 0) {
      const lookup = buildEnvLookup(envOpts);
      for (const profile of profiles.values()) {
        if (!isApplicableEnvScope(profile.scope, boundProjects)) continue;
        const report = evaluateProfile(profile, lookup);
        if (!report.ready) {
          missingEnvProfiles.push(report);
        }
      }
    }
  }

  return {
    unenabledTargets,
    unboundProjects,
    missingEnvProfiles,
    hasNotices: unenabledTargets.length > 0 || unboundProjects.length > 0 || missingEnvProfiles.length > 0,
  };
}

/**
 * Format onboarding radar notices as unindented lines suitable for callouts,
 * status sections, or tips blocks across init / status / apply / doctor.
 */
export function formatOnboardingNotices(radar, { includeTargets = true, includeProjects = true, includeEnv = true } = {}) {
  const lines = [];

  if (includeTargets && radar.unenabledTargets.length > 0) {
    lines.push(
      `${icon.warn()} ${style.yellow(`Detected agent tool(s) not enabled in skillTargets (${radar.unenabledTargets.length}):`)}`
    );
    for (const target of radar.unenabledTargets) {
      lines.push(
        `  ${icon.bullet()} ${style.bold(target.alias)} ${style.dim(`(${target.tools})`)}: ${style.path(target.path)} ${icon.arrow()} ${style.cmd(`agear config set skillTargets +${target.alias}`)}`
      );
    }
    lines.push(
      `  ${style.dim('Or enable all detected:')} ${style.cmd('agear config set skillTargets all-detected')}`
    );
  }

  if (includeProjects && radar.unboundProjects.length > 0) {
    const maxListed = 8;
    const sample = radar.unboundProjects.slice(0, maxListed).map(p => style.bold(p.name)).join(style.dim(', '));
    const more = radar.unboundProjects.length > maxListed ? style.dim(` (+${radar.unboundProjects.length - maxListed} more)`) : '';
    lines.push(
      `${icon.warn()} ${style.yellow(`Unbound repo project(s) (${radar.unboundProjects.length}):`)} ${sample}${more}`
    );
    if (radar.unboundProjects.length === 1) {
      lines.push(
        `  ${style.dim('Bind locally:')} ${style.cmd(`agear project bind ${radar.unboundProjects[0].name} <local-dir>`)}`
      );
    } else {
      lines.push(
        `  ${style.dim('Bind locally:')} ${style.cmd('agear project bind <name> <local-dir>')} ${style.dim(`(e.g. ${style.cmd(`agear project bind ${radar.unboundProjects[0].name} <local-dir>`)})`)}`
      );
    }
  }

  if (includeEnv && radar.missingEnvProfiles.length > 0) {
    const totalMissingVars = radar.missingEnvProfiles.reduce((sum, r) => sum + r.missingRequired.length, 0);
    lines.push(
      `${icon.warn()} ${style.yellow(`Env profile(s) missing required local variables (${radar.missingEnvProfiles.length} profile(s), ${totalMissingVars} var(s)):`)}`
    );
    for (const r of radar.missingEnvProfiles) {
      lines.push(
        `  ${icon.bullet()} ${style.bold(r.profile)} ${style.dim(`[${r.scope}]`)} ${style.yellow(`(missing ${r.missingRequired.length}/${r.requiredCount} required)`)} ${icon.arrow()} ${style.cmd(r.setupCommand)}`
      );
    }
  }

  return lines;
}
