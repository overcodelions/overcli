// Teaches the drawer's shells to say where each command starts and ends.
//
// A terminal is one undivided stream of text: nothing in it says which lines
// were a prompt, a command or its output. The scripts here make bash and zsh
// print an invisible mark at each of those points, and the renderer turns the
// marks into blocks you can select and copy (see renderer/terminalBlocks.ts).
//
// The user's own startup files are never edited or stood in for: the shell is
// started just as before, with something extra in its environment that makes it
// read our script as well.
// Any other shell starts as before, just without blocks.
//
// A mark is `ESC ] 6973 ; <key> ; <kind> [; <text>] BEL`. The key is random
// per terminal and kept out of the environment of anything the shell runs, so
// printing a file someone else wrote can't fake a block whose "copy command"
// differs from what is on screen. Kinds:
//   P;<folder>  the prompt is about to be drawn, in this folder
//   I           the prompt ends here and typing begins
//   X;<command> a command was entered; output follows. No text when the shell
//               can't be sure of it, and the screen is read instead
//   L;<command> bash only: a command ran that the shell gave no warning of
//   D;<status>  the command finished
// A blank line comes before X and after D, which is the room the renderer has to
// set a command apart from its output and from the block before.

import fs from 'node:fs';
import path from 'node:path';

const MARK_ENV = 'OVERCLI_SHELL_MARK';
const INIT_ENV = 'OVERCLI_SHELL_INIT';
const ZDOTDIR_ENV = 'OVERCLI_USER_ZDOTDIR';

/// What bash finds in PROMPT_COMMAND when it starts. It is the only way in that
/// leaves bash a real login shell reading the user's files as it always has,
/// and it carries through a profile that replaces the shell with a wrapper
/// that starts another (Kiro's does). A profile that overwrites PROMPT_COMMAND
/// outright drops it, and that shell has no blocks. So does one that makes it a
/// list, as systemd's does on newer Linux, before starting such a wrapper: a
/// list can't be passed on in the environment.
const BASH_ENTRY = `eval "\${${INIT_ENV}-}"`;

