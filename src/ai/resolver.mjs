import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { formatUnifiedDiff } from '../core/diff.mjs';
import { isBinaryBuffer } from '../core/safety.mjs';

const START_MARKER = '<<<AGEAR_MERGED_START>>>';
const END_MARKER = '<<<AGEAR_MERGED_END>>>';
const MERGE_SENTINEL_PAIRS = [
  [START_MARKER, END_MARKER],
  ['<<<AGENT_SYNC_MERGED_START>>>', '<<<AGENT_SYNC_MERGED_END>>>'],
];
const CONFLICT_MARKER_RE = /^(?:<<<<<<<|=======|>>>>>>>)(?:\s|$)/mu;

export const AI_PROVIDERS = ['omp', 'pi', 'codex'];

export function commandExists(name) {
  const res = spawnSync('which', [name], { encoding: 'utf8' });
  return res.status === 0 && Boolean(res.stdout.trim());
}

export function detectAiProvider(aiConfig = {}) {
  if (aiConfig.command) {
    return { provider: 'custom', command: aiConfig.command, model: aiConfig.model ?? null };
  }
  const preferred = aiConfig.provider ?? 'auto';
  if (preferred && preferred !== 'auto') {
    if (!AI_PROVIDERS.includes(preferred)) {
      throw new Error(`Unsupported AI provider "${preferred}". Use auto, omp, pi, codex, or set ai.command.`);
    }
    if (!commandExists(preferred)) {
      throw new Error(`Configured AI provider "${preferred}" is not installed on PATH.`);
    }
    return { provider: preferred, model: aiConfig.model ?? null };
  }
  for (const candidate of AI_PROVIDERS) {
    if (commandExists(candidate)) {
      return { provider: candidate, model: aiConfig.model ?? null };
    }
  }
  return null;
}

export function buildMergePrompt(stages) {
  const parts = [
    'You are resolving a Git three-way merge conflict for an Agent Skill or Extension file.',
    'Preserve both local and remote intent whenever compatible. Do not invent unrelated changes.',
    'Output a brief 1-2 line rationale, then output the COMPLETE resolved file strictly between these exact lines:',
    START_MARKER,
    '<complete merged file content>',
    END_MARKER,
    'Never leave Git conflict markers (<<<<<<<, =======, >>>>>>>) inside the merged file.',
    '',
    `File: ${stages.file}`,
    '',
    '=== BASE (common ancestor) ===',
    stages.base ?? '(file did not exist in base)',
    '',
    '=== LOCAL (ours) ===',
    stages.ours ?? '(deleted locally)',
    '',
    '=== REMOTE (theirs) ===',
    stages.theirs ?? '(deleted remotely)',
    '',
    '=== CURRENT CONFLICTED WORKING FILE ===',
    stages.working ?? '',
  ];
  return parts.join('\n');
}

export function extractMergedContent(rawOutput) {
  const text = String(rawOutput ?? '');
  let matched = null;
  for (const [startMarker, endMarker] of MERGE_SENTINEL_PAIRS) {
    const startIdx = text.indexOf(startMarker);
    const endIdx = text.lastIndexOf(endMarker);
    if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
      matched = { startMarker, startIdx, endIdx };
      break;
    }
  }
  let merged;
  let rationale = '';

  if (matched) {
    rationale = text.slice(0, matched.startIdx).trim();
    merged = text.slice(matched.startIdx + matched.startMarker.length, matched.endIdx);
    // Strip the single leading newline immediately after START_MARKER, preserve trailing newline if present.
    if (merged.startsWith('\r\n')) merged = merged.slice(2);
    else if (merged.startsWith('\n')) merged = merged.slice(1);
  } else {
    // Fallback: single fenced code block
    const fence = /^```[^\n]*\n([\s\S]*?)\n```\s*$/mu.exec(text.trim());
    if (fence) {
      merged = fence[1] + '\n';
    } else {
      merged = text;
    }
  }

  if (CONFLICT_MARKER_RE.test(merged)) {
    throw new Error('AI merge proposal still contains unresolved Git conflict markers.');
  }
  return { merged, rationale };
}

