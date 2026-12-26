import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { discoverRepoProjectNames } from '../hosts/projects.mjs';
import { findUnenabledSkillTargets } from '../hosts/skills.mjs';
import { BUILTIN_AGEAR_ID } from './builtin-skill.mjs';
import { isSkillIgnored, knownSkillTargets } from './config.mjs';
import { buildEnvLookup, evaluateProfile, loadAllEnvProfiles } from './env.mjs';
import { isGitRepo } from './git.mjs';
import {
  formatInlineOrBulletList,
  getTerminalWidth,
  icon,
  section,
  stripControlChars,
  style,
  wrapIndented,
  wrapTokenList,
} from './ui.mjs';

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
  const boundProjects = cfg?.projects ?? {};
  const repoExists = envOpts.repoExists !== undefined
    ? Boolean(envOpts.repoExists)
    : Boolean(repoDir && isGitRepo(repoDir));

  const unenabledTargets = findUnenabledSkillTargets(cfg?.skillTargets, knownSkillTargets(), { platform: envOpts.platform });
  const unboundProjects = repoExists
    ? discoverRepoProjectNames(repoDir).filter(p => !Object.hasOwn(boundProjects, p.name))
    : [];

  const missingEnvProfiles = [];
  if (repoExists) {
    const profiles = envOpts.envProfiles ?? loadAllEnvProfiles(repoDir);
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

  const missingCompanionSkill = repoExists
    && !existsSync(join(repoDir, 'skills', BUILTIN_AGEAR_ID, 'SKILL.md'))
    && !isSkillIgnored(cfg?.ignoredSkills, { id: BUILTIN_AGEAR_ID });

  return {
    unenabledTargets,
    unboundProjects,
    missingEnvProfiles,
    missingCompanionSkill,
    hasNotices: unenabledTargets.length > 0 || unboundProjects.length > 0 || missingEnvProfiles.length > 0 || missingCompanionSkill,
  };
}

/**
 * Format onboarding radar notices for callouts, status sections, or tips blocks
 * across init / status / apply / doctor. When `width` is passed, lines wrap cleanly
 * with hanging indentation; when omitted, logical single lines are returned so
 * `callout(...)` can wrap once without double-wrapping.
 */
