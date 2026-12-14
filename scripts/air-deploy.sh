#!/usr/bin/env bash
# evoroute Air(moomoo_admin) 최신화 배포 스크립트
#
# 원격 GitHub 저장소 없이 로컬 git bundle + scp만으로 Air(macOS 12.7.6, ~/.nvm Node 22)의
# ~/evoroute-src를 지정 브랜치(기본 main)로 안전하게 동기화하고,
# 빌드 · Node 22 전체 테스트 · 자체 운영 시험지(eval:ops) · LaunchAgent(dev.evoroute.agent)
# 재기동 · /api/health 헬스체크까지 일괄 수행한다.
#
# 안전 원칙:
#   - 로컬 및 원격 저장소에 미커밋 변경이 있으면 즉시 중단한다.
#   - 원격 경로는 시스템·홈 직하 기본 폴더 및 '.'/'..' 세그먼트를 거부한다.
#   - 비-git 기존 폴더는 package.json(name="evoroute")이 확인된 evoroute 소스 폴더이거나
#     --adopt-nongit을 명시한 경우에만 백업 후 교체한다.
#   - 원격 Node 버전이 22.19 이상(package.json engines)이 아니면 즉시 중단한다.
#   - 모든 원격 인자는 printf '%q'로 이스케이프해 SSH 원격 셸 해석을 차단하며,
#     로컬·원격 trap(EXIT/INT/TERM)으로 임시 번들과 스테이징 폴더를 정리한다.
#   - imsg-bridge(dev.evoroute.imsg-bridge)는 Air GUI 권한(전체 디스크 접근 권한·Messages 자동화)
#     설정 전까지 절대 자동으로 설치하거나 기동하지 않는다(수동 안내 경로만 출력).
#
# 사용법:
#   scripts/air-deploy.sh [--host moomoo_admin] [--remote-dir ~/evoroute-src] [--branch main] [--skip-tests] [--adopt-nongit] [--dry-run]
#
# 환경 변수(선택):
#   EVOROUTE_DEPLOY_REPO   배포 기준 로컬 Git 저장소 경로 (기본: 이 스크립트의 상위 저장소 루트)

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="${EVOROUTE_DEPLOY_REPO:-$(cd "${SCRIPT_DIR}/.." && pwd)}"

HOST="moomoo_admin"
REMOTE_DIR="~/evoroute-src"
BRANCH="main"
SKIP_TESTS=0
ADOPT_NONGIT=0
DRY_RUN=0

TMP_DIR=""
REMOTE_BUNDLE=""
REMOTE_OWNED=0
CLEANED=0

usage() {
  cat >&2 <<'EOF'
사용법:
  scripts/air-deploy.sh [--host moomoo_admin] [--remote-dir ~/evoroute-src] [--branch main] [--skip-tests] [--adopt-nongit] [--dry-run]

옵션:
  --host <alias>        대상 SSH 호스트 (기본: moomoo_admin)
  --remote-dir <path>   원격 소스 폴더 경로 (기본: ~/evoroute-src)
  --branch <name>       배포할 로컬 Git 브랜치 (기본: main)
  --skip-tests          원격 npm test · npm run eval:ops 생략 (typecheck · build는 항상 수행)
  --adopt-nongit        원격 경로가 비-git 기존 폴더일 때 evoroute package.json이 없어도 백업 후 교체 허용
  --dry-run             SSH/원격 실행 없이 로컬 점검과 전체 배포 계획만 출력
  -h, --help            이 도움말 출력
EOF
}

die() {
  printf '오류: %s\n' "$*" >&2
  exit 1
}

die_usage() {
  printf '오류: %s\n' "$*" >&2
  usage
  exit 2
}

cleanup() {
  if [ "$CLEANED" = "1" ]; then
    return 0
  fi
  CLEANED=1
  if [ -n "${TMP_DIR:-}" ] && [ -d "$TMP_DIR" ]; then
    rm -rf -- "$TMP_DIR"
  fi
  if [ "${REMOTE_OWNED}" = "1" ] && [ -n "${REMOTE_BUNDLE:-}" ]; then
    local q_bundle=""
    printf -v q_bundle '%q' "$REMOTE_BUNDLE"
    ssh -- "$HOST" "rm -f -- ${q_bundle}" </dev/null >/dev/null 2>&1 || true
  fi
}

