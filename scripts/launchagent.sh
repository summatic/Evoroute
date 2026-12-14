#!/usr/bin/env bash
# evoroute macOS GUI 도메인 LaunchAgent 관리 스크립트
#
# SSH 세션이나 LaunchDaemon에서는 macOS login 키체인에 접근할 수 없어
# claude·agy가 인증에 실패한다(docs/spike/2026_12_06-0단계-스파이크.md 3.1절).
# 이 스크립트는 SSH에서 실행하더라도 `launchctl bootstrap gui/$(id -u)`로
# 현재 사용자의 Aqua GUI 도메인에 LaunchAgent를 등록·실행한다.
#
# 사용법:
#   scripts/launchagent.sh install [--recover-only]
#       기본: 상주 데몬(`evoroute daemon`)을 KeepAlive LaunchAgent로 등록한다.
#       --recover-only: 예전 방식. 로드될 때 `evoroute recover`를 한 번만 돌린다.
#   scripts/launchagent.sh uninstall    에이전트를 내린다(SIGTERM: 데몬은 attempt를 그대로 두고 끝난다)
#   scripts/launchagent.sh status       launchd 상태와 데몬 /api/health
#   scripts/launchagent.sh run-once -- <명령> [인자...]
#
# 환경 변수(선택):
#   EVOROUTE_HOME          데이터 폴더 (기본: ~/evoroute). 로그는 <EVOROUTE_HOME>/logs/
#   EVOROUTE_CLI           evoroute CLI 진입점 (기본: <저장소>/dist/src/cli.js)
#   EVOROUTE_PORT          데몬 HTTP 포트 (기본: config.json의 port, 없으면 7788, 127.0.0.1에만 바인드)
#   EVOROUTE_DAEMON_CONCURRENCY, EVOROUTE_TMUX_SOCKET, EVOROUTE_LADDER
#                          설정돼 있으면 plist 환경에 그대로 넣는다
#   평소 운영 설정(allow_full·사다리·상한·포트)은 <EVOROUTE_HOME>/config.json에 둔다. 데몬과 CLI가 같은 파일을 읽는다.
#   EVOROUTE_ONCE_TIMEOUT  run-once 최대 대기 초 (기본: 600)

set -euo pipefail

AGENT_LABEL="dev.evoroute.agent"
ONCE_LABEL="dev.evoroute.once"
UID_NUM="$(id -u)"
DOMAIN="gui/${UID_NUM}"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
AGENT_PLIST="${LAUNCH_AGENTS_DIR}/${AGENT_LABEL}.plist"
ONCE_PLIST="${LAUNCH_AGENTS_DIR}/${ONCE_LABEL}.plist"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
EVOROUTE_HOME="${EVOROUTE_HOME:-${HOME}/evoroute}"
EVOROUTE_CLI="${EVOROUTE_CLI:-${REPO_DIR}/dist/src/cli.js}"
LOG_DIR="${EVOROUTE_HOME}/logs"
OUT_LOG="${LOG_DIR}/launchd.out.log"
ERR_LOG="${LOG_DIR}/launchd.err.log"
DAEMON_OUT_LOG="${LOG_DIR}/daemon.out.log"
DAEMON_ERR_LOG="${LOG_DIR}/daemon.err.log"
# 포트를 환경변수로 받았으면 plist에도 넘긴다(PASS_ENV_KEYS). 아니면 데몬이 config.json에서 읽고, 이 스크립트도 resolve_port로 같은 값을 본다.
EVOROUTE_PORT="${EVOROUTE_PORT:-}"
# write_plist가 읽는다: 1이면 KeepAlive(데몬), 0이면 RunAtLoad 한 번
PLIST_KEEPALIVE=0
PASS_ENV_KEYS=(EVOROUTE_PORT EVOROUTE_DAEMON_CONCURRENCY EVOROUTE_TMUX_SOCKET EVOROUTE_LADDER)
ONCE_TIMEOUT="${EVOROUTE_ONCE_TIMEOUT:-600}"
ONCE_EXIT_FILE=""
ONCE_OUT_FILE=""
ONCE_ERR_FILE=""

