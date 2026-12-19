import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripAnsi, wrapVisible } from '../src/core/ui.mjs';
import { resolveEditorInvocation, splitCommandLine } from '../src/tui/conflict-flow.mjs';

test('splitCommandLine preserves Windows backslash paths and handles quoted paths', () => {
  assert.deepEqual(
    splitCommandLine('C:\\Windows\\System32\\notepad.exe', { platform: 'win32' }),
    ['C:\\Windows\\System32\\notepad.exe'],
  );
  assert.deepEqual(
    splitCommandLine('"C:\\Program Files\\Vim\\vim.exe" --wait', { platform: 'win32' }),
    ['C:\\Program Files\\Vim\\vim.exe', '--wait'],
  );
  assert.deepEqual(
    splitCommandLine('"C:\\Program Files\\Code\\bin\\code.cmd" --wait', { platform: 'win32' }),
    ['C:\\Program Files\\Code\\bin\\code.cmd', '--wait'],
  );
  // POSIX escaping behavior remains unchanged.
  assert.deepEqual(splitCommandLine('my\\ editor --wait', { platform: 'linux' }), ['my editor', '--wait']);
  assert.deepEqual(splitCommandLine('code --wait', { platform: 'darwin' }), ['code', '--wait']);
});

test('resolveEditorInvocation launches .cmd/.bat and PATHEXT scripts through cmd.exe on Windows', () => {
  const cmd = resolveEditorInvocation(
    '"C:\\Program Files\\Code\\bin\\code.cmd" --wait',
    'C:\\Temp\\merge.md',
    { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATHEXT: '.COM;.EXE;.BAT;.CMD' } },
  );
  assert.equal(cmd.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(cmd.args.slice(0, 3), ['/d', '/s', '/c']);
  assert.match(cmd.args[3], /code\.cmd/);
  assert.match(cmd.args[3], /--wait/);
  assert.match(cmd.args[3], /merge\.md/);

  const bat = resolveEditorInvocation(
    'C:\\Tools\\edit.BAT',
    'C:\\Temp\\merge.md',
    { platform: 'win32', env: { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' } },
  );
  assert.equal(bat.command, 'C:\\Windows\\System32\\cmd.exe');

  const pathextResolved = resolveEditorInvocation(
    'code --wait',
    'C:\\Temp\\merge.md',
    {
      platform: 'win32',
      env: {
        PATH: 'C:\\Users\\me\\AppData\\Local\\Programs\\Microsoft VS Code\\bin',
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      },
      exists: candidate => candidate.toLowerCase() === 'c:\\users\\me\\appdata\\local\\programs\\microsoft vs code\\bin\\code.cmd',
    },
  );
  assert.equal(pathextResolved.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.match(pathextResolved.args[3], /code/);
});

test('resolveEditorInvocation keeps .exe and POSIX commands as direct argv spawns', () => {
  const exe = resolveEditorInvocation(
    '"C:\\Program Files\\Notepad++\\notepad++.exe" -multiInst',
    'C:\\Temp\\merge.md',
    { platform: 'win32', env: { PATHEXT: '.COM;.EXE;.BAT;.CMD' } },
  );
  assert.equal(exe.command, 'C:\\Program Files\\Notepad++\\notepad++.exe');
  assert.deepEqual(exe.args, ['-multiInst', 'C:\\Temp\\merge.md']);

  const pathResolvedExe = resolveEditorInvocation(
    'notepad',
    'C:\\Temp\\merge.md',
    {
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      exists: candidate => candidate.toLowerCase() === 'c:\\windows\\system32\\notepad.exe',
    },
  );
  assert.equal(pathResolvedExe.command, 'C:\\Windows\\System32\\notepad.exe');
  assert.deepEqual(pathResolvedExe.args, ['C:\\Temp\\merge.md']);

  const posix = resolveEditorInvocation('code --wait', '/tmp/merge.md', { platform: 'darwin' });
  assert.deepEqual(posix, { command: 'code', args: ['--wait', '/tmp/merge.md'] });
});

test('wrapVisible wraps long error lines without dropping paths or line numbers', () => {
  const plain = 'SECRET_DETECTED: 2 potential secret(s) [aws-access-key, generic-secret] at skills/edit-me/SKILL.md:2.';
  const lines = wrapVisible(plain, 60);
  assert.ok(lines.length >= 2 && lines.length <= 3);
  for (const line of lines) {
    assert.ok(stripAnsi(line).length <= 60);
  }
  const wrapped = lines.join(' ');
  assert.match(wrapped, /SECRET_DETECTED/);
  assert.match(wrapped, /skills\/edit-me\/SKILL\.md:2\./);

  const styled = wrapVisible('\x1b[31mSECRET_DETECTED: long error message with enough words to wrap across lines\x1b[0m', 32);
  assert.ok(styled.length >= 2);
  for (const line of styled) {
    assert.ok(stripAnsi(line).length <= 32);
  }
  assert.ok(styled.every(line => line.includes('\x1b[31m')));
  assert.ok(styled.every(line => line.endsWith('\x1b[0m')));
  assert.match(styled.map(stripAnsi).join(' '), /SECRET_DETECTED: long error message/);
});
