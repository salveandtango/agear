import { execFile, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { BUILTIN_AGEAR_DIR } from '../src/core/builtin-skill.mjs';
import { EXIT_CODES, SCHEMA_VERSION } from '../src/core/errors.mjs';
import { prepareCommandSpawn } from '../src/core/exec.mjs';

const execFileAsync = promisify(execFile);
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const BIN_PATH = join(ROOT, 'bin', 'agear.mjs');

export const TOP_LEVEL_COMMANDS = Object.freeze([
  'sync',
  'add',
  'remove',
  'join',
  'leave',
  'share',
  'list',
  'status',
  'project',
  'mcp',
  'env',
  'run',
  'init',
  'onboard',
  'config',
  'diff',
  'resolve',
  'update',
  'ignore',
  'doctor',
  'apply',
  'import',
  'upstream',
  'eject',
  'unlink',
  'completion',
  'path',
  'upgrade',
  'self-update',
]);

export const REQUIRED_README_COMMANDS = TOP_LEVEL_COMMANDS;

const REQUIRED_SKILL_COMMANDS = Object.freeze([
  'status',
  'diff',
  'sync',
  'resolve',
  'apply',
  'add',
  'update',
  'list',
  'search',
  'remove',
  'join',
  'leave',
  'share',
  'env',
  'run',
  'config',
  'doctor',
  'upstream',
  'project',
  'mcp',
  'ignore',
  'unignore',
  'eject',
  'completion',
  'init',
  'path',
]);

const STALE_INSTALL_PATTERNS = Object.freeze([
  {
    label: 'unscoped npm global install',
    re: /\bnpm\s+(?:install|i)\s+(?:[^\n`]*?\s)?(?:-g|--global)\s+agear(?:@[A-Za-z0-9._-]+)?(?=$|[\s`'"),;])/giu,
  },
  {
    label: 'unscoped npm global install (pkg before -g)',
    re: /\bnpm\s+(?:install|i)\s+agear(?:@[A-Za-z0-9._-]+)?\s+(?:-g|--global)(?=$|[\s`'"),;])/giu,
  },
  {
    label: 'unscoped npx invocation',
    re: /\bnpx\s+(?:(?:-y|--yes)\s+)?agear(?:@[A-Za-z0-9._-]+)?(?=$|[\s`'"),;])/giu,
  },
]);

/** Detect stale unscoped `npm install -g agear` / `npm i -g agear` / `npx agear` commands. */
export function findStaleUnscopedInstallCommands(text) {
  const input = String(text ?? '');
  const hits = [];
  for (const { label, re } of STALE_INSTALL_PATTERNS) {
    re.lastIndex = 0;
    let match;
    while ((match = re.exec(input)) !== null) {
      hits.push({ label, snippet: match[0] });
    }
  }
  return hits;
}

/** Extract valid top-level CLI command names and aliases from `src/cli.mjs` source text. */
export function extractCliCommandsFromSource(cliSource) {
  const source = String(cliSource ?? '');
  const switchStart = source.indexOf('switch (command)');
  if (switchStart === -1) {
    throw new Error('Could not locate `switch (command)` in src/cli.mjs');
  }
  const body = source.slice(switchStart);
  const defaultIdx = body.indexOf('\n    default:');
  const switchBody = defaultIdx === -1 ? body : body.slice(0, defaultIdx);

  const commands = new Set(['help']);
  const caseRe = /^\s*case\s+'([a-z][a-z0-9-]*)'\s*:/gmu;
  let match;
  while ((match = caseRe.exec(switchBody)) !== null) {
    commands.add(match[1]);
  }
  return commands;
}

/** Parse public command names shown in `agear --help` under Core Commands / Advanced & Maintenance. */
export function extractPublicCommandsFromHelp(helpText) {
  const lines = String(helpText ?? '').split(/\r?\n/u);
  const commands = new Set();
  let inSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^(?:Core Commands:|Advanced & Maintenance:)$/u.test(trimmed)) {
      inSection = true;
      continue;
    }
    if (inSection && !trimmed) {
      inSection = false;
      continue;
    }
    if (!inSection) continue;
    if (/^[A-Za-z][A-Za-z &]+:$/u.test(trimmed)) {
      inSection = false;
      continue;
    }
    const rowMatch = line.match(/^\s{2}(\S.*?)(?:\s{2,}(.*))?$/u);
    if (!rowMatch) continue;
    const cmdSlot = rowMatch[1].trim();
    const desc = rowMatch[2] ?? '';

    const firstToken = cmdSlot.split(/\s+/u)[0];
    if (cmdSlot.includes(' / ')) {
      for (const part of cmdSlot.split(/\s+\/\s+/u)) {
        const clean = part.trim().split(/\s+/u)[0];
        if (/^[a-z][a-z0-9-]*$/u.test(clean)) commands.add(clean);
      }
    } else if (/^[a-z][a-z0-9-]*$/u.test(firstToken)) {
      commands.add(firstToken);
    }

    const aliasParen = cmdSlot.match(/\((?:alias|also):\s*([^)]+)\)/iu) || desc.match(/\((?:alias|also):\s*([^)]+)\)/iu);
    if (aliasParen) {
      for (const part of aliasParen[1].split(/[\/,]/u)) {
        const clean = part.trim();
        if (/^[a-z][a-z0-9-]*$/u.test(clean)) commands.add(clean);
      }
    }
  }

  return commands;
}

function stripShellComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && quote !== "'") {
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitShellSegments(line) {
  const segments = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    const next = line[i + 1];
    if (ch === '\\' && quote !== "'") {
      current += ch + (next ?? '');
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      segments.push(current);
      current = '';
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '|') {
      segments.push(current);
      current = '';
      continue;
    }
    current += ch;
  }
  if (current) segments.push(current);
  return segments;
}