usage() {
  cat >&2 <<'EOF'
사용법:
  scripts/launchagent.sh install [--recover-only]
  scripts/launchagent.sh uninstall
  scripts/launchagent.sh status
  scripts/launchagent.sh run-once -- <명령> [인자...]
EOF
}

die() {
  printf '오류: %s\n' "$*" >&2
  exit 1
}

xml_escape() {
  local s="$1"
  s="${s//&/&amp;}"
  s="${s//</&lt;}"
  s="${s//>/&gt;}"
  s="${s//\"/&quot;}"
  s="${s//\'/&apos;}"
  printf '%s' "$s"
}

append_path_dir() {
  local dir="$1"
  [ -n "$dir" ] || return 0
  case ":${BUILT_PATH}:" in
    *":${dir}:"*) ;;
    *)
      if [ -z "${BUILT_PATH}" ]; then
        BUILT_PATH="${dir}"
      else
        BUILT_PATH="${BUILT_PATH}:${dir}"
      fi
      ;;
  esac
}

resolve_node_bin() {
  local nvm_dir="${NVM_DIR:-${HOME}/.nvm}"
  local node_path=""

  if [ -s "${nvm_dir}/nvm.sh" ]; then
    # nvm 22 경로를 최우선으로 찾는다(서브셸에서 로드해 현재 셸 오염 방지).
    node_path="$(
      bash -c '
        export NVM_DIR="$1"
        . "$NVM_DIR/nvm.sh" >/dev/null 2>&1 || exit 1
        nvm which 22 2>/dev/null || nvm which default 2>/dev/null || command -v node 2>/dev/null || true
      ' _ "$nvm_dir" | tail -n 1
    )"
  fi

  if [ -z "$node_path" ] || [ ! -x "$node_path" ]; then
    local latest_v22=""
    local d
    for d in "${nvm_dir}"/versions/node/v22.*/bin/node; do
      if [ -x "$d" ]; then
        latest_v22="$d"
      fi
    done
    if [ -n "$latest_v22" ]; then
      node_path="$latest_v22"
    fi
  fi

  if [ -z "$node_path" ] || [ ! -x "$node_path" ]; then
    node_path="$(command -v node 2>/dev/null || true)"
  fi

  if [ -z "$node_path" ] || [ ! -x "$node_path" ]; then
    die "Node 22 실행 파일을 찾지 못했습니다(~/.nvm 또는 PATH 확인 필요)"
  fi

  printf '%s' "$node_path"
}

build_plist_path() {
  local node_bin="$1"
  local node_dir
  node_dir="$(dirname "$node_bin")"

  BUILT_PATH=""
  append_path_dir "$node_dir"
  append_path_dir "${HOME}/.local/bin"

  # Air 및 다른 대상 Mac에서 claude·codex·agy가 위치한 실제 경로를 추가한다.
  local search_path="${HOME}/.local/bin:${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}:/usr/local/bin:/opt/homebrew/bin"
  local cli found
  for cli in claude codex agy; do
    found="$(PATH="$search_path" command -v "$cli" 2>/dev/null || true)"
    if [ -n "$found" ]; then
      append_path_dir "$(dirname "$found")"
    fi
  done

  append_path_dir "/usr/bin"
  append_path_dir "/bin"
  append_path_dir "/usr/sbin"
  append_path_dir "/sbin"

  printf '%s' "$BUILT_PATH"
}

check_gui_domain() {
  if ! launchctl print "$DOMAIN" >/dev/null 2>&1; then
    die "GUI 도메인(${DOMAIN})이 비활성입니다. 대상 사용자가 macOS GUI에 로그인되어 있는지 확인하세요."
  fi
}

