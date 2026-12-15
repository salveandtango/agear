import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runCli } from '../src/cli.mjs';
import { runGit } from '../src/core/git.mjs';
import { formatOnboardingNotices, inspectOnboarding } from '../src/core/onboarding.mjs';

function withIsolatedEnv(t, overrides) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGENT_SYNC_REPO', 'AGENT_SYNC_SKILLS_DIR', 'AGENT_SYNC_SECRETS_FILE',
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

function baseMachineEnv(home) {
  return {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    OMP_BIN: '/nonexistent/omp',
    PI_BIN: '/nonexistent/pi',
    DSH_BIN: '/nonexistent/dsh',
    CODEX_BIN: '/nonexistent/codex',
    OPENCODE_BIN: '/nonexistent/opencode',
  };
}

test('onboarding radar detects unenabled agent skillTargets in init and status and clears once enabled', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-radar-targets-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  mkdirSync(join(home, '.claude'), { recursive: true });
  mkdirSync(join(home, '.openclaw'), { recursive: true });

  withIsolatedEnv(t, baseMachineEnv(home));

  // 1. Both claude and openclaw exist on disk but are not enabled in default skillTargets
  const initOut = await runCli(['init']);
  assert.match(initOut, /claude/);
  assert.match(initOut, /openclaw/);
  assert.match(initOut, /agear config set skillTargets \+claude/);
  assert.match(initOut, /agear config set skillTargets \+openclaw/);
  assert.match(initOut, /agear config set skillTargets all-detected/);

  const status1 = await runCli(['status', '--no-fetch']);
  assert.match(status1, /agear config set skillTargets \+claude/);
  assert.match(status1, /agear config set skillTargets \+openclaw/);
  assert.match(status1, /all-detected/);

  // 2. Enabling +claude removes claude from the radar while openclaw stays flagged
  await runCli(['config', 'set', 'skillTargets', '+claude']);
  const status2 = await runCli(['status', '--no-fetch']);
  assert.doesNotMatch(status2, /agear config set skillTargets \+claude/);
  assert.match(status2, /agear config set skillTargets \+openclaw/);

  // 3. Enabling all-detected clears the target radar completely
  await runCli(['config', 'set', 'skillTargets', 'all-detected']);
  await runCli(['sync']);
  const status3 = await runCli(['status', '--no-fetch']);
  assert.doesNotMatch(status3, /Onboarding radar/);
  assert.doesNotMatch(status3, /not enabled in skillTargets/i);
  assert.doesNotMatch(status3, /agear config set skillTargets/);
  assert.match(status3, /Everything is synced and projected/);

  const initReused = await runCli(['init']);
  assert.doesNotMatch(initReused, /agear config set skillTargets/);
});