function checkSegmentForUnknownCommand(segment, validCommands, unknown, source) {
  const trimmed = segment.trim();
  if (!trimmed) return;
  const cmdMatch = trimmed.match(/^(?:npx\s+(?:(?:-y|--yes)\s+)?@salveandtango\/)?agear(?:\s+([^\s]+))?/u);
  if (!cmdMatch || !cmdMatch[1]) return;
  const sub = cmdMatch[1];
  if (sub.startsWith('-') || sub.startsWith('<') || sub.startsWith('[') || sub.startsWith('@')) return;
  if (!/^[a-z][a-z0-9-]*$/u.test(sub)) return;
  if (!validCommands.has(sub)) {
    unknown.push({ command: sub, source, snippet: trimmed });
  }
}

/** Find any hallucinated/unknown `agear <subcmd>` references in Markdown code blocks and inline code spans. */
export function findUnknownReadmeCommands(markdown, validCommands) {
  const text = String(markdown ?? '');
  const unknown = [];

  // 1. Scan fenced code blocks.
  const withoutFences = text.replace(/```[^\n]*\n([\s\S]*?)```/gu, (_, block) => {
    for (const rawLine of block.split(/\r?\n/u)) {
      const noComment = stripShellComment(rawLine);
      for (const seg of splitShellSegments(noComment)) {
        checkSegmentForUnknownCommand(seg, validCommands, unknown, 'code-block');
      }
    }
    return '\n';
  });

  // 2. Scan inline code spans.
  const inlineRe = /`([^`\r\n]+)`/gu;
  let match;
  while ((match = inlineRe.exec(withoutFences)) !== null) {
    const span = match[1].trim();
    const spanMatch = span.match(/^(?:npx\s+(?:(?:-y|--yes)\s+)?@salveandtango\/)?agear\s+([a-z][a-z0-9-]*)(?=$|\s|\[)/u);
    if (!spanMatch) continue;
    const sub = spanMatch[1];
    if (!validCommands.has(sub)) {
      unknown.push({ command: sub, source: 'inline-code', snippet: span });
    }
  }

  return unknown;
}

/** Verify companion `skills/agear/SKILL.md` matches `EXIT_CODES`, `SCHEMA_VERSION`, and CLI commands. */
export function checkCompanionSkillContract(skillText, validCommands) {
  const errors = [];
  const text = String(skillText ?? '');

  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---/u);
  if (!fmMatch) {
    errors.push('Companion SKILL.md is missing YAML frontmatter.');
  } else {
    if (!/^name:\s*agear\s*$/mu.test(fmMatch[1])) {
      errors.push('Companion SKILL.md frontmatter must declare `name: agear`.');
    }
    if (!/^description:\s*\S+/mu.test(fmMatch[1])) {
      errors.push('Companion SKILL.md frontmatter must include a non-empty `description`.');
    }
  }

  const schemaNeedle = `"schema_version": ${SCHEMA_VERSION}`;
  if (!text.includes(schemaNeedle)) {
    errors.push(`Companion SKILL.md must document ${schemaNeedle}.`);
  }

  const exitExpectations = [
    { key: 'OK', code: EXIT_CODES.OK, meaning: /\bok\b/i },
    { key: 'ERROR', code: EXIT_CODES.ERROR, meaning: /\berror\b/i },
    { key: 'ACTION_REQUIRED', code: EXIT_CODES.ACTION_REQUIRED, meaning: /action required/i },
    { key: 'SECRET_BLOCKED', code: EXIT_CODES.SECRET_BLOCKED, meaning: /secret|SECRET_DETECTED/i },
    { key: 'NOT_INITIALIZED', code: EXIT_CODES.NOT_INITIALIZED, meaning: /not initialized|agear init/i },
  ];

  for (const { key, code, meaning } of exitExpectations) {
    const codeLineRe = new RegExp(`^\\s*[-*]\\s*\`${code}\`[^\\r\\n]*$`, 'gmu');
    const matches = [...text.matchAll(codeLineRe)];
    if (!matches.length) {
      errors.push(`Companion SKILL.md is missing semantic exit code \`${code}\` (${key}).`);
      continue;
    }
    if (!matches.some(m => meaning.test(m[0]))) {
      errors.push(`Companion SKILL.md exit code \`${code}\` (${key}) does not match expected meaning.`);
    }
  }

  for (const cmd of REQUIRED_SKILL_COMMANDS) {
    if (!validCommands.has(cmd)) {
      errors.push(`Required companion skill command "${cmd}" is not registered in src/cli.mjs.`);
    }
    if (!new RegExp(`\\bagear\\s+${cmd}\\b`, 'u').test(text)) {
      errors.push(`Companion SKILL.md must document \`agear ${cmd}\`.`);
    }
  }

  for (const stale of findStaleUnscopedInstallCommands(text)) {
    errors.push(`Companion SKILL.md contains ${stale.label}: "${stale.snippet}"`);
  }
  for (const bad of findUnknownReadmeCommands(text, validCommands)) {
    errors.push(`Companion SKILL.md references unknown command \`agear ${bad.command}\` (${bad.snippet}).`);
  }

  return errors;
}

