#!/bin/bash
# Stop 훅 — 재욱님이 승인한 목록(active.md 의 LIST 구역)이 남아 있으면 응답을 끝내지 않고 이어서 하게 한다.
# 재욱님이 "다음 작업"을 매번 입력하지 않아도 되게 하는 것이 목적이다.
#
# 이어 하게 하는 조건: 승인 날짜가 있고, "- [ ]" 가 남았고, 멈춤 "- [!]" 이 없고, 이번 세션에서 목록이 바뀐 적이 있다.
# 멈추게 두는 경우: 위 조건이 아닐 때, 계획 모드, 뒤에서 도는 작업이 있을 때, 이어 했는데 목록에 진행이 없을 때(무한 반복 방지).
# 이 훅은 아무것도 승인하지 않는다. push 승인 창(validate-push.sh)과 권한 규칙은 그대로 적용된다.
# 멈출 때는 체크포인트의 사실 줄(갱신·브랜치·작업 중 파일·목록 진행)만 실제 상태로 고친다.
# 항상 종료 코드 0. settings.json 에 async 없이 등록해야 이어 하게 할 수 있다.

. "$(dirname "${BASH_SOURCE[0]}")/lib.sh"
INPUT="$(cat)"
cd "$WS_ROOT" 2>/dev/null || exit 0
STATE="production/session-state/active.md"
[ -f "$STATE" ] || exit 0

LIST="$(ws_section LIST)"
printf '%s\n' "$LIST" | grep -Eq '^\*\*승인:\*\*[[:space:]]*20[0-9]{2}-[0-9]{2}-[0-9]{2}' || exit 0
ITEMS="$(printf '%s\n' "$LIST" | grep -E '^[[:space:]]*- \[[ xX!]\] ')"
[ -n "$ITEMS" ] || exit 0

# 답변 글 속의 따옴표는 \" 로 들어오므로 아래 모양은 진짜 필드에만 맞는다
has() { printf '%s' "$INPUT" | grep -Eq "$1"; }
has '"permission_mode"[[:space:]]*:[[:space:]]*"plan"' && exit 0
has '"background_tasks"[[:space:]]*:[[:space:]]*\[[[:space:]]*\{' && exit 0

# 기준: 세션 시작 훅이 적어 둔 그때의 목록. 이번 세션에서 손대지 않은 목록이면 끼어들지 않는다.
REC="$(ws_list_record "$INPUT")"
[ -f "$REC" ] || { ws_list_baseline "$REC"; exit 0; }
{ IFS= read -r BASE; IFS= read -r ASKED; IFS= read -r CP_SEEN; IFS= read -r CLOSED; } < "$REC"
NOW="$(ws_hash "$LIST")"
[ "$NOW" = "$BASE" ] && exit 0
CP_NOW="$(ws_checkpoint_hash)"
save() { printf '%s\n%s\n%s\n%s\n' "$BASE" "$1" "$CP_NOW" "$2" > "$REC" 2>/dev/null; }

TOTAL="$(printf '%s\n' "$ITEMS" | grep -c .)"
DONE="$(printf '%s\n' "$ITEMS" | grep -Ec '^[[:space:]]*- \[[xX]\] ')"
strip() { sed -E 's/^[[:space:]]*- \[.\] //'; }
NEXT="$(printf '%s\n' "$ITEMS" | grep -E '^[[:space:]]*- \[ \] ' | head -1 | strip)"
HELD="$(printf '%s\n' "$ITEMS" | grep -E '^[[:space:]]*- \[!\] ' | strip)"

block() { printf '{"decision":"block","reason":%s}\n' "$(ws_json_str "$1")"; exit 0; }
say() { printf '{"systemMessage":%s}\n' "$(ws_json_str "$1")"; }