validate_host() {
  local h="$1"
  [ -n "$h" ] || die_usage "--host 값이 비어 있습니다"
  case "$h" in
    -*) die_usage "--host는 '-'로 시작할 수 없습니다: ${h}" ;;
  esac
  # ':' 제외해 scp 대상(host:path) 모호성과 IPv6 미지원 경로를 차단한다
  if [[ ! "$h" =~ ^[A-Za-z0-9._@-]+$ ]]; then
    die_usage "허용되지 않은 --host 형식입니다: ${h}"
  fi
}

is_protected_remote_dir() {
  local norm="$1"
  while [ "${norm%/}" != "$norm" ] && [ "$norm" != "/" ]; do
    norm="${norm%/}"
  done
  case "$norm" in
    ""|"/"|"~"|"~/"|"/tmp"|"/private"|"/private/tmp"|"/var"|"/private/var"|"/etc"|"/private/etc"|"/usr"|"/bin"|"/sbin"|"/opt"|"/System"|"/Library"|"/Applications"|"/Users"|"/Volumes")
      return 0
      ;;
    "~/Library"|"~/Desktop"|"~/Documents"|"~/Downloads"|"~/Applications"|"~/Movies"|"~/Music"|"~/Pictures"|"~/Public"|"~/Sites"|"~/.ssh"|"~/.nvm"|"~/.gnupg"|"~/.evoroute-imsg")
      return 0
      ;;
  esac
  return 1
}

validate_remote_dir() {
  local d="$1"
  [ -n "$d" ] || die_usage "--remote-dir 값이 비어 있습니다"
  case "$d" in
    -*) die_usage "--remote-dir는 '-'로 시작할 수 없습니다: ${d}" ;;
    "~") die_usage "--remote-dir로 홈 디렉터리 자체를 지정할 수 없습니다: ${d}" ;;
    "~"*)
      case "$d" in
        "~/"*) ;;
        *) die_usage "--remote-dir는 '~/' 또는 절대 경로만 허용합니다(~user 형식 불가): ${d}" ;;
      esac
      ;;
    "/"*) ;;
    *) die_usage "--remote-dir는 '~/' 또는 '/'로 시작하는 경로여야 합니다: ${d}" ;;
  esac
  if [[ ! "$d" =~ ^[A-Za-z0-9._/~+-]+$ ]]; then
    die_usage "허용되지 않은 문자가 --remote-dir에 포함돼 있습니다: ${d}"
  fi
  # 연속 슬래시, '.' / '..' 세그먼트 거부
  case "/${d}/" in
    *"//"*|*"/./"*|*"/../"*) die_usage "--remote-dir에 '.'·'..' 또는 중복 슬래시를 넣을 수 없습니다: ${d}" ;;
  esac
  if is_protected_remote_dir "$d"; then
    die_usage "--remote-dir로 시스템·홈 기본 폴더를 지정할 수 없습니다: ${d}"
  fi
}

validate_branch() {
  local b="$1"
  [ -n "$b" ] || die_usage "--branch 값이 비어 있습니다"
  case "$b" in
    -*) die_usage "--branch는 '-'로 시작할 수 없습니다: ${b}" ;;
  esac
  git check-ref-format --branch "$b" >/dev/null 2>&1 || die_usage "유효하지 않은 Git 브랜치 이름입니다: ${b}"
}

