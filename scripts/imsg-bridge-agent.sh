#!/usr/bin/env bash
# evoroute 문자 브리지(imsg-bridge) LaunchAgent 관리 스크립트 (mission-8)
#
# imsg-bridge는 상주 데몬(dev.evoroute.agent)과 다른 별도 프로세스·별도 LaunchAgent(dev.evoroute.imsg-bridge)로 돈다.
# chat.db를 읽는 Full Disk Access와 Messages.app 자동화 권한은 이 브리지에만 준다. 데몬·코딩 에이전트(claude·codex·agy)는
# 두 권한을 받지 않는다.
#
# 권한 분리 방식: macOS 개인정보 보호(TCC)는 실행 파일 단위로 권한을 준다. 데몬과 같은 node 실행 파일에 FDA를 주면 데몬도
# 그 권한을 갖게 되므로, install은 node를 <IMSG_HOME>/bin/evoroute-imsg-node로 복사하고 별도 식별자로 ad-hoc 재서명한다.
# FDA는 이 사본에만 준다(docs/ops/air-imsg-setup.md). node를 올린 뒤에는 install을 다시 하고 FDA를 다시 줘야 한다.
# FDA를 가진 프로세스가 저장소(에이전트가 고칠 수 있는 dist/)의 코드를 싣지 않도록, install 때 빌드 결과(dist/src·package.json·
# patterns/·node_modules/yaml)를 <IMSG_HOME>/app(700)에 스냅샷으로 복사해 그 사본만 실행한다(심볼릭 링크는 거부). 코드를 바꾸면
# 빌드 후 update-app으로 스냅샷만 바꾼다(node 사본이 그대로라 권한을 다시 줄 필요가 없다).
# NODE_OPTIONS·NODE_PATH는 plist 환경에 넣지 않고(launchd는 상속하지 않는다) 문자열 코드 생성은 끈다.
#
# 사용법:
#   scripts/imsg-bridge-agent.sh install [--force]   node 사본·plist를 만들고 gui/$UID에 등록한다
#                                                    config.json의 sms.enabled가 true가 아니면(기본 비활성) 거부한다(--force로 무시)
#   scripts/imsg-bridge-agent.sh update-app          코드 스냅샷만 새 빌드로 바꾸고(node 사본·권한은 그대로) 등록돼 있으면 다시 띄운다
#   scripts/imsg-bridge-agent.sh status              launchd 상태·node 사본·최근 로그
#   scripts/imsg-bridge-agent.sh uninstall           등록 해제와 plist 제거(상태 파일·node 사본은 남긴다)
#   scripts/imsg-bridge-agent.sh plist               등록하지 않고 만들 plist를 표준 출력으로 보여 준다(점검용)
#
# 환경 변수(선택):
#   EVOROUTE_HOME   evoroute 데이터 폴더(기본 ~/evoroute). config.json·데몬 토큰(.token)을 여기서 읽는다
#   EVOROUTE_CLI    복사할 빌드의 CLI 진입점(기본 <저장소>/dist/src/cli.js). 그 저장소의 dist/src·package.json·node_modules/yaml을 복사한다
#   IMSG_HOME       브리지 전용 폴더(기본 ~/.evoroute-imsg): bin/(node 사본)·app/(코드 스냅샷)·state.json·logs/
#   IMSG_NODE_SRC   복사할 node 실행 파일(기본: nvm의 node 22 또는 PATH의 node)

set -euo pipefail

LABEL="dev.evoroute.imsg-bridge"
UID_NUM="$(id -u)"
DOMAIN="gui/${UID_NUM}"
LAUNCH_AGENTS_DIR="${HOME}/Library/LaunchAgents"
PLIST="${LAUNCH_AGENTS_DIR}/${LABEL}.plist"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
EVOROUTE_HOME="${EVOROUTE_HOME:-${HOME}/evoroute}"
EVOROUTE_CLI="${EVOROUTE_CLI:-${REPO_DIR}/dist/src/cli.js}"
IMSG_HOME="${IMSG_HOME:-${HOME}/.evoroute-imsg}"
# 끝의 '/'를 지운다: "링크/"는 [ -L ]에 링크로 보이지 않는다
while [ "${IMSG_HOME%/}" != "$IMSG_HOME" ] && [ "$IMSG_HOME" != "/" ]; do IMSG_HOME="${IMSG_HOME%/}"; done
NODE_COPY="${IMSG_HOME}/bin/evoroute-imsg-node"
APP_DIR="${IMSG_HOME}/app"
APP_CLI="${APP_DIR}/dist/src/cli.js"
LOG_DIR="${IMSG_HOME}/logs"
OUT_LOG="${LOG_DIR}/bridge.out.log"
ERR_LOG="${LOG_DIR}/bridge.err.log"
STATE_FILE="${IMSG_HOME}/state.json"