export function formatOnboardingNotices(radar, { includeTargets = true, includeProjects = true, includeEnv = true, includeCompanionSkill = true, width = null, indent = '' } = {}) {
  const lines = [];
  const pushWarn = body => {
    if (width) {
      lines.push(...wrapIndented(`${indent}${icon.warn()} `, body, { width, continuationIndent: `${indent}  ` }));
    } else {
      lines.push(`${indent}${icon.warn()} ${body}`);
    }
  };
  const pushBullet = body => {
    if (width) {
      lines.push(...wrapIndented(`${indent}  ${icon.bullet()} `, body, { width, continuationIndent: `${indent}    ` }));
    } else {
      lines.push(`${indent}  ${icon.bullet()} ${body}`);
    }
  };
  const pushHint = body => {
    if (width) {
      lines.push(...wrapIndented(`${indent}  `, body, { width, continuationIndent: `${indent}  ` }));
    } else {
      lines.push(`${indent}  ${body}`);
    }
  };

  if (includeTargets && radar.unenabledTargets.length > 0) {
    pushWarn(style.yellow(`Detected agent tool(s) not enabled in skillTargets (${radar.unenabledTargets.length}):`));
    const targetRows = radar.unenabledTargets.map(target => {
      const leftPlain = `${target.alias} (${target.tools}):`;
      return { target, leftPlain };
    });
    const aliasColWidth = targetRows.length > 1
      ? Math.min(24, Math.max(...targetRows.map(r => r.target.alias.length)))
      : 0;
    const maxTargetAlignedLen = width && targetRows.length > 1
      ? Math.max(...targetRows.map(({ target }) =>
          indent.length + 4
          + Math.max(aliasColWidth, target.alias.length)
          + 1 + `(${target.tools}): `.length
          + target.path.length
          + ` → agear config set skillTargets +${target.alias}`.length,
        ))
      : Infinity;
    const alignTargets = Boolean(width) && targetRows.length > 1 && maxTargetAlignedLen <= width;
    for (const { target } of targetRows) {
      const aliasPad = alignTargets ? ' '.repeat(Math.max(0, aliasColWidth - target.alias.length)) : '';
      if (width) {
        if (alignTargets) {
          lines.push(
            `${indent}  ${icon.bullet()} ${style.white(target.alias)}${aliasPad} ${style.dim(`(${target.tools}):`)} ${style.path(target.path)} ${icon.arrow()} ${style.cmd(`agear config set skillTargets +${target.alias}`)}`,
          );
        } else {
          lines.push(...wrapTokenList(
            `${indent}  ${icon.bullet()} `,
            [
              `${style.white(target.alias)} ${style.dim(`(${target.tools})`)}: ${style.path(target.path)}`,
              `${icon.arrow()} ${style.cmd(`agear config set skillTargets +${target.alias}`)}`,
            ],
            { width, continuationIndent: `${indent}    ` },
          ));
        }
      } else {
        pushBullet(
          `${style.white(target.alias)} ${style.dim(`(${target.tools})`)}: ${style.path(target.path)} ${icon.arrow()} ${style.cmd(`agear config set skillTargets +${target.alias}`)}`
        );
      }
    }
    pushHint(`${style.dim('Or enable all detected:')} ${style.cmd('agear config set skillTargets all-detected')}`);
  }

  if (includeProjects && radar.unboundProjects.length > 0) {
    lines.push(...formatInlineOrBulletList(
      `${icon.warn()} ${style.yellow(`Unbound repo project(s) (${radar.unboundProjects.length}):`)}`,
      radar.unboundProjects,
      { width: width ?? null, indent, limit: 8, inlineMax: 1, formatItem: p => style.white(p.name) },
    ));
    if (radar.unboundProjects.length === 1) {
      pushHint(`${style.dim('Bind locally:')} ${style.cmd(`agear project bind ${radar.unboundProjects[0].name} <local-dir>`)}`);
    } else {
      pushHint(`${style.dim('Bind locally:')} ${style.cmd('agear project bind <name> <local-dir>')} ${style.dim(`(e.g. ${style.cmd(`agear project bind ${radar.unboundProjects[0].name} <local-dir>`)})`)}`);
    }
  }

  if (includeEnv && radar.missingEnvProfiles.length > 0) {
    const totalMissingVars = radar.missingEnvProfiles.reduce((sum, r) => sum + r.missingRequired.length, 0);
    if (width) {
      lines.push(...wrapTokenList(
        `${indent}${icon.warn()} `,
        [
          style.yellow('Env profile(s) missing required local variables'),
          style.yellow(`(${radar.missingEnvProfiles.length} profile(s), ${totalMissingVars} var(s)):`),
        ],
        { width, continuationIndent: `${indent}  ` },
      ));
    } else {
      pushWarn(style.yellow(`Env profile(s) missing required local variables (${radar.missingEnvProfiles.length} profile(s), ${totalMissingVars} var(s)):`));
    }
    const envRows = radar.missingEnvProfiles.map(r => {
      const scopeTag = `[${r.scope}]`;
      const missingTag = `(missing ${r.missingRequired.length}/${r.requiredCount} required)`;
      return { r, scopeTag, missingTag };
    });
    const profColWidth = envRows.length > 1
      ? Math.min(28, Math.max(...envRows.map(e => e.r.profile.length)))
      : 0;
    const scopeColWidth = envRows.length > 1
      ? Math.min(32, Math.max(...envRows.map(e => e.scopeTag.length)))
      : 0;
    const maxEnvAlignedLen = width && envRows.length > 1
      ? Math.max(...envRows.map(({ r, scopeTag, missingTag }) =>
          indent.length + 4
          + Math.max(profColWidth, r.profile.length)
          + 1 + Math.max(scopeColWidth, scopeTag.length)
          + 1 + missingTag.length
          + 2 + `→ ${r.setupCommand}`.length,
        ))
      : Infinity;
    const alignEnv = Boolean(width) && envRows.length > 1 && maxEnvAlignedLen <= width;
    for (const { r, scopeTag, missingTag } of envRows) {
      if (alignEnv) {
        const profPad = ' '.repeat(Math.max(0, profColWidth - r.profile.length));
        const scopePad = ' '.repeat(Math.max(0, scopeColWidth - scopeTag.length));
        lines.push(
          `${indent}  ${icon.bullet()} ${style.white(r.profile)}${profPad} ${style.dim(scopeTag)}${scopePad} ${style.yellow(missingTag)}  ${icon.arrow()} ${style.cmd(r.setupCommand)}`,
        );
      } else {
        const leftPart = `${style.white(r.profile)} ${style.dim(scopeTag)} ${style.yellow(missingTag)}`;
        if (width) {
          lines.push(...wrapTokenList(
            `${indent}  ${icon.bullet()} `,
            [leftPart, `${icon.arrow()} ${style.cmd(r.setupCommand)}`],
            { width, continuationIndent: `${indent}    ` },
          ));
        } else {
          pushBullet(`${leftPart} ${icon.arrow()} ${style.cmd(r.setupCommand)}`);
        }
      }
    }
  }

  if (includeCompanionSkill && radar.missingCompanionSkill) {
    const tokens = [
      style.yellow('Built-in agear skill not installed'),
      `${icon.arrow()} ${style.cmd('agear add agear')}`,
      style.dim('(teaches AI agents agear run & resolve)'),
    ];
    if (width) {
      lines.push(...wrapTokenList(
        `${indent}${icon.info()} `,
        tokens,
        { width, continuationIndent: `${indent}  ` },
      ));
    } else {
      lines.push(`${indent}${icon.info()} ${tokens.join(' ')}`);
    }
  }

  return lines;
}