parse_args() {
  while [ "$#" -gt 0 ]; do
    case "$1" in
      --host)
        [ "$#" -ge 2 ] || die_usage "--host 뒤에 호스트 이름이 필요합니다"
        HOST="$2"
        shift 2
        ;;
      --host=*)
        HOST="${1#--host=}"
        shift
        ;;
      --remote-dir)
        [ "$#" -ge 2 ] || die_usage "--remote-dir 뒤에 원격 경로가 필요합니다"
        REMOTE_DIR="$2"
        shift 2
        ;;
      --remote-dir=*)
        REMOTE_DIR="${1#--remote-dir=}"
        shift
        ;;
      --branch)
        [ "$#" -ge 2 ] || die_usage "--branch 뒤에 브랜치 이름이 필요합니다"
        BRANCH="$2"
        shift 2
        ;;
      --branch=*)
        BRANCH="${1#--branch=}"
        shift
        ;;
      --skip-tests)
        SKIP_TESTS=1
        shift
        ;;
      --adopt-nongit)
        ADOPT_NONGIT=1
        shift
        ;;
      --dry-run)
        DRY_RUN=1
        shift
        ;;
      -h|--help)
        usage
        exit 0
        ;;
      *)
        die_usage "알 수 없는 인자: $1"
        ;;
    esac
  done
}

print_imsg_notice() {
  cat <<'EOF'
[imsg-bridge 안내]
  - imsg-bridge (dev.evoroute.imsg-bridge)는 Air GUI 권한(전체 디스크 접근 권한·Messages 자동화)
    설정 전까지 자동으로 설치하거나 기동하지 않습니다.
  - 문자 연동을 켤 준비가 되면 아래 문서를 따라 수동으로 설치하세요:
      * 설치 스크립트: scripts/imsg-bridge-agent.sh (install / status / update-app / uninstall)
      * 설정 가이드:   docs/ops/air-imsg-setup.md
EOF
}