write_plist() {
  local plist_path="$1"
  local label="$2"
  local out_path="$3"
  local err_path="$4"
  local env_path="$5"
  local extra_env_key="$6"
  local extra_env_val="$7"
  shift 7

  mkdir -p "$(dirname "$plist_path")" "${EVOROUTE_HOME}" "${LOG_DIR}"

  {
    cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$(xml_escape "$label")</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProgramArguments</key>
  <array>
EOF
    local arg
    for arg in "$@"; do
      printf '    <string>%s</string>\n' "$(xml_escape "$arg")"
    done
    cat <<EOF
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "${EVOROUTE_HOME}")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>$(xml_escape "${HOME}")</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
    <key>EVOROUTE_HOME</key>
    <string>$(xml_escape "${EVOROUTE_HOME}")</string>
    <key>PATH</key>
    <string>$(xml_escape "${env_path}")</string>
EOF
    local key
    for key in "${PASS_ENV_KEYS[@]}"; do
      if [ -n "${!key:-}" ]; then
        printf '    <key>%s</key>\n    <string>%s</string>\n' "$key" "$(xml_escape "${!key}")"
      fi
    done
    if [ -n "$extra_env_key" ]; then
      cat <<EOF
    <key>$(xml_escape "$extra_env_key")</key>
    <string>$(xml_escape "$extra_env_val")</string>
EOF
    fi
    cat <<EOF
  </dict>
  <key>RunAtLoad</key>
  <true/>
EOF
    if [ "$PLIST_KEEPALIVE" = "1" ]; then
      # 데몬이 비정상 종료(크래시·SIGKILL·실행권 상실 종료 코드 4)하면 launchd가 다시 띄운다(10초 간격 제한).
      # 정상 종료(0)는 다시 띄우지 않는다. 다른 데몬과의 충돌은 --wait-lease로 기다리므로 종료·재시작을 반복하지 않는다.
      # bootout(uninstall)으로 내린 것은 다시 띄우지 않는다.
      cat <<EOF
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>10</integer>
EOF
    fi
    cat <<EOF
  <key>StandardOutPath</key>
  <string>$(xml_escape "$out_path")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$err_path")</string>
</dict>
</plist>
EOF
  } > "$plist_path"

  if command -v plutil >/dev/null 2>&1; then
    plutil -lint "$plist_path" >/dev/null || die "생성된 plist 문법 오류: ${plist_path}"
  fi
}

cmd_install() {
  local mode="daemon"
  case "${1:-}" in
    "") ;;
    --recover-only) mode="recover" ;;
    *) die "install 옵션은 --recover-only뿐입니다: $1" ;;
  esac
  check_gui_domain

  local node_bin env_path
  node_bin="$(resolve_node_bin)"
  env_path="$(build_plist_path "$node_bin")"

  [ -f "${EVOROUTE_CLI}" ] || die "evoroute CLI가 없습니다: ${EVOROUTE_CLI} (먼저 npm run build 실행)"

  launchctl bootout "${DOMAIN}/${AGENT_LABEL}" >/dev/null 2>&1 || true
  if [ "$mode" = "daemon" ]; then
    # 상주 데몬: 시작 때 recover, 중단된 미션 이어 가기, 대기열 실행, 127.0.0.1 API.
    PLIST_KEEPALIVE=1
    # --wait-lease: 수동 데몬이 같은 데이터 폴더를 잡고 있으면 종료하지 않고 빌 때까지 기다린다.
    write_plist "$AGENT_PLIST" "$AGENT_LABEL" "$DAEMON_OUT_LOG" "$DAEMON_ERR_LOG" "$env_path" "" "" \
      "$node_bin" "$EVOROUTE_CLI" "daemon" "--wait-lease"
  else
    # 예전 방식: 로드될 때 미수거 attempt를 한 번 정리한다.
    PLIST_KEEPALIVE=0
    write_plist "$AGENT_PLIST" "$AGENT_LABEL" "$OUT_LOG" "$ERR_LOG" "$env_path" "" "" \
      "$node_bin" "$EVOROUTE_CLI" "recover"
  fi
  launchctl bootstrap "$DOMAIN" "$AGENT_PLIST"

  printf '등록 완료: %s (%s, %s)\n' "$AGENT_LABEL" "$DOMAIN" "$( [ "$mode" = "daemon" ] && echo "상주 데몬" || echo "recover 1회" )"
  printf '  plist: %s\n' "$AGENT_PLIST"
  if [ "$mode" = "daemon" ]; then
    printf '  API: http://127.0.0.1:%s (토큰 파일 %s/.token, 600)\n' "$(resolve_port)" "$EVOROUTE_HOME"
    printf '  stdout: %s\n  stderr: %s\n' "$DAEMON_OUT_LOG" "$DAEMON_ERR_LOG"
    wait_health 15 || printf '경고: 15초 안에 등록된 데몬(launchd pid)이 /api/health에 응답하지 않았습니다. 다른 데몬이 이 데이터 폴더를 잡고 있으면 끝날 때까지 기다립니다. %s를 확인하세요\n' "$DAEMON_OUT_LOG" >&2
  else
    printf '  stdout: %s\n  stderr: %s\n' "$OUT_LOG" "$ERR_LOG"
  fi
}

