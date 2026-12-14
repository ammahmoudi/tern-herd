#!/usr/bin/env bash
# Only sourced after shoot.sh verifies its fake hc and private control endpoint.
set -euo pipefail
: "${T:?}" "${SOCK:?}" "${TERNFD:?}" "${TEST:?}"
ctl() { "$TERNFD" ctl --control "$SOCK" "$@"; }
lua() {
  ctl carly lua "$(jq -Rn --arg code "$1" '$code')" >/dev/null
  ctl carly ok || { ctl state | jq '.carly.last_tool' >&2; return 1; }
  ctl carly close >/dev/null
}
wait_text() {
  local deadline=$((SECONDS + 15))
  while ((SECONDS < deadline)); do
    ctl wait 100 >/dev/null
    if ctl tree | grep -Fq "$1"; then return 0; fi
    sleep 0.1
  done
  ctl tree >&2
  echo "native OMP: missing $1" >&2
  return 1
}
lua 'local p; for _, pane in cx.session:panes() do if pane.block == "herd.herd" or pane.block == "plugin.herd.herd" then p = pane.pane end end; assert(p); cx.session:event(p, {ev="action", id="main", act="native_omp_file"})'
wait_text 'Absolute OMP .jsonl path'
cp "$TEST/fixtures/native-omp/session.jsonl" "$T/native-session.jsonl"
ctl type "$(jq -Rn --arg file "$T/native-session.jsonl" '$file')" >/dev/null
ctl key Enter >/dev/null
wait_text 'Cart review'
printf '%s\n' '{"type":"message","id":"e","parentId":"d","message":{"role":"assistant","content":"A newly saved update appears without restarting the agent."}}' >>"$T/native-session.jsonl"
wait_text 'A newly saved update'
lua 'local p; for _, pane in cx.session:panes() do if pane.block == "herd.omp" or pane.block == "plugin.herd.omp" then p = pane.pane end end; assert(p, "native block absent"); cx.layout:focus(p)'
ctl zoom >/dev/null
if grep -qE '^(send|interrupt|attach|kill|keys|run) ' "$T/state/actions.log" 2>/dev/null; then
  echo "native OMP viewer unexpectedly controlled a terminal" >&2
  exit 1
fi