main() {
  parse_args "$@"
  command -v git >/dev/null 2>&1 || die "git 명령을 찾을 수 없습니다"

  validate_host "$HOST"
  validate_remote_dir "$REMOTE_DIR"
  validate_branch "$BRANCH"

  [ -d "$REPO_DIR" ] || die "로컬 저장소 경로가 없습니다: ${REPO_DIR}"
  git -C "$REPO_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "Git 저장소가 아닙니다: ${REPO_DIR}"

  local dirty
  dirty="$(git -C "$REPO_DIR" status --porcelain)"
  if [ -n "$dirty" ]; then
    printf '로컬 저장소에 커밋되지 않은 변경이 있습니다:\n%s\n' "$dirty" >&2
    die "깨끗한 워킹 트리에서만 배포할 수 있습니다"
  fi

  local target_sha short_sha subject current_branch
  target_sha="$(git -C "$REPO_DIR" rev-parse --verify "refs/heads/${BRANCH}^{commit}" 2>/dev/null)" \
    || die "로컬 브랜치 '${BRANCH}' 커밋을 찾을 수 없습니다"
  short_sha="$(git -C "$REPO_DIR" rev-parse --short "$target_sha")"
  subject="$(git -C "$REPO_DIR" show -s --format='%s' "$target_sha")"
  current_branch="$(git -C "$REPO_DIR" branch --show-current 2>/dev/null || true)"

  if [ "$DRY_RUN" = "1" ]; then
    printf '=== evoroute Air 배포 계획 (--dry-run) ===\n'
    printf '로컬 저장소:   %s (현재 브랜치: %s, 워킹 트리: 깨끗함)\n' "$REPO_DIR" "${current_branch:-DETACHED}"
    printf '배포 대상:     refs/heads/%s @ %s (%s)\n' "$BRANCH" "$short_sha" "$subject"
    printf '원격 호스트:   %s\n' "$HOST"
    printf '원격 경로:     %s\n' "$REMOTE_DIR"
    printf '테스트 단계:   %s\n' "$( [ "$SKIP_TESTS" = "1" ] && echo "건너뜀 (--skip-tests)" || echo "실행 (npm test + npm run eval:ops)" )"
    printf '\n실행 예정 단계 (SSH/원격 명령 미실행):\n'
    printf '  1. 로컬 git bundle create로 refs/heads/%s (%s) 번들을 생성하고 scp로 %s에 전송 (로컬·원격 trap 자동 정리)\n' "$BRANCH" "$short_sha" "$HOST"
    printf '  2. 원격(%s)에서 ~/.nvm Node 22.19+(.nvmrc 우선, 미충족 시 중단) 및 ~/.local/bin(tmux) 환경 로드\n' "$HOST"
    printf '  3. 원격 %s의 미커밋 변경 여부를 확인(변경 시 중단)한 뒤 번들 fetch 및 %s fast-forward 반영\n' "$REMOTE_DIR" "$BRANCH"
    printf '     (비-git 디렉터리는 evoroute package.json 확인 또는 --adopt-nongit 시에만 백업 후 clone)\n'
    printf '  4. 원격에서 npm ci(또는 npm install) · npm run typecheck · npm run build 수행\n'
    if [ "$SKIP_TESTS" = "1" ]; then
      printf '  5. (--skip-tests) npm test 및 npm run eval:ops 생략\n'
    else
      printf '  5. 원격 Node 22에서 npm test 및 npm run eval:ops(10종 운영 불변식) 수행\n'
    fi
    printf '  6. scripts/launchagent.sh install로 dev.evoroute.agent 데몬 재기동\n'
    printf '  7. scripts/launchagent.sh status 및 http://127.0.0.1:<port>/api/health 헬스체크\n'
    printf '\n'
    print_imsg_notice
    exit 0
  fi

  command -v ssh >/dev/null 2>&1 || die "ssh 명령을 찾을 수 없습니다"
  command -v scp >/dev/null 2>&1 || die "scp 명령을 찾을 수 없습니다"

  trap cleanup EXIT
  trap 'cleanup; exit 130' INT
  trap 'cleanup; exit 143' TERM

  TMP_DIR="$(mktemp -d "${TMPDIR:-/tmp}/evoroute-deploy.XXXXXX")" || die "로컬 임시 폴더를 만들지 못했습니다"
  local bundle_file="${TMP_DIR}/evoroute.bundle"

  printf '[1/5] 로컬 git bundle 생성: refs/heads/%s (%s)\n' "$BRANCH" "$short_sha"
  git -C "$REPO_DIR" bundle create "$bundle_file" "refs/heads/${BRANCH}"

  printf '[2/5] %s로 번들 전송 중...\n' "$HOST"
  REMOTE_BUNDLE="$(ssh -- "$HOST" 'mktemp /tmp/evoroute-deploy.XXXXXX' </dev/null)" || die "원격 임시 파일 생성 실패"
  if [[ ! "$REMOTE_BUNDLE" =~ ^/tmp/evoroute-deploy\.[A-Za-z0-9._-]+$ ]]; then
    die "예상하지 못한 원격 임시 파일 경로입니다: ${REMOTE_BUNDLE}"
  fi
  REMOTE_OWNED=1
  scp -- "$bundle_file" "${HOST}:${REMOTE_BUNDLE}" </dev/null

  printf '[3/5] 원격(%s) 동기화·빌드·검증·LaunchAgent 재기동 실행...\n' "$HOST"
  local q_remote_dir q_branch q_sha q_skip q_adopt q_bundle
  printf -v q_remote_dir '%q' "$REMOTE_DIR"
  printf -v q_branch '%q' "$BRANCH"
  printf -v q_sha '%q' "$target_sha"
  printf -v q_skip '%q' "$SKIP_TESTS"
  printf -v q_adopt '%q' "$ADOPT_NONGIT"
  printf -v q_bundle '%q' "$REMOTE_BUNDLE"

  # REMOTE_OWNED=1을 유지해 ssh 255/SIGINT/SIGTERM 시에도 로컬 trap이 원격 번들을 멱등 정리한다.
  # 원격 전체를 `{ ...; } </dev/null`로 감싸 자식 프로세스가 stdin 스크립트를 소비하지 못하게 한다.
  ssh -- "$HOST" "bash -s -- ${q_remote_dir} ${q_branch} ${q_sha} ${q_skip} ${q_adopt} ${q_bundle}" <<'REMOTE_EOF'
{
set -euo pipefail

REMOTE_DIR="$1"
BRANCH="$2"
TARGET_SHA="$3"
SKIP_TESTS="$4"
ADOPT_NONGIT="$5"
REMOTE_BUNDLE="$6"
STAGE_DIR=""

cleanup_remote() {
  rm -f -- "$REMOTE_BUNDLE"
  if [ -n "${STAGE_DIR:-}" ] && [ -d "$STAGE_DIR" ]; then
    rm -rf -- "$STAGE_DIR"
  fi
}
trap cleanup_remote EXIT
trap 'cleanup_remote; exit 130' INT
trap 'cleanup_remote; exit 143' TERM

case "$REMOTE_DIR" in
  "~") REMOTE_DIR="$HOME" ;;
  "~/"*) REMOTE_DIR="${HOME}/${REMOTE_DIR#\~/}" ;;
