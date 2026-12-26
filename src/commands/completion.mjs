/**
 * Shell completion support for agear.
 * Generates completion scripts for bash, zsh, and fish.
 * The `__complete` subcommand is the backend protocol used by the generated scripts.
 */

export const SUPPORTED_COMPLETION_SHELLS = Object.freeze(['bash', 'zsh', 'fish']);

/**
 * Generate a shell completion script for the given shell.
 * Returns the script text, or null for unsupported shells.
 */
export function generateCompletionScript(shell) {
  if (shell === 'bash') {
    return `# agear bash completion
_agear_completions() {
  local cur="\${COMP_WORDS[COMP_CWORD]}"
  local completions
  completions=$(agear __complete "\${COMP_WORDS[@]:1}" 2>/dev/null)
  COMPREPLY=($(compgen -W "\${completions}" -- "\${cur}"))
  return 0
}
complete -F _agear_completions agear
`;
  }
  if (shell === 'zsh') {
    return `#agEAr zsh completion
#compdef agear
_agear() {
  local -a completions
  completions=\${(@f)"$(agear __complete "\${words[2,-1]}" 2>/dev/null)"}
  _describe 'agEAr completions' completions
}
_agear "$@"
`;
  }
  if (shell === 'fish') {
    return `# agear fish completion
function _agear_completions
  set -l tokens (commandline -opc)
  set -l current (commandline -ct)
  agear __complete $tokens[2..-1] 2>/dev/null | string match -r "$current*"
end
complete -c agear -a '(_agear_completions)' -f
`;
  }
  return null;
}

/**
 * Run the completion backend protocol.
 * Parses args and outputs completion suggestions for the given command line.
 * This is called by the generated shell scripts via `agear __complete`.
 */
export function runCompletion(args, opts = {}) {
  const { stdout = process.stdout } = opts;

  // The first argument is the command being completed.
  // For now, output a static list of top-level commands.
  // In a full implementation, this would parse the command line and
  // output context-aware suggestions.
  const commands = [
    'init', 'sync', 'status', 'doctor', 'list', 'project',
    'update', 'upgrade', 'ignore', 'import', 'config', 'env',
    'help', 'completion',
  ];

  const lastArg = args[args.length - 1] ?? '';
  const matches = commands.filter(cmd => cmd.startsWith(lastArg));

  stdout.write(matches.join('\n'));
  return { exitCode: 0, matches };
}