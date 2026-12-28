#!/usr/bin/env bash
# Restarts an agent in its own tab, optionally as another agent. The new one
# starts beside the old one (same tab labels), gets a short handoff, then the
# old one ends, so the tab keeps its name and place. A coordinator restarted
# without an argv runs the assistant template again (edited instructions apply).
# Its workers get herdr.coordinator=<tab> so they stay nested under the new one.
# Usage: restart.sh <old address> [argv as JSON array]
# Prints the new agent's address.
# For the chat mod (mods/chat), two optional environment variables:
#   HERDR_RESTART_CHAT=<chat pane>  the new agent starts parked behind that chat pane
#                                   (herdr.chat label) instead of getting a pane in the tab.
#   HERDR_RESTART_RESUME=1          argv resumes the same conversation: no handoff is sent.
set -u
old=$1 argv=${2:-}
# Another machine's agent (<machine>/<address>): this script runs there (its logs, templates and hc are
# that machine's), carried over hc like any cross-machine command; the new address comes back as
# <machine>/<address>, as this side names it.
if [[ "$old" == */* ]]; then
  on=${old%/*} here=${old##*/}
  envs=()
  [ -n "${HERDR_RESTART_CHAT:-}" ] && envs+=(--env "HERDR_RESTART_CHAT=$HERDR_RESTART_CHAT")
  [ -n "${HERDR_RESTART_RESUME:-}" ] && envs+=(--env "HERDR_RESTART_RESUME=1")
  # its own say on why it didn't (#980: a silent exit there read only as "It didn't restart"), kept apart from hc's
  errf=$(mktemp "${TMPDIR:-/tmp}/herdr-restart.XXXXXX")
  out=$(hc exec --on "$on" --stdin --timeout 300 ${envs[@]+"${envs[@]}"} -- bash -s "$here" "$argv" <"$0" 2>"$errf")
  code=$?
  why=$(grep -v '^[[:space:]]*$' "$errf" 2>/dev/null | tail -n 1)
  rm -f "$errf"
  new=$(tail -n 1 <<<"$out")
  if [ "$code" -ne 0 ] || [ -z "$new" ]; then
    state=$(hc machine ls --json 2>/dev/null | jq -r --arg m "${on%%/*}" '.machines[]? | select(.name == $m) | .state' 2>/dev/null)
    if [ -n "$state" ] && [ "$state" != connected ]; then echo "$on is offline. Try again once it's back." >&2
    elif [ -n "$why" ]; then echo "It didn't restart on $on: $why" >&2
    else echo "It didn't restart on $on." >&2; fi
    exit 1
  fi
  echo "$on/$new"
  exit 0
fi
info=$(hc get "$old" --json) || { echo "$old isn't running here any more." >&2; exit 1; }
get() { jq -r "$1 // empty" <<<"$info"; }
space=$(get '.labels["herdr.space"]') tab=$(get '.labels["herdr.tab"]') role=$(get '.labels["herdr.role"]')
# Assistants start from the assistant template (earlier ones from "coordinator").
case $(get .template) in assistant|coordinator) role=coordinator ;; esac
cwd=$(get .cwd) app=$(get .status.app) pid=$(get .foreground.pid) created=$(get .created_ms)
# A parked agent (behind a chat) has no tab labels: the chat names where it goes instead.
# A coordinator in Chat mode says where it lives in its own labels (its workers name that tab).
[ -n "$tab" ] || tab=$(get '.labels["herdr.coordinator.tab"]')
# Somewhere to start the new one: a tab, a chat, or (#980) a space alone: the service's own Assistant on a machine
# without the window (service/spaces.ts) has a space but no tab or chat, and restarts in the background there too.
if [ -z "$space" ] && [ -z "${HERDR_RESTART_CHAT:-}" ] && [ -z "$(get '.labels["herdr.chat"]')" ]; then
  echo "$old has no space, tab or chat to restart into." >&2
  exit 1
fi

# A data hold (helm's ~/.config/herdr-helm/held-sessions: an id or a prefix per line). Nothing of a
# held session is saved or named: no screen copy, no log path, and the search for a log skips held
# logs by their name before grep opens them. On a machine with helm, a list that is missing or
# can't be read holds every session. A helper's log (<session>/subagents/...) is its session's.
held_all=""; held_ids=""
if [ -d "$HOME/.config/herdr-helm" ]; then
  # A list that isn't a file or can't be read holds every session.
  if [ -f "$HOME/.config/herdr-helm/held-sessions" ] \
    && raw=$(tr -d '\r' <"$HOME/.config/herdr-helm/held-sessions" 2>/dev/null); then
    held_ids=$(printf '%s\n' "$raw" | sed 's/#.*//' | tr -s '[:space:]' '\n' | grep -v '^$')
  else
    held_all=1
  fi
