# Git-aware, low-latency bash prompt for rarefyU base-lab containers.
# Sourced by /etc/bash.bashrc and /etc/profile.d so it applies to both new
# and existing persistent home volumes without being overwritten by ~/.bashrc.

[[ -n "${BASH_VERSION:-}" && $- == *i* ]] || return 0
[[ -n "${LAB_PROMPT_DISABLE:-}" ]] && return 0

__lab_prompt_escape() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\$/\\$}"
  s="${s//\`/\\\`}"
  __LAB_ESCAPED="$s"
}

__lab_prompt_short_pwd() {
  local path="$PWD"
  if [[ -n "${HOME:-}" ]]; then
    if [[ "$path" == "$HOME" ]]; then
      path="~"
    elif [[ "$path" == "$HOME"/* ]]; then
      path="~${path#"$HOME"}"
    fi
  fi

  local -a parts
  local IFS='/'
  read -ra parts <<< "$path"
  local count=${#parts[@]}

  if (( count <= 3 )); then
    __LAB_SHORT_PWD="$path"
    return 0
  fi

  local out="${parts[0]}"
  local i part
  for (( i = 1; i < count - 1; i++ )); do
    part="${parts[i]}"
    if [[ -z "$part" ]]; then
      out+="/"
    elif [[ "$part" == .* && ${#part} -gt 1 ]]; then
      out+="/${part:0:2}"
    else
      out+="/${part:0:1}"
    fi
  done
  out+="/${parts[count - 1]}"
  __LAB_SHORT_PWD="$out"
}

__lab_prompt_git() {
  __LAB_GIT_BRANCH=""
  __LAB_GIT_STAGED=0
  __LAB_GIT_UNSTAGED=0
  __LAB_GIT_UNTRACKED=0
  __LAB_GIT_AHEAD=0
  __LAB_GIT_BEHIND=0

  local dir="$PWD" found=0
  if [[ -n "${GIT_DIR:-}" ]]; then
    found=1
  else
    while [[ -n "$dir" ]]; do
      if [[ -e "$dir/.git" ]]; then
        found=1
        break
      fi
      [[ "$dir" == "/" ]] && break
      dir="${dir%/*}"
      [[ -z "$dir" ]] && dir="/"
    done
  fi
  (( found )) || return 0

  local line oid="" branch="" ab="" a="" b="" xy=""
  while IFS= read -r line; do
    case "$line" in
      "# branch.oid "*)
        oid="${line#\# branch.oid }"
        ;;
      "# branch.head "*)
        branch="${line#\# branch.head }"
        ;;
      "# branch.ab "*)
        ab="${line#\# branch.ab }"
        a="${ab%% *}"
        b="${ab#* }"
        a="${a#+}"
        b="${b#-}"
        [[ "$a" =~ ^[0-9]+$ ]] && __LAB_GIT_AHEAD="$a"
        [[ "$b" =~ ^[0-9]+$ ]] && __LAB_GIT_BEHIND="$b"
        ;;
      "1 "*|"2 "*)
        xy="${line:2:2}"
        [[ "${xy:0:1}" != "." ]] && __LAB_GIT_STAGED=1
        [[ "${xy:1:1}" != "." ]] && __LAB_GIT_UNSTAGED=1
        ;;
      "u "*)
        __LAB_GIT_STAGED=1
        __LAB_GIT_UNSTAGED=1
        ;;
      "? "*)
        __LAB_GIT_UNTRACKED=1
        ;;
    esac
  done < <(git --no-optional-locks status --porcelain=v2 --branch 2>/dev/null)

  [[ -n "$branch" ]] || return 0
  if [[ "$branch" == "(detached)" ]]; then
    if [[ -n "$oid" && "$oid" != "(initial)" ]]; then
      branch="@${oid:0:7}"
    else
      branch="@HEAD"
    fi
  fi
  __LAB_GIT_BRANCH="$branch"
}

__lab_prompt_cmd() {
  local rc=$?
  [[ -n "${LAB_PROMPT_DISABLE:-}" ]] && return "$rc"

  local use_color=0
  if [[ -z "${NO_COLOR:-}" && "${TERM:-}" != "dumb" ]]; then
    use_color=1
  fi

  local c_reset="" c_dir="" c_paren="" c_branch="" c_staged="" c_unstaged="" c_untracked="" c_ahead="" c_behind="" c_ok="" c_err=""
  if (( use_color )); then
    c_reset='\[\033[00m\]'
    c_dir='\[\033[01;34m\]'
    c_paren='\[\033[00;37m\]'
    c_branch='\[\033[01;35m\]'
    c_staged='\[\033[00;32m\]'
    c_unstaged='\[\033[00;33m\]'
    c_untracked='\[\033[00;31m\]'
    c_ahead='\[\033[00;36m\]'
    c_behind='\[\033[00;35m\]'
    c_ok='\[\033[01;32m\]'
    c_err='\[\033[01;31m\]'
  fi

  local __LAB_SHORT_PWD="" __LAB_ESCAPED=""
  __lab_prompt_short_pwd
  __lab_prompt_escape "$__LAB_SHORT_PWD"
  local ps_dir="${c_dir}${__LAB_ESCAPED}${c_reset}"

  local __LAB_GIT_BRANCH=""
  local __LAB_GIT_STAGED=0 __LAB_GIT_UNSTAGED=0 __LAB_GIT_UNTRACKED=0
  local __LAB_GIT_AHEAD=0 __LAB_GIT_BEHIND=0
  __lab_prompt_git

  local ps_git=""
  if [[ -n "$__LAB_GIT_BRANCH" ]]; then
    __lab_prompt_escape "$__LAB_GIT_BRANCH"
    local indicators=""
    (( __LAB_GIT_STAGED )) && indicators+="${c_staged}+"
    (( __LAB_GIT_UNSTAGED )) && indicators+="${c_unstaged}*"
    (( __LAB_GIT_UNTRACKED )) && indicators+="${c_untracked}?"
    (( __LAB_GIT_AHEAD > 0 )) && indicators+="${c_ahead}↑${__LAB_GIT_AHEAD}"
    (( __LAB_GIT_BEHIND > 0 )) && indicators+="${c_behind}↓${__LAB_GIT_BEHIND}"
    if [[ -n "$indicators" ]]; then
      indicators=" ${indicators}${c_reset}"
    fi
    ps_git=" ${c_paren}(${c_branch}${__LAB_ESCAPED}${c_reset}${indicators}${c_paren})${c_reset}"
  fi

  local sym='$' c_sym="$c_ok"
  (( EUID == 0 )) && sym='#'
  (( rc != 0 )) && c_sym="$c_err"

  PS1="${ps_dir}${ps_git} ${c_sym}${sym}${c_reset} "
  return "$rc"
}

case ";${PROMPT_COMMAND:-};" in
  *";__lab_prompt_cmd;"*|*";__lab_prompt_cmd ;"*) ;;
  *)
    if [[ -z "${PROMPT_COMMAND:-}" ]]; then
      PROMPT_COMMAND="__lab_prompt_cmd"
    else
      PROMPT_COMMAND="${PROMPT_COMMAND%;};__lab_prompt_cmd"
    fi
    ;;
esac