/**
 * Format env-profiles entries that reference missing skills using a calm, aligned layout
 * on wide terminals and clean hanging indentation on narrow terminals.
 */
export function formatDanglingProfileNotices(dangling, { width = getTerminalWidth(), indent = '', heading = null } = {}) {
  if (!dangling?.length) return [];
  const entries = dangling.map(d => ({
    profile: stripControlChars(d.profile),
    scope: stripControlChars(d.scope),
    scopeTag: `[${stripControlChars(d.scope)}]`,
    skillId: stripControlChars(d.skill_id),
    foundInScopes: Array.isArray(d.found_in_scopes)
      ? d.found_in_scopes.map(s => stripControlChars(s)).filter(Boolean)
      : [],
    candidates: Array.isArray(d.candidates)
      ? d.candidates.map(c => stripControlChars(c)).filter(Boolean)
      : [],
  }));

  const profileColWidth = Math.min(28, Math.max(...entries.map(e => e.profile.length)));
  const scopeColWidth = Math.min(32, Math.max(...entries.map(e => e.scopeTag.length)));
  const rowPrefixLen = indent.length + 4; // `${indent}  ! `
  const subIndent = `${indent}    `;
  const maxHeaderLen = Math.max(...entries.map(e =>
    rowPrefixLen + Math.max(profileColWidth, e.profile.length) + 1 + Math.max(scopeColWidth, e.scopeTag.length),
  ));
  const maxAlignedRowLen = Math.max(...entries.map(e =>
    rowPrefixLen
      + Math.max(profileColWidth, e.profile.length)
      + 1
      + Math.max(scopeColWidth, e.scopeTag.length)
      + 2
      + 'missing skill: '.length
      + e.skillId.length,
  ));
  const useWideTable = maxAlignedRowLen <= width;
  const useAlignedHeader = maxHeaderLen <= width;

  const lines = [section(heading ?? `Env profiles pointing to missing skills (${entries.length}):`)];
  for (const entry of entries) {
    const profPad = ' '.repeat(Math.max(0, profileColWidth - entry.profile.length));
    const scopePad = ' '.repeat(Math.max(0, scopeColWidth - entry.scopeTag.length));
    if (useWideTable) {
      lines.push(
        `${indent}  ${icon.warn()} ${style.white(entry.profile)}${profPad} ${style.dim(entry.scopeTag)}${scopePad}  ${style.dim('missing skill:')} ${style.yellow(entry.skillId)}`,
      );
    } else {
      if (useAlignedHeader) {
        lines.push(`${indent}  ${icon.warn()} ${style.white(entry.profile)}${profPad} ${style.dim(entry.scopeTag)}`);
      } else {
        lines.push(...wrapTokenList(
          `${indent}  ${icon.warn()} `,
          [style.white(entry.profile), style.dim(entry.scopeTag)],
          { width, continuationIndent: subIndent },
        ));
      }
      lines.push(...wrapTokenList(
        subIndent,
        [style.dim('missing skill:'), style.yellow(entry.skillId)],
        { width, continuationIndent: subIndent },
      ));
    }

    if (entry.foundInScopes.length > 0) {
      const formattedScopes = entry.foundInScopes.map(s => (s === 'global' ? 'global skills' : s)).join(', ');
      lines.push(...wrapIndented(
        `${subIndent}${icon.arrow()} `,
        `${style.dim('exists in')} ${style.white(formattedScopes)} ${style.dim(`(not in ${entry.scope})`)}`,
        { width, continuationIndent: `${subIndent}  ` },
      ));
    } else if (entry.candidates.length > 0) {
      const candTokens = entry.candidates.map((c, idx) =>
        `${style.white(c)}${idx < entry.candidates.length - 1 ? style.dim(',') : ''}`,
      );
      lines.push(...wrapTokenList(
        `${subIndent}${icon.arrow()} ${style.dim('closest match:')} `,
        candTokens,
        { width, continuationIndent: `${subIndent}  ` },
      ));
    }
  }

  lines.push(...wrapIndented(
    `${indent}  `,
    style.dim('(Update or remove stale entries in env-profiles.json)'),
    { width, continuationIndent: `${indent}  ` },
  ));
  return lines;
}
