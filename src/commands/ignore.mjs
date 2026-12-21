import { loadConfig, normalizeIgnoredSkillEntry, saveConfig } from '../core/config.mjs';
import { jsonEnvelope } from '../core/errors.mjs';
import { callout, icon, section, style } from '../core/ui.mjs';

function formatList(ignored) {
  if (!ignored.length) {
    return [
      `${icon.info()} ${style.dim('No skills are ignored on this machine.')}`,
      '',
      callout('Tip', [
        `Run ${style.cmd('agear ignore <skill-id>')} (or ${style.cmd('agear ignore project/<name>/<skill-id>')}) to stop ${style.cmd('agear sync')} from adopting a local skill.`,
      ], 'info'),
    ].join('\n');
  }
  return [
    section(`Ignored skills on this machine (${ignored.length}):`),
    ...ignored.map(e => `  ${icon.bullet()} ${style.white(e)}`),
    '',
    style.dim('Stored in the machine-local agear config (never committed). Remove with `agear unignore <entry>`.'),
  ].join('\n');
}

function respond(opts, payload, text) {
  if (opts.json) {
    return { text: JSON.stringify(jsonEnvelope(payload), null, 2), ...payload };
  }
  return { text, ...payload };
}

/**
 * `agear ignore <id...>` / `agear ignore --list` / `agear unignore <id...>`:
 * manage the machine-local `ignoredSkills` list that hides skills from auto-adoption and untracked reports.
 */
export function runIgnore(args, opts = {}) {
  const cfg = loadConfig();
  const current = cfg.ignoredSkills ?? [];
  const remove = Boolean(opts.remove);

  if (!args.length || (opts.list && !remove)) {
    return respond(opts, { ignoredSkills: current }, formatList(current));
  }

  const entries = args.map(a => normalizeIgnoredSkillEntry(a));
  if (remove) {
    const set = new Set(current);
    const removed = entries.filter(e => set.delete(e));
    const notFound = entries.filter(e => !removed.includes(e));
    const saved = saveConfig({ ...cfg, ignoredSkills: [...set] });
    const lines = [];
    if (removed.length) {
      lines.push(`${icon.ok()} ${style.green(`No longer ignoring ${removed.length} skill(s):`)} ${style.white(removed.join(', '))}`);
      lines.push(`  ${style.dim('The next')} ${style.cmd('agear sync')} ${style.dim('adopts them if they are still in a managed skill directory.')}`);
    }
    if (notFound.length) {
      lines.push(`${icon.info()} ${style.dim(`Not on the ignore list: ${notFound.join(', ')}`)}`);
    }
    return respond(opts, { removed, notFound, ignoredSkills: saved.ignoredSkills }, lines.join('\n'));
  }

  const set = new Set(current);
  const added = entries.filter(e => !set.has(e));
  for (const e of added) set.add(e);
  const saved = saveConfig({ ...cfg, ignoredSkills: [...set] });
  const already = entries.filter(e => !added.includes(e));
  const lines = [];
  if (added.length) {
    lines.push(`${icon.ok()} ${style.green(`Ignoring ${added.length} skill(s) on this machine:`)} ${style.white(added.join(', '))}`);
    lines.push(`  ${style.dim('They will not be adopted by')} ${style.cmd('agear sync')} ${style.dim('or reported as untracked. Local files are left untouched.')}`);
  }
  if (already.length) {
    lines.push(`${icon.info()} ${style.dim(`Already ignored: ${already.join(', ')}`)}`);
  }
  return respond(opts, { added, alreadyIgnored: already, ignoredSkills: saved.ignoredSkills }, lines.join('\n'));
}