/** Validate `package.json` metadata required for npmjs publishing and storefront consistency. */
export function checkPackageMetadata(pkg, rootDir = ROOT) {
  const errors = [];
  if (!pkg || typeof pkg !== 'object') {
    return ['package.json is not a valid JSON object.'];
  }
  if (pkg.name !== '@salveandtango/agear') {
    errors.push(`package.json name must be "@salveandtango/agear" (got ${JSON.stringify(pkg.name)}).`);
  }
  if (typeof pkg.description !== 'string' || !pkg.description.trim()) {
    errors.push('package.json description must be a non-empty string.');
  }
  if (!Array.isArray(pkg.keywords) || pkg.keywords.length === 0) {
    errors.push('package.json keywords must be a non-empty array.');
  } else {
    const mcpKeywords = pkg.keywords.filter(k => /(?:^|[-_])mcp(?:$|[-_])/iu.test(String(k)));
    if (mcpKeywords.length > 0) {
      errors.push(`package.json keywords must not include mcp tags (found: ${mcpKeywords.join(', ')}).`);
    }
  }
  const binEntry = pkg.bin?.agear;
  if (typeof binEntry !== 'string' || !binEntry.trim()) {
    errors.push('package.json bin.agear must be set.');
  } else if (!existsSync(join(rootDir, binEntry))) {
    errors.push(`package.json bin.agear target does not exist: ${binEntry}`);
  }
  const repoUrl = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  if (typeof repoUrl !== 'string' || !repoUrl.trim() || !/salveandtango\/agear/u.test(repoUrl)) {
    errors.push(`package.json repository must point to salveandtango/agear (got ${JSON.stringify(repoUrl)}).`);
  }
  if (pkg.homepage !== 'https://agear.cc') {
    errors.push(`package.json homepage must be "https://agear.cc" (got ${JSON.stringify(pkg.homepage)}).`);
  }
  return errors;
}

