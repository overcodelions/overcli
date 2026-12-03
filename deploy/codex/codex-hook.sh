#!/bin/sh
# overcli-codex-gate: Codex's PreToolUse hook (/opt/overcli/codex-hook).
#
# A run overcli started without Codex's sandbox carries OVERCLI_CODEX_GATE=1
# and its broker's address; every call it makes is asked about. Any other
# Codex run keeps its own sandbox and approvals, and this lets it be.
#
# Codex lets a call through when its hook crashes or times out, so this
# wrapper decides that case instead: no clear answer from overcli is a no.
[ "${OVERCLI_CODEX_GATE:-}" = 1 ] || exit 0
out=$(timeout 540 /usr/local/bin/node /app/dist/main/codexHookHelper.js 2>/dev/null) || out=
case "$out" in
  *'"permissionDecision"'*) printf '%s\n' "$out"; exit 0 ;;
esac
echo "overcli could not check this call, so it was refused." >&2
exit 2
