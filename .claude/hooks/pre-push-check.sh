#!/usr/bin/env bash
# PreToolUse (Bash): runs this repo's checks before `git push` and blocks the push if any fail.
CHECKS='npm test && npm run build && npm run kb:check'   # the "Before a push" checks in CLAUDE.md
cmd=$(jq -r '.tool_input.command // ""')
echo "$cmd" | grep -qE '(^|[^[:alnum:]_-])git[^|;&]*[[:space:]]push([[:space:]]|$)' || exit 0
cd "${CLAUDE_PROJECT_DIR:-.}" || exit 0
if [ ! -d node_modules ]; then
  echo "node_modules is missing, so the pre-push checks can't run. Run \`npm ci\`, then push again." >&2
  exit 2
fi
if ! bash -c "$CHECKS" > /tmp/pre-push-check.log 2>&1; then
  echo "Pre-push checks failed ($CHECKS), so the push was blocked. Fix them and push again. Last lines of /tmp/pre-push-check.log:" >&2
  tail -30 /tmp/pre-push-check.log >&2
  exit 2
fi
exit 0