fi
is_held() {
  [ -n "$held_all" ] && return 0
  b=$1
  case $b in */subagents/*) b=${b%%/subagents/*};; esac
  b=${b##*/}
  # Codex's rollout-<time>-<id>.jsonl: also the id at its end.
  u=$(printf '%s\n' "$b" | sed -n 's/^rollout-.*-\([0-9a-f]\{8\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{4\}-[0-9a-f]\{12\}\)\.jsonl$/\1/p')
  for p in $held_ids; do
    case $b in "$p"*) return 0;; esac
    case $u in "$p"*) return 0;; esac
  done
  return 1
}

# What the previous agent did: its screen, and its session log when we can find it.
sid=""
if [ "$app" = claude-code ] && [ -n "$pid" ]; then
  sid=$(jq -r '.sessionId // empty' "$HOME/.claude/sessions/$pid.json" 2>/dev/null)
fi
# Held: its own session is, or any terminal whose session we can't name while a hold exists: an
# agent other than Claude, or one that has already ended (no program, but its last screen may be
# the held session's). Only a running Claude's session can be named here.
held=""
if [ -n "$held_all" ] || { [ -n "$sid" ] && is_held "$sid"; } || { [ -z "$sid" ] && [ -n "$held_ids" ]; }; then
  held=1
fi
screen=""; log=""
if [ -z "$held" ]; then
  dir=${HERDR_APP_HOME:-$HOME/.config/herdr-app}/data/coordinator/handoff
  mkdir -p "$dir"
  screen="$dir/$old-$(date +%s).txt"
  hc read "$old" --lines 400 >"$screen" 2>/dev/null
  [ -n "$sid" ] && log=$(find "$HOME/.claude/projects" -name "$sid.jsonl" 2>/dev/null | head -1)
  if [ -z "$log" ] && [ -n "$created" ]; then
    log=$(find "$HOME/.claude/projects" "$HOME/.codex/sessions" "$HOME/.pi/agent/sessions" "$HOME/.local/share/opencode" \
        -type f \( -name '*.jsonl' -o -name '*.json' \) -newermt "@$((created / 1000))" 2>/dev/null \
      | while IFS= read -r f; do is_held "$f" || printf '%s\n' "$f"; done \
      | xargs -r -d '\n' grep -l -F "\"$cwd\"" 2>/dev/null | xargs -r -d '\n' ls -t 2>/dev/null | head -1)
  fi
fi
was=${app:-the previous agent}
handoff="You are taking over this tab from $was ($old), which was restarted."
[ -n "$log" ] && handoff+=" Its session log is $log: read the recent part to pick up where it left off."
[ -n "$screen" ] && handoff+=" Its last screen is saved in $screen."
[ -n "$held" ] && handoff+=" Its session is under a data hold: nothing of it is passed on. Check the folder's state (git status, git log) before you continue."

if [ "$role" = coordinator ]; then
  workers=$( { hc ls --json | jq -r --arg c "$old" '.terminals[] | select(.parent == $c) | .address'
    hc ls --json --label "herdr.coordinator=$tab" | jq -r --arg c "$old" '.terminals[] | select(.address != $c) | .address'; } | sort -u)
  if [ -n "$workers" ]; then
    list=""
    for w in $workers; do
      hc label "$w" "herdr.coordinator=$tab" >/dev/null 2>&1
      list+=" $w ($(hc get "$w" --json | jq -r '.name // .labels.where // ""'))"
    done
    handoff+=" Workers the previous coordinator started, still running:$list. They report to $old: watch each with hc wait <t> and tell each to report to you from now on."
  fi
fi

if [ -n "$tab" ]; then
  labels=(--label "herdr.space=$space" --label "herdr.tab=$tab")
else
  # #980: no tab (an Assistant the service started without the window): kept in the background under its space,
  # as the service starts it, so its space's chat finds the new one
  labels=(--keep --label "herdr.space=$space")
  v=$(get '.labels["herdr.coordinator.space"]'); [ -n "$v" ] && labels+=(--label "herdr.coordinator.space=$v")
