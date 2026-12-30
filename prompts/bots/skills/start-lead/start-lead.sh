#!/usr/bin/env bash
set -euo pipefail

ORCA="${ORCA_CLI_COMMAND:-orca}"

usage() {
  cat <<'EOF'
Usage:
  start-lead.sh check-quota
  start-lead.sh attach-worktree <worktree-path> <display-name>
  start-lead.sh check-worktree <worktree-path>
  start-lead.sh wait-opencode <terminal-handle> [timeout-sec]
  start-lead.sh verify-opencode <terminal-handle> [timeout-sec]
EOF
}

cmd_check_quota() {
  "$ORCA" account list --json | jq -r '
    .result.antigravity.activeAccountId as $active
    | (.result.rateLimits.antigravityAccounts // [])[]
    | (.rateLimits.buckets // [] | map(select(.id == "3p-weekly")) | .[0]) as $b
    | [
        (.email // .accountId // "unknown"),
        (if (.accountId == $active or .id == $active) then "active" else "inactive" end),
        (if $b then ("3p-weekly-remaining=" + ((100 - ($b.usedPercent // 0)) | tostring) + "%") else "3p-weekly=n/a" end)
      ]
    | @tsv
  '
}

cmd_attach_worktree() {
  local wt="${1:?worktree path required}"
  local name="${2:?display name required}"
  "$ORCA" worktree set --worktree "path:${wt}" --parent-worktree current --display-name "$name"
  cmd_check_worktree "$wt"
}

cmd_check_worktree() {
  local wt="${1:?worktree path required}"
  local here
  here="$(pwd -P)"
  local ps_json
  ps_json=$("$ORCA" worktree ps --json)
  local bot
  bot=$(jq -r --arg h "$here" '
    [.result.worktrees[] | select(.botHome == true and .path == $h)][0]
    | if . == null then "" else (.bot // "") end' <<<"$ps_json")
  if [[ -z "$bot" ]]; then
    echo "FAIL: no botHome entry with a bot name matches current directory: $here" >&2
    exit 1
  fi
  local owner
  owner=$(jq -r --arg p "$wt" '
    [.result.worktrees[] | select(.path == $p)][0]
    | if . == null then "not listed" else (.bot // "no bot") end' <<<"$ps_json")
  if [[ "$owner" == "$bot" ]]; then
    echo "OK: worktree is under bot $bot: $wt"
  else
    echo "FAIL: worktree is not under bot $bot (found: $owner): $wt" >&2
    exit 1
  fi
}

cmd_wait_opencode() {
  local term="${1:?terminal handle required}"
  local timeout="${2:-45}"
  local elapsed=0
  while (( elapsed < timeout )); do
    if "$ORCA" terminal read --terminal "$term" 2>/dev/null | grep -Fq "Ask anything"; then
      echo "OK: opencode ready on $term (${elapsed}s)"
      return 0
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done
  echo "FAIL: opencode did not reach 'Ask anything' within ${timeout}s on $term" >&2
  exit 1
}

cmd_verify_opencode() {
  local term="${1:?terminal handle required}"
  local timeout="${2:-20}"
  local elapsed=0
  while (( elapsed < timeout )); do
    local out
    out=$("$ORCA" terminal read --terminal "$term" 2>/dev/null || true)
    if [[ -n "$out" ]] && ! grep -Fq "Ask anything" <<<"$out"; then
      echo "OK: opencode left 'Ask anything' on $term (${elapsed}s)"
      return 0
    fi
    sleep 2
    elapsed=$((elapsed + 2))
  done
  echo "FAIL: opencode still on 'Ask anything' after ${timeout}s on $term; recover with worker-abandon + worker-start" >&2
  exit 1
}

case "${1:-}" in
  check-quota) shift; cmd_check_quota "$@" ;;
  attach-worktree) shift; cmd_attach_worktree "$@" ;;
  check-worktree) shift; cmd_check_worktree "$@" ;;
  wait-opencode) shift; cmd_wait_opencode "$@" ;;
  verify-opencode) shift; cmd_verify_opencode "$@" ;;
  -h|--help|"") usage ;;
  *) echo "Unknown command: $1" >&2; usage >&2; exit 2 ;;
esac
