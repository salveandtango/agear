import { AgearError, EXIT_CODES } from './errors.mjs';
import { extractGitHubOwnerRepo, redactGitCredentials } from './git.mjs';

const BRANCH_PROTECTION_RE = /\bGH006\b|protected branch|required pull request|required status check|Changes must be made through a pull request|\bGH013\b|repository rule violations/iu;
const NETWORK_ERROR_RE = /timed out|ETIMEDOUT|Could not resolve host|Failed to connect|Connection refused|Connection closed|Connection reset|Network is unreachable|No route to host|Broken pipe|kex_exchange_identification|Temporary failure in name resolution|SSL certificate problem/iu;
const AUTH_ERROR_RE = /returned error:\s*401\b|HTTP(?:\/\d(?:\.\d)?)?\s+401\b|Authentication failed|Bad credentials|Invalid username or (?:password|token)|Password authentication is not supported|could not read Username|could not read Password|terminal prompts disabled|Permission denied\s*\([^)]*publickey|Host key verification failed|Logon failed/iu;
const PUSH_FORBIDDEN_RE = /returned error:\s*403\b|HTTP(?:\/\d(?:\.\d)?)?\s+403\b|Permission to .* denied|Permission denied|Write access to repository not granted|You are not allowed to push|insufficient permission|\b403\b.*(?:Forbidden|denied|access)/iu;
const FETCH_FORBIDDEN_RE = /returned error:\s*403\b|HTTP(?:\/\d(?:\.\d)?)?\s+403\b|\b403\b.*(?:Forbidden|denied|access|unable to access)|Access denied|Permission to .* denied|Permission denied|You do not have permission/iu;
const NOT_FOUND_RE = /returned error:\s*404\b|HTTP(?:\/\d(?:\.\d)?)?\s+404\b|Repository not found|repository .* not found/iu;

function makeAuthError({ safeRemote, rawStderr, baseDetails, syncMode, pullOnly }) {
  return new AgearError(
    [
      `Git authentication failed while contacting ${safeRemote}.`,
      '  This is a credentials problem, not a repository revocation. Local skills were not changed.',
      '  Next: run `gh auth status` or check your Git credentials, then run `agear sync` again.',
    ].join('\n'),
    {
      exitCode: EXIT_CODES.ACTION_REQUIRED,
      code: 'REMOTE_AUTH_FAILED',
      suppressPrefix: true,
      syncMode,
      pullOnly,
      details: { ...baseDetails, stderr: rawStderr },
      nextActions: [
        { command: 'gh auth status', reason: 'Verify GitHub CLI authentication status' },
        { command: 'agear sync', reason: 'Retry sync after checking Git credentials' },
      ],
    },
  );
}

function makeNotFoundError({ safeRemote, rawStderr, baseDetails, syncMode, pullOnly }) {
  return new AgearError(
    [
      `Repository not found or access removed (404): ${safeRemote}.`,
      '  Agear does not treat a failed fetch as a revocation; local skills were left untouched.',
      '  Next: check the repository URL and your access, then run `agear sync` again.',
    ].join('\n'),
    {
      exitCode: EXIT_CODES.ACTION_REQUIRED,
      code: 'REMOTE_NOT_FOUND',
      suppressPrefix: true,
      syncMode,
      pullOnly,
      details: { ...baseDetails, stderr: rawStderr },
      nextActions: [
        { command: 'agear sync', reason: 'Retry sync after checking repository URL and access' },
      ],
    },
  );
}

/**
 * Classify a Git fetch/push failure into a structured, non-destructive `AgearError`.
 * Raw Git stderr is kept strictly in `details.stderr`, never dumped as the main message.
 */
