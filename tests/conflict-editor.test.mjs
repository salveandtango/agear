import assert from 'node:assert/strict';
import { test } from 'node:test';
import { stripAnsi, wrapVisible } from '../src/core/ui.mjs';
import { quoteCmdArgument, resolveEditorInvocation, splitCommandLine } from '../src/tui/conflict-flow.mjs';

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
  // Windows paths keep literal apostrophes (single quotes are not delimiters there).
  assert.deepEqual(
    splitCommandLine("C:\\Users\\O'Brien\\vim.exe --wait", { platform: 'win32' }),
    ["C:\\Users\\O'Brien\\vim.exe", '--wait'],
  );
  assert.deepEqual(
    splitCommandLine('"C:\\Users\\O\'Brien\\my editor.exe" --wait', { platform: 'win32' }),
    ["C:\\Users\\O'Brien\\my editor.exe", '--wait'],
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
  assert.deepEqual(cmd.args.slice(0, 4), ['/d', '/v:off', '/s', '/c']);
  assert.equal(cmd.windowsVerbatimArguments, true);
  assert.match(cmd.args[4], /code\.cmd/);
  assert.match(cmd.args[4], /--wait/);
  assert.match(cmd.args[4], /merge\.md/);

  const bat = resolveEditorInvocation(
    'C:\\Tools\\edit.BAT',
    'C:\\Temp\\merge.md',
    { platform: 'win32', env: { COMSPEC: 'C:\\Windows\\System32\\cmd.exe' } },
  );
  assert.equal(bat.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(bat.windowsVerbatimArguments, true);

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
  assert.equal(pathextResolved.windowsVerbatimArguments, true);
  assert.match(pathextResolved.args[4], /Microsoft VS Code\\bin\\code\.cmd/i);

  const meta = resolveEditorInvocation(
    'C:\\Tools\\edit.cmd --flag=a=b,c;d&e%PATH%f!g --msg=^"hi^"',
    'C:\\Temp\\merge.md',
    { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATHEXT: '.COM;.EXE;.BAT;.CMD' } },
  );
  assert.equal(meta.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(meta.windowsVerbatimArguments, true);
  assert.equal(meta.args[4].includes('"--flag=a=b,c;d&e%%cd:~,%PATH%%cd:~,%f!g"'), true);
  assert.equal(quoteCmdArgument('say "hi"'), '"say ""hi"""');
  assert.equal(quoteCmdArgument('a%PATH%b'), '"a%%cd:~,%PATH%%cd:~,%b"');
  assert.equal(quoteCmdArgument('plain-value'), 'plain-value');

  const pathextUnresolved = resolveEditorInvocation(
    'myeditor --wait',
    'C:\\Temp\\merge.md',
    { platform: 'win32', env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATHEXT: '.COM;.EXE;.BAT;.CMD' } },
  );
  assert.equal(pathextUnresolved.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(pathextUnresolved.windowsVerbatimArguments, true);
});