# 체크포인트의 사실 줄을 실제 상태로 맞춘다. 시각 말고 달라진 것이 없으면 쓰지 않는다. 사람이 쓴 줄은 건드리지 않는다.
refresh() {
  local branch files tmp
  branch="$(git symbolic-ref --short -q HEAD 2>/dev/null)"
  files="$(git -c core.quotepath=false status --porcelain -uall 2>/dev/null | cut -c4- | grep -vF "$STATE" | head -6 | awk 'NR<=5 { s = s (NR>1 ? ", " : "") $0 } NR==6 { s = s " 외" } END { print s }')"
  tmp="$STATE.tmp.$$"
  B="$branch" F="${files:-없음}" P="$DONE/$TOTAL${HELD:+ (멈춤)}" T="$(date '+%Y-%m-%d %H:%M')" awk -v BINMODE=3 '
    function put(label, value) { print "**" label ":** " value cr }
    { cr = ($0 ~ /\r$/) ? "\r" : ""; line = $0; sub(/\r$/, "", line) }
    line == "<!-- CHECKPOINT -->" { inside = 1 }
    line == "<!-- /CHECKPOINT -->" { if (inside && !seen) put("목록 진행", ENVIRON["P"]); inside = 0 }
    inside && index(line, "**갱신:**") == 1 { put("갱신", ENVIRON["T"]); next }
    inside && index(line, "**브랜치:**") == 1 && ENVIRON["B"] != "" && !index(line, "`" ENVIRON["B"] "`") { put("브랜치", "`" ENVIRON["B"] "`"); next }
    inside && index(line, "**작업 중 파일:**") == 1 { put("작업 중 파일", ENVIRON["F"]); next }
    inside && index(line, "**목록 진행:**") == 1 { put("목록 진행", ENVIRON["P"]); seen = 1; next }
    { print }
  ' "$STATE" > "$tmp" 2>/dev/null
  if [ -s "$tmp" ] && [ "$(grep -v '^\*\*갱신:\*\*' "$tmp")" != "$(grep -v '^\*\*갱신:\*\*' "$STATE")" ]; then
    mv -f "$tmp" "$STATE" 2>/dev/null
  fi
  rm -f "$tmp" 2>/dev/null
}

if [ -n "$HELD" ]; then
  refresh
  say "승인한 목록 $DONE/$TOTAL 에서 멈췄습니다. 결정이 필요한 것: $HELD"
  exit 0
fi

if [ -z "$NEXT" ]; then
  # 모두 끝남. 체크포인트의 글을 아직 고치지 않았으면 한 번만 시킨다.
  if [ "$CLOSED" != "$NOW" ]; then
    save "$NOW" "$NOW"
    [ "$CP_NOW" = "$CP_SEEN" ] && block "승인한 목록 $TOTAL개를 모두 끝냈다. /handoff 순서대로 production/session-state/active.md 의 CHECKPOINT(지금 하는 일, 다음 한 걸음, 확인 대기)를 갱신하고, 결과와 확인하지 못한 것을 보고한 뒤 마친다. 목록에 없는 새 작업은 시작하지 않는다."
  fi
  refresh
  exit 0
fi

if has '"stop_hook_active"[[:space:]]*:[[:space:]]*true' && [ "$ASKED" = "$NOW" ]; then
  refresh
  say "승인한 목록이 $DONE/$TOTAL 까지 됐지만 진행이 없어 멈췄습니다. 다음: $NEXT"
  exit 0
fi

save "$NOW" "$CLOSED"
block "재욱님이 승인한 목록이 남아 있다($DONE/$TOTAL). 다음: $NEXT
끝낸 항목은 확인한 뒤 active.md 의 LIST 에서 [x] 로 바꾸고, 다음 항목을 이어서 한다.
이 안내는 새 승인이 아니다. 결제, 배포(push), 삭제, 방향 변경이 필요하거나, 재욱님이 멈추라고 했거나 답을 기다리는 질문이 있으면 그 항목을 \"- [!] 할 일 — 멈춤: 이유\" 로 바꾸고 필요한 결정을 물은 뒤 마친다."
