import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { removeWholeProject } from '../src/commands/remove.mjs';
import { planAdoption } from '../src/core/adopt.mjs';
import { loadApplied, loadConfig, saveApplied, saveConfig } from '../src/core/config.mjs';
import { directoryHash } from '../src/core/safety.mjs';
import * as ompProjector from '../src/hosts/omp.mjs';
import {
  isLinkUnavailableError,
  createDirectoryLink,
  linkMatchesTarget,
  normalizeLinkTarget,
  pathKey,
  removeEntrySync,
  removeLinkSync,
  samePath,
} from '../src/hosts/links.mjs';
import {
  adoptDirectoryAsSymlink,
  applySkills,
  auditLocalSkills,
  inspectSkills,
  projectLinkWithFallback,
  replaceSymlinkAtomic,
  uniqueUntrackedSkills,
} from '../src/hosts/skills.mjs';

const SKILL_MD = '---\nname: demo\n---\n# Demo\n';

function writeSkill(repoDir, id, content = SKILL_MD) {
  const dir = join(repoDir, 'skills', id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'SKILL.md'), content, 'utf8');
  return dir;
}

function createFixtureDirLink(target, linkPath) {
  if (process.platform === 'win32') {
    symlinkSync(resolve(target), linkPath, 'junction');
  } else {
    symlinkSync(target, linkPath);
  }
}

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'PI_CODING_AGENT_DIR', 'DSH_HOME', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
  ];
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) {
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  t.after(() => {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

test('createDirectoryLink prefers absolute Windows junctions and leaves POSIX symlinks unchanged', () => {
  const calls = [];
  const fakeSymlink = (...args) => calls.push(args);
  const resolved = createDirectoryLink('relative/skills/demo', '/tmp/agear-link', { platform: 'win32', symlinkSyncImpl: fakeSymlink });
  assert.equal(resolved, 'junction');
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2], 'junction');
  assert.equal(calls[0][1], '/tmp/agear-link');
  assert.ok(isAbsolute(calls[0][0]), 'junction target must be absolute');

  calls.length = 0;
  const posix = createDirectoryLink('/repo/skills/demo', '/home/u/.agents/skills/demo', { platform: 'linux', symlinkSyncImpl: fakeSymlink });
  assert.equal(posix, 'symlink');
  assert.deepEqual(calls[0], ['/repo/skills/demo', '/home/u/.agents/skills/demo']);
});

test('link target normalization handles Windows NT prefixes and case-insensitive matching', () => {
  const linkPath = '/tmp/skills/demo';
  assert.equal(normalizeLinkTarget(`\\\\?\\${linkPath}`, linkPath, { platform: 'win32' }), resolve(linkPath));
  assert.equal(normalizeLinkTarget(`\\??\\${linkPath}`, linkPath, { platform: 'win32' }), resolve(linkPath));
  assert.equal(samePath('/Users/Foo/Skill', '/users/foo/skill', { platform: 'win32' }), true);
  assert.equal(samePath('/Users/Foo/Skill', '/users/foo/skill', { platform: 'linux' }), false);

  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-linkmatch-')));
  try {
    const target = join(root, 'target');
    mkdirSync(target, { recursive: true });
    const link = join(root, 'link');
    createFixtureDirLink(target, link);
    assert.equal(linkMatchesTarget(link, [target], { platform: 'win32' }), true);
    assert.equal(linkMatchesTarget(link, [join(root, 'other')], { platform: 'win32' }), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('removeLinkSync/removeEntrySync remove Windows-style junctions without touching targets', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-remove-')));
  try {
    const target = join(root, 'target');
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, 'keep.txt'), 'keep', 'utf8');

    const link = join(root, 'link');
    createFixtureDirLink(target, link);
    removeLinkSync(link, { platform: 'win32' });
    assert.equal(existsSync(link), false);
    assert.equal(readFileSync(join(target, 'keep.txt'), 'utf8'), 'keep');

    const link2 = join(root, 'link2');
    createFixtureDirLink(target, link2);
    removeEntrySync(link2, { platform: 'win32' });
    assert.equal(existsSync(link2), false);
    assert.equal(existsSync(join(target, 'keep.txt')), true);

    // rmdir may report ENOENT for file symlinks on Windows; unlink must still run.
    const calls = [];
    removeLinkSync('/fake', {
      platform: 'win32',
      fsOps: {
        lstatSync: () => ({ isSymbolicLink: () => true }),
        rmdirSync() {
          const err = new Error('not found');
          err.code = 'ENOENT';
          throw err;
        },
        unlinkSync(p) {
          calls.push(p);
        },
      },
    });
    assert.deepEqual(calls, ['/fake']);

    // A real (empty) directory must never be removed through the link-removal path.
    const emptyRealDir = join(root, 'real-empty');
    mkdirSync(emptyRealDir);
    assert.throws(() => removeLinkSync(emptyRealDir, { platform: 'win32' }), /non-link/);
    assert.equal(existsSync(emptyRealDir), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('win32 fallback only runs for link-unavailable errors and preserves the previous projection', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-fallback-safety-')));
  try {
    const repoDir = join(root, 'repo');
    const targetDir = join(root, 'home', '.agents', 'skills');
    mkdirSync(targetDir, { recursive: true });
    const repoSkill = writeSkill(repoDir, 'demo');
    const entryPath = join(targetDir, 'demo');

    // Transient/unrelated errors must propagate instead of silently creating a managed copy.
    for (const code of ['ENOENT', 'EEXIST', 'ENOSPC', 'EBUSY']) {
      const err = new Error(`simulated ${code}`);
      err.code = code;
      assert.throws(() => projectLinkWithFallback(repoSkill, entryPath, {
        platform: 'win32',
        createLink() { throw err; },
      }), new RegExp(code));
      assert.equal(existsSync(entryPath), false);
    }
    assert.equal(isLinkUnavailableError(Object.assign(new Error('x'), { code: 'EPERM' })), true);
    assert.equal(isLinkUnavailableError(Object.assign(new Error('x'), { code: 'ENOSPC' })), false);

    // An existing link is replaced by a managed copy when fallback is needed; when the copy
    // itself fails, the previous link is restored instead of leaving the target unprojected.
    const oldDir = join(root, 'old-cloud-tree');
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(oldDir, 'SKILL.md'), '---\nname: demo\n---\n# Old\n', 'utf8');
    symlinkSync(oldDir, entryPath, 'junction');

    const eperm = Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
    const diskFull = new Error('no space left on device');
    diskFull.code = 'ENOSPC';
    assert.throws(() => projectLinkWithFallback(repoSkill, entryPath, {
      platform: 'win32',
      createLink() { throw eperm; },
      copyTree() { throw diskFull; },
    }), /ENOSPC/);
    assert.equal(lstatSync(entryPath).isSymbolicLink(), true, 'previous link restored after failed copy');
    assert.equal(readFileSync(join(entryPath, 'SKILL.md'), 'utf8'), '---\nname: demo\n---\n# Old\n');
    assert.equal(readFileSync(join(oldDir, 'SKILL.md'), 'utf8'), '---\nname: demo\n---\n# Old\n');

    // With a working copy fallback, the link is swapped to a managed copy.
    const fallback = projectLinkWithFallback(repoSkill, entryPath, {
      platform: 'win32',
      createLink() { throw eperm; },
    });
    assert.equal(fallback.mode, 'copy');
    assert.equal(lstatSync(entryPath).isSymbolicLink(), false);
    assert.equal(readFileSync(join(entryPath, 'SKILL.md'), 'utf8'), SKILL_MD);
    assert.equal(readFileSync(join(oldDir, 'SKILL.md'), 'utf8'), '---\nname: demo\n---\n# Old\n');

    // applySkills records the fallback mode in the ledger and reports it as a copy action.
    rmSync(entryPath, { recursive: true, force: true });
    const applied = applySkills(repoDir, { version: 1, skills: {} }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps: {
        createLink() { throw eperm; },
      },
    });
    assert.equal(applied.actions[0].action, 'copy');
    assert.equal(applied.nextSkills[targetDir].demo.mode, 'copy');
    assert.equal(lstatSync(entryPath).isSymbolicLink(), false);
    assert.equal(readFileSync(join(entryPath, 'SKILL.md'), 'utf8'), SKILL_MD);

    // Adopt fallback also ignores non-link-unavailable errors and keeps the directory.
    const adoptDir = join(targetDir, 'adopt-fail');
    mkdirSync(adoptDir, { recursive: true });
    writeFileSync(join(adoptDir, 'SKILL.md'), SKILL_MD, 'utf8');
    assert.throws(() => adoptDirectoryAsSymlink(repoSkill, adoptDir, directoryHash(repoSkill), {
      platform: 'win32',
      createLink() {
        const err = new Error('disk full (ENOSPC)');
        err.code = 'ENOSPC';
        throw err;
      },
    }), /ENOSPC/);
    assert.equal(lstatSync(adoptDir).isDirectory(), true);
    assert.equal(readFileSync(join(adoptDir, 'SKILL.md'), 'utf8'), SKILL_MD);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('win32 skill projection uses junctions, recognizes existing junctions, migrates links, and prunes safely', t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-junction-')));
  withIsolatedEnv(t, {
    HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'),
  });
  try {
    const repoDir = join(root, 'repo');
    const targetDir = join(root, 'home', '.agents', 'skills');
    mkdirSync(targetDir, { recursive: true });
    const repoSkill = writeSkill(repoDir, 'demo');

    const captured = [];
    const linkOps = {
      createLink: (target, linkPath, opts) => createDirectoryLink(target, linkPath, {
        platform: opts.platform,
        symlinkSyncImpl: (...args) => {
          captured.push(args);
          return symlinkSync(...args);
        },
      }),
    };

    const first = applySkills(repoDir, { version: 1, skills: {} }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    const linkPath = join(targetDir, 'demo');
    assert.equal(first.actions.length, 1);
    assert.equal(first.actions[0].action, 'link');
    assert.equal(captured.at(-1)[2], 'junction');
    assert.ok(isAbsolute(captured.at(-1)[0]));
    assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
    assert.equal(
      samePath(normalizeLinkTarget(readlinkSync(linkPath), linkPath, { platform: 'win32' }), repoSkill, { platform: 'win32' }),
      true,
    );
    assert.equal(first.nextSkills[targetDir].demo.mode, undefined);
    assert.equal(first.nextSkills[targetDir].demo.target, repoSkill);

    const inspected = inspectSkills(repoDir, { skills: first.nextSkills }, [targetDir], { platform: 'win32' });
    assert.equal(inspected.length, 1);
    assert.equal(inspected[0].status, 'synced');
    assert.equal(inspected[0].managedMode, 'link');

    const again = applySkills(repoDir, { skills: first.nextSkills }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    assert.deepEqual(again.actions, []);

    // Legacy v1 cloud link migration replaces the existing link with a junction.
    const cloudTree = join(root, 'state', 'agear', 'cloud', 'versions', 'skill', 'migrate-me', 'hash', 'tree');
    mkdirSync(cloudTree, { recursive: true });
    writeFileSync(join(cloudTree, 'SKILL.md'), '---\nname: migrate-me\n---\n# Old\n', 'utf8');
    writeSkill(repoDir, 'migrate-me', '---\nname: migrate-me\n---\n# New repo\n');
    const legacyLink = join(targetDir, 'migrate-me');
    createFixtureDirLink(cloudTree, legacyLink);
    const migrated = applySkills(repoDir, { skills: first.nextSkills }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
      migrateLegacy: true,
    });
    assert.match(migrated.actions.map(a => a.action).join(','), /migrate-link/);
    assert.equal(
      samePath(normalizeLinkTarget(readlinkSync(legacyLink), legacyLink, { platform: 'win32' }), join(repoDir, 'skills', 'migrate-me'), { platform: 'win32' }),
      true,
    );
    assert.equal(existsSync(cloudTree), true);

    // Removing the repo skill prunes the existing junctions without touching other dirs.
    rmSync(join(repoDir, 'skills', 'demo'), { recursive: true, force: true });
    rmSync(join(repoDir, 'skills', 'migrate-me'), { recursive: true, force: true });
    const pruned = applySkills(repoDir, { skills: migrated.nextSkills }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    assert.equal(pruned.actions.filter(a => a.action === 'unlink').length, 2);
    assert.equal(existsSync(linkPath), false);
    assert.equal(existsSync(legacyLink), false);
    assert.deepEqual(pruned.nextSkills[targetDir], {});
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('win32 junction failure falls back to a managed copy that is idempotent, updated, protected, pruned, and not re-adopted', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-copy-fallback-')));
  try {
    const repoDir = join(root, 'repo');
    const targetDir = join(root, 'home', '.agents', 'skills');
    mkdirSync(targetDir, { recursive: true });
    writeSkill(repoDir, 'demo', SKILL_MD);
    let skillLinkAttempts = 0;
    let probeAttempts = 0;
    const linkOps = {
      createLink(_target, linkPath) {
        if (String(linkPath).includes('.agear-probe-')) probeAttempts += 1;
        else skillLinkAttempts += 1;
        const err = new Error('operation not permitted, symlink');
        err.code = 'EPERM';
        throw err;
      },
    };
    const entryPath = join(targetDir, 'demo');

    const first = applySkills(repoDir, { version: 1, skills: {} }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    assert.equal(skillLinkAttempts, 1);
    assert.equal(probeAttempts, 0);
    assert.equal(first.actions.length, 1);
    assert.equal(first.actions[0].action, 'copy');
    assert.equal(first.actions[0].fallback, 'copy');
    assert.match(first.actions[0].hint, /junction unavailable/);
    assert.equal(lstatSync(entryPath).isDirectory(), true);
    assert.equal(lstatSync(entryPath).isSymbolicLink(), false);
    assert.equal(readFileSync(join(entryPath, 'SKILL.md'), 'utf8'), SKILL_MD);
    assert.equal(first.nextSkills[targetDir].demo.mode, 'copy');
    assert.equal(first.nextSkills[targetDir].demo.treeHash, first.inspected[0].treeHash);

    // Repeating apply is a no-op: it probes link support once per apply but never retries
    // junction creation per skill or rewrites the copy while the probe still fails.
    const second = applySkills(repoDir, { skills: first.nextSkills }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    assert.deepEqual(second.actions, []);
    assert.equal(skillLinkAttempts, 1);
    assert.equal(probeAttempts, 1);
    assert.equal(second.nextSkills[targetDir].demo.mode, 'copy');

    // Repo update refreshes an unmodified managed copy without using junction creation.
    writeFileSync(join(repoDir, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\n---\n# Demo v2\n', 'utf8');
    const third = applySkills(repoDir, { skills: second.nextSkills }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    assert.equal(third.actions.length, 1);
    assert.equal(third.actions[0].action, 'updated');
    assert.match(third.actions[0].hint, /managed copy refreshed/);
    assert.equal(readFileSync(join(entryPath, 'SKILL.md'), 'utf8'), '---\nname: demo\n---\n# Demo v2\n');
    assert.equal(third.nextSkills[targetDir].demo.mode, 'copy');
    assert.equal(skillLinkAttempts, 1);
    assert.equal(probeAttempts, 2);

    // Local edits to a managed copy are protected as conflicts, never silently overwritten or deleted.
    writeFileSync(join(entryPath, 'SKILL.md'), '---\nname: demo\n---\n# Local edit\n', 'utf8');
    const fourth = applySkills(repoDir, { skills: third.nextSkills }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    assert.equal(fourth.actions.length, 1);
    assert.equal(fourth.actions[0].action, 'conflict');
    assert.match(fourth.actions[0].hint, /Local edits in managed copy/);
    assert.equal(readFileSync(join(entryPath, 'SKILL.md'), 'utf8'), '---\nname: demo\n---\n# Local edit\n');
    assert.equal(fourth.nextSkills[targetDir].demo.mode, 'copy');
    assert.equal(probeAttempts, 2, 'conflict-only copy state needs no upgrade probe');

    // Unmodified managed copies of repo-removed skills are hidden from local-skill audits and pruned.
    writeSkill(repoDir, 'clean-copy', '---\nname: clean-copy\n---\n# Clean\n');
    const cleanFirst = applySkills(repoDir, { skills: fourth.nextSkills }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    const cleanAction = cleanFirst.actions.find(a => a.id === 'clean-copy');
    assert.ok(cleanAction, 'clean-copy projected');
    assert.equal(cleanAction.action, 'copy');
    assert.equal(cleanFirst.nextSkills[targetDir]['clean-copy'].mode, 'copy');
    assert.equal(skillLinkAttempts, 2);
    assert.equal(probeAttempts, 2);

    rmSync(join(repoDir, 'skills', 'clean-copy'), { recursive: true, force: true });
    const audit = auditLocalSkills(repoDir, [targetDir], { recordedSkills: cleanFirst.nextSkills });
    assert.equal(audit.untrackedSkills.some(s => s.id === 'clean-copy'), false);

    const pruned = applySkills(repoDir, { skills: cleanFirst.nextSkills }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    assert.equal(pruned.actions.some(a => a.id === 'clean-copy' && a.action === 'unlink'), true);
    assert.equal(existsSync(join(targetDir, 'clean-copy')), false);
    assert.equal(pruned.nextSkills[targetDir]['clean-copy'], undefined);
    assert.equal(existsSync(entryPath), true, 'other managed copy untouched');
    assert.deepEqual(readdirSync(targetDir).filter(n => n.startsWith('.')), [], 'probe leaves no hidden entries');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('win32 managed copies upgrade back to junctions when links work again, keeping local edits protected', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-copy-upgrade-')));
  try {
    const repoDir = join(root, 'repo');
    const targetDir = join(root, 'home', '.agents', 'skills');
    mkdirSync(targetDir, { recursive: true });
    writeSkill(repoDir, 'demo', SKILL_MD);
    writeSkill(repoDir, 'synced-copy', '---\nname: synced-copy\n---\n# Synced\n');
    writeSkill(repoDir, 'pending-copy', '---\nname: pending-copy\n---\n# Pending v1\n');
    let linksWork = false;
    let probeAttempts = 0;
    let skillLinkAttempts = 0;
    const linkOps = {
      createLink(target, linkPath, opts) {
        if (String(linkPath).includes('.agear-probe-')) probeAttempts += 1;
        else skillLinkAttempts += 1;
        if (!linksWork) {
          const err = new Error('operation not permitted');
          err.code = 'EPERM';
          throw err;
        }
        return createDirectoryLink(target, linkPath, { platform: opts.platform });
      },
    };

    const first = applySkills(repoDir, { version: 1, skills: {} }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    assert.equal(first.actions.filter(a => a.action === 'copy').length, 3);
    assert.equal(first.nextSkills[targetDir].demo.mode, 'copy');
    assert.equal(lstatSync(join(targetDir, 'demo')).isSymbolicLink(), false);
    assert.equal(probeAttempts, 0, 'no probe before any managed copy exists');
    assert.equal(skillLinkAttempts, 3);

    // Local edits on one copy protect it as a conflict; a repo change marks another for refresh.
    writeFileSync(join(targetDir, 'demo', 'SKILL.md'), '---\nname: demo\n---\n# Local edit\n', 'utf8');
    writeFileSync(join(repoDir, 'skills', 'pending-copy', 'SKILL.md'), '---\nname: pending-copy\n---\n# Pending v2\n', 'utf8');

    // Links still unavailable: one probe, pending copy refreshed, demo conflict surfaced.
    const second = applySkills(repoDir, { skills: first.nextSkills }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    assert.equal(probeAttempts, 1);
    assert.equal(skillLinkAttempts, 3);
    assert.equal(second.actions.find(a => a.id === 'synced-copy'), undefined);
    const pendingAction = second.actions.find(a => a.id === 'pending-copy');
    assert.equal(pendingAction.action, 'updated');
    assert.match(pendingAction.hint, /managed copy refreshed/);
    assert.equal(readFileSync(join(targetDir, 'pending-copy', 'SKILL.md'), 'utf8'), '---\nname: pending-copy\n---\n# Pending v2\n');
    assert.equal(second.nextSkills[targetDir]['pending-copy'].mode, 'copy');

    // Repo changes again while links are still unavailable, so pending-copy is a pending copy refresh.
    writeFileSync(join(repoDir, 'skills', 'pending-copy', 'SKILL.md'), '---\nname: pending-copy\n---\n# Pending v3\n', 'utf8');

    // Links work again on a later apply: unmodified copies upgrade to junctions in place.
    linksWork = true;
    const third = applySkills(repoDir, { skills: second.nextSkills }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    assert.equal(probeAttempts, 2);
    const demoAction = third.actions.find(a => a.id === 'demo');
    assert.equal(demoAction.action, 'conflict');
    assert.equal(lstatSync(join(targetDir, 'demo')).isSymbolicLink(), false);
    assert.equal(readFileSync(join(targetDir, 'demo', 'SKILL.md'), 'utf8'), '---\nname: demo\n---\n# Local edit\n');
    assert.equal(third.nextSkills[targetDir].demo.mode, 'copy');

    const syncedAction = third.actions.find(a => a.id === 'synced-copy');
    assert.equal(syncedAction.action, 'relink');
    assert.match(syncedAction.hint, /managed copy replaced with junction/);
    assert.equal(lstatSync(join(targetDir, 'synced-copy')).isSymbolicLink(), true);
    assert.equal(readFileSync(join(targetDir, 'synced-copy', 'SKILL.md'), 'utf8'), '---\nname: synced-copy\n---\n# Synced\n');
    assert.equal(third.nextSkills[targetDir]['synced-copy'].mode, undefined);

    const pendingUpgrade = third.actions.find(a => a.id === 'pending-copy');
    assert.equal(pendingUpgrade.action, 'updated');
    assert.match(pendingUpgrade.hint, /managed copy replaced with junction/);
    assert.equal(lstatSync(join(targetDir, 'pending-copy')).isSymbolicLink(), true);
    assert.equal(readFileSync(join(targetDir, 'pending-copy', 'SKILL.md'), 'utf8'), '---\nname: pending-copy\n---\n# Pending v3\n');
    assert.equal(third.nextSkills[targetDir]['pending-copy'].mode, undefined);
    assert.deepEqual(readdirSync(targetDir).filter(n => n.startsWith('.')), [], 'no temp or probe entries left behind');

    // Later applies are idempotent; the still-edited copy is not probed again.
    const fourth = applySkills(repoDir, { skills: third.nextSkills }, {
      targets: [targetDir],
      platform: 'win32',
      linkOps,
    });
    assert.equal(probeAttempts, 2);
    assert.equal(fourth.actions.length, 1);
    assert.equal(fourth.actions[0].id, 'demo');
    assert.equal(fourth.actions[0].action, 'conflict');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('win32 adopt falls back to keeping the identical directory as a managed copy', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-adopt-fallback-')));
  try {
    const repoDir = join(root, 'repo');
    const targetDir = join(root, 'home', '.agents', 'skills');
    const localDir = join(targetDir, 'demo');
    mkdirSync(localDir, { recursive: true });
    writeFileSync(join(localDir, 'SKILL.md'), SKILL_MD, 'utf8');
    writeSkill(repoDir, 'demo', SKILL_MD);
    const direct = adoptDirectoryAsSymlink(join(repoDir, 'skills', 'demo'), localDir, directoryHash(join(repoDir, 'skills', 'demo')), {
      platform: 'win32',
      createLink() {
        const err = new Error('operation not permitted');
        err.code = 'EPERM';
        throw err;
      },
    });
    assert.equal(direct.mode, 'copy');
    assert.equal(lstatSync(localDir).isSymbolicLink(), false);

    const result = applySkills(repoDir, { version: 1, skills: {} }, {
      adopt: true,
      targets: [targetDir],
      platform: 'win32',
      linkOps: {
        createLink() {
          const err = new Error('operation not permitted');
          err.code = 'EPERM';
          throw err;
        },
      },
    });
    assert.equal(result.actions.length, 1);
    assert.equal(result.actions[0].action, 'adopt-copy');
    assert.equal(result.actions[0].fallback, 'copy');
    assert.equal(result.nextSkills[targetDir].demo.mode, 'copy');
    assert.equal(lstatSync(localDir).isSymbolicLink(), false);
    assert.equal(readFileSync(join(localDir, 'SKILL.md'), 'utf8'), SKILL_MD);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('init deduplicates the same untracked skill found in multiple skillTargets while still surfacing adopt conflicts', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-init-dedupe-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const agentsSkills = join(home, '.agents', 'skills');
  const claudeSkills = join(home, '.claude', 'skills');
  mkdirSync(join(agentsSkills, 'dup-skill'), { recursive: true });
  writeFileSync(join(agentsSkills, 'dup-skill', 'SKILL.md'), '---\nname: dup-skill\n---\n# Dup\n', 'utf8');
  mkdirSync(join(claudeSkills, 'dup-skill'), { recursive: true });
  writeFileSync(join(claudeSkills, 'dup-skill', 'SKILL.md'), '---\nname: dup-skill\n---\n# Dup\n', 'utf8');
  mkdirSync(join(agentsSkills, 'other-skill'), { recursive: true });
  writeFileSync(join(agentsSkills, 'other-skill', 'SKILL.md'), '---\nname: other-skill\n---\n# Other\n', 'utf8');
  // Same id with different content in another target still produces an adopt conflict.
  mkdirSync(join(claudeSkills, 'conflict-skill'), { recursive: true });
  writeFileSync(join(claudeSkills, 'conflict-skill', 'SKILL.md'), '---\nname: conflict-skill\n---\n# A\n', 'utf8');
  mkdirSync(join(agentsSkills, 'conflict-skill'), { recursive: true });
  writeFileSync(join(agentsSkills, 'conflict-skill', 'SKILL.md'), '---\nname: conflict-skill\n---\n# B\n', 'utf8');

  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });

  const initOut = await runCli(['init']);
  assert.match(initOut, /Found 3 local skill\(s\) not yet in the sync repo/);
  assert.equal((initOut.match(/dup-skill/g) ?? []).length, 1, 'dup-skill appears once in the init notice');

  const normalized = uniqueUntrackedSkills([
    { id: 'dup-skill', targetDir: agentsSkills },
    { id: 'dup-skill', targetDir: claudeSkills },
    { id: 'other-skill', targetDir: agentsSkills },
  ]);
  assert.deepEqual(normalized.map(s => s.id), ['dup-skill', 'other-skill']);
  assert.deepEqual(normalized[0].targetDirs, [agentsSkills, claudeSkills]);

  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const plan = planAdoption(repo, {
    skillTargets: [agentsSkills, claudeSkills],
    ignoredSkills: [],
    projects: {},
  }, { ledger: { version: 1, skills: {}, extensions: {}, projects: {} } });
  assert.deepEqual(plan.conflicts.map(c => c.id), ['conflict-skill']);
  assert.equal(plan.global.some(g => g.id === 'dup-skill'), true);
  assert.equal(plan.global.some(g => g.id === 'conflict-skill'), false);
});

test('OMP agent-dir extension uses win32 junction, falls back to a managed copy, and prunes safely', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-omp-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const repoDir = join(root, 'repo');
  const extDir = join(repoDir, 'extensions', 'omp', 'dir-ext');
  mkdirSync(extDir, { recursive: true });
  writeFileSync(join(extDir, 'package.json'), JSON.stringify({ name: 'dir-ext', version: '1.0.0' }), 'utf8');
  writeFileSync(join(extDir, 'index.ts'), 'export default () => {};\n', 'utf8');
  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_STATE_HOME: join(root, 'state'),
  });

  // Junction success path
  const junctionApplied = ompProjector.apply(repoDir, { version: 1, extensions: {} }, {
    platform: 'win32',
    linkOps: { createLink: (target, linkPath, opts) => createDirectoryLink(target, linkPath, { platform: opts.platform }) },
  });
  assert.equal(junctionApplied.actions[0].action, 'link-dir');
  const extLink = join(home, '.omp', 'agent', 'extensions', 'dir-ext');
  assert.equal(lstatSync(extLink).isSymbolicLink(), true);
  assert.equal(ompProjector.inspect(repoDir, { extensions: junctionApplied.next }, { platform: 'win32' })[0].status, 'synced');

  // Remove junction and simulate a junction failure -> managed copy fallback
  removeLinkSync(extLink, { platform: 'win32' });
  const copyApplied = ompProjector.apply(repoDir, { version: 1, extensions: {} }, {
    platform: 'win32',
    linkOps: {
      createLink() {
        const err = new Error('operation not permitted');
        err.code = 'EPERM';
        throw err;
      },
    },
  });
  assert.equal(copyApplied.actions[0].action, 'copy-dir');
  assert.equal(copyApplied.actions[0].fallback, 'copy');
  assert.equal(copyApplied.next['dir-ext'].linkMode, 'copy');
  assert.equal(lstatSync(extLink).isDirectory(), true);
  assert.equal(lstatSync(extLink).isSymbolicLink(), false);
  assert.equal(ompProjector.inspect(repoDir, { extensions: { omp: copyApplied.next } }, { platform: 'win32' })[0].status, 'synced');

  // When junction creation works again, the unmodified managed copy upgrades back to a junction.
  const upgraded = ompProjector.apply(repoDir, { version: 1, extensions: { omp: copyApplied.next } }, { platform: 'win32' });
  const upgradeAction = upgraded.actions.find(a => a.id === 'dir-ext');
  assert.equal(upgradeAction.action, 'relink-dir');
  assert.match(upgradeAction.hint, /managed copy replaced with junction/);
  assert.equal(upgraded.next['dir-ext'].linkMode, undefined);
  assert.equal(lstatSync(extLink).isSymbolicLink(), true);
  assert.equal(ompProjector.inspect(repoDir, { extensions: { omp: upgraded.next } }, { platform: 'win32' })[0].status, 'synced');

  // Remove repo extension -> prune removes the managed copy
  rmSync(extDir, { recursive: true, force: true });
  const pruned = ompProjector.apply(repoDir, { version: 1, extensions: { omp: upgraded.next } }, { platform: 'win32' });
  assert.equal(pruned.actions.some(a => a.id === 'dir-ext' && a.action === 'unlink-dir'), true);
  assert.equal(existsSync(extLink), false);
  assert.equal(pruned.next['dir-ext'], undefined);
});

test('remove cleans unmodified Windows managed copies and protects locally modified copies', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-remove-copy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });
  await runCli(['init']);
  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const skillsDir = join(home, '.agents', 'skills');
  const cleanRepo = writeSkill(repo, 'clean-copy', '---\nname: clean-copy\n---\n# Clean\n');
  const keepRepo = writeSkill(repo, 'keep-copy', '---\nname: keep-copy\n---\n# Repo\n');
  const cleanDest = join(skillsDir, 'clean-copy');
  const keepDest = join(skillsDir, 'keep-copy');
  mkdirSync(cleanDest, { recursive: true });
  writeFileSync(join(cleanDest, 'SKILL.md'), '---\nname: clean-copy\n---\n# Clean\n', 'utf8');
  mkdirSync(keepDest, { recursive: true });
  writeFileSync(join(keepDest, 'SKILL.md'), '---\nname: keep-copy\n---\n# Local edit\n', 'utf8');
  saveApplied({
    version: 1,
    skills: {
      [skillsDir]: {
        'clean-copy': { target: cleanRepo, treeHash: directoryHash(cleanRepo), mode: 'copy' },
        'keep-copy': { target: keepRepo, treeHash: directoryHash(keepRepo), mode: 'copy' },
      },
    },
    extensions: {},
    projects: {},
  });

  const statusOut = await runCli(['status']);
  assert.match(statusOut, /1 managed copy/);

  const cleanOut = await runCli(['remove', 'clean-copy']);
  assert.match(cleanOut, /skill\/clean-copy: unlink/);
  assert.equal(existsSync(cleanDest), false);

  const keepOut = await runCli(['remove', 'keep-copy']);
  assert.match(keepOut, /Protected unmanaged local entry/);
  assert.match(keepOut, /locally modified managed copy/);
  assert.equal(readFileSync(join(keepDest, 'SKILL.md'), 'utf8'), '---\nname: keep-copy\n---\n# Local edit\n');
});

test('removeSkill deduplicates aliased skillTargets for both target orders without ENOENT or false ignoredSkills', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-remove-alias-targets-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });
  await runCli(['init']);

  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const canonicalDir = join(home, '.agents', 'skills');
  const aliasDir = join(home, '.claude', 'skills');
  mkdirSync(canonicalDir, { recursive: true });
  mkdirSync(join(home, '.claude'), { recursive: true });
  createFixtureDirLink(canonicalDir, aliasDir);

  for (const scenario of [
    { label: 'canonical-first', targets: [canonicalDir, aliasDir], copyId: 'copy-canon', symId: 'sym-canon', ledgerTarget: canonicalDir },
    { label: 'alias-first', targets: [aliasDir, canonicalDir], copyId: 'copy-alias', symId: 'sym-alias', ledgerTarget: aliasDir },
  ]) {
    const copyContent = `---\nname: ${scenario.copyId}\n---\n# ${scenario.label} copy\n`;
    const symContent = `---\nname: ${scenario.symId}\n---\n# ${scenario.label} sym\n`;
    const copyRepo = writeSkill(repo, scenario.copyId, copyContent);
    const symRepo = writeSkill(repo, scenario.symId, symContent);

    const copyDest = join(canonicalDir, scenario.copyId);
    mkdirSync(copyDest, { recursive: true });
    writeFileSync(join(copyDest, 'SKILL.md'), copyContent, 'utf8');

    const symDest = join(canonicalDir, scenario.symId);
    createFixtureDirLink(symRepo, symDest);

    const cfg = loadConfig();
    saveConfig({ ...cfg, skillTargets: scenario.targets, ignoredSkills: [] });
    saveApplied({
      version: 1,
      skills: {
        [canonicalDir]: {
          [scenario.copyId]: { target: copyRepo, treeHash: directoryHash(copyRepo), mode: 'copy' },
          [scenario.symId]: { target: symRepo, treeHash: directoryHash(symRepo) },
        },
        [aliasDir]: {
          [scenario.copyId]: { target: copyRepo, treeHash: directoryHash(copyRepo), mode: 'copy' },
          [scenario.symId]: { target: symRepo, treeHash: directoryHash(symRepo) },
        },
      },
      extensions: {},
      projects: {},
    });

    const copyOut = await runCli(['remove', scenario.copyId]);
    assert.match(copyOut, new RegExp(`skill/${scenario.copyId}: unlink`), scenario.label);
    assert.doesNotMatch(copyOut, /Protected unmanaged local entry/, scenario.label);
    assert.equal(existsSync(copyDest), false, `${scenario.label} copy local removed`);
    assert.equal(existsSync(copyRepo), false, `${scenario.label} copy repo removed`);

    const symOut = await runCli(['remove', scenario.symId]);
    assert.match(symOut, new RegExp(`skill/${scenario.symId}: unlink`), scenario.label);
    assert.doesNotMatch(symOut, /Protected unmanaged local entry/, scenario.label);
    assert.equal(existsSync(symDest), false, `${scenario.label} sym local removed`);
    assert.equal(existsSync(symRepo), false, `${scenario.label} sym repo removed`);

    const ledgerAfter = loadApplied();
    assert.equal(ledgerAfter.skills[canonicalDir]?.[scenario.copyId], undefined, `${scenario.label} canonical copy ledger cleared`);
    assert.equal(ledgerAfter.skills[aliasDir]?.[scenario.copyId], undefined, `${scenario.label} alias copy ledger cleared`);
    assert.equal(ledgerAfter.skills[canonicalDir]?.[scenario.symId], undefined, `${scenario.label} canonical sym ledger cleared`);
    assert.equal(ledgerAfter.skills[aliasDir]?.[scenario.symId], undefined, `${scenario.label} alias sym ledger cleared`);
    assert.deepEqual(loadConfig().ignoredSkills ?? [], [], `${scenario.label} ignoredSkills clean`);

    // Alias-only ledger entry should still be recognized and cleaned when alias target is listed.
    const aliasOnlyId = `${scenario.copyId}-only`;
    const aliasOnlyContent = `---\nname: ${aliasOnlyId}\n---\n# Alias only\n`;
    const aliasOnlyRepo = writeSkill(repo, aliasOnlyId, aliasOnlyContent);
    const aliasOnlyDest = join(canonicalDir, aliasOnlyId);
    mkdirSync(aliasOnlyDest, { recursive: true });
    writeFileSync(join(aliasOnlyDest, 'SKILL.md'), aliasOnlyContent, 'utf8');
    saveApplied({
      version: 1,
      skills: {
        [scenario.ledgerTarget]: {
          [aliasOnlyId]: { target: aliasOnlyRepo, treeHash: directoryHash(aliasOnlyRepo), mode: 'copy' },
        },
      },
      extensions: {},
      projects: {},
    });
    const aliasOnlyOut = await runCli(['remove', aliasOnlyId]);
    assert.match(aliasOnlyOut, new RegExp(`skill/${aliasOnlyId}: unlink`), `${scenario.label} alias-only`);
    assert.doesNotMatch(aliasOnlyOut, /Protected unmanaged local entry/, `${scenario.label} alias-only`);
    assert.equal(existsSync(aliasOnlyDest), false);
    assert.equal(existsSync(aliasOnlyRepo), false);
    assert.equal(loadApplied().skills[scenario.ledgerTarget]?.[aliasOnlyId], undefined);
    assert.deepEqual(loadConfig().ignoredSkills ?? [], []);
  }
});

test('normalizeLinkTarget, pathKey, and samePath handle Windows extended-length and UNC prefixes', () => {
  assert.equal(
    normalizeLinkTarget('\\\\?\\UNC\\server\\share\\skills\\demo', 'C:\\Users\\me\\.agents\\skills\\demo', { platform: 'win32' }),
    '\\\\server\\share\\skills\\demo',
  );
  assert.equal(
    normalizeLinkTarget('\\??\\UNC\\server\\share\\skills\\demo', '/tmp/skills/demo', { platform: 'win32' }),
    '\\\\server\\share\\skills\\demo',
  );

  assert.equal(pathKey('\\\\?\\C:\\A\\B', { platform: 'win32' }), 'c:\\a\\b');
  assert.equal(pathKey('\\??\\C:\\A\\B\\', { platform: 'win32' }), 'c:\\a\\b');
  assert.equal(pathKey('\\\\?\\UNC\\Server\\Share\\Dir', { platform: 'win32' }), '\\\\server\\share\\dir');
  assert.equal(pathKey('\\??\\UNC\\Server\\Share\\Dir\\', { platform: 'win32' }), '\\\\server\\share\\dir');

  assert.equal(samePath('\\\\?\\C:\\a', 'C:\\a', { platform: 'win32' }), true);
  assert.equal(samePath('\\??\\C:\\A\\B', 'c:/a/b/', { platform: 'win32' }), true);
  assert.equal(samePath('\\\\?\\UNC\\Server\\Share\\a', '\\\\server\\share\\a', { platform: 'win32' }), true);
  assert.equal(samePath('\\??\\UNC\\Server\\Share\\a', '\\\\server\\share\\a', { platform: 'win32' }), true);
  assert.equal(samePath('\\\\?\\C:\\a', 'C:\\b', { platform: 'win32' }), false);
});

test('isLinkUnavailableError strictly respects explicit non-allowlisted error codes', () => {
  const deceptiveMessages = [
    'path /tmp/privilege/skill busy',
    'unsupported volume name',
    'feature not supported check failed',
    'operation not permitted by lock holder',
    'permission denied in message text',
  ];
  for (const code of ['EBUSY', 'ENOSPC', 'ENOENT', 'EEXIST']) {
    for (const msg of deceptiveMessages) {
      assert.equal(
        isLinkUnavailableError(Object.assign(new Error(msg), { code })),
        false,
        `${code} with message "${msg}" must not be treated as link-unavailable`,
      );
    }
  }
  for (const code of ['EPERM', 'EACCES', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EINVAL', 'ENOTCAPABLE']) {
    assert.equal(
      isLinkUnavailableError(Object.assign(new Error('opaque error'), { code })),
      true,
      `${code} must be treated as link-unavailable`,
    );
  }
  assert.equal(isLinkUnavailableError(new Error('A required privilege is not held by the client')), true);
  assert.equal(isLinkUnavailableError(new Error('symlink operation unsupported')), true);
  assert.equal(isLinkUnavailableError(new Error('disk full')), false);
});

test('adoptDirectoryAsSymlink and replaceSymlinkAtomic roll back backups even when temp cleanup throws', () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-rollback-')));
  try {
    const repoDir = join(root, 'repo');
    const repoSkill = writeSkill(repoDir, 'demo');

    for (const cleanupCode of ['EBUSY', 'EPERM']) {
      const targetDir = join(root, `adopt-${cleanupCode}`);
      mkdirSync(targetDir, { recursive: true });
      const adoptDir = join(targetDir, 'demo');
      mkdirSync(adoptDir, { recursive: true });
      writeFileSync(join(adoptDir, 'SKILL.md'), SKILL_MD, 'utf8');

      let renameCall = 0;
      assert.throws(() => adoptDirectoryAsSymlink(repoSkill, adoptDir, directoryHash(repoSkill), {
        platform: 'win32',
        renameSync(from, to) {
          renameCall += 1;
          if (renameCall === 2) {
            throw Object.assign(new Error('simulated rename failure'), { code: 'EACCES' });
          }
          return renameSync(from, to);
        },
        removeEntry() {
          throw Object.assign(new Error(`simulated ${cleanupCode}`), { code: cleanupCode });
        },
      }), err => err.code === 'EACCES');

      assert.equal(lstatSync(adoptDir).isDirectory(), true, `${cleanupCode}: original dir restored`);
      assert.equal(lstatSync(adoptDir).isSymbolicLink(), false, `${cleanupCode}: restored entry is real dir`);
      assert.equal(readFileSync(join(adoptDir, 'SKILL.md'), 'utf8'), SKILL_MD, `${cleanupCode}: content intact`);
      assert.equal(
        readdirSync(targetDir).some(n => n.startsWith('.agear-adopt-') && !n.startsWith('.agear-adopt-link-')),
        false,
        `${cleanupCode}: backup dir rolled back`,
      );
    }

    // replaceSymlinkAtomic also restores the previous link if swap fails and temp cleanup throws.
    const replaceDir = join(root, 'replace');
    mkdirSync(replaceDir, { recursive: true });
    const oldTarget = join(root, 'old-target');
    mkdirSync(oldTarget, { recursive: true });
    writeFileSync(join(oldTarget, 'SKILL.md'), '---\nname: demo\n---\n# Old\n', 'utf8');
    const linkPath = join(replaceDir, 'demo');
    createFixtureDirLink(oldTarget, linkPath);

    let replaceRenameCall = 0;
    assert.throws(() => replaceSymlinkAtomic(repoSkill, linkPath, {
      platform: 'win32',
      renameSync(from, to) {
        replaceRenameCall += 1;
        if (replaceRenameCall === 2) {
          throw Object.assign(new Error('simulated swap failure'), { code: 'EACCES' });
        }
        return renameSync(from, to);
      },
      removeEntry() {
        throw Object.assign(new Error('simulated EBUSY'), { code: 'EBUSY' });
      },
    }), err => err.code === 'EACCES');

    assert.equal(lstatSync(linkPath).isSymbolicLink(), true, 'previous link restored');
    assert.equal(
      samePath(normalizeLinkTarget(readlinkSync(linkPath), linkPath, { platform: 'win32' }), oldTarget, { platform: 'win32' }),
      true,
      'previous link target preserved',
    );
    assert.equal(readFileSync(join(oldTarget, 'SKILL.md'), 'utf8'), '---\nname: demo\n---\n# Old\n');
    assert.equal(readdirSync(replaceDir).some(n => n.startsWith('.agear-old-')), false, 'backup link rolled back');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('removeWholeProject removes matching dangling/extended-prefix links safely without touching target contents', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-win-remove-proj-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  withIsolatedEnv(t, {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  });
  await runCli(['init']);

  const repo = join(home, '.local', 'state', 'agear', 'repo');
  const projectName = 'WinProj';
  const localDir = join(root, 'project-local');
  const targetBase = join(localDir, '.agents', 'skills');
  mkdirSync(targetBase, { recursive: true });
  mkdirSync(join(repo, 'projects', projectName, 'skills'), { recursive: true });

  // External target directory to prove live link removal never deletes target contents.
  const externalTarget = join(root, 'external-target');
  mkdirSync(externalTarget, { recursive: true });
  writeFileSync(join(externalTarget, 'keep.txt'), 'keep me', 'utf8');

  const otherTarget = join(root, 'other-target');
  mkdirSync(otherTarget, { recursive: true });
  writeFileSync(join(otherTarget, 'other.txt'), 'stay untouched', 'utf8');

  const danglingDriveLink = join(targetBase, 'dangling-drive');
  const danglingUncLink = join(targetBase, 'dangling-unc');
  const livePrefixedLink = join(targetBase, 'live-prefixed');
  const unmanagedLiveLink = join(targetBase, 'unmanaged-live');
  const unmanagedDanglingLink = join(targetBase, 'unmanaged-dangling');

  let danglingDriveLedgerTarget;
  let unmanagedDanglingLedgerTarget;
  let includeDanglingUnc = true;

  if (process.platform === 'win32') {
    const removedTarget = join(root, 'removed-skill');
    mkdirSync(removedTarget, { recursive: true });
    createFixtureDirLink(removedTarget, danglingDriveLink);
    rmSync(removedTarget, { recursive: true, force: true });
    danglingDriveLedgerTarget = `\\\\?\\${removedTarget.toUpperCase()}`;

    const someoneElseTarget = join(root, 'someone-else-skill');
    mkdirSync(someoneElseTarget, { recursive: true });
    createFixtureDirLink(someoneElseTarget, unmanagedDanglingLink);
    rmSync(someoneElseTarget, { recursive: true, force: true });
    unmanagedDanglingLedgerTarget = join(root, 'expected-other');

    try {
      symlinkSync('\\\\?\\UNC\\server\\share\\skill', danglingUncLink, 'dir');
    } catch (err) {
      if (!isLinkUnavailableError(err)) throw err;
      includeDanglingUnc = false;
      assert.equal(
        linkMatchesTarget(danglingDriveLink, ['\\\\SERVER\\SHARE\\SKILL'], {
          platform: 'win32',
          rawTarget: '\\\\?\\UNC\\server\\share\\skill',
        }),
        true,
      );
    }
  } else {
    symlinkSync('\\\\?\\C:\\Removed\\Skill', danglingDriveLink);
    symlinkSync('\\\\?\\UNC\\server\\share\\skill', danglingUncLink);
    symlinkSync('\\\\?\\C:\\SomeoneElse\\Skill', unmanagedDanglingLink);
    danglingDriveLedgerTarget = 'c:\\removed\\skill';
    unmanagedDanglingLedgerTarget = 'c:\\expected\\other';
  }

  createFixtureDirLink(externalTarget, livePrefixedLink);
  createFixtureDirLink(otherTarget, unmanagedLiveLink);

  const cfg = loadConfig();
  saveConfig({ ...cfg, projects: { [projectName]: localDir } });
  saveApplied({
    version: 1,
    skills: {},
    extensions: {},
    projects: {
      [projectName]: {
        skills: {
          [`${targetBase}:dangling-drive`]: { target: danglingDriveLedgerTarget },
          ...(includeDanglingUnc ? { [`${targetBase}:dangling-unc`]: { target: '\\\\SERVER\\SHARE\\SKILL' } } : {}),
          [`${targetBase}:live-prefixed`]: { target: `\\\\?\\${externalTarget.toUpperCase()}` },
          [`${targetBase}:unmanaged-live`]: { target: 'c:\\expected\\different' },
          [`${targetBase}:unmanaged-dangling`]: { target: unmanagedDanglingLedgerTarget },
        },
        ompExtensions: {},
        files: {},
      },
    },
  });

  const result = removeWholeProject(loadConfig(), projectName, { platform: 'win32' });
  const actionByPath = new Map(result.actions.map(a => [a.path, a.action]));
  assert.equal(actionByPath.get(danglingDriveLink), 'remove');
  if (includeDanglingUnc) {
    assert.equal(actionByPath.get(danglingUncLink), 'remove');
  }
  assert.equal(actionByPath.get(livePrefixedLink), 'remove');
  assert.equal(actionByPath.get(unmanagedLiveLink), 'protected');
  assert.equal(actionByPath.get(unmanagedDanglingLink), 'protected');

  assert.equal(lstatSync(danglingDriveLink, { throwIfNoEntry: false }), undefined);
  if (includeDanglingUnc) {
    assert.equal(lstatSync(danglingUncLink, { throwIfNoEntry: false }), undefined);
  }
  assert.equal(lstatSync(livePrefixedLink, { throwIfNoEntry: false }), undefined);
  assert.equal(readFileSync(join(externalTarget, 'keep.txt'), 'utf8'), 'keep me');
  assert.equal(lstatSync(unmanagedLiveLink).isSymbolicLink(), true);
  assert.equal(readFileSync(join(otherTarget, 'other.txt'), 'utf8'), 'stay untouched');
  assert.equal(lstatSync(unmanagedDanglingLink).isSymbolicLink(), true);
});