esac
while [ "${REMOTE_DIR%/}" != "$REMOTE_DIR" ] && [ "$REMOTE_DIR" != "/" ]; do
  REMOTE_DIR="${REMOTE_DIR%/}"
done

# 확장 후에도 시스템 경로·홈 직하 보호 폴더를 한 번 더 차단한다
case "$REMOTE_DIR" in
  ""|"/"|"$HOME"|"/tmp"|"/private"|"/private/tmp"|"/var"|"/private/var"|"/etc"|"/private/etc"|"/usr"|"/bin"|"/sbin"|"/opt"|"/System"|"/Library"|"/Applications"|"/Users"|"/Volumes"|\
  "${HOME}/Library"|"${HOME}/Desktop"|"${HOME}/Documents"|"${HOME}/Downloads"|"${HOME}/Applications"|"${HOME}/Movies"|"${HOME}/Music"|"${HOME}/Pictures"|"${HOME}/Public"|"${HOME}/Sites"|"${HOME}/.ssh"|"${HOME}/.nvm"|"${HOME}/.gnupg"|"${HOME}/.evoroute-imsg")
    printf '오류: 보호된 원격 경로에는 배포할 수 없습니다: %s\n' "$REMOTE_DIR" >&2
    exit 1
    ;;
esac

# ~/.nvm Node 22.19+ 및 ~/.local/bin(tmux 등) 로드
export PATH="${HOME}/.local/bin:${PATH}"
NVM_DIR="${NVM_DIR:-${HOME}/.nvm}"

pick_latest_nvm_v22() {
  local best="" best_maj=0 best_min=0 best_pat=0 d base ver maj min pat
  for d in "${NVM_DIR}"/versions/node/v22.*/bin; do
    [ -x "${d}/node" ] || continue
    base="$(basename "$(dirname "$d")")"
    ver="${base#v}"
    IFS=. read -r maj min pat <<EOF
$ver
EOF
    case "${maj:-}${min:-}${pat:-}" in
      *[!0-9]*|"") continue ;;
    esac
    if [ "$maj" -gt "$best_maj" ] || \
       { [ "$maj" -eq "$best_maj" ] && [ "$min" -gt "$best_min" ]; } || \
       { [ "$maj" -eq "$best_maj" ] && [ "$min" -eq "$best_min" ] && [ "$pat" -gt "$best_pat" ]; }; then
      best="$d"
      best_maj="$maj"
      best_min="$min"
      best_pat="$pat"
    fi
  done
  printf '%s' "$best"
}

if [ -s "${NVM_DIR}/nvm.sh" ]; then
  set +e
  set +u
  # shellcheck disable=SC1091
  . "${NVM_DIR}/nvm.sh" >/dev/null 2>&1
  if [ -f "${REMOTE_DIR}/.nvmrc" ]; then
    nvm_target="$(tr -d ' \t\r\n' < "${REMOTE_DIR}/.nvmrc" 2>/dev/null || true)"
    if [ -n "$nvm_target" ]; then
      nvm use "$nvm_target" >/dev/null 2>&1 || nvm use 22 >/dev/null 2>&1 || true
    else
      nvm use 22 >/dev/null 2>&1 || true
    fi
  else
    nvm use 22 >/dev/null 2>&1 || true
  fi
  set -u
  set -e
