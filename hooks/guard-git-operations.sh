#!/usr/bin/env bash
# PreToolUse hook: prevent unsafe git operations that can overwrite remote work.
#
# 1. Blocks bare `git push --force` (must use --force-with-lease)
# 2. Requires explicit fetch before rebase
# 3. Requires explicit fetch before force-with-lease push
#
# Returns "ask" to prompt user confirmation, or a systemMessage reminder.

set -euo pipefail

# jq is required to parse the hook payload; without it every Bash call in a
# session would surface a hook failure (#144). Degrade to a no-op instead.
command -v jq >/dev/null 2>&1 || exit 0

input=$(cat)

command=$(echo "$input" | jq -r '.tool_input.command // empty')

if [ -z "$command" ]; then
  exit 0
fi

case "$command" in
  *push* | *rebase*) ;;
  *) exit 0 ;;
esac

# One line per push/rebase in the command; see git-ops.awk for the rules.
# If it fails, ask: exit 2 would block the command, and silence would let a
# force push through.
if ! ops=$(printf '%s\n' "$command" | LC_ALL=C awk -f "$(dirname "${BASH_SOURCE[0]:-$0}")/git-ops.awk" 2>/dev/null); then
  cat <<'EOF'
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "ask",
    "permissionDecisionReason": "The git guard could not analyse this command. Check that it does not force-push before allowing it."
  }
}
EOF
  exit 0
fi

# Block a force push without a lease. --force and +refspec override
# --force-with-lease, so a command with both is blocked too.
if grep -qx force <<<"$ops"; then
  cat <<'EOF'
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "deny",
    "permissionDecisionReason": "Never use a bare force push (`--force`, `-f` or a `+` refspec). Use `git push --force-with-lease` instead — it prevents overwriting commits pushed by others. Before pushing, always fetch the remote branch first: `git fetch <remote> <branch>`."
  },
  "systemMessage": "BLOCKED: bare git push --force. Use --force-with-lease after fetching the remote branch."
}
EOF
  exit 0
fi

# Warn before rebase: remind to fetch first
if grep -qx rebase <<<"$ops"; then
  cat <<'EOF'
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "ask",
    "permissionDecisionReason": "Before rebasing, you MUST fetch the remote tracking branch to avoid overwriting commits pushed by others (e.g. maintainer cleanup commits). Run `git fetch <remote> <branch>` first and verify no new remote commits exist. If the remote has commits you don't have locally, incorporate them before rebasing."
  }
}
EOF
  exit 0
fi

# Warn before force-with-lease push: remind to fetch first
if grep -qx lease <<<"$ops"; then
  cat <<'EOF'
{
  "hookSpecificOutput": {
    "hookEventName": "PreToolUse",
    "permissionDecision": "ask",
    "permissionDecisionReason": "Before force-pushing (even with --force-with-lease), verify you fetched the remote branch and incorporated any new commits. Maintainers may push directly to your PR branch. If you haven't fetched, --force-with-lease may still overwrite their work if your local remote-tracking ref is stale."
  }
}
EOF
  exit 0
fi

exit 0