# 데몬 포트: 환경변수 > config.json의 port > 7788 (데몬과 같은 순서)
resolve_port() {
  if [ -n "$EVOROUTE_PORT" ]; then
    printf '%s' "$EVOROUTE_PORT"
    return 0
  fi
  local cfg="${EVOROUTE_HOME}/config.json" port=""
  if [ -f "$cfg" ] && command -v node >/dev/null 2>&1; then
    port="$(node -e 'try{const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(Number.isInteger(c.port))process.stdout.write(String(c.port))}catch{}' "$cfg" 2>/dev/null || true)"
  fi
  printf '%s' "${port:-7788}"
}

health() {
  command -v curl >/dev/null 2>&1 || return 1
  curl -fsS --max-time 2 "http://127.0.0.1:$(resolve_port)/api/health" 2>/dev/null
}

# launchd가 이 에이전트로 띄운 프로세스의 pid(없으면 빈 문자열)
job_pid() {
  launchctl print "${DOMAIN}/${AGENT_LABEL}" 2>/dev/null | awk '$1 == "pid" && $2 == "=" { print $3; exit }'
}

# health 응답의 pid
health_pid() {
  printf '%s' "$1" | sed -n 's/.*"pid":\([0-9][0-9]*\).*/\1/p'
}

# 등록된 job의 pid와 /api/health의 pid가 같을 때만 성공(같은 포트의 다른 프로세스를 성공으로 보지 않는다)
wait_health() {
  local limit="$1" i=0 out pid
  while [ "$i" -lt "$limit" ]; do
    pid="$(job_pid)"
    if [ -n "$pid" ] && out="$(health)" && [ "$(health_pid "$out")" = "$pid" ]; then
      printf '  health(pid %s): %s\n' "$pid" "$out"
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done
  return 1
}

cmd_uninstall() {
  # bootout은 SIGTERM을 보낸다. 데몬은 새 미션을 꺼내지 않고 실행 중 attempt를 그대로 둔 채 끝나며,
  # 다음에 데몬(또는 resume)을 띄우면 recover로 이어 간다. 데이터·로그·토큰은 지우지 않는다.
  local err="" i=0
  if launchctl print "${DOMAIN}/${AGENT_LABEL}" >/dev/null 2>&1; then
    err="$(launchctl bootout "${DOMAIN}/${AGENT_LABEL}" 2>&1)" || true
    # 등록 해제가 끝날 때까지 확인한다(데몬이 SIGTERM을 받고 끝나는 시간 포함)
    while launchctl print "${DOMAIN}/${AGENT_LABEL}" >/dev/null 2>&1; do
      i=$((i + 1))
      if [ "$i" -gt 20 ]; then
        die "등록 해제를 확인하지 못했습니다: ${DOMAIN}/${AGENT_LABEL} (bootout: ${err:-응답 없음}). plist는 남겨 둡니다: ${AGENT_PLIST}"
      fi
      sleep 0.5
    done
    printf '등록 해제: %s (%s)\n' "$AGENT_LABEL" "$DOMAIN"
  else
    printf '등록돼 있지 않음: %s (%s)\n' "$AGENT_LABEL" "$DOMAIN"
  fi
  if [ -f "$AGENT_PLIST" ]; then
    rm -f "$AGENT_PLIST"
    printf '제거 완료: %s\n' "$AGENT_PLIST"
  else
    printf '제거할 plist 없음: %s\n' "$AGENT_PLIST"
  fi
}