export function invokeAiProvider(resolvedProvider, prompt, { timeout = 120_000 } = {}) {
  const { provider, model, command } = resolvedProvider;

  if (provider === 'custom') {
    const res = spawnSync('/bin/sh', ['-c', command], {
      input: prompt,
      encoding: 'utf8',
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error) throw new Error(`Custom AI merge command failed: ${res.error.message}`);
    if (res.status !== 0) {
      throw new Error(`Custom AI merge command exited with ${res.status}: ${(res.stderr || res.stdout).trim()}`);
    }
    return res.stdout;
  }

  if (provider === 'omp' || provider === 'pi') {
    const args = ['--print', '--no-session', '--no-tools'];
    if (model) args.push('--model', model);
    args.push(prompt);
    const res = spawnSync(provider, args, {
      encoding: 'utf8',
      timeout,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.error) throw new Error(`${provider} failed to start: ${res.error.message}`);
    if (res.status !== 0) {
      throw new Error(`${provider} exited with ${res.status}: ${(res.stderr || res.stdout).trim().slice(-500)}`);
    }
    return res.stdout;
  }

  if (provider === 'codex') {
    const tmpDir = mkdtempSync(join(tmpdir(), 'agear-codex-merge-'));
    const outFile = join(tmpDir, 'merged.txt');
    try {
      const args = ['exec', '--ephemeral', '--skip-git-repo-check', '--sandbox', 'read-only', '-o', outFile];
      if (model) args.push('--model', model);
      args.push('-');
      const res = spawnSync('codex', args, {
        input: prompt,
        encoding: 'utf8',
        timeout,
        maxBuffer: 16 * 1024 * 1024,
      });
      if (res.error) throw new Error(`codex exec failed to start: ${res.error.message}`);
      if (res.status !== 0) {
        throw new Error(`codex exec exited with ${res.status}: ${(res.stderr || res.stdout).trim().slice(-500)}`);
      }
      return readFileSync(outFile, 'utf8');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  throw new Error(`Unknown AI provider: ${provider}`);
}

export function createTerminalPromptIO() {
  const interactive = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  return {
    interactive,
    log(line) {
      console.log(line);
    },
    async ask(question) {
      if (!interactive) return null;
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        return (await rl.question(question)).trim();
      } finally {
        rl.close();
      }
    },
  };
}

/**
 * Resolve a single conflicted file interactively using the configured AI CLI agent.
 * Returns { status: 'resolved' | 'deleted' | 'skipped', strategy }
 */
export async function resolveConflictFile(repoDir, stages, {
  aiConfig = {},
  io = createTerminalPromptIO(),
  invoke = invokeAiProvider,
  detect = detectAiProvider,
} = {}) {
  const fullPath = join(repoDir, stages.file);

  // Case 1: Delete/modify conflict
  if (stages.ours === null || stages.theirs === null) {
    const desc = stages.ours === null
      ? `${stages.file}: deleted locally, modified remotely.`
      : `${stages.file}: modified locally, deleted remotely.`;
    io.log(`\nConflict: ${desc}`);
    const answer = await io.ask('Choose action: [k] keep existing content / [d] delete file / [s] skip: ');
    if (answer === 'k' || answer === 'keep') {
      const content = stages.ours ?? stages.theirs ?? '';
      writeFileSync(fullPath, content, 'utf8');
      return { status: 'resolved', strategy: 'keep' };
    }
    if (answer === 'd' || answer === 'delete') {
      rmSync(fullPath, { force: true });
      return { status: 'deleted', strategy: 'delete' };
    }
    return { status: 'skipped', strategy: 'manual' };
  }

  // Case 2: Binary file conflict
  if (isBinaryBuffer(Buffer.from(stages.ours)) || isBinaryBuffer(Buffer.from(stages.theirs))) {
    io.log(`\nBinary conflict in ${stages.file} (AI merge skipped for binary files).`);
    const answer = await io.ask('Choose action: [o] keep local (ours) / [t] take remote (theirs) / [s] skip: ');
    if (answer === 'o' || answer === 'ours') {
      writeFileSync(fullPath, stages.ours);
      return { status: 'resolved', strategy: 'ours' };
    }
    if (answer === 't' || answer === 'theirs') {
      writeFileSync(fullPath, stages.theirs);
      return { status: 'resolved', strategy: 'theirs' };
    }
    return { status: 'skipped', strategy: 'manual' };
  }

  // Case 3: Text 3-way conflict -> show local vs remote diff, then invoke local AI CLI
  io.log(`\nConflict diff in ${stages.file} (local vs remote):`);
  io.log(formatUnifiedDiff(stages.ours, stages.theirs, {
    oldLabel: `local/${stages.file}`,
    newLabel: `remote/${stages.file}`,
  }));

  const provider = detect(aiConfig);
  if (!provider) {
    io.log(`\nConflict in ${stages.file}: no AI CLI (omp, pi, codex) found on PATH and no ai.command configured.`);
    return { status: 'skipped', strategy: 'no-provider' };
  }

  io.log(`\nResolving conflict in ${stages.file} using ${provider.provider}${provider.model ? ` (${provider.model})` : ''}...`);
  const prompt = buildMergePrompt(stages);
  let proposal;
  try {
    const raw = await invoke(provider, prompt);
    proposal = extractMergedContent(raw);
  } catch (error) {
    io.log(`AI merge failed for ${stages.file}: ${error.message}`);
    const answer = await io.ask('Fallback: [o] keep local / [t] take remote / [s] skip: ');
    if (answer === 'o') {
      writeFileSync(fullPath, stages.ours, 'utf8');
      return { status: 'resolved', strategy: 'ours' };
    }
    if (answer === 't') {
      writeFileSync(fullPath, stages.theirs, 'utf8');
      return { status: 'resolved', strategy: 'theirs' };
    }
    return { status: 'skipped', strategy: 'ai-failed' };
  }

  if (proposal.rationale) {
    io.log(`AI rationale:\n${proposal.rationale}`);
  }
  io.log('\nProposed diff (local -> AI merged):');
  io.log(formatUnifiedDiff(stages.ours, proposal.merged, {
    oldLabel: `local/${stages.file}`,
    newLabel: `merged/${stages.file}`,
  }));

  const answer = await io.ask('Apply this AI merge? [y] yes / [o] keep local / [t] take remote / [N] skip: ');
  const choice = (answer ?? '').toLowerCase();
  if (choice === 'y' || choice === 'yes') {
    writeFileSync(fullPath, proposal.merged, 'utf8');
    return { status: 'resolved', strategy: `ai:${provider.provider}` };
  }
  if (choice === 'o' || choice === 'ours') {
    writeFileSync(fullPath, stages.ours, 'utf8');
    return { status: 'resolved', strategy: 'ours' };
  }
  if (choice === 't' || choice === 'theirs') {
    writeFileSync(fullPath, stages.theirs, 'utf8');
    return { status: 'resolved', strategy: 'theirs' };
  }
  return { status: 'skipped', strategy: 'rejected' };
}