fi

# nvm use로 v22가 선택되지 않았거나 node가 없으면 ~/.nvm/versions/node/v22.* 중 최신 버전을 숫자 정렬로 우선 선택한다
cur_node_ver="$(node -v 2>/dev/null || true)"
case "$cur_node_ver" in
  v22.*) ;;
  *)
    best_v22="$(pick_latest_nvm_v22)"
    if [ -n "$best_v22" ]; then
      export PATH="${best_v22}:${PATH}"
    fi
    ;;
esac

command -v node >/dev/null 2>&1 || { printf '오류: 원격에서 Node 22.19+를 찾지 못했습니다(~/.nvm 확인 필요)\n' >&2; exit 1; }
NODE_VER="$(node -v)"
printf '원격 Node: %s (%s)\n' "$NODE_VER" "$(command -v node)"
if ! node -e 'const [maj,min]=process.versions.node.split(".").map(Number); process.exit((maj>22 || (maj===22 && min>=19)) ? 0 : 1)'; then
  printf '오류: Node >= 22.19가 필요합니다(현재: %s). Air에서 nvm install 22를 먼저 실행하세요\n' "$NODE_VER" >&2
  exit 1
fi

if [ ! -e "$REMOTE_DIR" ]; then
  mkdir -p "$(dirname "$REMOTE_DIR")"
  git clone --branch "$BRANCH" -- "$REMOTE_BUNDLE" "$REMOTE_DIR"
  git -C "$REMOTE_DIR" remote remove origin >/dev/null 2>&1 || true
elif [ -d "${REMOTE_DIR}/.git" ]; then
  remote_dirty="$(git -C "$REMOTE_DIR" status --porcelain)"
  if [ -n "$remote_dirty" ]; then
    printf '오류: 원격 저장소(%s)에 커밋되지 않은 변경이 있어 배포를 중단합니다:\n%s\n' "$REMOTE_DIR" "$remote_dirty" >&2
    exit 1
  fi
  git -C "$REMOTE_DIR" fetch --force -- "$REMOTE_BUNDLE" "refs/heads/${BRANCH}:refs/remotes/deploy/${BRANCH}"
  if git -C "$REMOTE_DIR" show-ref --verify --quiet "refs/heads/${BRANCH}"; then
    if ! git -C "$REMOTE_DIR" merge-base --is-ancestor "refs/heads/${BRANCH}" "refs/remotes/deploy/${BRANCH}"; then
      printf '오류: 원격 브랜치 %s에 로컬 번들에 없는 커밋이 있어 fast-forward할 수 없습니다\n' "$BRANCH" >&2
      exit 1
    fi
    git -C "$REMOTE_DIR" checkout "$BRANCH"
    git -C "$REMOTE_DIR" merge --ff-only "refs/remotes/deploy/${BRANCH}"
  else
    git -C "$REMOTE_DIR" checkout -b "$BRANCH" "refs/remotes/deploy/${BRANCH}"
  fi
