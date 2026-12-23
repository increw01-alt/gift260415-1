#!/bin/bash
# 훅 공용 함수. 각 훅이 source 해서 쓴다. 단독 실행하지 않는다.

# 프로젝트 루트: Claude Code 가 넘겨 준 CLAUDE_PROJECT_DIR 우선, 없으면 이 파일 위치 기준.
ws_root() {
  local r="${CLAUDE_PROJECT_DIR:-}"
  if [ -z "$r" ] || [ ! -d "$r/.claude" ]; then
    r="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." 2>/dev/null && pwd)"
  fi
  printf '%s' "$r"
}
WS_ROOT="$(ws_root)"

# project.yaml 값 읽기: ws_cfg brand.name
ws_cfg() {
  bash "$WS_ROOT/.claude/scripts/cfg.sh" "$1" "$WS_ROOT/project.yaml" 2>/dev/null
}

# ---- 승인한 목록(active.md 의 LIST 구역). session-start.sh 와 keep-going.sh 가 함께 쓴다.
WS_STATE="production/session-state/active.md"

# active.md 의 한 구역 내용: ws_section LIST
ws_section() {
  tr -d '\r' < "$WS_ROOT/$WS_STATE" 2>/dev/null | awk -v a="<!-- $1 -->" -v b="<!-- /$1 -->" '$0 == b { on = 0 } on { print } $0 == a { on = 1 }'
}
ws_hash() { printf '%s' "$1" | cksum | tr ' ' '-'; }
# 체크포인트에서 사람이 쓰는 줄만의 해시 (훅이 고치는 사실 줄은 뺀다)
ws_checkpoint_hash() { ws_hash "$(ws_section CHECKPOINT | grep -Ev '^\*\*(갱신|브랜치|작업 중 파일|목록 진행):\*\*')"; }
# 세션별 기록 파일 경로 (production/session-logs/ 는 git 제외)
ws_list_record() {
  local id; id="$(printf '%s' "$1" | grep -Eo '"session_id"[[:space:]]*:[[:space:]]*"[A-Za-z0-9_-]+"' | head -1 | sed -E 's/.*"([^"]+)"$/\1/')"
  printf '%s' "$WS_ROOT/production/session-logs/.list-${id:-unknown}"
}
# 줄 순서: 세션 시작 때 목록, 마지막으로 이어 하게 한 목록, 그때 체크포인트, 끝났다고 알린 목록
ws_list_baseline() {
  mkdir -p "$WS_ROOT/production/session-logs" 2>/dev/null
  printf '%s\n\n%s\n\n' "$(ws_hash "$(ws_section LIST)")" "$(ws_checkpoint_hash)" > "$1" 2>/dev/null
}

# 쓸 수 있는 파이썬 실행 파일 이름 (없으면 빈 문자열)
ws_python() {
  local c
  for c in python3 python py; do
    if command -v "$c" >/dev/null 2>&1 && "$c" -c 'import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)' >/dev/null 2>&1; then
      printf '%s' "$c"; return 0
    fi
  done
  return 1
}

# stdin 의 훅 JSON 에서 tool_input.command 를 꺼낸다. 못 꺼내면 빈 문자열.
ws_command() {
  local py
  if command -v jq >/dev/null 2>&1; then
    jq -r '.tool_input.command // empty' 2>/dev/null
  elif py="$(ws_python)"; then
    "$py" -c 'import json,sys
try:
    print(json.load(sys.stdin).get("tool_input",{}).get("command","") or "")
except Exception:
    pass' 2>/dev/null
  else
    cat >/dev/null
  fi
}

# 문자열을 JSON 문자열 리터럴(따옴표 포함)로 바꾼다.
ws_json_str() {
  local py
  if command -v jq >/dev/null 2>&1; then
    printf '%s' "$1" | jq -Rs '.'
  elif py="$(ws_python)"; then
    printf '%s' "$1" | "$py" -c 'import json,sys; sys.stdout.write(json.dumps(sys.stdin.read(), ensure_ascii=False))'
  else
    printf '"%s"' "$(printf '%s' "$1" | tr '\n\t' '  ' | sed 's/\\/\\\\/g; s/"/\\"/g')"
  fi
}

# 경고만 하고 통과시킨다 (사람에게는 systemMessage, Claude 에게는 additionalContext).
ws_warn() {
  local m; m="$(ws_json_str "$1")"
  printf '{"systemMessage":%s,"hookSpecificOutput":{"hookEventName":"PreToolUse","additionalContext":%s}}\n' "$m" "$m"
}

# 사람의 승인 창을 강제로 띄운다.
ws_ask() {
  local m; m="$(ws_json_str "$1")"
  printf '{"systemMessage":%s,"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"ask","permissionDecisionReason":%s}}\n' "$m" "$m"
}