fi
[ "$role" = coordinator ] && labels+=(--label herdr.role=coordinator)
# An agent in Chat mode (parked behind a chat pane) restarts parked behind the same chat.
chat=${HERDR_RESTART_CHAT:-$(get '.labels["herdr.chat"]')}
# The label holds the pane as its own machine names it, never a window's "<machine>/<pane>" (#761).
chat=${chat##*/}
if [ -n "$chat" ]; then
  origin=$(get '.labels["herdr.chat.origin"]'); origin=${origin:-$old}
  labels=(--keep --label "herdr.chat=$chat" --label "herdr.chat.origin=$origin")
  # What a coordinator chat finds its agent by (mods/chat), and where the coordinator lives.
  for k in herdr.chat.slot herdr.coordinator.space herdr.coordinator.tab; do
    v=$(get ".labels[\"$k\"]"); [ -n "$v" ] && labels+=(--label "$k=$v")
  done
  [ "$role" = coordinator ] && labels+=(--label herdr.role=coordinator)
fi
# The new agent never inherits a parent Claude Code session's markers the holder may carry (SHEP-86):
# the same line as core/clean-env.js CLEAN_ENV (test_repo keeps them equal).
clean='for v in $(env | sed -nE '"'"'s/^(CLAUDECODE|CLAUDE_PID|CLAUDE_CODE_[A-Za-z0-9_]+)=.*/\1/p'"'"' | grep -vE '"'"'^CLAUDE_CODE_(USE|SKIP|DISABLE|ENABLE|MAX|OAUTH|CLIENT|API)_'"'"'); do unset "$v"; done;'
tpl=$HOME/.config/herdr-core/templates/assistant.md
# A coordinator restarted without an argv: the assistant template's own command and words.
own=""
[ -z "$argv" ] && [ "$role" = coordinator ] && own=$(awk '/^---[[:space:]]*$/ {f++; next} f == 1 && sub(/^command:[ \t]*/, "") {print; exit}' "$tpl" 2>/dev/null)
# argv's words into cmd. A read loop, not mapfile: macOS's /bin/bash is 3.2, which has no mapfile (#736).
argv_cmd() { local a; cmd=(); while IFS= read -r a; do cmd+=("$a"); done < <(jq -r '.[]' <<<"$argv"); }
if [ -n "${HERDR_RESTART_RESUME:-}" ] && [ -n "$argv" ]; then
  argv_cmd
  [ ${#cmd[@]} -gt 0 ] || exit 1
  new=$(hc run --bg --json --no-parent --cwd "$cwd" "${labels[@]}" --label "herdr.agent=$(basename "${cmd[0]}")" -- sh -c "$clean"' exec "$@"' herdr-clean "${cmd[@]}" | jq -r '.address // empty')
elif [ -z "$argv" ] && [ "$role" = coordinator ] && [ -z "$own" ]; then
  new=$(hc run --bg --json --no-parent --cwd "$cwd" "${labels[@]}" assistant "$handoff" | jq -r .address)
else
  if [ -n "$own" ]; then
    own=${own#exec }
    line=$own key=$(basename "${own%% *}")
  else
    argv_cmd
    [ ${#cmd[@]} -gt 0 ] || exit 1
    key=$(basename "${cmd[0]}")
    # Codex runs its commands outside hc without --no-daemon.
    [ "$key" = codex ] && [[ " ${cmd[*]} " != *" --no-daemon "* ]] && cmd+=(--no-daemon)
    line=$(printf '%q ' "${cmd[@]}")
  fi
  msg=$handoff
  if [ "$role" = coordinator ]; then
    body=$(awk 'f>=2 {print} /^---[[:space:]]*$/ {f++}' "$tpl")
    msg="$body"$'\n\n'"$handoff"
  fi
  # hc delivers a template's first message once the agent is ready, so the
  # handoff goes in a one-off template, removed once it has started.
  one=herdr-handoff-$$
  file=$HOME/.config/herdr-core/templates/$one.md
  { printf -- '---\nname: %s\ndescription: A one-off Herdr handoff, removed after use.\ncommand: %s\n---\n' "$one" "$clean exec $line"
    printf '%s\n' "$msg"; } >"$file"
  out=$(hc run --bg --json --no-parent --cwd "$cwd" "${labels[@]}" --label "herdr.agent=$key" "$one")
  rm -f "$file"
  new=$(jq -r '.address // empty' <<<"$out")
  # Some agents (Codex's animated start) never settle for hc: send once it reports a status.
  if [ -n "$new" ] && [ "$(jq -r '.first_message.sent' <<<"$out")" = false ]; then
    hc wait "$new" --timeout 90 >/dev/null 2>&1
    hc send "$new" "$msg" >/dev/null 2>&1
  fi
fi
[ -n "$new" ] || exit 1
hc kill "$old" >/dev/null 2>&1
hc rm "$old" >/dev/null 2>&1
echo "$new"
exit 0
