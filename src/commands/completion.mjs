import { AgearError, EXIT_CODES, jsonEnvelope } from '../core/errors.mjs';

export const SUPPORTED_COMPLETION_SHELLS = Object.freeze(['bash', 'zsh', 'fish', 'powershell']);

const INSTALL_HINTS = Object.freeze({
  bash: 'Add `eval "$(agear completion bash)"` to ~/.bashrc (or ~/.bash_profile on macOS).',
  zsh: 'Add `eval "$(agear completion zsh)"` to ~/.zshrc (after `compinit`).',
  fish: 'Run `agear completion fish > ~/.config/fish/completions/agear.fish`.',
  powershell: 'Add `agear completion powershell | Out-String | Invoke-Expression` to $PROFILE.',
});

const BASH_SCRIPT = `# bash completion for agear -*- shell-script -*-
_agear_complete() {
  local IFS=$'\\n'
  local cur_raw="\${COMP_WORDS[COMP_CWORD]:-}"
  local -a merged_words=()
  local new_cword=$COMP_CWORD
  local i w last

  if [[ "\${COMP_WORDBREAKS:-}" == *:* ]]; then
    for (( i = 0; i < \${#COMP_WORDS[@]}; i++ )); do
      w="\${COMP_WORDS[i]}"
      if [[ "$w" == ":" && $i -gt 0 && \${#merged_words[@]} -gt 0 ]]; then
        last=$(( \${#merged_words[@]} - 1 ))
        merged_words[$last]="\${merged_words[$last]}:"
        (( i <= COMP_CWORD )) && new_cword=$(( new_cword - 1 ))
        continue
      fi
      if [[ $i -gt 0 && "\${COMP_WORDS[$(( i - 1 ))]}" == ":" && -n "$w" && \${#merged_words[@]} -gt 0 ]]; then
        last=$(( \${#merged_words[@]} - 1 ))
        if [[ -z "\${COMP_LINE:-}" || "$COMP_LINE" == *"\${merged_words[$last]}\${w}"* ]]; then
          merged_words[$last]="\${merged_words[$last]}\${w}"
          (( i <= COMP_CWORD )) && new_cword=$(( new_cword - 1 ))
          continue
        fi
      fi
      merged_words+=("$w")
    done
  else
    merged_words=("\${COMP_WORDS[@]}")
  fi

  local cur="\${merged_words[$new_cword]:-}"
  local output
  local had_noglob=0
  case $- in
    *f*) had_noglob=1 ;;
  esac
  set -f
  output="$(agear __complete --shell bash --cword "$new_cword" -- "\${merged_words[@]}" 2>/dev/null || true)"

  COMPREPLY=()
  local line val colon_prefix=""
  if [[ "\${COMP_WORDBREAKS:-}" == *:* && "$cur" == *:* ]]; then
    colon_prefix="\${cur%:*}:"
  fi

  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    val="\${line%%$'\\t'*}"
    [[ -z "$val" ]] && continue
    if [[ -n "$colon_prefix" && "$val" == "$colon_prefix"* ]]; then
      if [[ "$cur_raw" == ":" ]]; then
        val=":\${val#"$colon_prefix"}"
      else
        val="\${val#"$colon_prefix"}"
      fi
    fi
    COMPREPLY+=("$val")
  done <<< "$output"

  if (( had_noglob == 0 )); then
    set +f
  fi
}

complete -o default -F _agear_complete agear
`;

const ZSH_SCRIPT = `#compdef agear

_agear() {
  local -a completions
  local output line val desc escaped_val
  local cword=$(( CURRENT - 1 ))

  output="$(agear __complete --shell zsh --cword "$cword" -- "\${words[@]}" 2>/dev/null)" || return 0

  if [[ -n "$output" ]]; then
    while IFS= read -r line; do
      [[ -z "$line" ]] && continue
      if [[ "$line" == *$'\\t'* ]]; then
        val="\${line%%$'\\t'*}"
        desc="\${line#*$'\\t'}"
      else
        val="$line"
        desc=""
      fi
      [[ -z "$val" ]] && continue
      escaped_val="\${val//:/\\\\:}"
      if [[ -n "$desc" ]]; then
        completions+=("\${escaped_val}:\${desc}")
      else
        completions+=("\${escaped_val}")
      fi
    done <<< "$output"
  fi

  if (( \${#completions[@]} > 0 )); then
    _describe -t agear 'agear' completions
  else
    _files
  fi
}

if [ "\${funcstack[1]:-}" = "_agear" ]; then
  _agear "$@"
elif (( \$+functions[compdef] )); then
  compdef _agear agear
fi
`;