/// Runs at the first prompt, after the user's own files.
///
/// The DEBUG trap is what tells us a command is starting: macOS still ships
/// bash 3.2, which has no PS0. The trap fires for every simple command, the
/// ones in PROMPT_COMMAND included, so it only counts the first after a prompt.
/// Marks go to /dev/tty because the trap can fire with the command's own
/// redirection already in place (`{ …; } > file`).
const BASH_SCRIPT = `
__overcli_key=\${${MARK_ENV}-}
unset ${MARK_ENV} ${INIT_ENV}
__overcli_entry='${BASH_ENTRY}'
__overcli_ready=
__overcli_number=
__overcli_first=
__overcli_ran=
__overcli_installing=

__overcli_mark() {
  builtin printf '\\033]6973;%s;%s\\007' "$__overcli_key" "$1" 2>/dev/null >/dev/tty
}

# Sets __overcli_last_number and __overcli_last_text from the newest history entry.
__overcli_history() {
  local entry pattern='^ *([0-9]+)[* ] (.*)$'
  entry=$(HISTTIMEFORMAT= builtin history 1)
  __overcli_last_number= __overcli_last_text=
  if [[ $entry =~ $pattern ]]; then
    __overcli_last_number=\${BASH_REMATCH[1]}
    __overcli_last_text=\${BASH_REMATCH[2]}
    __overcli_last_text=\${__overcli_last_text//\\\\/\\\\\\\\}
    __overcli_last_text=\${__overcli_last_text//$'\\n'/\\\\n}
    __overcli_last_text=\${__overcli_last_text//$'\\t'/\\\\t}
    __overcli_last_text=\${__overcli_last_text//[[:cntrl:]]/}
  fi
}

# A command was just entered.
__overcli_entered() {
  __overcli_ready=
  __overcli_ran=1
  __overcli_history
  builtin printf '\\n' 2>/dev/null >/dev/tty
  # An unchanged number is a repeat that ignoredups dropped, or a command kept
  # out of history on purpose. Only the first is safe to report as typed.
  if [[ $__overcli_last_number == "$__overcli_number" && ( -n \${HISTIGNORE-} || \${HISTCONTROL-} == *ignore[sb]* ) ]]; then
    __overcli_mark X
  else
    __overcli_mark "X;$__overcli_last_text"
  fi
}

# Whatever was running has finished, with the status given.
__overcli_finished() {
  # Still waiting for a command, yet history moved on: one ran without the
  # trap firing, as ( … ) does.
  if [[ -n $__overcli_ready ]]; then
    __overcli_history
    if [[ $__overcli_last_number != "$__overcli_number" ]]; then
      __overcli_mark "L;$__overcli_last_text"
      __overcli_ran=1
    fi
  fi
  __overcli_ready=
  __overcli_mark "D;$1"
  # Not after clear, which would leave the prompt one line down.
  if [[ -n $__overcli_ran && $__overcli_last_text != clear && $__overcli_last_text != reset ]]; then
    builtin printf '\\n' 2>/dev/null >/dev/tty
  fi
  __overcli_ran=
}

# The prompt is next.
__overcli_prompt() {
  __overcli_first=
  # bash-preexec calls this while it installs. The rest of that PROMPT_COMMAND
  # is still to run, and isn't typed.
  [[ -n $__overcli_installing ]] && __overcli_first=$__overcli_setup
  __overcli_installing=
  __overcli_history
  __overcli_number=$__overcli_last_number
  case $PS1 in
    *"]6973;"*) ;;
    *) PS1="$PS1\\\\[\\\\e]6973;$__overcli_key;I\\\\a\\\\]" ;;
  esac
  local folder=\${PWD##*/}
  [[ $PWD == "$HOME" ]] && folder='~'
  folder=\${folder//\\\\/\\\\\\\\}
  __overcli_mark "P;\${folder//[[:cntrl:]]/}"
}

__overcli_debug() {
  [[ -n $__overcli_ready && -z \${COMP_LINE+x} && -z \${READLINE_LINE+x} ]] || return 0
  [[ $BASH_COMMAND == __overcli_start ]] && return 0
  # Taken for a typed command that happens to match, it is still picked up
  # when it finishes.
  [[ -n $__overcli_first && $__overcli_first == *"$BASH_COMMAND"* ]] && return 0
  __overcli_entered
  return 0
}

__overcli_start() {
  local status=$?
  __overcli_finished $status
  return $status
}

__overcli_end() {
  local status=$?
  # Something appended after us would look like a typed command, so sit this
  # prompt out and be last again on the next one.
  if [[ \${#PROMPT_COMMAND[@]} -le 1 && $PROMPT_COMMAND == *$'\\n__overcli_end' ]]; then
    __overcli_ready=1
  fi
  __overcli_wrap
  __overcli_prompt
  return $status
}

# The same two moments, for bash-preexec to call.
__overcli_precmd() {
  local status=$?
  __overcli_finished $status
  __overcli_prompt
  __overcli_ready=1
  return $status
}

__overcli_preexec() {
  [[ -n $__overcli_first && $__overcli_first == *"$BASH_COMMAND"* ]] && return 0
  [[ -n $__overcli_ready ]] && __overcli_entered
  return 0
}

# Puts our two halves either side of whatever PROMPT_COMMAND holds now.
__overcli_wrap() {
  local body= part
  if [[ \${#PROMPT_COMMAND[@]} -le 1 && $PROMPT_COMMAND == $'__overcli_start\\n'*$'\\n__overcli_end' ]]; then
    return 0
  fi
  for part in "\${PROMPT_COMMAND[@]}"; do
    part=\${part//__overcli_start/:}
    part=\${part//__overcli_end/:}
    part=\${part//"$__overcli_entry"/:}
    body=$body$part$'\\n'
  done
  unset PROMPT_COMMAND
  PROMPT_COMMAND=$'__overcli_start\\n'$body'__overcli_end'
}

if [[ -z $__overcli_key ]]; then
  :
elif declare -F __bp_preexec_invoke_exec >/dev/null; then
  # bash-preexec, which many tools bundle (Kiro, iTerm2, Atuin). It takes the
  # DEBUG trap for itself at the first prompt and stops working if anything
  # follows it in PROMPT_COMMAND, so join its lists rather than compete.
  # Its trap is handed $_, which is empty after a pipeline. Kiro's hook fails on
  # that, before ours is reached, so never let it see an empty one.
  __overcli_rest=$(declare -f __bp_preexec_invoke_exec)
  eval "__overcli_bp_preexec\${__overcli_rest#__bp_preexec_invoke_exec}"
  # Newer bash runs PROMPT_COMMAND as a list, and systemd adds an entry of its
  # own. That runs after bash-preexec's, which would take it for a typed command
  # and miss the real one.
  __bp_preexec_invoke_exec() {
    local entry
    for entry in "\${PROMPT_COMMAND[@]:1}"; do
      [[ $BASH_COMMAND == "$entry" ]] && return 0
    done
    __overcli_bp_preexec "\${1:-:}"
  }
  # A profile that loads it twice runs its installer twice, and the second run
  # clears the trap, then stops at "already installed" without setting it again.
  if declare -F __bp_install >/dev/null; then
    __overcli_rest=$(declare -f __bp_install)
    eval "__overcli_bp_install\${__overcli_rest#__bp_install}"
    __overcli_setup="\${PROMPT_COMMAND[*]}"
    __bp_install() {
      __overcli_installing=1
      if ! __overcli_bp_install; then
        __overcli_installing=
        __bp_interactive_mode
        # Last: from here on the trap sees everything, this function included.
        trap '__bp_preexec_invoke_exec "$_"' DEBUG
      fi
    }
  fi
  unset __overcli_rest
  precmd_functions+=(__overcli_precmd)
  preexec_functions+=(__overcli_preexec)
  PROMPT_COMMAND=\${PROMPT_COMMAND//"$__overcli_entry"/:}
  export -n PROMPT_COMMAND
  # Already installed means it has been past its list for this prompt.
  if [[ \${PROMPT_COMMAND[*]} == *__bp_precmd_invoke_cmd* ]]; then
    __overcli_prompt
    __overcli_ready=1
  fi
else
  __overcli_rest="\${PROMPT_COMMAND[*]}"
  __overcli_wrap
  # Keep a DEBUG trap the user's files set; ours runs ahead of it. It is read
  # before this file is loaded, because bash hides it from a sourced one.
  if [[ -n $__overcli_trap ]]; then
    eval "__overcli_trap=($__overcli_trap)"
    __overcli_trap=\${__overcli_trap[2]}
  fi
  trap '__overcli_debug "$_"'$'\\n'"$__overcli_trap" DEBUG
  __overcli_prompt
  # What is left of this PROMPT_COMMAND still has to run before the prompt.
  [[ $__overcli_rest == "$__overcli_entry" ]] || __overcli_first=$__overcli_rest
  unset __overcli_trap __overcli_rest
  # Last, because from here on the next command to run counts as typed.
  __overcli_ready=1
fi
`;

