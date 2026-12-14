#!/usr/bin/env bash
# evoroute 0단계 환경 스파이크 (설계 v1.1 12.2 "0 환경 스파이크")
#
# 대상 Mac(muxbot 사용자)에서 그대로 실행한다:
#   sudo -u muxbot -i bash /path/to/scripts/spike-stage0.sh [--live]
#
# --live 를 주면 각 CLI에 "ok만 답하라" one-shot을 실제로 보낸다(구독 사용량을 조금 쓴다).
# 결과는 ./spike-out/<호스트>-<시각>/ 아래 파일과 summary.md 로 남는다.
# 로그인 파일(토큰)은 읽지 않는다(설계 1.2 가정 5).
set -u

LIVE=0
[ "${1:-}" = "--live" ] && LIVE=1

OUT="$PWD/spike-out/$(hostname -s)-$(date +%Y%m%d-%H%M%S)"
mkdir -p "$OUT/work"
SUM="$OUT/summary.md"
PROMPT="ok만 답하라"

# macOS에는 coreutils timeout이 없다. perl alarm으로 대신한다.
run_with_timeout() { # <초> <명령...>
  local secs=$1; shift
  perl -e 'alarm shift; exec @ARGV or die "exec: $!"' "$secs" "$@"
}

row() { printf '| %s | %s | %s |\n' "$1" "$2" "$3" >> "$SUM"; }

{
  echo "# 0단계 스파이크 결과"
  echo
  echo "- 시각: $(date '+%Y-%m-%d %H:%M:%S %z')"
  echo "- 사용자: $(id -un)"
  echo "- 호스트: $(hostname -s)"
  echo "- macOS: $(sw_vers -productVersion 2>/dev/null || uname -r) ($(uname -m))"
  echo "- 메모리: $(( $(sysctl -n hw.memsize 2>/dev/null || echo 0) / 1024 / 1024 / 1024 )) GB (U19)"
  echo
  echo "| 항목 | 결과 | 비고 |"
  echo "| --- | --- | --- |"
} > "$SUM"

# --- Node / node:sqlite (U6) ---
if command -v node >/dev/null; then
  NV=$(node --version)
  SQ=$(node -e '
    const {DatabaseSync}=require("node:sqlite");
    const p=require("os").tmpdir()+"/evoroute-spike-"+process.pid+".db";
    const db=new DatabaseSync(p);
    const m=db.prepare("PRAGMA journal_mode=WAL").get().journal_mode;
    db.exec("create table t(x)"); db.prepare("insert into t values (?)").run(1);
    const c=db.prepare("select count(*) c from t").get().c; db.close();
    require("fs").rmSync(p,{force:true}); for (const s of ["-wal","-shm"]) require("fs").rmSync(p+s,{force:true});
    console.log(m==="wal"&&c===1?"ok":"fail:"+m+":"+c)' 2>"$OUT/node-sqlite.err")
  row "Node 버전" "$NV" "22.13 이상 필요(node:sqlite 플래그 없이 로딩)"
  row "node:sqlite + WAL (U6)" "${SQ:-fail}" "경고 문구: $(head -c 120 "$OUT/node-sqlite.err" | tr '\n' ' ')"
else
  row "Node" "없음" "Node 22 LTS 설치 필요"
fi

# --- tmux (U4) ---
if command -v tmux >/dev/null; then
  TV=$(tmux -V)
  SOCK="evoroute-spike-$$"
  tmux -L "$SOCK" new-session -d -s spike -n w 'sh -c "exit 7"' \; set-option -w -t spike:w remain-on-exit on 2>"$OUT/tmux.err"
  sleep 1
  DEAD=$(tmux -L "$SOCK" display-message -p -t spike:w '#{pane_dead}:#{pane_dead_status}' 2>>"$OUT/tmux.err")
  tmux -L "$SOCK" kill-server 2>/dev/null
  row "tmux (U4)" "$TV" "remain-on-exit 종료 코드 읽기: ${DEAD:-실패} (기대값 1:7)"
else
  row "tmux (U4)" "없음" "Homebrew 소스 빌드 / MacPorts / 소스 빌드 시도"
fi

# --- CLI 버전 ---
for c in claude codex agy; do
  if command -v "$c" >/dev/null; then
    row "$c 버전" "$("$c" --version 2>&1 | head -1)" "$(command -v "$c")"
  else
    row "$c" "없음" ""
  fi
done

# --- 실제 one-shot (U7, U8, U9, 종료 코드 수거) ---
if [ "$LIVE" = 1 ]; then
  cd "$OUT/work" || exit 1

  if command -v claude >/dev/null; then
    # 사용자 설정·플러그인 훅을 끊는다(스파이크에서 Stop 훅이 10턴 루프를 만든 사례).
    echo "$PROMPT" | run_with_timeout 180 claude -p --output-format stream-json --verbose \
      --permission-mode plan --permission-prompts none --no-session-persistence \
      --setting-sources "" --strict-mcp-config > ../claude.jsonl 2> ../claude.err
    EC=$?
    R=$(node -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(x=>{try{return JSON.parse(x)}catch{return {}}});const r=l.find(x=>x.type==="result")||{};const i=l.find(x=>x.type==="system"&&x.subtype==="init")||{};console.log(`result=${JSON.stringify(r.result)} is_error=${r.is_error} turns=${r.num_turns} model=${i.model} apiKeySource=${i.apiKeySource}`)' ../claude.jsonl 2>/dev/null)
    row "claude -p 구독 로그인 (U7)" "exit=$EC" "$R"
  fi

  if command -v codex >/dev/null; then
    echo "$PROMPT" | run_with_timeout 180 codex exec --json -o ../codex-last.md -s read-only \
      --skip-git-repo-check --ephemeral - > ../codex.jsonl 2> ../codex.err
    EC=$?
    row "codex exec ChatGPT 로그인 (U8)" "exit=$EC" "last=$(head -c 80 ../codex-last.md 2>/dev/null | tr '\n' ' ')"
  fi

  if command -v agy >/dev/null; then
    # agy의 -p는 값을 받는다(프롬프트를 인자로). stdin 전달은 지원 확인 전.
    run_with_timeout 180 agy --output-format stream-json --mode plan -p "$PROMPT" \
      > ../agy.jsonl 2> ../agy.err
    EC=$?
    R=$(node -e 'const l=require("fs").readFileSync(process.argv[1],"utf8").trim().split("\n").map(x=>{try{return JSON.parse(x)}catch{return {}}});const r=(l.find(x=>x.event==="result")||{}).result||{};console.log(`status=${r.status} response=${JSON.stringify(r.response)}`)' ../agy.jsonl 2>/dev/null)
    row "agy 비대화형 (U9)" "exit=$EC" "$R"
  fi
  cd - >/dev/null || true
fi

echo >> "$SUM"
echo "원본 출력: $OUT" >> "$SUM"
cat "$SUM"
