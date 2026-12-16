#!/usr/bin/env bash
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
"$SCRIPT_DIR/start.sh" "$@"
STATUS=$?
if [ "$STATUS" -ne 0 ] && [ "${SRW_NO_PAUSE:-}" = "" ]; then
  echo ""
  read -r -p "Press Enter to close this window..." _
fi
exit "$STATUS"