export function classifyGitRemoteError(error, {
  operation = 'fetch',
  remoteUrl = null,
  remoteName = 'origin',
  branch = 'main',
  headCommit = null,
  syncMode = null,
  pullOnly = false,
} = {}) {
  const safeRemote = redactGitCredentials(remoteUrl || remoteName || 'origin');
  const rawText = [error?.stderr, error?.stdout, error?.message].filter(Boolean).join('\n');
  const rawStderr = redactGitCredentials((error?.stderr || error?.stdout || error?.message || '').trim());
  const isTimeout = error?.code === 'ETIMEDOUT';
  const baseDetails = {
    operation,
    remote: safeRemote,
    branch,
    ...(operation === 'push' ? { commit: headCommit ?? null } : {}),
  };

  if (operation === 'push') {
    const commitLine = headCommit?.sha
      ? `${headCommit.sha}${headCommit.subject ? ` ${headCommit.subject}` : ''}`
      : '(local HEAD)';

    if (BRANCH_PROTECTION_RE.test(rawText)) {
      return new AgearError(
        [
          `Push rejected: the remote branch "${branch}" is protected.`,
          `  Your local commit was kept: ${commitLine}`,
          '  Next:',
          '    1. Switch this machine to read-only: agear config set syncMode read-only',
          '    2. Push your work to a feature branch and open a pull request.',
          '  Repository permissions stay on your Git host; Agear does not manage them.',
        ].join('\n'),
        {
          exitCode: EXIT_CODES.ACTION_REQUIRED,
          code: 'PUSH_PROTECTED',
          suppressPrefix: true,
          syncMode,
          pullOnly,
          details: { ...baseDetails, stderr: rawStderr },
          nextActions: [
            { command: 'agear config set syncMode read-only', reason: 'Switch this machine to read-only sync mode' },
            {
              command: 'git checkout -b <feature-branch> && git push -u origin <feature-branch>',
              reason: 'Push your local commit to a feature branch and open a pull request',
            },
          ],
        },
      );
    }

    if (isTimeout || NETWORK_ERROR_RE.test(rawText)) {
      return new AgearError(
        [
          `Could not reach ${safeRemote} (network error or timeout).`,
          `  Your local commit was kept: ${commitLine}. Local skills were not changed.`,
          '  Next: check your network connection, then run `agear sync` again.',
        ].join('\n'),
        {
          exitCode: EXIT_CODES.ERROR,
          code: 'REMOTE_NETWORK_ERROR',
          suppressPrefix: true,
          syncMode,
          pullOnly,
          details: { ...baseDetails, stderr: rawStderr },
        },
      );
    }

    if (AUTH_ERROR_RE.test(rawText)) {
      return makeAuthError({ safeRemote, rawStderr, baseDetails, syncMode, pullOnly });
    }

    if (PUSH_FORBIDDEN_RE.test(rawText)) {
      return new AgearError(
        [
          `Push rejected: your account cannot write to ${safeRemote}.`,
          `  Your local commit was kept: ${commitLine}`,
          '  Next: ask the repo owner for write access, or switch to read-only:',
          '        agear config set syncMode read-only',
          '  If the branch is protected, push a feature branch and open a pull request instead.',
        ].join('\n'),
        {
          exitCode: EXIT_CODES.ACTION_REQUIRED,
          code: 'PUSH_FORBIDDEN',
          suppressPrefix: true,
          syncMode,
          pullOnly,
          details: { ...baseDetails, stderr: rawStderr },
          nextActions: [
            { command: 'agear config set syncMode read-only', reason: 'Switch this machine to read-only sync mode' },
          ],
        },
      );
    }

    if (NOT_FOUND_RE.test(rawText)) {
      return makeNotFoundError({ safeRemote, rawStderr, baseDetails, syncMode, pullOnly });
    }

    return new AgearError(
      [
        `Push to ${safeRemote} failed.`,
        `  Your local commit was kept: ${commitLine}. Local skills were not changed.`,
        '  Next: check the remote status and try `agear sync` again.',
      ].join('\n'),
      {
        exitCode: EXIT_CODES.ERROR,
        code: 'REMOTE_SYNC_FAILED',
        suppressPrefix: true,
        syncMode,
        pullOnly,
        details: { ...baseDetails, stderr: rawStderr },
      },
    );
  }

  // Fetch operations: check network/timeout first so connection failures never masquerade as 401/403/404.
  if (isTimeout || NETWORK_ERROR_RE.test(rawText)) {
    return new AgearError(
      [
        `Could not reach ${safeRemote} (network error or timeout).`,
        '  Local skills were not changed.',
        '  Next: check your network connection, then run `agear sync` again.',
      ].join('\n'),
      {
        exitCode: EXIT_CODES.ERROR,
        code: 'REMOTE_NETWORK_ERROR',
        suppressPrefix: true,
        syncMode,
        pullOnly,
        details: { ...baseDetails, stderr: rawStderr },
      },
    );
  }

  if (AUTH_ERROR_RE.test(rawText)) {
    return makeAuthError({ safeRemote, rawStderr, baseDetails, syncMode, pullOnly });
  }

  if (FETCH_FORBIDDEN_RE.test(rawText)) {
    const ownerRepo = extractGitHubOwnerRepo(remoteUrl);
    const displayOwnerRepo = ownerRepo || '<owner/repo>';
    return new AgearError(
      [
        `Repository access denied (403): ${safeRemote}.`,
        '  Your account may lack access, or the owner removed it. Local skills were not removed.',
        '  Agear does not treat a failed fetch as a revocation.',
        `  Next: verify access with the repo owner or \`gh repo view ${displayOwnerRepo}\`, then run \`agear sync\` again.`,
      ].join('\n'),
      {
        exitCode: EXIT_CODES.ACTION_REQUIRED,
        code: 'REMOTE_ACCESS_DENIED',
        suppressPrefix: true,
        syncMode,
        pullOnly,
        details: { ...baseDetails, stderr: rawStderr },
        nextActions: [
          ...(ownerRepo
            ? [{ command: `gh repo view ${ownerRepo}`, reason: 'Verify repository access on GitHub' }]
            : []),
          { command: 'agear sync', reason: 'Retry sync after verifying repository access' },
        ],
      },
    );
  }

  if (NOT_FOUND_RE.test(rawText)) {
    return makeNotFoundError({ safeRemote, rawStderr, baseDetails, syncMode, pullOnly });
  }

  return new AgearError(
    [
      `Fetch from ${safeRemote} failed.`,
      '  Local skills were not changed.',
      '  Next: check the remote status and try `agear sync` again.',
    ].join('\n'),
    {
      exitCode: EXIT_CODES.ERROR,
      code: 'REMOTE_SYNC_FAILED',
      suppressPrefix: true,
      syncMode,
      pullOnly,
      details: { ...baseDetails, stderr: rawStderr },
    },
  );
}