else
  if [ -L "$REMOTE_DIR" ] || [ ! -d "$REMOTE_DIR" ]; then
    printf '오류: 원격 경로(%s)가 일반 디렉터리가 아닙니다(심볼릭 링크·파일 불가)\n' "$REMOTE_DIR" >&2
    exit 1
  fi
  # 비-git 기존 디렉터리: evoroute 소스(package.json name==="evoroute")이거나 --adopt-nongit을 명시한 경우에만 백업 후 교체
  is_evoroute_dir=0
  if [ -f "${REMOTE_DIR}/package.json" ] && \
     node -e 'const p=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); process.exit(p && p.name==="evoroute" ? 0 : 1)' "${REMOTE_DIR}/package.json" >/dev/null 2>&1; then
    is_evoroute_dir=1
  fi
  if [ "$is_evoroute_dir" != "1" ] && [ "$ADOPT_NONGIT" != "1" ]; then
    printf '오류: 원격 경로(%s)가 비-git 기존 폴더이며 evoroute 저장소(package.json name="evoroute")가 아닙니다. 안전을 위해 중단합니다(의도한 교체라면 --adopt-nongit 지정)\n' "$REMOTE_DIR" >&2
    exit 1
  fi
  parent_dir="$(dirname "$REMOTE_DIR")"
  base_name="$(basename "$REMOTE_DIR")"
  backup_dir="${parent_dir}/${base_name}.pre-git.$(date +%Y%m%d-%H%M%S)"
  STAGE_DIR="$(mktemp -d "${parent_dir}/.${base_name}.stage.XXXXXX")"
  git clone --branch "$BRANCH" -- "$REMOTE_BUNDLE" "$STAGE_DIR"
  git -C "$STAGE_DIR" remote remove origin >/dev/null 2>&1 || true
  mv -- "$REMOTE_DIR" "$backup_dir"
  mv -- "$STAGE_DIR" "$REMOTE_DIR"
  STAGE_DIR=""
  printf '참고: 기존 비-git evoroute 디렉터리를 백업(%s)하고 번들에서 새로 배치했습니다\n' "$backup_dir"
fi

actual_sha="$(git -C "$REMOTE_DIR" rev-parse HEAD)"
if [ "$actual_sha" != "$TARGET_SHA" ]; then
  printf '오류: 체크아웃 커밋 불일치 (기대 %s, 실제 %s)\n' "$TARGET_SHA" "$actual_sha" >&2
  exit 1
fi
printf '동기화 완료: %s @ %s\n' "$REMOTE_DIR" "$(git -C "$REMOTE_DIR" rev-parse --short HEAD)"

cd "$REMOTE_DIR"

if [ -f package-lock.json ]; then
  npm ci
else
  npm install
fi

npm run typecheck
npm run build

if [ "$SKIP_TESTS" = "0" ]; then
  npm test
  npm run eval:ops
else
  printf '참고: --skip-tests 옵션으로 npm test · npm run eval:ops를 생략했습니다\n'
fi

printf '[4/5] dev.evoroute.agent LaunchAgent 재기동...\n'
scripts/launchagent.sh install

printf '[5/5] LaunchAgent 상태 및 /api/health 확인...\n'
scripts/launchagent.sh status

EVOROUTE_HOME="${EVOROUTE_HOME:-${HOME}/evoroute}"
PORT="${EVOROUTE_PORT:-}"
if [ -z "$PORT" ] && [ -f "${EVOROUTE_HOME}/config.json" ]; then
  PORT="$(node -e 'try{const c=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));if(Number.isInteger(c.port))process.stdout.write(String(c.port))}catch{}' "${EVOROUTE_HOME}/config.json" 2>/dev/null || true)"
fi
PORT="${PORT:-7788}"
HEALTH_JSON="$(curl -fsS --max-time 3 "http://127.0.0.1:${PORT}/api/health")"
printf '헬스체크 통과 (127.0.0.1:%s): %s\n' "$PORT" "$HEALTH_JSON"

printf '\n[원격 imsg-bridge 준비 상태]\n'
printf '  - 설치 스크립트: %s/scripts/imsg-bridge-agent.sh (%s)\n' "$REMOTE_DIR" "$( [ -x "${REMOTE_DIR}/scripts/imsg-bridge-agent.sh" ] && echo "준비됨" || echo "없음" )"
printf '  - 설정 가이드:   %s/docs/ops/air-imsg-setup.md (%s)\n' "$REMOTE_DIR" "$( [ -f "${REMOTE_DIR}/docs/ops/air-imsg-setup.md" ] && echo "준비됨" || echo "없음" )"
} </dev/null
REMOTE_EOF
  # 원격 스크립트가 정상 종료(exit 0)해 자체 trap으로 번들을 정리한 경우에만 추가 SSH rm을 생략한다
  REMOTE_OWNED=0

  printf '\n'
  print_imsg_notice
  printf '배포 완료: %s:%s (%s @ %s)\n' "$HOST" "$REMOTE_DIR" "$BRANCH" "$short_sha"
}

main "$@"