/** Validate `npm pack --dry-run --json` file list for required files and forbidden artifacts. */
export function checkPackedFiles(packedPaths) {
  const errors = [];
  const list = Array.isArray(packedPaths) ? packedPaths : [];
  const set = new Set(list);

  for (const required of ['README.md', 'package.json', 'bin/agear.mjs', 'LICENSE', 'skills/agear/SKILL.md']) {
    if (!set.has(required)) {
      errors.push(`npm tarball is missing required file: ${required}`);
    }
  }

  for (const relPath of list) {
    const normalized = String(relPath).replace(/\\/gu, '/');
    const base = normalized.split('/').at(-1) ?? '';
    if (
      base === '.env'
      || base.startsWith('.env.')
      || base.endsWith('.env')
      || base === 'secrets.env'
    ) {
      errors.push(`npm tarball contains forbidden env/secret file: ${normalized}`);
    } else if (/\.(?:mp4|gif)$/iu.test(base)) {
      errors.push(`npm tarball contains forbidden media asset: ${normalized}`);
    } else if (
      /(?:^|\/)(?:tests?|fixtures?|backups?|site)(?:\/|$)/iu.test(normalized)
      || /\.test\.[cm]?js$/iu.test(base)
    ) {
      errors.push(`npm tarball contains forbidden test/site/fixture file: ${normalized}`);
    }
  }

  return errors;
}

async function runWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const runWorker = async () => {
    while (nextIdx < items.length) {
      const idx = nextIdx++;
      results[idx] = await worker(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, runWorker));
  return results;
}