async function asMachine(overrides, fn) {
  const keys = [
    'HOME', 'XDG_CONFIG_HOME', 'XDG_STATE_HOME',
    'AGEAR_REPO', 'AGEAR_SKILLS_DIR', 'AGEAR_SECRETS_FILE',
    'AGENT_SYNC_REPO', 'AGENT_SYNC_SKILLS_DIR', 'AGENT_SYNC_SECRETS_FILE',
    'PI_CODING_AGENT_DIR', 'DSH_HOME', 'CODEX_HOME', 'OPENCODE_CONFIG_DIR',
    'OMP_BIN', 'PI_BIN', 'DSH_BIN', 'CODEX_BIN', 'OPENCODE_BIN',
  ];
  const prev = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  for (const k of keys) {
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('onboarding radar lists unbound repo projects across init (post-clone), status, and apply until bound', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-radar-projects-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const homeA = join(root, 'machine-a');
  const homeB = join(root, 'machine-b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });

  // Machine A seeds two projects in repo and pushes
  await asMachine(baseMachineEnv(homeA), async () => {
    await runCli(['init', remote]);
    const repoA = join(homeA, '.local', 'state', 'agear', 'repo');
    mkdirSync(join(repoA, 'projects', 'alpha', 'skills', 's-alpha'), { recursive: true });
    writeFileSync(join(repoA, 'projects', 'alpha', 'skills', 's-alpha', 'SKILL.md'), '---\nname: s-alpha\n---\n# Alpha\n');
    mkdirSync(join(repoA, 'projects', 'beta', 'files'), { recursive: true });
    writeFileSync(join(repoA, 'projects', 'beta', 'files', 'AGENTS.md'), '# Beta\n');
    await runCli(['sync']);
  });

  // Machine B clones and sees both unbound projects in init, status, and apply
  await asMachine(baseMachineEnv(homeB), async () => {
    const initOut = await runCli(['init', remote]);
    assert.match(initOut, /Workspace cloned/);
    assert.match(initOut, /alpha/);
    assert.match(initOut, /beta/);
    assert.match(initOut, /agear project bind .*<local-dir>/);

    const status1 = await runCli(['status', '--no-fetch']);
    assert.match(status1, /alpha/);
    assert.match(status1, /beta/);
    assert.match(status1, /agear project bind .*<local-dir>/);

    const apply1 = await runCli(['apply']);
    assert.match(apply1, /Tips & Next steps/);
    assert.match(apply1, /alpha/);
    assert.match(apply1, /beta/);
    assert.match(apply1, /agear project bind .*<local-dir>/);

    // Bind alpha only -> beta remains with exact `agear project bind beta <local-dir>`
    const localAlpha = join(root, 'local-alpha');
    const localBeta = join(root, 'local-beta');
    mkdirSync(localAlpha, { recursive: true });
    mkdirSync(localBeta, { recursive: true });
    await runCli(['project', 'bind', 'alpha', localAlpha]);
    await runCli(['apply']);

    const status2 = await runCli(['status', '--no-fetch']);
    assert.doesNotMatch(status2, /Unbound repo project\(s\).*alpha/);
    assert.match(status2, /Unbound repo project\(s\) \(1\): beta/);
    assert.match(status2, /agear project bind beta <local-dir>/);

    const apply2 = await runCli(['apply']);
    assert.match(apply2, /Unbound repo project\(s\) \(1\): beta/);
    assert.match(apply2, /agear project bind beta <local-dir>/);

    // Bind beta -> unbound project radar clears everywhere
    await runCli(['project', 'bind', 'beta', localBeta]);
    const apply3 = await runCli(['apply']);
    assert.doesNotMatch(apply3, /Unbound repo project/);
    assert.doesNotMatch(apply3, /agear project bind/);

    const status3 = await runCli(['status', '--no-fetch']);
    assert.doesNotMatch(status3, /Unbound repo project/);
    assert.doesNotMatch(status3, /Onboarding radar/);
    assert.match(status3, /Everything is synced and projected/);

    const initReused = await runCli(['init']);
    assert.doesNotMatch(initReused, /Unbound repo project/);
  });
});

test('onboarding radar flags missing required global and bound-project env profiles without leaking secrets', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-radar-env-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const remote = join(root, 'remote.git');
  runGit(['init', '--bare', '-b', 'main', remote]);

  const homeA = join(root, 'machine-a');
  const homeB = join(root, 'machine-b');
  mkdirSync(homeA, { recursive: true });
  mkdirSync(homeB, { recursive: true });

  // Machine A commits global + project env-profiles.json and pushes
  await asMachine(baseMachineEnv(homeA), async () => {
    await runCli(['init', remote]);
    const repoA = join(homeA, '.local', 'state', 'agear', 'repo');
    writeFileSync(join(repoA, 'env-profiles.json'), JSON.stringify({
      version: 1,
      profiles: {
        'mail-imap': {
          description: 'Mailbox credentials',
          vars: [
            { key: 'RADAR_MAIL_USER', secret: false, required: true },
            { key: 'RADAR_MAIL_PASS', secret: true, required: true },
          ],
        },
        'opt-only': {
          description: 'Optional only profile',
          vars: [
            { key: 'RADAR_OPTIONAL_NOTE', secret: false, required: false },
          ],
        },
      },
    }, null, 2));

    mkdirSync(join(repoA, 'projects', 'proj-a'), { recursive: true });
    writeFileSync(join(repoA, 'projects', 'proj-a', 'env-profiles.json'), JSON.stringify({
      version: 1,
      profiles: {
        'proj-a-creds': {
          vars: [
            { key: 'RADAR_PROJA_TOKEN', secret: true, required: true },
          ],
        },
      },
    }, null, 2));

    mkdirSync(join(repoA, 'projects', 'proj-b'), { recursive: true });
    writeFileSync(join(repoA, 'projects', 'proj-b', 'env-profiles.json'), JSON.stringify({
      version: 1,
      profiles: {
        'proj-b-creds': {
          vars: [
            { key: 'RADAR_PROJB_TOKEN', secret: true, required: true },
          ],
        },
      },
    }, null, 2));

    await runCli(['sync']);
  });

  // Machine B clones with isolated injectable secretsFile & env
  await asMachine(baseMachineEnv(homeB), async () => {
    const secretsFile = join(root, 'isolated-secrets.env');
    const deps = { secretsFile, env: {} };

    // Before binding proj-a/proj-b, only global `mail-imap` is flagged (opt-only and unbound projects are not)
    const initOut = await runCli(['init', remote], deps);
    assert.match(initOut, /mail-imap/);
    assert.match(initOut, /2\/2/);
    assert.match(initOut, /agear env setup mail-imap/);
    assert.doesNotMatch(initOut, /opt-only/);
    assert.doesNotMatch(initOut, /proj-a-creds/);
    assert.doesNotMatch(initOut, /proj-b-creds/);

    const status1 = await runCli(['status', '--no-fetch'], deps);
    assert.match(status1, /1 profile\(s\), 2 var\(s\)/);
    assert.match(status1, /mail-imap.*2\/2/);
    assert.match(status1, /agear env setup mail-imap/);
    assert.doesNotMatch(status1, /proj-a-creds/);

    const apply1 = await runCli(['apply'], deps);
    assert.match(apply1, /1 profile\(s\), 2 var\(s\)/);
    assert.match(apply1, /agear env setup mail-imap/);
    assert.doesNotMatch(apply1, /proj-a-creds/);

    // Bind proj-a -> now proj-a-creds is also flagged (proj-b-creds stays ignored while unbound)
    const localProjA = join(root, 'local-proj-a');
    mkdirSync(localProjA, { recursive: true });
    await runCli(['project', 'bind', 'proj-a', localProjA]);

    const status2 = await runCli(['status', '--no-fetch'], deps);
    assert.match(status2, /2 profile\(s\), 3 var\(s\)/);
    assert.match(status2, /agear env setup mail-imap/);
    assert.match(status2, /agear env setup proj-a-creds/);
    assert.doesNotMatch(status2, /proj-b-creds/);

    const apply2 = await runCli(['apply'], deps);
    assert.match(apply2, /2 profile\(s\), 3 var\(s\)/);
    assert.match(apply2, /agear env setup mail-imap/);
    assert.match(apply2, /agear env setup proj-a-creds/);

    // Configure mail-imap (one via env dep, one secret via secretsFile) -> mail-imap clears, secrets never leak
    const secretA = 'top-secret-token-never-print-987';
    const secretB = 'proja-secret-never-print-555';
    await runCli(['env', 'set', 'RADAR_MAIL_PASS', '--stdin'], { ...deps, stdinText: `${secretA}\n` });
    const partialDeps = { secretsFile, env: { RADAR_MAIL_USER: 'alice@example.com' } };

    const status3 = await runCli(['status', '--no-fetch'], partialDeps);
    assert.doesNotMatch(status3, /agear env setup mail-imap/);
    assert.match(status3, /1 profile\(s\), 1 var\(s\)/);
    assert.match(status3, /agear env setup proj-a-creds/);
    assert.doesNotMatch(status3, new RegExp(secretA));

    const apply3 = await runCli(['apply'], partialDeps);
    assert.doesNotMatch(apply3, /agear env setup mail-imap/);
    assert.match(apply3, /agear env setup proj-a-creds/);
    assert.doesNotMatch(apply3, new RegExp(secretA));

    // Configure proj-a-creds too -> env profile radar disappears completely, zero secret leakage
    await runCli(['env', 'set', 'RADAR_PROJA_TOKEN', '--stdin'], { ...partialDeps, stdinText: `${secretB}\n` });
    const status4 = await runCli(['status', '--no-fetch'], partialDeps);
    assert.doesNotMatch(status4, /agear env setup/);
    assert.doesNotMatch(status4, /missing required/i);
    assert.doesNotMatch(status4, new RegExp(secretA));
    assert.doesNotMatch(status4, new RegExp(secretB));

    const apply4 = await runCli(['apply'], partialDeps);
    assert.doesNotMatch(apply4, /agear env setup/);
    assert.doesNotMatch(apply4, new RegExp(secretA));
    assert.doesNotMatch(apply4, new RegExp(secretB));

    const initReused = await runCli(['init'], partialDeps);
    assert.doesNotMatch(initReused, /agear env setup/);
    assert.doesNotMatch(initReused, new RegExp(secretA));
    assert.doesNotMatch(initReused, new RegExp(secretB));
  });
});

test('inspectOnboarding handles non-git repoDir cleanly and sync forwards env/secretsFile deps to apply radar', async t => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agear-radar-contract-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const home = join(root, 'home');
  const nonGitRepo = join(root, 'not-a-repo');
  mkdirSync(join(home, '.config', 'opencode'), { recursive: true });
  mkdirSync(join(nonGitRepo, 'projects', 'ignored-proj'), { recursive: true });
  writeFileSync(join(nonGitRepo, 'env-profiles.json'), JSON.stringify({
    version: 1,
    profiles: { p1: { vars: [{ key: 'K1', required: true }] } },
  }));

  await asMachine(baseMachineEnv(home), async () => {
    const radarNonGit = inspectOnboarding(
      { skillTargets: [join(home, '.agents', 'skills')], projects: {} },
      nonGitRepo,
      { env: {}, secretsFile: join(root, 'missing.env') },
    );
    assert.equal(radarNonGit.unenabledTargets.length, 1);
    assert.equal(radarNonGit.unenabledTargets[0].alias, 'opencode');
    assert.deepEqual(radarNonGit.unboundProjects, []);
    assert.deepEqual(radarNonGit.missingEnvProfiles, []);
    assert.equal(radarNonGit.hasNotices, true);

    const formatted = formatOnboardingNotices(radarNonGit).join('\n');
    assert.match(formatted, /agear config set skillTargets \+opencode/);

    // Verify `sync` forwards env/secretsFile deps to `apply` radar without leaking secrets
    await runCli(['init']);
    const repo = join(home, '.local', 'state', 'agear', 'repo');
    writeFileSync(join(repo, 'env-profiles.json'), JSON.stringify({
      version: 1,
      profiles: {
        'svc-cred': {
          vars: [
            { key: 'SVC_USER', secret: false, required: true },
            { key: 'SVC_SECRET', secret: true, required: true },
          ],
        },
      },
    }));

    const secretsFile = join(root, 'sync-secrets.env');
    const syncMissing = await runCli(['sync'], { secretsFile, env: { SVC_USER: 'u1' } });
    assert.match(syncMissing, /svc-cred \[global\] \(missing 1\/2 required\)/);
    assert.match(syncMissing, /agear env setup svc-cred/);

    const secretVal = 'sync-secret-val-42';
    await runCli(['env', 'set', 'SVC_SECRET', '--stdin'], { secretsFile, stdinText: `${secretVal}\n` });
    const syncReady = await runCli(['sync'], { secretsFile, env: { SVC_USER: 'u1' } });
    assert.doesNotMatch(syncReady, /agear env setup svc-cred/);
    assert.doesNotMatch(syncReady, new RegExp(secretVal));
  });
});