const FISH_SCRIPT = `# fish completion for agear

function __agear_complete
  set -l tokens (commandline -opc)
  set -l current (commandline -ct)
  if test (count $current) -eq 0
    set current ""
  end
  set -l cword (count $tokens)
  agear __complete --shell fish --cword $cword -- $tokens $current 2>/dev/null
end

complete -c agear -e
complete -c agear -f -a '(__agear_complete)'
`;

const POWERSHELL_SCRIPT = `# PowerShell completion for agear (Windows PowerShell 5.1 & pwsh 7)
Register-ArgumentCompleter -Native -CommandName agear -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)

  $words = [System.Collections.Generic.List[string]]::new()
  $cword = -1
  $elements = $commandAst.CommandElements

  for ($i = 0; $i -lt $elements.Count; $i++) {
    $el = $elements[$i]
    if ($el -is [System.Management.Automation.Language.StringConstantExpressionAst]) {
      $words.Add([string]$el.Value)
    } else {
      $words.Add([string]$el.Extent.Text)
    }
    if ($cursorPosition -ge $el.Extent.StartOffset -and $cursorPosition -le $el.Extent.EndOffset) {
      $cword = $i
    }
  }

  if ($cword -lt 0) {
    $cword = $words.Count
    if (-not [string]::IsNullOrEmpty($wordToComplete)) {
      $words.Add([string]$wordToComplete)
    } else {
      $words.Add('')
    }
  }

  $invokeArgs = @('__complete', '--shell', 'powershell', '--cword', "$cword", '--') + $words.ToArray()
  $lines = @(& agear @invokeArgs 2>$null)
  if (-not $lines -or $lines.Count -eq 0) {
    return
  }

  foreach ($line in $lines) {
    if ([string]::IsNullOrEmpty($line)) {
      continue
    }
    $parts = $line -split "\`t", 2
    $val = $parts[0]
    if ([string]::IsNullOrEmpty($val)) {
      continue
    }
    $desc = if ($parts.Count -gt 1) { $parts[1] } else { '' }
    $toolTip = if ([string]::IsNullOrWhiteSpace($desc)) { $val } else { $desc }
    $completionText = if ($val -match "[\\s'&|;()<>]") {
      "'" + ($val -replace "'", "''") + "'"
    } else {
      $val
    }
    [System.Management.Automation.CompletionResult]::new($completionText, $val, 'ParameterValue', $toolTip)
  }
}
`;

const SCRIPTS = Object.freeze({
  bash: BASH_SCRIPT,
  zsh: ZSH_SCRIPT,
  fish: FISH_SCRIPT,
  powershell: POWERSHELL_SCRIPT,
});

function normalizeShell(shell) {
  const normalized = String(shell ?? '').trim().toLowerCase();
  if (!normalized || !SUPPORTED_COMPLETION_SHELLS.includes(normalized)) {
    const label = normalized ? `Unsupported shell "${normalized}".` : 'Missing shell argument.';
    throw new AgearError(
      `${label} Expected one of: ${SUPPORTED_COMPLETION_SHELLS.join(', ')}.`,
      {
        exitCode: EXIT_CODES.ERROR,
        code: 'INVALID_SHELL',
      },
    );
  }
  return normalized;
}

export function generateCompletionScript(shell) {
  const normalized = normalizeShell(shell);
  return SCRIPTS[normalized];
}

export function getCompletionInstallHint(shell) {
  const normalized = normalizeShell(shell);
  return INSTALL_HINTS[normalized];
}

export function runCompletion(args = [], opts = {}) {
  if (!Array.isArray(args) || args.length === 0) {
    normalizeShell('');
  }
  if (args.length > 1) {
    throw new AgearError(
      `Unexpected extra argument "${args[1]}". Usage: agear completion <${SUPPORTED_COMPLETION_SHELLS.join('|')}>`,
      {
        exitCode: EXIT_CODES.ERROR,
        code: 'INVALID_ARGS',
      },
    );
  }
  const shell = normalizeShell(args[0]);
  const script = SCRIPTS[shell];
  const installHint = INSTALL_HINTS[shell];
  if (opts.json) {
    const payload = jsonEnvelope({
      shell,
      script,
      install_hint: installHint,
    });
    return {
      text: JSON.stringify(payload, null, 2),
      exitCode: EXIT_CODES.OK,
      shell,
      script,
      install_hint: installHint,
    };
  }
  return {
    text: script.replace(/\n$/u, ''),
    exitCode: EXIT_CODES.OK,
    shell,
    script,
    install_hint: installHint,
  };
}