async function invokeHelp(argv, env) {
  const res = await execFileAsync(process.execPath, [BIN_PATH, ...argv], {
    cwd: ROOT,
    env,
    encoding: 'utf8',
    timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  return res.stdout;
}

function runNpmPackDryRun(rootDir = ROOT) {
  const spec = prepareCommandSpawn('npm', ['pack', '--dry-run', '--json'], { fallbackWinExt: '.cmd' });
  const res = spawnSync(spec.command, spec.args, {
    cwd: rootDir,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    ...spec.options,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`npm pack --dry-run --json failed (exit ${res.status}): ${(res.stderr || res.stdout || '').trim()}`);
  }
  const parsed = JSON.parse(res.stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : (parsed.agear ?? Object.values(parsed)[0]);
  if (!entry || !Array.isArray(entry.files)) {
    throw new Error('Unexpected JSON structure from npm pack --dry-run --json');
  }
  return entry.files.map(f => f.path);
}

/** Run all deterministic docs/help/README/SKILL/npm sync checks and return structured report. */
export async function runDocsSyncChecks({ rootDir = ROOT } = {}) {
  const started = Date.now();
  const errors = [];
  const summary = [];

  const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8'));
  const cliSource = readFileSync(join(rootDir, 'src', 'cli.mjs'), 'utf8');
  const validCommands = extractCliCommandsFromSource(cliSource);

  // 1. CLI --help and all subcommand --help outputs
  const helpEnv = {
    ...process.env,
    NO_COLOR: '1',
    AGEAR_NO_UPDATE_CHECK: '1',
  };
  delete helpEnv.FORCE_COLOR;
  const helpTargets = [['--help'], ...TOP_LEVEL_COMMANDS.map(cmd => [cmd, '--help'])];
  const helpErrorsStart = errors.length;
  const helpOutputs = await runWithConcurrency(helpTargets, 6, async argv => {
    try {
      const stdout = await invokeHelp(argv, helpEnv);
      return { argv, stdout, error: null };
    } catch (error) {
      return { argv, stdout: '', error };
    }
  });
  let mainHelpText = '';
  for (const { argv, stdout, error } of helpOutputs) {
    const label = `agear ${argv.join(' ')}`;
    if (error) {
      errors.push(`${label} failed: ${error.message}`);
      continue;
    }
    if (!stdout.trim() || !/Usage:/u.test(stdout)) {
      errors.push(`${label} produced empty output or missed "Usage:".`);
      continue;
    }
    if (argv.length === 1 && argv[0] === '--help') {
      mainHelpText = stdout;
      if (!stdout.includes(`agear ${pkg.version}`)) {
        errors.push(`agear --help must include current version "agear ${pkg.version}".`);
      }
    }
    for (const stale of findStaleUnscopedInstallCommands(stdout)) {
      errors.push(`${label} contains ${stale.label}: "${stale.snippet}"`);
    }
  }
  const helpOk = errors.length === helpErrorsStart;
  summary.push({
    name: 'CLI help outputs',
    ok: helpOk,
    detail: `${helpTargets.length} invocations checked`,
  });

  // 2. README.md & README.zh-CN.md sync
  const readmeErrorsStart = errors.length;
  const helpCommands = extractPublicCommandsFromHelp(mainHelpText);
  const requiredReadmeSet = new Set([...REQUIRED_README_COMMANDS, ...helpCommands]);
  for (const fileName of ['README.md', 'README.zh-CN.md']) {
    const filePath = join(rootDir, fileName);
    if (!existsSync(filePath)) {
      errors.push(`Missing ${fileName}`);
      continue;
    }
    const content = readFileSync(filePath, 'utf8');
    for (const cmd of requiredReadmeSet) {
      if (!new RegExp(`\\bagear\\s+${cmd}\\b`, 'u').test(content)) {
        errors.push(`${fileName} is missing documented command \`agear ${cmd}\`.`);
      }
    }
    for (const stale of findStaleUnscopedInstallCommands(content)) {
      errors.push(`${fileName} contains ${stale.label}: "${stale.snippet}"`);
    }
    for (const bad of findUnknownReadmeCommands(content, validCommands)) {
      errors.push(`${fileName} references unknown command \`agear ${bad.command}\` (${bad.snippet}).`);
    }
  }
  summary.push({
    name: 'README.md & README.zh-CN.md sync',
    ok: errors.length === readmeErrorsStart,
    detail: `${requiredReadmeSet.size} required commands checked across both READMEs`,
  });

  // 3. Companion SKILL.md contract sync
  const skillErrorsStart = errors.length;
  const skillPath = join(BUILTIN_AGEAR_DIR, 'SKILL.md');
  if (!existsSync(skillPath)) {
    errors.push(`Missing bundled companion skill at ${skillPath}`);
  } else {
    const skillText = readFileSync(skillPath, 'utf8');
    errors.push(...checkCompanionSkillContract(skillText, validCommands));
  }
  summary.push({
    name: 'Companion SKILL.md contract',
    ok: errors.length === skillErrorsStart,
    detail: `schema_version=${SCHEMA_VERSION}, exit codes=${Object.values(EXIT_CODES).join(',')}`,
  });

  // 4. npmjs package.json & tarball integrity
  const npmErrorsStart = errors.length;
  errors.push(...checkPackageMetadata(pkg, rootDir));
  let packedPaths = [];
  try {
    packedPaths = runNpmPackDryRun(rootDir);
    errors.push(...checkPackedFiles(packedPaths));
  } catch (error) {
    errors.push(error.message);
  }
  summary.push({
    name: 'npmjs package & tarball integrity',
    ok: errors.length === npmErrorsStart,
    detail: `${packedPaths.length} packed files verified`,
  });

  return {
    ok: errors.length === 0,
    elapsedMs: Date.now() - started,
    summary,
    errors,
  };
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const report = await runDocsSyncChecks();
  for (const item of report.summary) {
    const badge = item.ok ? 'PASS' : 'FAIL';
    console.log(`[${badge}] ${item.name} (${item.detail})`);
  }
  if (!report.ok) {
    console.error(`\ndocs-sync failed with ${report.errors.length} error(s) in ${report.elapsedMs}ms:`);
    for (const err of report.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(`\ndocs-sync passed cleanly in ${report.elapsedMs}ms.`);
}