cmd_status() {
  printf '도메인: %s\n' "$DOMAIN"
  printf 'plist: %s (%s)\n' "$AGENT_PLIST" "$( [ -f "$AGENT_PLIST" ] && echo "있음" || echo "없음" )"
  printf '로그: %s\n' "$LOG_DIR"

  local info out pid hpid port
  port="$(resolve_port)"
  if info="$(launchctl print "${DOMAIN}/${AGENT_LABEL}" 2>&1)"; then
    printf '상태: 등록됨\n'
    printf '%s\n' "$info" | grep -E '^[[:space:]]*(state|pid|last exit code|path|runs) =' || true
    pid="$(job_pid)"
    if out="$(health)"; then
      hpid="$(health_pid "$out")"
      if [ -n "$pid" ] && [ "$hpid" = "$pid" ]; then
        printf 'API: http://127.0.0.1:%s 응답(등록된 데몬 pid %s) %s\n' "$port" "$pid" "$out"
      else
        printf 'API: http://127.0.0.1:%s 응답은 다른 프로세스(pid %s)입니다. 등록된 job pid: %s (실행권 대기 중이거나 수동 데몬)\n' "$port" "${hpid:-?}" "${pid:-없음}"
      fi
    else
      printf 'API: http://127.0.0.1:%s 응답 없음(recover 모드이거나 데몬이 내려가 있음)\n' "$port"
    fi
    return 0
  else
    printf '상태: 미등록\n'
    return 1
  fi
}