/// Read first because ZDOTDIR points here. It hands ZDOTDIR straight back, so
/// zsh goes on to the user's own .zprofile, .zshrc and .zlogin by itself.
const ZSH_SCRIPT = `
if [[ -n "\${${ZDOTDIR_ENV}+x}" ]]; then
  export ZDOTDIR="$${ZDOTDIR_ENV}"
  unset ${ZDOTDIR_ENV}
else
  unset ZDOTDIR
fi
typeset -g __overcli_ran=
typeset -g __overcli_key="\${${MARK_ENV}-}"
unset ${MARK_ENV}
[[ -r "\${ZDOTDIR-$HOME}/.zshenv" ]] && . "\${ZDOTDIR-$HOME}/.zshenv"

if [[ -o interactive && -n "$__overcli_key" ]]; then
  __overcli_mark() {
    builtin printf '\\033]6973;%s;%s\\007' "$__overcli_key" "$1"
  }
  __overcli_precmd() {
    local code=$?
    emulate -L zsh
    __overcli_mark "D;$code"
    # Not after clear, which would leave the prompt one line down.
    [[ -n "$__overcli_ran" && "$__overcli_ran" != (clear|reset) ]] && builtin printf '\\n'
    __overcli_ran=
    local folder="\${PWD##*/}"
    [[ "$PWD" == "$HOME" ]] && folder='~'
    folder="\${folder//\\\\/\\\\\\\\}"
    __overcli_mark "P;\${folder//[[:cntrl:]]/}"
  }
  # Last, after a theme has rebuilt the prompt.
  __overcli_prompt_end() {
    [[ "$PROMPT" == *"]6973;"* ]] || PROMPT="$PROMPT"$'%{\\e]6973;'"$__overcli_key"$';I\\a%}'
  }
  __overcli_preexec() {
    emulate -L zsh
    local text="\${1:-$3}"
    text="\${text//\\\\/\\\\\\\\}"
    text="\${text//$'\\n'/\\\\n}"
    text="\${text//$'\\t'/\\\\t}"
    text="\${text//[[:cntrl:]]/}"
    __overcli_ran="\${text:-?}"
    builtin printf '\\n'
    __overcli_mark "X;$text"
  }
  typeset -ga precmd_functions preexec_functions
  precmd_functions=(__overcli_precmd $precmd_functions __overcli_prompt_end)
  preexec_functions=(__overcli_preexec $preexec_functions)
fi
`;

/// Written out rather than read from the app: a shell can't open a file
/// inside the packaged app's archive.
export function writeShellIntegration(dir: string): void {
  fs.mkdirSync(path.join(dir, 'zsh'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dir, 'init.bash'), BASH_SCRIPT, { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'zsh', '.zshenv'), ZSH_SCRIPT, { mode: 0o600 });
}

/// The environment to start `shell` in so it prints marks, or null for one we
/// have no script for, which is then started the ordinary way.
export function markedEnvironment(
  shell: string,
  base: Record<string, string>,
  opts: { dir: string; key: string; platform: NodeJS.Platform },
): Record<string, string> | null {
  if (opts.platform === 'win32') return null;
  const env: Record<string, string> = { ...base, [MARK_ENV]: opts.key };
  if (shell === 'bash') {
    const script = `'${path.join(opts.dir, 'init.bash').replace(/'/g, `'\\''`)}'`;
    env[INIT_ENV] = `__overcli_trap=$(trap -p DEBUG); . ${script}`;
    env.PROMPT_COMMAND = base.PROMPT_COMMAND ? `${BASH_ENTRY}\n${base.PROMPT_COMMAND}` : BASH_ENTRY;
    return env;
  }
  if (shell === 'zsh') {
    if (base.ZDOTDIR !== undefined) env[ZDOTDIR_ENV] = base.ZDOTDIR;
    env.ZDOTDIR = path.join(opts.dir, 'zsh');
    return env;
  }
  return null;
}