usage() {
  cat >&2 <<'EOF'
사용법:
  scripts/imsg-bridge-agent.sh install [--force]
  scripts/imsg-bridge-agent.sh update-app
  scripts/imsg-bridge-agent.sh status
  scripts/imsg-bridge-agent.sh uninstall
  scripts/imsg-bridge-agent.sh plist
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

resolve_node_src() {
  if [ -n "${IMSG_NODE_SRC:-}" ]; then
    [ -x "${IMSG_NODE_SRC}" ] || die "IMSG_NODE_SRC가 실행 파일이 아닙니다: ${IMSG_NODE_SRC}"
    printf '%s' "${IMSG_NODE_SRC}"
    return 0
  fi
  local nvm_dir="${NVM_DIR:-${HOME}/.nvm}" node_path="" d
  for d in "${nvm_dir}"/versions/node/v22.*/bin/node; do
    [ -x "$d" ] && node_path="$d"
  done
  if [ -z "$node_path" ]; then
    node_path="$(command -v node 2>/dev/null || true)"
  fi
  [ -n "$node_path" ] && [ -x "$node_path" ] || die "Node 22 실행 파일을 찾지 못했습니다(IMSG_NODE_SRC로 지정)"
  printf '%s' "$node_path"
}

# config.json의 sms.enabled(true면 0). node 없이도 동작하도록 실패하면 비활성으로 본다.
sms_enabled() {
  local cfg="${EVOROUTE_HOME}/config.json" node_bin
  [ -f "$cfg" ] || return 1
  node_bin="$(command -v node 2>/dev/null || true)"
  [ -n "$node_bin" ] || node_bin="${NODE_COPY}"
  [ -x "$node_bin" ] || return 1
  "$node_bin" -e 'try{const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));process.exit(c&&c.sms&&c.sms.enabled===true?0:1)}catch{process.exit(1)}' "$cfg" >/dev/null 2>&1
}

write_plist() {
  local node_bin="$1"
  cat <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$(xml_escape "$LABEL")</string>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml_escape "$node_bin")</string>
    <string>--disallow-code-generation-from-strings</string>
    <string>$(xml_escape "$APP_CLI")</string>
    <string>imsg-bridge</string>
    <string>--state</string>
    <string>$(xml_escape "$STATE_FILE")</string>
  </array>
  <key>WorkingDirectory</key>
  <string>$(xml_escape "$IMSG_HOME")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>HOME</key>
    <string>$(xml_escape "$HOME")</string>
    <key>LANG</key>
    <string>en_US.UTF-8</string>
    <key>EVOROUTE_HOME</key>
    <string>$(xml_escape "$EVOROUTE_HOME")</string>
    <key>PATH</key>
    <string>/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>ProcessType</key>
  <string>Background</string>
  <key>StandardOutPath</key>
  <string>$(xml_escape "$OUT_LOG")</string>
  <key>StandardErrorPath</key>
  <string>$(xml_escape "$ERR_LOG")</string>
</dict>
</plist>
EOF
}

check_gui_domain() {
  launchctl print "$DOMAIN" >/dev/null 2>&1 || die "GUI 도메인(${DOMAIN})이 비활성입니다. 대상 사용자가 macOS GUI에 로그인되어 있는지 확인하세요."
}

