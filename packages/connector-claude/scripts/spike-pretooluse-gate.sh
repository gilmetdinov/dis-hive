#!/bin/bash
# PreToolUse-хук спайка: пишет запрос в файл и ждёт вердикт (имитация кнопки в Discord).
D=$(dirname "$0")
cat > "$D/request.json"
echo "$(date +%s) request" >> "$D/hook.log"
for i in $(seq 1 600); do
  if [ -f "$D/verdict" ]; then
    v=$(cat "$D/verdict"); rm -f "$D/verdict"
    echo "$(date +%s) verdict $v" >> "$D/hook.log"
    printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"%s","permissionDecisionReason":"spike: решение из Discord (%s)"}}\n' "$v" "$v"
    exit 0
  fi
  sleep 0.1
done
echo "$(date +%s) gave-up" >> "$D/hook.log"
exit 0