cmd_run_once() {
  if [ "${1:-}" = "--" ]; then
    shift
  fi
  [ "$#" -gt 0 ] || die "run-once 뒤에 실행할 명령이 필요합니다 (예: scripts/launchagent.sh run-once -- <명령...>)"

  check_gui_domain

  local node_bin env_path
  node_bin="$(resolve_node_bin)"
  env_path="$(build_plist_path "$node_bin")"

  local -a user_cmd=("$@")
  # dist/src/cli.js처럼 실행 비트가 없는 .js 파일을 직접 넘겨도 node로 실행되게 보정한다.
  case "${user_cmd[0]}" in
    *.js|*.mjs|*.cjs)
      if [ -f "${user_cmd[0]}" ] && [ ! -x "${user_cmd[0]}" ]; then
        user_cmd=("$node_bin" "${user_cmd[@]}")
      fi
      ;;
  esac

  mkdir -p "${EVOROUTE_HOME}"
  local run_id="$$-$(date +%s)"
  ONCE_OUT_FILE="${EVOROUTE_HOME}/launchd.once.${run_id}.out.log"
  ONCE_ERR_FILE="${EVOROUTE_HOME}/launchd.once.${run_id}.err.log"
  ONCE_EXIT_FILE="${EVOROUTE_HOME}/.launchd.once.${run_id}.exit"

  cleanup_once() {
    launchctl bootout "${DOMAIN}/${ONCE_LABEL}" >/dev/null 2>&1 || true
    rm -f "$ONCE_PLIST"
    [ -n "${ONCE_EXIT_FILE:-}" ] && rm -f "$ONCE_EXIT_FILE" "${ONCE_EXIT_FILE}.tmp"
    [ -n "${ONCE_OUT_FILE:-}" ] && rm -f "$ONCE_OUT_FILE"
    [ -n "${ONCE_ERR_FILE:-}" ] && rm -f "$ONCE_ERR_FILE"
  }
  trap cleanup_once EXIT

  launchctl bootout "${DOMAIN}/${ONCE_LABEL}" >/dev/null 2>&1 || true
  rm -f "$ONCE_OUT_FILE" "$ONCE_ERR_FILE" "$ONCE_EXIT_FILE" "${ONCE_EXIT_FILE}.tmp"

  local wrapper_script
  wrapper_script='ec=0; "$@" || ec=$?; printf "%s\n" "$ec" > "${EVOROUTE_ONCE_EXIT}.tmp" && mv -f "${EVOROUTE_ONCE_EXIT}.tmp" "${EVOROUTE_ONCE_EXIT}"; exit "$ec"'

  write_plist \
    "$ONCE_PLIST" \
    "$ONCE_LABEL" \
    "$ONCE_OUT_FILE" \
    "$ONCE_ERR_FILE" \
    "$env_path" \
    "EVOROUTE_ONCE_EXIT" \
    "$ONCE_EXIT_FILE" \
    "/bin/bash" \
    "-c" \
    "$wrapper_script" \
    "evoroute-once" \
    "${user_cmd[@]}"

  launchctl bootstrap "$DOMAIN" "$ONCE_PLIST"

  local elapsed=0
  local never_started=0
  local ec=""
  while [ "$elapsed" -lt "$ONCE_TIMEOUT" ]; do
    if [ -f "$ONCE_EXIT_FILE" ]; then
      ec="$(cat "$ONCE_EXIT_FILE" 2>/dev/null || true)"
      break
    fi

    # launchd 자체가 실행에 실패해 exit_file을 못 쓴 경우를 감지한다.
    if [ "$elapsed" -ge 2 ]; then
      local job_info state_line runs
      job_info="$(launchctl print "${DOMAIN}/${ONCE_LABEL}" 2>/dev/null || true)"
      state_line="$(printf '%s\n' "$job_info" | grep -E '^[[:space:]]*state =' | head -n 1 || true)"
      runs="$(printf '%s\n' "$job_info" | awk -F'= ' '/^[[:space:]]*runs =/{print $2; exit}' || true)"
      # launchd가 아직 한 번도 띄우지 않았으면(runs = 0) 끝난 것으로 보지 않는다.
      # GUI 세션이 로그아웃·재시동 중이면 등록은 되지만 영영 시작되지 않으므로 20초 뒤 알린다.
      if [[ "$state_line" == *"not running"* ]] && [ "${runs:-0}" = "0" ]; then
        if [ "$elapsed" -ge 20 ]; then
          never_started=1
          break
        fi
      elif [[ "$state_line" == *"not running"* ]] && [ ! -f "$ONCE_EXIT_FILE" ]; then
        sleep 1
        if [ -f "$ONCE_EXIT_FILE" ]; then
          ec="$(cat "$ONCE_EXIT_FILE" 2>/dev/null || true)"
        else
          local last_ec
          last_ec="$(launchctl print "${DOMAIN}/${ONCE_LABEL}" 2>/dev/null | awk -F'= ' '/last exit code =/{print $2; exit}' || true)"
          ec="${last_ec:-1}"
        fi
        break
      fi
    fi

    sleep 1
    elapsed=$((elapsed + 1))
  done

  # 끝난 뒤 bootout하고 임시 plist 제거(trap에서도 보장)
  launchctl bootout "${DOMAIN}/${ONCE_LABEL}" >/dev/null 2>&1 || true
  rm -f "$ONCE_PLIST"

  # launchd.out.log / launchd.err.log에도 최근 실행 로그를 남기고 현재 터미널로 출력한다.
  if [ -f "$ONCE_OUT_FILE" ]; then
    cat "$ONCE_OUT_FILE" >> "$OUT_LOG"
    cat "$ONCE_OUT_FILE"
  fi
  if [ -f "$ONCE_ERR_FILE" ]; then
    cat "$ONCE_ERR_FILE" >> "$ERR_LOG"
    if [ -s "$ONCE_ERR_FILE" ]; then
      cat "$ONCE_ERR_FILE" >&2
    fi
  fi
  rm -f "$ONCE_OUT_FILE" "$ONCE_ERR_FILE" "$ONCE_EXIT_FILE" "${ONCE_EXIT_FILE}.tmp"

  if [ "$never_started" = "1" ]; then
    die "LaunchAgent가 등록됐지만 시작되지 않았습니다(runs = 0). ${DOMAIN} GUI 세션이 로그아웃·재시동 중이거나 멈춘 상태일 수 있습니다. 대상 Mac 화면을 확인하세요."
  fi

  if [ -z "$ec" ]; then
    die "run-once 시간 초과 (${ONCE_TIMEOUT}초)"
  fi

  case "$ec" in
    0) return 0 ;;
    *[!0-9]*) return 1 ;;
    *) return "$ec" ;;
  esac
}

main() {
  local subcmd="${1:-}"
  [ -n "$subcmd" ] || { usage; exit 2; }
  shift

  case "$subcmd" in
    install)   cmd_install "$@" ;;
    uninstall) cmd_uninstall "$@" ;;
    status)    cmd_status "$@" ;;
    run-once)  cmd_run_once "$@" ;;
    -h|--help|help) usage; exit 0 ;;
    *)
      printf '알 수 없는 하위 명령: %s\n' "$subcmd" >&2
      usage
      exit 2
      ;;
  esac
}

main "$@"