# 폴더를 만들고(없으면) 심볼릭 링크가 아니고 이 사용자 소유인지 본다. 두 번째 인자가 keep이 아니면 700으로 맞춘다.
# HOME 아래 경로면 HOME 바로 아래부터 그 경로까지 이미 있는 각 구성 요소가 심볼릭 링크가 아닌지 본다(상위 폴더 링크로 밖에 쓰지 않게).
# HOME 밖의 경로(직접 지정한 IMSG_HOME)는 그 폴더의 부모만 본다(/tmp→/private/tmp 같은 시스템 링크는 허용).
check_path_links() {
  local d="$1" rel cur part
  case "$d" in
    "${HOME}"/*)
      rel="${d#"${HOME}"/}"
      cur="$HOME"
      local IFS=/
      for part in $rel; do
        [ -n "$part" ] || continue
        cur="${cur}/${part}"
        if [ -L "$cur" ]; then die "경로에 심볼릭 링크가 있습니다: ${cur}"; fi
        [ -e "$cur" ] || break
      done
      ;;
    *)
      if [ -L "$(dirname "$d")" ]; then die "경로에 심볼릭 링크가 있습니다: $(dirname "$d")"; fi
      ;;
  esac
}

safe_dir() {
  local d="$1" mode="${2:-private}"
  while [ "${d%/}" != "$d" ] && [ "$d" != "/" ]; do d="${d%/}"; done
  check_path_links "$d"
  [ -L "$d" ] && die "심볼릭 링크인 폴더는 쓰지 않습니다: ${d}"
  mkdir -p "$d"
  check_path_links "$d"
  [ -L "$d" ] && die "심볼릭 링크인 폴더는 쓰지 않습니다: ${d}"
  [ -d "$d" ] || die "폴더가 아닙니다: ${d}"
  [ -O "$d" ] || die "이 사용자 소유의 폴더가 아닙니다: ${d}"
  if [ "$mode" != "keep" ]; then chmod 700 "$d"; fi
}

# 임시 파일을 최종 경로로 옮긴다. 최종 경로가 심볼릭 링크·폴더면(링크를 따라가거나 폴더 안으로 들어가지 않게) 거부한다.
place_file() {
  local tmp="$1" dest="$2"
  if [ -L "$dest" ] || [ -d "$dest" ]; then
    rm -f "$tmp"
    die "설치 자리에 심볼릭 링크나 폴더가 있습니다: ${dest}"
  fi
  mv -f "$tmp" "$dest"
  { [ -f "$dest" ] && [ ! -L "$dest" ] && [ -O "$dest" ]; } || die "설치한 파일을 확인하지 못했습니다: ${dest}"
}

# node를 브리지 전용 사본으로 복사하고 별도 식별자로 ad-hoc 재서명한다(FDA를 이 사본에만 주기 위해).
# 임시 파일은 mktemp로 예측할 수 없는 이름에 배타적으로 만든다(고정 이름 .tmp를 미리 링크로 심어 두는 공격 방지).
make_node_copy() {
  local src="$1" tmp
  safe_dir "$IMSG_HOME"
  safe_dir "${IMSG_HOME}/bin"
  safe_dir "$LOG_DIR"
  tmp="$(mktemp "${IMSG_HOME}/bin/.evoroute-imsg-node.XXXXXX")" || die "임시 파일을 만들지 못했습니다"
  cp -f "$src" "$tmp"
  chmod 700 "$tmp"
  if command -v codesign >/dev/null 2>&1; then
    codesign --force --sign - --identifier "$LABEL" "$tmp" >/dev/null 2>&1 || { rm -f "$tmp"; die "node 사본을 재서명하지 못했습니다(codesign)"; }
  fi
  place_file "$tmp" "$NODE_COPY"
  # Homebrew node처럼 libnode.*.dylib를 @rpath(@executable_path/../lib)로 싣는 빌드는 라이브러리도 함께 옮긴다
  local lib src_lib
  src_lib="$(cd "$(dirname "$src")/../lib" 2>/dev/null && pwd || true)"
  if [ -n "$src_lib" ] && ls "$src_lib"/libnode.*.dylib >/dev/null 2>&1; then
    safe_dir "${IMSG_HOME}/lib"
    for lib in "$src_lib"/libnode.*.dylib; do
      tmp="$(mktemp "${IMSG_HOME}/lib/.libnode.XXXXXX")" || die "임시 파일을 만들지 못했습니다"
      cp -f "$lib" "$tmp"
      chmod 600 "$tmp"
      place_file "$tmp" "${IMSG_HOME}/lib/$(basename "$lib")"
    done
  fi
  "$NODE_COPY" -e 'require("node:sqlite")' >/dev/null 2>&1 || die "node 사본이 실행되지 않습니다(${NODE_COPY}). 공식 Node 22(nvm)를 IMSG_NODE_SRC로 지정하세요"
}

# 빌드 결과를 <IMSG_HOME>/app으로 스냅샷 복사한다(FDA 프로세스가 저장소 코드를 직접 싣지 않게).
make_app_copy() {
  local src_root
  src_root="$(cd "$(dirname "$EVOROUTE_CLI")/../.." && pwd)"
  [ -f "${src_root}/dist/src/imsg/bridge.js" ] || die "빌드 결과가 없습니다: ${src_root}/dist/src (먼저 npm run build 실행)"
  [ -d "${src_root}/node_modules/yaml" ] || die "의존성이 없습니다: ${src_root}/node_modules/yaml (npm ci 실행)"
  safe_dir "$IMSG_HOME"
  [ -L "$APP_DIR" ] && die "앱 사본 자리에 심볼릭 링크가 있습니다: ${APP_DIR}"
  # 원본 쪽 링크는 받지 않는다: 링크가 스냅샷 밖(쓰기 가능한 곳)의 코드를 가리키게 하면 분리가 무너진다
  local p
  for p in "${src_root}/dist" "${src_root}/dist/src" "${src_root}/package.json" "${src_root}/patterns" "${src_root}/node_modules" "${src_root}/node_modules/yaml"; do
    [ -L "$p" ] && die "복사할 원본에 심볼릭 링크가 있습니다: ${p}"
  done
  local tmp
  tmp="$(mktemp -d "${IMSG_HOME}/.app.XXXXXX")" || die "임시 폴더를 만들지 못했습니다"
  mkdir -p "${tmp}/dist" "${tmp}/node_modules"
  cp -R "${src_root}/dist/src" "${tmp}/dist/src"
  cp "${src_root}/package.json" "${tmp}/package.json"
  if [ -d "${src_root}/patterns" ]; then
    cp -R "${src_root}/patterns" "${tmp}/patterns"
  fi
  cp -R "${src_root}/node_modules/yaml" "${tmp}/node_modules/yaml"
  if [ -n "$(find "$tmp" -type l -print -quit)" ]; then
    rm -rf "$tmp"
    die "코드 스냅샷에 심볼릭 링크가 있어 거부합니다(원본 빌드를 확인하세요)"
  fi
  chmod -R go-rwx "$tmp"
  chmod 700 "$tmp"
  [ -L "$APP_DIR" ] && { rm -rf "$tmp"; die "앱 사본 자리에 심볼릭 링크가 있습니다: ${APP_DIR}"; }
  rm -rf "$APP_DIR"
  mv "$tmp" "$APP_DIR"
  { [ -d "$APP_DIR" ] && [ ! -L "$APP_DIR" ] && [ -f "$APP_CLI" ]; } || die "코드 스냅샷을 확인하지 못했습니다: ${APP_DIR}"
}

cmd_install() {
  local force=0
  case "${1:-}" in
    "") ;;
    --force) force=1 ;;
    *) die "install 옵션은 --force뿐입니다: $1" ;;
  esac
  [ "$(uname -s)" = "Darwin" ] || die "imsg-bridge는 macOS 전용입니다"
  if ! sms_enabled; then
    if [ "$force" = "1" ]; then
      printf '경고: %s/config.json의 sms.enabled가 true가 아닙니다(기본 비활성). --force로 등록하지만 브리지는 켜질 때까지 종료 코드 2로 멈춥니다\n' "$EVOROUTE_HOME" >&2
    else
      die "${EVOROUTE_HOME}/config.json의 sms.enabled가 true가 아닙니다(기본 비활성). 문자 연동을 켜기로 했을 때만 설치하세요(docs/ops/air-imsg-setup.md)"
    fi
  fi
  [ -f "$EVOROUTE_CLI" ] || die "evoroute CLI가 없습니다: ${EVOROUTE_CLI} (먼저 npm run build 실행)"
  check_gui_domain

  make_node_copy "$(resolve_node_src)"
  make_app_copy
  "$NODE_COPY" "$APP_CLI" help >/dev/null 2>&1 || die "앱 사본이 실행되지 않습니다: ${APP_CLI}"
  safe_dir "$LAUNCH_AGENTS_DIR" keep
  launchctl bootout "${DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
  local plist_tmp
  plist_tmp="$(mktemp "${LAUNCH_AGENTS_DIR}/.${LABEL}.XXXXXX")" || die "임시 파일을 만들지 못했습니다"
  write_plist "$NODE_COPY" > "$plist_tmp"
  if command -v plutil >/dev/null 2>&1; then
    plutil -lint "$plist_tmp" >/dev/null || { rm -f "$plist_tmp"; die "생성된 plist 문법 오류"; }
  fi
  chmod 644 "$plist_tmp"
  place_file "$plist_tmp" "$PLIST"
  launchctl bootstrap "$DOMAIN" "$PLIST"

  printf '등록 완료: %s (%s)\n' "$LABEL" "$DOMAIN"
  printf '  plist: %s\n' "$PLIST"
  printf '  node 사본(FDA는 이 파일에만): %s\n' "$NODE_COPY"
  printf '  코드 스냅샷: %s (코드를 바꾸면 빌드 후 update-app)\n' "$APP_DIR"
  printf '  상태 파일: %s\n  로그: %s, %s\n' "$STATE_FILE" "$OUT_LOG" "$ERR_LOG"
  printf '다음: 시스템 설정 > 개인정보 보호 및 보안 > 전체 디스크 접근 권한에 위 node 사본을 추가하고,\n'
  printf '      첫 답장 발송 때 뜨는 "Messages 제어" 요청을 허용하세요(docs/ops/air-imsg-setup.md)\n'
}

cmd_update_app() {
  safe_dir "$IMSG_HOME"
  [ -x "$NODE_COPY" ] || die "node 사본이 없습니다: ${NODE_COPY} (먼저 install)"
  make_app_copy
  "$NODE_COPY" "$APP_CLI" help >/dev/null 2>&1 || die "앱 사본이 실행되지 않습니다: ${APP_CLI}"
  printf '코드 스냅샷을 바꿨습니다: %s\n' "$APP_DIR"
  if command -v launchctl >/dev/null 2>&1 && launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1; then
    launchctl kickstart -k "${DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
    printf '다시 띄웠습니다: %s\n' "$LABEL"
  fi
}

cmd_status() {
  printf '도메인: %s\n' "$DOMAIN"
  printf 'plist: %s (%s)\n' "$PLIST" "$( [ -f "$PLIST" ] && echo 있음 || echo 없음 )"
  printf 'node 사본: %s (%s)\n' "$NODE_COPY" "$( [ -x "$NODE_COPY" ] && echo 있음 || echo 없음 )"
  printf '코드 스냅샷: %s (%s)\n' "$APP_DIR" "$( [ -f "$APP_CLI" ] && echo 있음 || echo 없음 )"
  printf '상태 파일: %s (%s)\n' "$STATE_FILE" "$( [ -f "$STATE_FILE" ] && echo 있음 || echo 없음 )"
  printf 'sms.enabled: %s\n' "$( sms_enabled && echo true || echo 'false(기본 비활성)' )"
  local info rc=0
  if info="$(launchctl print "${DOMAIN}/${LABEL}" 2>&1)"; then
    printf '상태: 등록됨\n'
    printf '%s\n' "$info" | grep -E '^[[:space:]]*(state|pid|last exit code|runs) =' || true
  else
    printf '상태: 미등록\n'
    rc=1
  fi
  if [ -f "$OUT_LOG" ]; then
    printf -- '--- 최근 로그(%s) ---\n' "$OUT_LOG"
    tail -n 5 "$OUT_LOG" || true
  fi
  if [ -s "$ERR_LOG" ]; then
    printf -- '--- 최근 오류(%s) ---\n' "$ERR_LOG"
    tail -n 5 "$ERR_LOG" || true
  fi
  return "$rc"
}

cmd_uninstall() {
  local i=0
  if launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1; then
    launchctl bootout "${DOMAIN}/${LABEL}" >/dev/null 2>&1 || true
    while launchctl print "${DOMAIN}/${LABEL}" >/dev/null 2>&1; do
      i=$((i + 1))
      [ "$i" -le 20 ] || die "등록 해제를 확인하지 못했습니다: ${DOMAIN}/${LABEL}"
      sleep 0.5
    done
    printf '등록 해제: %s (%s)\n' "$LABEL" "$DOMAIN"
  else
    printf '등록돼 있지 않음: %s (%s)\n' "$LABEL" "$DOMAIN"
  fi
  if [ -f "$PLIST" ]; then
    rm -f "$PLIST"
    printf '제거 완료: %s\n' "$PLIST"
  fi
  printf '남겨 둔 것: 상태 파일 %s, node 사본 %s\n' "$STATE_FILE" "$NODE_COPY"
  printf '권한도 거두려면 시스템 설정에서 node 사본의 전체 디스크 접근 권한과 Messages 자동화를 끄세요\n'
}

main() {
  local sub="${1:-}"
  [ -n "$sub" ] || { usage; exit 2; }
  shift
  case "$sub" in
    install)   cmd_install "$@" ;;
    update-app) cmd_update_app "$@" ;;
    status)    cmd_status "$@" ;;
    uninstall) cmd_uninstall "$@" ;;
    plist)     write_plist "$NODE_COPY" ;;
    -h|--help|help) usage; exit 0 ;;
    *) printf '알 수 없는 하위 명령: %s\n' "$sub" >&2; usage; exit 2 ;;
  esac
}

# 테스트가 함수만 불러 쓸 수 있게 source로 읽을 때는 main을 돌리지 않는다
if [ "${BASH_SOURCE[0]}" = "$0" ]; then
  main "$@"
fi
