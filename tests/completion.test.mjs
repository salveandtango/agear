import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SUPPORTED_COMPLETION_SHELLS,
  generateCompletionScript,
  runCompletion,
} from '../src/commands/completion.mjs';

test('SUPPORTED_COMPLETION_SHELLS includes bash, zsh, fish', () => {
  assert.ok(SUPPORTED_COMPLETION_SHELLS.includes('bash'));
  assert.ok(SUPPORTED_COMPLETION_SHELLS.includes('zsh'));
  assert.ok(SUPPORTED_COMPLETION_SHELLS.includes('fish'));
});

test('generateCompletionScript returns script for bash', () => {
  const script = generateCompletionScript('bash');
  assert.ok(script);
  assert.match(script, /complete -F _agear_completions agear/);
});

test('generateCompletionScript returns script for zsh', () => {
  const script = generateCompletionScript('zsh');
  assert.ok(script);
  assert.match(script, /#compdef agear/);
});

test('generateCompletionScript returns script for fish', () => {
  const script = generateCompletionScript('fish');
  assert.ok(script);
  assert.match(script, /complete -c agear/);
});

test('generateCompletionScript returns null for unsupported shell', () => {
  assert.equal(generateCompletionScript('powershell'), null);
  assert.equal(generateCompletionScript(null), null);
});

test('runCompletion outputs matching commands', () => {
  let output = '';
  const fakeStdout = { write: (s) => { output += s; } };
  const result = runCompletion(['s'], { stdout: fakeStdout });
  assert.equal(result.exitCode, 0);
  assert.ok(result.matches.includes('sync'));
  assert.ok(result.matches.includes('status'));
  assert.ok(!result.matches.includes('init'));
  assert.ok(output.includes('sync'));
});

test('runCompletion handles empty args', () => {
  let output = '';
  const fakeStdout = { write: (s) => { output += s; } };
  const result = runCompletion([], { stdout: fakeStdout });
  assert.equal(result.exitCode, 0);
  assert.ok(result.matches.length > 0);
});