test('resolveEditorInvocation keeps .exe and POSIX commands as direct argv spawns', () => {
  const exe = resolveEditorInvocation(
    '"C:\\Program Files\\Notepad++\\notepad++.exe" -multiInst',
    'C:\\Temp\\merge.md',
    { platform: 'win32', env: { PATHEXT: '.COM;.EXE;.BAT;.CMD' } },
  );
  assert.equal(exe.command, 'C:\\Program Files\\Notepad++\\notepad++.exe');
  assert.deepEqual(exe.args, ['-multiInst', 'C:\\Temp\\merge.md']);
  assert.equal(exe.windowsVerbatimArguments, false);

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
  assert.equal(pathResolvedExe.windowsVerbatimArguments, false);

  const pathWithSeparatorExe = resolveEditorInvocation(
    'C:\\Tools\\myeditor --wait',
    'C:\\Temp\\merge.md',
    {
      platform: 'win32',
      env: { PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      exists: candidate => candidate.toLowerCase() === 'c:\\tools\\myeditor.exe',
    },
  );
  assert.equal(pathWithSeparatorExe.command, 'C:\\Tools\\myeditor.exe');
  assert.deepEqual(pathWithSeparatorExe.args, ['--wait', 'C:\\Temp\\merge.md']);
  assert.equal(pathWithSeparatorExe.windowsVerbatimArguments, false);

  const pathWithSeparatorCmd = resolveEditorInvocation(
    'C:\\Tools\\myeditor --wait',
    'C:\\Temp\\merge.md',
    {
      platform: 'win32',
      env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATH: 'C:\\Windows\\System32', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
      exists: candidate => candidate.toLowerCase() === 'c:\\tools\\myeditor.cmd',
    },
  );
  assert.equal(pathWithSeparatorCmd.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(pathWithSeparatorCmd.windowsVerbatimArguments, true);
  assert.match(pathWithSeparatorCmd.args[4], /C:\\Tools\\myeditor\.cmd/);

  const posix = resolveEditorInvocation('code --wait', '/tmp/merge.md', { platform: 'darwin' });
  assert.deepEqual(posix, { command: 'code', args: ['--wait', '/tmp/merge.md'], windowsVerbatimArguments: false });
});

test('resolveEditorInvocation rejects CR, LF, and NUL in Windows editor commands', () => {
  const opts = {
    platform: 'win32',
    env: { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATHEXT: '.COM;.EXE;.BAT;.CMD' },
  };
  assert.throws(
    () => resolveEditorInvocation('C:\\Tools\\edit.cmd --wait\r\ncalc.exe', 'C:\\Temp\\merge.md', opts),
    /control characters|CR, LF, or NUL/i,
  );
  assert.throws(
    () => resolveEditorInvocation('C:\\Tools\\edit.cmd --wait\ncalc.exe', 'C:\\Temp\\merge.md', opts),
    /control characters|CR, LF, or NUL/i,
  );
  assert.throws(
    () => resolveEditorInvocation('C:\\Tools\\edit.cmd --wait\0calc.exe', 'C:\\Temp\\merge.md', opts),
    /control characters|CR, LF, or NUL/i,
  );
});

test('resolveEditorInvocation accepts unquoted Windows paths containing spaces while preserving quoted/arg splitting', () => {
  const baseEnv = { ComSpec: 'C:\\Windows\\System32\\cmd.exe', PATHEXT: '.COM;.EXE;.BAT;.CMD' };

  const unquotedCmd = resolveEditorInvocation(
    'C:\\Program Files\\Microsoft VS Code\\bin\\code.cmd',
    'C:\\Temp\\merge.md',
    {
      platform: 'win32',
      env: baseEnv,
      exists: candidate => candidate.toLowerCase() === 'c:\\program files\\microsoft vs code\\bin\\code.cmd',
    },
  );
  assert.equal(unquotedCmd.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.deepEqual(unquotedCmd.args.slice(0, 4), ['/d', '/v:off', '/s', '/c']);
  assert.equal(unquotedCmd.windowsVerbatimArguments, true);
  assert.match(unquotedCmd.args[4], /"C:\\Program Files\\Microsoft VS Code\\bin\\code\.cmd"/);
  assert.match(unquotedCmd.args[4], /merge\.md/);

  const unquotedExe = resolveEditorInvocation(
    'C:\\Program Files\\Notepad++\\notepad++.exe',
    'C:\\Temp\\merge.md',
    {
      platform: 'win32',
      env: baseEnv,
      exists: candidate => candidate.toLowerCase() === 'c:\\program files\\notepad++\\notepad++.exe',
    },
  );
  assert.equal(unquotedExe.command, 'C:\\Program Files\\Notepad++\\notepad++.exe');
  assert.deepEqual(unquotedExe.args, ['C:\\Temp\\merge.md']);
  assert.equal(unquotedExe.windowsVerbatimArguments, false);

  const unquotedExtlessCmd = resolveEditorInvocation(
    'C:\\Program Files\\Microsoft VS Code\\bin\\code',
    'C:\\Temp\\merge.md',
    {
      platform: 'win32',
      env: baseEnv,
      exists: candidate => candidate.toLowerCase() === 'c:\\program files\\microsoft vs code\\bin\\code.cmd',
    },
  );
  assert.equal(unquotedExtlessCmd.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(unquotedExtlessCmd.windowsVerbatimArguments, true);
  assert.match(unquotedExtlessCmd.args[4], /"C:\\Program Files\\Microsoft VS Code\\bin\\code\.cmd"/);

  const unquotedExtlessExe = resolveEditorInvocation(
    'C:\\Program Files\\Notepad++\\notepad++',
    'C:\\Temp\\merge.md',
    {
      platform: 'win32',
      env: baseEnv,
      exists: candidate => candidate.toLowerCase() === 'c:\\program files\\notepad++\\notepad++.exe',
    },
  );
  assert.equal(unquotedExtlessExe.command, 'C:\\Program Files\\Notepad++\\notepad++.exe');
  assert.deepEqual(unquotedExtlessExe.args, ['C:\\Temp\\merge.md']);
  assert.equal(unquotedExtlessExe.windowsVerbatimArguments, false);

  // Quoted paths with flags and regular command+arg invocations keep splitting normally.
  const quotedWithArgs = resolveEditorInvocation(
    '"C:\\Program Files\\Code\\bin\\code.cmd" --wait',
    'C:\\Temp\\merge.md',
    {
      platform: 'win32',
      env: baseEnv,
      exists: () => true,
    },
  );
  assert.equal(quotedWithArgs.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(quotedWithArgs.windowsVerbatimArguments, true);
  assert.match(quotedWithArgs.args[4], /"C:\\Program Files\\Code\\bin\\code\.cmd" --wait/);

  const normalCmd = resolveEditorInvocation(
    'code --wait',
    'C:\\Temp\\merge.md',
    {
      platform: 'win32',
      env: { ...baseEnv, PATH: 'C:\\Tools\\bin' },
      exists: candidate => candidate.toLowerCase() === 'c:\\tools\\bin\\code.cmd',
    },
  );
  assert.equal(normalCmd.command, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(normalCmd.windowsVerbatimArguments, true);
  assert.match(normalCmd.args[4], /C:\\Tools\\bin\\code\.cmd --wait/);

  const sepWithArgs = resolveEditorInvocation(
    'C:\\Tools\\myeditor --wait',
    'C:\\Temp\\merge.md',
    {
      platform: 'win32',
      env: baseEnv,
      exists: candidate => candidate.toLowerCase() === 'c:\\tools\\myeditor.exe',
    },
  );
  assert.equal(sepWithArgs.command, 'C:\\Tools\\myeditor.exe');
  assert.deepEqual(sepWithArgs.args, ['--wait', 'C:\\Temp\\merge.md']);
  assert.equal(sepWithArgs.windowsVerbatimArguments, false);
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

  // When the character at the exact width boundary is whitespace, fill the line
  // instead of wrapping early to an earlier space.
  assert.deepEqual(wrapVisible('a b c defgh', 5), ['a b c', 'defgh']);
  assert.deepEqual(wrapVisible('abcde fghij', 5), ['abcde', 'fghij']);
});
