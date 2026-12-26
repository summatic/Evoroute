# evoroute

evoroute는 한 대의 머신에서 Claude Code, Codex CLI, Antigravity CLI(`agy`)를 tmux로 실행하는 에이전트 하네스입니다. 한 번의 프롬프트를 미션으로 실행하고 결과와 실행 이력을 SQLite에 저장합니다. [설계 v1.1](docs/design/2026_12_06-%6Duxbook-설계_v1.1.md)

## 요구사항

- Node.js 22.19 이상과 npm
- tmux
- 사용할 에이전트 CLI가 PATH에 있어야 하며 해당 CLI에서 로그인을 마쳐야 합니다.

## 설치와 빌드

저장소 루트에서 실행합니다. `npm link`는 현재 빌드를 npm의 전역 bin 경로에 연결합니다.

```sh
npm ci && npm run build
npm link
```

전역 링크 없이 실행하려면 예시의 `evoroute`를 `node dist/src/cli.js`로 바꿉니다.

## 로컬 메모리 (선택 기능)

기본값은 비활성입니다. `<EVOROUTE_HOME>/config.json`에 아래처럼 설정하면 기본 폴더 `~/evoroute/memory/*.md`의 일반 마크다운 파일을 SQLite FTS5 인덱스로 검색합니다. `EVOROUTE_HOME`을 바꾸면 기본 폴더도 함께 바뀝니다. `dir`에는 절대 경로를 지정할 수 있습니다.

```json
{
  "memory": {
    "enabled": true,
    "memory_scopes": ["places.md", "projects.md"],
    "context_bytes": 2048,
    "local_users": ["내-OS-사용자명"]
  }
}
```

`memory_scopes`는 인덱싱·검색·쓰기·LLM 컨텍스트에 허용할 파일 이름의 목록(최대 50개)입니다. `context_bytes`는 한 요청에서 LLM에 넘기는 메모리 데이터의 UTF-8 바이트 상한(0~8192)입니다. 0이거나 범위가 비어 있으면 주입하지 않습니다. 문장형 질의는 토큰별로 검색하며 질의·결과 수에도 상한이 있습니다. 허용 파일의 검색 결과만 비밀·OTP 마스킹을 거쳐 별도의 `untrusted_memory` 데이터 블록으로 전달됩니다. 원본 마크다운 전체나 SQLite DB는 LLM에 보내지지 않습니다. 폴더 자체는 심볼릭 링크일 수 없습니다. 파일 변경은 다음 검색 때 mtime·크기를 확인해 다시 인덱싱하고 해시를 주기적으로 재검증합니다. 삭제·비UTF-8·심볼릭 링크·256 KiB 초과 파일은 인덱스에서 제외됩니다. 폴더 탐색 상한은 마크다운 파일 1,000개(비마크다운 파일은 이 상한에 포함되지 않음), 전체 항목 10,000개입니다. 인덱싱에 실패해도 메모리를 생략하고 일반 요청은 처리합니다.

`memory.propose`로 문장을 제안하면 승인 카드에 파일명과 마스킹된 문장이 표시됩니다. 파일은 승인 후에 바뀝니다. 승인 시 입력과 기준 파일을 다시 확인합니다. 기준 파일이 다른 내용으로 바뀌었으면 카드를 닫고 재제안을 안내합니다.

승인과 적용 의도(파일명·기준 해시·결과 해시)는 먼저 DB에 커밋합니다. 그다음 임시 파일을 원자적으로 교체하고 결과 해시를 영수증에 남깁니다. 기존 본문의 UTF-8 BOM과 줄 끝은 그대로 둡니다. 기존 마지막 줄에 줄바꿈이 없으면 LF를 추가하고, 승인된 문장도 LF로 끝냅니다. 따라서 CRLF 파일에 새 기록을 추가하면 CRLF와 LF가 섞일 수 있습니다. Unix 계열에서는 기존 파일의 권한 모드를 유지하고, 지원되는 파일시스템에서는 교체 후 폴더도 fsync합니다. 인덱싱은 영수증 커밋 뒤 별도 쓰기 트랜잭션에서 실행합니다. 인덱싱이 실패하면 다음 검색에서 다시 시도합니다.

데몬은 기동과 주기 점검 때 미완료 기록의 파일을 확인합니다.

- 결과 해시와 같으면 파일을 그대로 두고 영수증만 마무리합니다. 기준 해시와 같으면 승인된 문장을 적용합니다.
- 두 해시와 모두 다르거나, 파일을 읽을 수 없거나, 일반 파일이 아니거나, 256 KiB를 넘거나, 폴더가 사라졌으면 충돌로 닫습니다. 복구 결과는 카드에 남기고 결정 후 24시간 이내의 Slack 건에는 스레드로 한 번 안내합니다.
- 교체 전 쓰기가 실패하고 기준 해시가 그대로이면 간격을 늘려 재시도합니다. 영수증 실패 후에는 30초부터 최대 5분 간격으로 다시 확인합니다. 누적 10번째 실패에서 자동 적용을 중단합니다. 영수증을 확인할 수 없다는 안내를 받으면 파일에서 승인 문장을 확인하고 빠졌을 때만 다시 제안하세요.

다른 승인·복구와 로컬 삭제는 같은 SQLite 쓰기 잠금을 사용합니다. 해당 파일에 미완료 기록이 있으면 `evoroute memory delete`는 오류를 반환합니다. 적용이 끝난 뒤 삭제 명령을 다시 실행하세요.

에디터에서 직접 바꾼 내용은 해시로 감지합니다. 마지막 해시 확인과 교체 사이에 일어난 편집·삭제나, 내용이 정확히 기준으로 되돌아간 편집은 감지할 수 없습니다. 이 틈에 파일을 삭제하면 교체가 삭제된 파일을 다시 만들 수 있습니다. 없는 파일과 빈 파일은 기준 해시가 같습니다. 예를 들어 새 파일을 적용한 뒤 영수증을 남기기 전에 종료되고 사용자가 파일만 직접 지우면, 폴더가 남아 있는 경우 복구가 파일을 다시 만들 수 있습니다. 메모리 폴더가 없고 미완료 기록이 있으면 검색과 다른 승인은 폴더를 자동 생성하지 않으며 복구는 충돌로 종료합니다. 사용자가 복구 전에 폴더를 직접 다시 만들면 삭제 사실은 구별할 수 없습니다. 적용 여부를 확인할 수 없다는 안내를 받으면 파일에서 문장을 확인하고 빠졌을 때만 다시 제안하세요.

`local_users`에 허용할 OS 사용자명을 넣으면 로컬 CLI에서 목록·원문 열람·삭제를 할 수 있습니다. `evoroute memory list`, `evoroute memory read places.md`, `evoroute memory delete places.md`를 사용합니다. 삭제 첫 호출이 돌려준 `token`을 `evoroute memory delete places.md --confirm <token>`으로 다시 제출해야 합니다. 내부 API `manageMemory`도 같은 설정의 사용자·로컬 채널을 확인합니다. 로컬 CLI 열람은 원문이고 내부 API 열람은 비밀·OTP를 마스킹합니다. Slack에는 열람·삭제 도구를 노출하지 않습니다.

## 실행

```sh
evoroute doctor
evoroute doctor --probe
evoroute run --agent claude --prompt "ok만 답하라"
evoroute recover
evoroute list
evoroute show m_20261206_0001
evoroute dashboard          # 떠 있는 데몬의 대시보드 1회용 로그인 링크
evoroute alerts [--all] [--limit 100] [--json]               # 운영 경보 목록(기본: 미해결 open)
evoroute schedules [--json]                                  # 내장 스케줄러 목록과 다음 실행 시각(읽기 전용)
evoroute sms [--all] [--limit 15] [--json]                   # 수신 문자 목록(기본: 답장 대기)
evoroute imsg-bridge [--chat-db <경로>] [--state <경로>] [--poll-seconds 30] [--port 7788] [--once] [--no-send] [--check]
```

`doctor`는 Node, SQLite, tmux, 에이전트 CLI 버전과 데이터 경로를 점검합니다. `--probe`를 붙이면 각 CLI의 버전과 짧은 one-shot으로 가용성도 기록합니다. `run`은 기본적으로 결과를 수거할 때까지 기다립니다. `--detach`로 돌려보낸 작업은 `recover`로 수거합니다. `show`에는 `list`에 표시된 미션 ID를 넘깁니다.

## 상주 데몬과 미션 대기열

```sh
evoroute daemon                      # 127.0.0.1:7788, 동시 실행 1
evoroute submit example-3step --input topic="SQLite WAL 모드" --agents agy
evoroute cancel m_20261207_0003
```

- 접수와 실행이 나뉩니다. `submit`(CLI)과 `POST /api/missions`(웹·Slack)는 입력·10.4 상한(시간당 신규, 일일 attempt, 디스크 여유)을 검사한 뒤 미션을 `queued`로 넣고 끝납니다. 거부 사유는 CLI 메시지와 API 응답(상한 429, 입력 422)으로 돌려줍니다. 접수 출처(`cli`/`web`/`slack`)는 `missions.source`에 남습니다. 정책 묶음은 접수 때 고정하고, `max_wall_minutes`는 데몬이 대기열에서 꺼낸 시각(`started_at`)부터 셉니다.
- 데몬은 시작할 때 `recover`를 먼저 돌리고, 실행권 주인이 죽은 `running`·`waiting_quota` 미션을 이어 간 뒤 가장 오래된 `queued`부터 꺼냅니다. 미션은 기존 엔진(`runMission`)이 미션 실행권을 잡고 돌리므로, 데몬을 SIGKILL하고 다시 띄워도 이미 연 attempt는 다시 실행하지 않고 수거만 합니다. 이어 가기가 예외로 3번 연속 멈춘 미션은 실행 슬롯을 쥔 것이 없을 때만 `failed`(`daemon_resume_failed`)로 닫아 대기열을 막지 않게 합니다. 수거되지 않았거나 검증 중인 attempt, 끝나지 않은 검증 명령 그룹(예: 이전 형식 시작 시각이라 죽였는지 확정하지 못한 그룹)이 남아 있으면 미션을 `running`으로 두고 슬롯을 계속 점유합니다. 그 이유는 데몬 로그에 남기며, 정리되면 다음 이어 가기에서 계속합니다.
- 데몬이 뜨기 전에 `run --agent … --detach`로 띄운 one-shot도 실행 슬롯을 씁니다. 접수한 프로세스가 끝났으면 데몬이 2초마다 기존 수거 경로(`reconcile`)로 수거해 슬롯을 풉니다. 창이 계속 돌면 접수 때 정한 timeout(`--timeout-min`)이나 미션 `max_wall_minutes`를 넘긴 뒤 기존 중단 경로(C-c → 창 종료 → 수거)로 멈춥니다. 이미 끝난 것을 늦게 수거할 때는 종료 기록 시각을 마감과 비교합니다. wall 마감 뒤에 끝났으면 `aborted_limit`(`max_wall_minutes`), attempt 마감 뒤면 `timeout`이고, 마감 앞에 끝났으면 수거가 늦어도 결과 그대로입니다. one-shot 접수는 데몬 실행권과 같은 쓰기 트랜잭션에서 중재합니다. 데몬이 살아 있으면 거부하고, 아니면 접수한 프로세스를 미션에 남깁니다. 그 프로세스가 아직 창을 여는 중이면 다른 프로세스의 `recover`가 lost로 닫지 않습니다.
- 동시 실행은 1입니다. 실행 슬롯(창을 연 attempt 하나와 그 검증)이 데이터 폴더마다 하나라, 미션을 둘 이상 꺼내면 슬롯을 기다리는 미션이 attempt 없이 경과 시간을 소모합니다. 그래서 `--concurrency`·`daemon_concurrency`는 자리만 남겨 두고 2 이상은 이유를 출력하고 거부합니다. 대기열은 실행 중 미션(데몬 밖의 `run`이 돌리는 것 포함)이 없고 실행 슬롯이 빌 때만, 같은 쓰기 트랜잭션에서 꺼내 `started_at`을 찍습니다.
- 데이터 폴더 하나에는 데몬이 하나만 뜹니다. 실행권은 `daemon_lease` 표에 (pid, 프로세스 시작 시각)으로 기록합니다. 두 번째 데몬은 포트와 토큰을 건드리지 않고, 기존 주인을 stderr에 남긴 뒤 종료 코드 3으로 끝납니다. `--wait-lease`면 종료하지 않고 실행권이 빌 때까지 기다립니다(LaunchAgent가 씁니다). 실행권을 잃은 데몬(다른 데몬이 죽은 것으로 보고 회수)은 API를 닫고 새 미션을 꺼내지 않으며, 돌던 미션이 끝나면 종료 코드 4로 끝납니다.
- 프로세스 시작 시각은 `ps -o lstart=`를 `TZ=UTC0`·`LC_ALL=C`로 읽고 `utc:` 형식 표시를 붙여 기록합니다. 그래서 LaunchAgent와 터미널처럼 TZ·로캘이 다른 프로세스끼리도 같은 값을 봅니다. 표시가 없는 이전 형식 값은 이 프로세스의 TZ 형식이나 UTC 형식과 맞으면 같은 프로세스로 봅니다. 그 pid가 살아 있는데 맞지 않으면 확정할 수 없으므로 끝날 때까지 회수하지 않습니다. `ps`를 실행하지 못한 경우도 "모름"으로 보고 회수하지 않습니다.
- SIGTERM과 SIGINT를 받으면 새 미션을 꺼내지 않습니다. API를 닫고 데몬 실행권만 푼 뒤 종료합니다. 실행 중 attempt(tmux 창)와 미션 실행권은 그대로 두며, 다음 기동 때 recover와 resume으로 이어 갑니다.
- 데몬이 떠 있으면 `run <워크플로우>`는 직접 실행하지 않습니다. 대기열에 넣고 데몬이 끝낼 때까지 DB를 보며 기다립니다. 확인과 접수 사이에 데몬이 뜨는 경우도 같습니다. 접수 트랜잭션이 데몬 실행권을 다시 보고 `queued`로 넣으며, 데몬이 그 미션을 먼저 잡으면 `run`은 실패하지 않고 같은 미션을 따라갑니다. `resume`과 one-shot `run --agent`는 거부합니다. 같은 DB에 실행자가 둘 붙지 않게 하려는 것입니다. `submit`은 데몬이 있든 없든 DB에 직접 넣습니다.
- 취소: `queued`는 바로 `canceled`가 됩니다. 실행 중이면 `missions.cancel_requested_at`을 적고, 그 미션을 돌리는 엔진이 기존 중단 경로(C-c → 창 종료 → 수거, `fail_class=canceled`)로 attempt를 멈춘 뒤 미션을 `canceled`로 닫습니다. 취소 요청(202)을 받은 뒤에는 미션 종료, 검증 성공 기록, 상한 중단이 같은 쓰기 트랜잭션에서 요청을 다시 보고 `canceled`로 닫습니다. 새 attempt와 검증 명령도 시작하지 않습니다.
- 시작 승인 경계: attempt는 두 쓰기 트랜잭션에서 승인합니다. 첫째는 작업 폴더·보호 설정 사본을 준비한 뒤 창을 열기 전 `attempt.launching`이고, 둘째는 창을 연 뒤 에이전트 시작 게이트(`start` 파일)를 쓰기 전 `attempt.running`입니다. 두 트랜잭션 모두 취소 요청과 full 허용(실행기 설정, 파일이면 다시 읽음)을 봅니다. 거부되면 창을 열지 않거나 연 창을 닫고, 에이전트를 시작하지 않은 채 `canceled`·`full_not_allowed`로 수거합니다. 승인 순서는 `attempt.running` 커밋이 정합니다. 승인 커밋 뒤 게이트를 쓰기 전에 실행기가 죽으면, 복구는 게이트를 다시 열지 않습니다. 래퍼가 게이트 시간 초과(15초, 종료 코드 125)로 끝난 것을 수거하고 새 attempt로 이어 갑니다. 검증 명령도 `verify.command_started`를 기록하는 트랜잭션에서 취소를 보고, 취소가 먼저면 기록하지 않고 시작 게이트를 연 적 없는 그룹을 죽입니다.

### 운영 설정 파일 (`<EVOROUTE_HOME>/config.json`)

접수(CLI·API·Slack)와 실행(데몬, LaunchAgent)이 같은 운영 정책을 읽도록 설정 파일 하나를 둡니다. LaunchAgent는 환경변수를 거의 넘기지 않으므로 이 파일이 평소 설정 경로입니다. 환경변수가 있으면 그쪽이 우선합니다.

```json
{ "allow_full": false, "ladder": ["agy", "codex", "claude"], "orchestrator": { "adapter": "cli", "ladder": ["agy", "codex", "claude"] }, "limits": { "max_missions_per_hour": 6, "max_attempts_per_day": 60 },
  "port": 7788, "daemon_concurrency": 1, "tmux_socket": "evoroute",
  "slack": { "enabled": false, "allowed_users": [], "allowed_channels": [] },
  "ops": { "enabled": false, "disk_min_gb": 2, "alert_cooldown_minutes": 60, "check_tailscale": false },
  "schedules": [],
  "sms": { "enabled": false, "remind_after_minutes": 60, "bridge_poll_seconds": 30 } }
```

위 JSON은 각 항목의 기본값 기준입니다(`sms.contacts_file`·`sms.triage_workflow`·`sms.notify_channel`·`ops.alert_channel`은 기본 미설정/`null`이며, 문자 연동을 켤 때 `contacts_file: "contacts.yaml"`, `triage_workflow: "sms-triage"`처럼 지정합니다).

- 접수 때 고정하는 것과 실행 때 읽는 것이 다릅니다.
  - 접수 때 미션에 고정: 워크플로우 버전, 입력, 사다리, 프롬프트·검증(정책 묶음), 워크플로우의 `limits`.
  - 실행하는 프로세스(데몬)의 설정으로 적용: 머신 상한(`limits`의 기본값과 시간당·일일·디스크 상한, 워크플로우는 더 엄격하게만 바꿀 수 있음)과 `allow_full`.
  - CLI와 데몬이 같은 `config.json`을 읽으므로 평소에는 두 값이 같습니다.
- 모르는 키, 잘못된 값, 그룹이나 다른 사용자가 쓸 수 있는 파일, 다른 사용자 소유, 심볼릭 링크는 읽지 않고 오류로 멈춥니다.
- 이 파일은 설정 변조 검사의 보호 대상이라, 에이전트가 고쳐 `allow_full`을 켜면 그 attempt는 `config_tampered`로 실패하고 파일은 원복됩니다. 원복 전에 시작한 프로세스가 고친 값을 읽었을 수 있으므로, 파일에서 읽은 `allow_full`은 full attempt를 만들고 띄우는 시점에 파일을 다시 읽어 시작 때 값과 지금 값이 모두 허용일 때만 허용합니다. 그 시점에는 실행 슬롯이 비어 있어 앞 attempt는 이미 수거·원복된 뒤입니다. 상한 값은 프로세스 시작 때 읽으므로 같은 창에서 올라간 값을 읽을 수 있습니다. 같은 OS 사용자 권한으로 plist나 셸 설정을 고치는 것과 함께 R-1(사용자 분리)에서 다룹니다.
- `full` 권한은 접수 때와 attempt를 만들고 띄우기 직전에 실행기 설정으로 다시 확인합니다. 접수한 프로세스는 허용했어도 실행하는 데몬이 허용하지 않으면 창을 열지 않고 미션을 `failed`(`full_not_allowed:<단계>`)로 닫습니다.

### 한 머신에서 인스턴스를 여러 개 띄우기

개인용과 회사용처럼 계정을 나눠 쓰려면 인스턴스마다 `EVOROUTE_HOME`, `port`, `tmux_socket`을 다르게 두고 아래 값을 더합니다. 아무것도 적지 않으면 기존 동작과 같습니다.

```json
{ "port": 7811, "tmux_socket": "evoroute-work", "keychain_prefix": "evoroute-work",
  "accounts": { "claude_config_dir": "/절대/경로/claude", "codex_home": "/절대/경로/codex" } }
```

| 설정 | 환경변수 | 내용 |
| --- | --- | --- |
| `accounts.claude_config_dir` | `EVOROUTE_CLAUDE_CONFIG_DIR` | 에이전트에 `CLAUDE_CONFIG_DIR`로 넘깁니다. 설정 변조 검사도 이 폴더의 `settings.json`을 봅니다 |
| `accounts.codex_home` | `EVOROUTE_CODEX_HOME` | 에이전트에 `CODEX_HOME`으로 넘깁니다. 설정 변조 검사도 이 폴더의 `config.toml`·`hooks.json`을 봅니다 |
| `keychain_prefix`(기본 `evoroute`) | `EVOROUTE_KEYCHAIN_PREFIX` | 키체인 서비스 이름의 앞부분입니다. `<앞부분>-slack`, `<앞부분>-google`, `<앞부분>-groq`를 읽습니다 |
| 없음 | `EVOROUTE_EXTERNAL_SANDBOX=1` | evoroute 전체를 이미 `sandbox-exec` 등으로 감싸 실행할 때 켭니다 |
| 없음 | `EVOROUTE_AGENT_LAUNCHER=/절대/경로` | 에이전트, 검증 명령, git을 `<실행 파일> <명령> <인자…>`로 띄웁니다. 실행 파일은 받은 명령을 더 좁은 샌드박스 안에서 `exec`해야 합니다. 데몬의 토큰·DB·포트를 에이전트에게 막을 때 씁니다. 에이전트는 `<EVOROUTE_HOME>/work`를 읽고 쓸 수 있어야 합니다 |

- 셸에서 물려받은 `CLAUDE_CONFIG_DIR`·`CODEX_HOME`은 전과 같이 미션 실행에 쓰지 않습니다. Antigravity는 계정 폴더를 바꿀 수 없어 인스턴스가 같은 로그인을 씁니다.
- `EVOROUTE_EXTERNAL_SANDBOX=1`이면 Codex를 `-s danger-full-access`로 실행합니다. macOS는 샌드박스 안에서 샌드박스를 또 켜지 못하기 때문입니다. 파일 제한은 바깥 샌드박스가 맡으며, **Codex의 `read-only`는 강제되지 않습니다**. Antigravity는 `permissions.allow` 규칙이 없는 셸 명령을 거부하고 끝냅니다(1.5.30, macOS에서 확인). Antigravity도 `enableTerminalSandbox`를 끄고 실행하며, `full`은 자체 샌드박스를 켜는 `auto` 대신 `accept-edits`로 실행합니다. 원본을 지켜야 하는 읽기 전용 작업에는 `claude`·`agy`를 쓰거나 `clone` 작업 폴더를 쓰세요. 이 값을 켜면 계정 폴더의 설정 파일을 변조 검사에서 뺍니다. 같은 폴더를 쓰는 대화형 CLI가 설정을 바꿀 수 있기 때문입니다. 바깥 샌드박스가 있는지는 감싸서 실행한 쪽만 알 수 있어 설정 파일로는 받지 않습니다.

### 로컬 HTTP API (설계 8.2)

`127.0.0.1:<port>`에만 바인드합니다(`--port`, `EVOROUTE_PORT`, 기본 7788). `Host` 헤더는 정확히 `127.0.0.1:<port>` 또는 `localhost:<port>` 하나여야 하며, 중복 Host, absolute-form 요청 대상, 다른 출처의 `Origin`은 거부합니다(DNS 리바인딩·교차 출처 차단). `/api/health`를 뺀 모든 `/api/` 요청(읽기·쓰기·SSE)은 인증을 요구합니다. 인증은 `X-Evoroute-Token`(또는 `Authorization: Bearer`) 헤더, 또는 아래 "대시보드"의 브라우저 세션입니다. 쓰기는 `application/json` 본문만 받습니다. 토큰은 데몬이 처음 시작할 때 `<EVOROUTE_HOME>/.token`(기본 `~/evoroute/.token`, 권한 600)에 만듭니다. 권한이 정확히 600이 아닌 토큰 파일은 새 토큰으로 바꾸고, 심볼릭 링크이거나 다른 사용자의 파일이면 시작하지 않습니다. 생성·회전은 데이터 폴더 DB의 쓰기 트랜잭션(`BEGIN IMMEDIATE`) 안에서 하므로 여러 프로세스가 동시에 회전해도 모두 같은 토큰을 받습니다. 잠금을 쥔 프로세스가 죽으면 SQLite(OS)가 잠금을 풉니다. 데이터 폴더는 DB를 열기 전에 권한을 700으로 맞춥니다. 그룹이나 다른 사용자가 쓸 수 있는 기존 데이터 폴더는 거부합니다.

| 메서드·경로 | 인증 | 내용 |
| --- | --- | --- |
| `GET /api/health` | 없음 | `{ok, version, queue: {queued, running}, pid, concurrency}` |
| `GET /api/workflows[?all=1]` | 읽기 | 등록된 워크플로우(기본은 최신 버전만)의 id·version·description·inputs·steps·error |
| `GET /api/workflows/:id/:ver` | 읽기 | 위 항목 + YAML 원문 |
| `GET /api/missions?status=&workflow=&source=&agent=&from=&to=&limit=&cursor=` | 읽기 | 최근 것부터 미션 목록, `next_cursor`. `agent`는 그 에이전트로 시도한 적이 있는 미션, `from`·`to`는 접수 시각(unix ms) |
| `GET /api/missions/:id` | 읽기 | 미션(`workspace`는 clone 결과 폴더, 없으면 null) + 단계 + 단계별 attempt + attempt별 검증 + `route_decisions` |
| `GET /api/attempts/:id` | 읽기 | 시도, 검증, 라우팅 결정, 산출물 목록, DB에 저장된 최종 출력과 diff 표시용 사본, 최근 이벤트 200개 |
| `GET /api/attempts/:id/log?tail=500` | 읽기 | 터미널 로그 끝부분 `{size, start, text, unavailable}`. `text`는 파일의 `[start, size)` 바이트이고, `log.append`는 `size`부터 이어집니다. `log.append`와 같은 신원 검사(dev·inode·생성 시각)를 통과한 `term.log`만 읽습니다 |
| `GET /api/sessions` | 읽기 | 수거 전 attempt(살아 있는 tmux 창): 미션·단계·에이전트·상태·마지막 활동·`tmux -L <소켓> attach -t <창>`·화면 끝부분 |
| `GET /api/stats` · `GET /api/stats/agents?from=&to=` | 읽기 | 끝난 시도 기준 에이전트·모델별 성능(`perf_runs`·`perf_ok`·`perf_success_rate`)과 가용성(`avail_failures`·`avail_rate`) 분리 지표, 전체 성공률·평균 소요·한도 도달·재시도·승격 수, 범주별 성공률, 실패 분류, 미션 상태 수 |
| `GET /api/alerts?status=&limit=` | 읽기 | 운영 경보 목록(`open`/`resolved` 필터, `detail` 읽기 시점 재마스킹, 읽기 전용) |
| `GET /api/schedules` | 읽기 | 내장 스케줄러 목록과 스케줄당 최근 실행 5건(명령 원문·비밀 비노출). API로 만든 예약은 보낸 본문을 `definition`으로 함께 보냅니다 |
| `POST /api/schedules` · `PUT /api/schedules/:id` · `DELETE /api/schedules/:id` | 쓰기 | 워크플로우 예약을 만들고, 정의 전체를 바꾸고, 지웁니다. 본문은 `{name?, workflow, inputs?, agents?, cron \| every_minutes \| run_at, enabled?, notify?}`입니다. `run_at`(unix ms)은 한 번만 실행합니다. `config.json`의 스케줄은 바꾸지 못하고, 셸 명령은 받지 않습니다 |
| `GET /api/sms?status=&limit=` | 읽기 | 수신 문자 목록과 최신 답장 상태(OTP 차단 행은 원문 비노출, 비밀 재마스킹, 읽기 전용) |
| `GET /api/interactions?status=&target_kind=&target_id=&limit=` | 읽기 | 범용 선택지 카드(`interactions`, DB v7) 목록 조회(`open`/`answered`/`expired`/`canceled` 필터, 읽기 시점 비밀 재마스킹 및 `sms` 답장 원문 비노출) |
| `POST /api/interactions/:id/decide` | 쓰기 | `{action, value?}`로 선택지 카드를 원자적으로 결정하고 연결된 Slack 카드 버튼을 즉시 제거(결정 주체는 인증에서 `web`/`api`로 고정, 세션 쓰기 시 CSRF 필요, 이미 닫히거나 만료되면 409) |
| `POST /api/sms/ingest` · `GET /api/sms/outbox` · `POST /api/sms/outbox/:id/start\|result` | 토큰만 | `imsg-bridge` 전용 수집·승인 답장 큐 API(`Authorization: Bearer`만 허용, 대시보드 세션은 403 차단) |
| `GET /api/routing/decisions?cursor=&limit=` | 읽기 | `route_decisions`(최근 것부터). 표에 지금 있는 열을 그대로 보내며 `*_json` 열은 객체로 풀고 키에서 `_json`을 뗍니다. `columns`, 결정 방식별 수, 폴백 비율 |
| `GET /api/agents/health` | 읽기 | `agent_health`(쿨다운·사용 불가)와 최근 `quota_events` 20개 |
| `POST /api/agents/:agent/probe` | 쓰기 | `claude`·`codex`·`agy` 중 하나만 `doctor --probe`와 같은 방법으로 다시 확인합니다. 로그인한 뒤 사용 불가 표시를 풀 때 씁니다. `{agent, version, state, failure, reason, streak}` |
| `GET /api/session` | 읽기 | 쿠키 세션이면 `{kind: "session", csrf, expires_at}`, 토큰이면 `{kind: "token"}` |
| `POST /api/missions` | 쓰기 | `{workflow, inputs?, agents?, version?, title?, source?: "web"\|"slack", slack?: {channel, thread_ts, user}}` → 201 `{id, status: "queued", position}` |
| `POST /api/missions/:id/cancel` | 쓰기 | 200 `canceled` 또는 202 `cancel_requested`, 끝난 미션은 409 |
| `POST /api/missions/:id/hold` · `/release` | 쓰기 | 일시정지와 해제. 일시정지하면 새 단계를 시작하지 않고, 도는 단계가 끝나면 미션이 `queued`로 돌아가 다른 미션에 자리를 내줍니다. 멈춘 시간은 `max_wall_minutes`에 넣지 않습니다. 목록과 상세의 `held_at`으로 확인합니다. 200 `{id, status, held}`, 거듭 보내도 됩니다. 끝난 미션과 one-shot은 409 |
| `POST /api/missions/:id/rerun` | 쓰기 | 같은 워크플로우 ID·버전·입력과 원래 미션이 고정한 사다리로 새 미션을 접수합니다(`source: web`). 201 `{id, rerun_of}`, 새 미션에 `mission.rerun {from}` 이벤트. one-shot 미션은 409 |
| `POST /api/auth/link` | 토큰만 | 대시보드 1회용 로그인 링크 `{url, expires_at}`(60초) |
| `GET /api/stream` | 읽기 | SSE. 아래 참고 |
| `GET /auth?code=` | 1회용 코드 | 코드를 브라우저 세션으로 바꾼 뒤 `/`를 엽니다. 만료·재사용 코드는 401 |

"읽기"는 토큰 헤더 또는 쿠키와 탭 보관 키가 모두 있는 세션입니다. 브라우저 세션으로 쓰려면 `X-Evoroute-CSRF` 헤더도 필요합니다. 인증이 없거나 틀리면 401, 세션 쓰기의 CSRF 값이 없거나 틀리면 403입니다.

- SSE 이벤트는 `mission.updated`(`mission.*`), `step.updated`(`step.*`·`verify.*`·`workspace.*`), `attempt.state`(`attempt.*`·`agent.*`), `sms.updated`(`sms.*`, 본문 없는 신호 전용 `data: null`), `ops.updated`(`ops.*`·`schedule.*`, 신호 전용 `data: null`), `log.append`입니다. `data`는 `{seq, at, type, mission_id, step_id, attempt_id, data}`이고 이벤트 ID는 `events.seq`입니다. `Last-Event-ID`나 `?after=<seq>`를 주면 그 다음 seq부터 순서대로 다시 보냅니다. SQLite 쓰기 트랜잭션은 한 번에 하나라 나중에 커밋되는 행은 이미 커밋된 어느 행보다 seq가 큽니다. 롤백된 seq는 다음 커밋이 다시 쓸 수 있지만 보낸 적이 없는 번호입니다. 따라서 이어받을 때 빠지거나 겹치는 이벤트가 없습니다. 주지 않으면 연결한 시점 이후 이벤트만 보냅니다. keepalive 주석(`: keepalive`)은 15초마다 보냅니다(`EVOROUTE_SSE_KEEPALIVE_MS`).
- 본문과 keepalive는 같은 쓰기 경로로 보냅니다. 소켓 버퍼가 차면 drain까지 다음 읽기와 keepalive를 멈춥니다. drain이 30초 안에 오지 않거나, 이번 쓰기를 더한 버퍼가 4 MiB를 넘으면 연결을 끊습니다. 클라이언트는 `Last-Event-ID`로 다시 붙습니다.
- 한 번의 쓰기는 1 MiB 이하입니다. DB에서는 본문 크기를 먼저 보고 이벤트 예산(768 KiB)만큼의 행만 읽습니다. 실제 프레임 크기로 다시 자르고, 이어받을 위치(이벤트 ID)는 실제로 보낸 프레임까지만 옮깁니다. 남은 예산 하나를 모든 attempt의 로그가 나눠 씁니다. 조각마다 실제 프레임 크기를 재고, 들어가지 않는 조각은 오프셋을 그대로 두고 다음 틱에 보냅니다. 본문이 256 KiB를 넘는 이벤트 하나는 `seq`·이벤트 이름·`type`은 그대로 두고 `data: null, truncated: true, data_bytes`로 보냅니다(본문은 DB에서 읽지 않습니다). 시도 상세 API에도 작은 이벤트 본문만 표시합니다.
- `log.append`는 실행 중 attempt의 `term.log` 증분을 `{attempt_id, mission_id, offset, bytes, text}`로 보냅니다. `offset`은 그 조각이 파일에서 시작하는 바이트 위치이고, 다음 조각은 항상 `offset+bytes`에서 이어집니다. 조각은 UTF-8 글자 경계에서 자릅니다. 연결할 때 이미 돌던 attempt는 그 시점의 마지막 완전한 UTF-8 글자 다음부터, 연결 뒤 시작한 attempt는 `attempt.running` 이벤트로 발견해 처음부터 보냅니다. 수거된 attempt도 파일 끝까지 다 보낸 뒤에 놓습니다. `term.log`는 실행기가 창을 열기 전에 직접 만듭니다(600, 링크를 따라가지 않음). 그 파일의 신원(dev, inode, 생성 시각 ns)을 `attempt.launching`에 남기고, `log.append`는 `O_NOFOLLOW|O_NONBLOCK`으로 연 fd가 일반 파일이고 신원이 같을 때만 읽습니다. 상위 경로를 바꿔치기하거나 지운 뒤 inode 번호가 재사용돼도 다른 파일은 읽지 않습니다. 링크, FIFO, 신원 기록이 없는 이전 버전 attempt의 로그는 보내지 않습니다. 한 번 연 fd는 추적이 끝날 때까지 씁니다. events 행이 아니므로 `id`가 없고, 재연결 때 다시 보내지 않습니다. `?logs=0`이면 보내지 않습니다.
- 데몬 안에 붙는 클라이언트(Slack 등)는 HTTP를 거치지 않고 `src/daemon/service.ts`의 `submitMission`, `requestCancel`, `listMissions`, `getMission`, `listWorkflowDefs`를 직접 부를 수 있습니다.
- 모든 응답(API·화면·오류)에 `Content-Security-Policy: default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`를 붙입니다.

### 대시보드 (설계 8장)

데몬이 같은 포트에서 화면을 함께 내보냅니다. 브라우저에서 열려면 데몬을 띄운 사용자로 `evoroute dashboard`를 실행하고, 출력된 링크를 60초 안에 엽니다.

```sh
evoroute daemon &          # 또는 scripts/launchagent.sh install
evoroute dashboard         # http://127.0.0.1:7788/auth?code=… (1회용)
```

| 화면 | 내용 |
| --- | --- |
| `/` 미션 목록 | 상태·미션·제목·워크플로우·시작·소요·단계 진행·에이전트·시작 경로. 상태·워크플로우·에이전트·기간·경로로 거르고, SSE 이벤트가 오면 다시 읽습니다 |
| `/m/:id` 미션 상세 | 요약(입력·상태·종료 사유·총 시도·소요·Slack 스레드), 단계 그래프(SVG, 노드 색 = 상태, 에이전트·모델·시도 수·소요, 재시도한 단계는 ↻), 단계 패널(시도 타임라인, 라우팅 근거, 검증, 최종 출력, 인계 메모, 터미널 로그 끝부분: 실행 중이면 `log.append`로 이어 붙임), 받은 이벤트 목록, 취소·다시 실행 버튼 |
| `/sessions` | 살아 있는 tmux 창, 화면 끝부분, attach 명령 복사 |
| `/stats` | 에이전트·모델별 **성능(`perf_success_rate`)과 가용성(`avail_rate`) 분리 지표**·평균 소요·한도 도달·재시도·승격 비율, 범주별 성공률 히트맵, 기간 필터 |
| `/alerts` | 운영 경보(미해결/해결 필터·심각도 배지)와 내장 스케줄러 목록·최근 실행 5건(읽기 전용) |
| `/sms` | 수신 문자 상태·답장 대기 요약·최근 답장 이력(읽기 전용, OTP 원문 비노출, 답장 승인은 Slack `/evo sms reply`에서만 가능) |
| `/routing` | 최근 라우팅 결정, 분류기와 다른 선택, 폴백 비율, 에이전트 건강·쿨다운. `route_decisions`에 지금 있는 열로 그리며, 결정이 없으면 비어 있다고 표시합니다 |
| `/workflows` | 정의와 버전, 단계 그래프 미리보기, 입력, YAML 원문, 검증 오류 |

- 구현: `src/web/`의 정적 HTML·CSS·바닐라 JS(ES 모듈)이고 빌드 도구와 외부 CDN을 쓰지 않습니다. 데몬은 시작할 때 이 폴더를 한 번 읽어 허용 목록(확장자 `.html` `.js` `.css` `.svg`, 링크·숨김 파일 제외)을 만들고 그 목록과 요청 경로를 문자열로만 맞춥니다. 화면 파일을 고치면 데몬을 다시 시작해야 반영됩니다. 사용자·에이전트 출력은 모두 텍스트 노드(`textContent`)로 넣고 HTML 문자열을 해석하는 API는 쓰지 않습니다. 최종 출력의 마크다운도 제목·목록·코드만 DOM으로 만듭니다.
- `evoroute dashboard`는 토큰 헤더로 `POST /api/auth/link`를 호출해 60초짜리 1회용 URL을 받습니다. 링크를 열면 데몬은 코드를 지우고 `HttpOnly; SameSite=Strict` 쿠키와 브라우저 탭의 출처별 `sessionStorage`에 보관할 별도 키를 줍니다. 화면은 주소를 `/`로 바꾸고, 모든 읽기에 쿠키와 키를 함께 보냅니다. 키는 일반 요청에 `X-Evoroute-Session` 헤더로, EventSource는 연결 URL의 쿼리로 보냅니다. 쿠키는 포트를 가리지 않지만 탭 보관 키는 포트별로 분리되므로 다른 포트에 전송된 쿠키만으로는 읽을 수 없습니다. 쓰기에는 `GET /api/session`에서 받은 `X-Evoroute-CSRF` 헤더도 필요합니다. 로그인 응답과 API 응답은 캐시에 저장하지 않습니다. 세션은 해당 탭에서 최대 12시간 유지되며, 데몬을 다시 시작하거나 새 탭에서 로그인할 때는 새 링크가 필요합니다.
- 실시간: `GET /api/stream`을 `EventSource`로 엽니다. 이벤트는 갱신 신호로 쓰고 보고 있는 화면을 다시 읽습니다. 연결이 정상 종료·네트워크 오류로 끊기면 브라우저가 `Last-Event-ID`로 다시 붙고, 200이 아닌 응답으로 닫히면 화면이 마지막 seq를 `?after=`에 붙여 새로 엽니다(1초부터 최대 30초 간격). 이때 `GET /api/session`으로 세션을 확인해 만료됐으면 로그인 안내를 띄웁니다. 다시 붙으면 화면을 한 번 다시 읽어 빈틈을 메웁니다. `log.append`는 attempt별 다음 바이트 위치를 들고 이어 붙이며, 겹친 바이트는 잘라 내고 빈틈(연결 시점·재연결)은 로그 끝부분 API로 다시 읽습니다.

## 워크플로우

YAML로 단계와 의존 관계를 정의해 등록한 뒤 미션으로 실행합니다. 예시는 [workflows/example-3step.yaml](workflows/example-3step.yaml)이며, v1.2에는 실전 워크플로우 5종이 함께 들어 있습니다.

| 워크플로우 | 용도 | 주요 검증·권한 |
| --- | --- | --- |
| [workflows/deep-research.yaml](workflows/deep-research.yaml) | 다관점 심층 리서치(`plan → investigate → critique → [gap_check] → report`) | `output_nonempty`, 조건부 보강 단계 |
| [workflows/research-brief.yaml](workflows/research-brief.yaml) | 빠른 2단계 조사 → 의사결정용 핵심 브리핑 | `output_nonempty` |
| [workflows/repo-review.yaml](workflows/repo-review.yaml) | 로컬 저장소 구조·보안·테스트 리뷰 | `shared_readonly` + `read-only` |
| [workflows/repo-fix.yaml](workflows/repo-fix.yaml) | 격리 `clone` 워크스페이스 분석·수정·검증 | `diff_nonempty`, 사용자 `command` 검증 |
| [workflows/sms-triage.yaml](workflows/sms-triage.yaml) | 수신 문자 분류·요약·답장 초안 JSON 생성 | `output_schema`(엄격 스키마), 무승인 발송 금지 |

```sh
evoroute workflow add workflows/example-3step.yaml
evoroute workflow list
evoroute run example-3step topic="SQLite WAL 모드" --agents agy
evoroute show m_20261206_0002
evoroute resume m_20261206_0002   # 엔진이 멈췄던 미션을 DB 상태에서 이어 간다
```

- 등록할 때 검사합니다. 모르는 필드, 키 규칙(`^[A-Za-z0-9_.-]{1,40}$`) 위반, 중복 id, 없는 의존 단계, DAG 순환, `when`이 있는 단계의 출력을 쓰면서 `optional_inputs`가 없는 단계, MVP 밖의 `when`·`expr` 문법을 거부하고 이유를 한 줄씩 출력합니다. 통과하면 `workflow_defs`에 YAML과 `prompt_file` 내용 스냅샷, 해시를 저장합니다. 같은 `id`·`version`에 다른 내용을 등록하려면 `version`을 올려야 합니다.
- 템플릿: `{{inputs.x}}`, `{{steps.<id>.output}}`, `{{steps.<id>.output.<필드>}}`(출력이 JSON일 때), `{{steps.<id>.skipped}}`. 생략된 단계의 출력은 빈 값입니다.
- `when`과 `verify`의 `expr`는 `<참조> <연산자> <리터럴>` 비교식(연산자 `==` `!=` `>=` `<=` `>` `<`)을 `&&`로만 잇습니다. `when`의 참조는 `steps.<id>.output.<필드>`, `expr`의 참조는 `output.<필드>`입니다.
- 단계 상태: `pending → ready → running → verifying → succeeded`, 실패하면 `retry_pending`을 거쳐 다시 `ready`가 되거나 `failed`가 됩니다. `when`이 거짓이면 `skipped_by_condition`이 되고, 뒤 단계는 이 상태를 충족으로 봅니다. 앞 단계가 실패해 실행하지 못한 단계는 `upstream_failed`가 됩니다. 동시 실행은 1이며, 실행할 단계는 깊이가 얕은 것부터 고르고 깊이가 같으면 정의 순서를 따릅니다.
- 검증: `exit_code`(암묵), `output_nonempty`, `expr`, `command`(작업 폴더에서 실행하며 실패 시 1회 재실행), `file_exists`, `output_schema`(JSON Schema 핵심 키워드 검사·안정적 `sigDigest`·ReDoS 차단), `diff_nonempty`(unstaged·staged·untracked·커밋 diff 감지 및 위험 로컬 git config `unsafe_git_config` 차단). `llm_judge`는 등록만 되고 실행하면 `skipped`로 기록합니다.
- 재시도와 승격: 일시적 실패(`limited`·`lost`·`launch`)는 사다리의 다른 에이전트로 넘깁니다. 사다리에 에이전트가 하나뿐이면 같은 에이전트로 다시 실행하며, 쿼터 쿨다운이 걸려 있으면 기다립니다. 이렇게 넘기는 횟수는 단계당 `retry.max_transient_reroutes`(기본 3)회까지이며 시도 예산은 쓰지 않습니다. 처음 보는 실패 시그니처는 같은 에이전트로 `same_agent_retries`회 다시 시도하고, 프롬프트에 "직전 실패"를 붙입니다. 그다음 실패는 `max_attempts` 안에서 사다리의 다음 칸으로 승격합니다. 이때 인계 메모(한 것, 실패 이유, 하지 말 것, 직전 `term.log` 끝 40줄)를 붙입니다. 같은 시그니처가 서로 다른 에이전트에서 두 번 나오면 예산이 남아 있어도 `failed`가 됩니다. 결정은 `step.retry`·`step.escalated`·`step.failed` 이벤트에 이유, 시그니처, 다음 에이전트와 함께 남습니다.
- 사다리: 기본값은 `agy → codex → claude`입니다. `EVOROUTE_LADDER=codex,claude`로 바꾸거나 미션마다 `run --agents`로 지정합니다. 단계별 정책과 가용성은 아래 [라우팅과 자체 예산](#라우팅과-자체-예산)을 참고하세요.
- 정책 묶음: 미션을 시작할 때 사다리, 워크플로우 YAML, 단계 프롬프트(`prompt_file` 내용 포함)의 해시를 `policy_bundles`에 묶고 `missions.bundle_id`에 고정합니다. 내용이 같으면 기존 묶음을 다시 씁니다.
- 실행권: 한 미션은 한 프로세스만 돌립니다. `run`·`resume`은 시작할 때 `missions.runner_pid`·`runner_token`을 잡고, 다른 살아 있는 프로세스가 잡고 있으면 거부합니다. 잡은 프로세스가 죽었으면 회수합니다. `recover`는 워크플로우 미션에서 창을 연 적 없는 attempt를 `not_started`로 두며, 이 attempt는 `resume`이 실행합니다.
- 실패 시그니처: TAP·node:test 출력이면 실패한 테스트 이름의 정렬된 집합으로 만들고, 그 밖에는 시각·경로·숫자·주소를 가린 오류 행을 정렬한 뒤 잘라서 만듭니다. 최종 출력 전문은 `runs/…/final.md`에 남고, 엔진은 이 파일을 읽습니다. DB의 `inline_text`는 표시용으로 64 KiB까지만 저장합니다.
- 키 규칙은 `.`과 `..`를 허용하지 않습니다. `.`으로 시작하는 단계 ID는 폴더 이름으로 쓸 때 접두와 해시를 붙여 바꿉니다. `timeout_minutes`는 유한하고 35791분 이하여야 합니다.
- `output` 필드는 등록할 때 받아 둡니다. 단계의 작업 폴더는 첫 attempt에 `step_runs.workspace`로 고정되며, 재시도와 승격에서도 같은 폴더를 씁니다.

### 라우팅과 자체 예산

- `route.agent`는 미션 사다리에서 한 에이전트를 고정합니다. 접수할 때 고정 에이전트가 사다리에 있는지 확인합니다. CLI 기본 모델을 사용하며, 고정한 단계에 `route.model`과 추론 강도 `route.effort`(예: `low`, `medium`, `high`)를 지정할 수도 있습니다. 강도는 CLI에 그대로 넘깁니다. 첫 선택은 `route.prefer`를 먼저 보고 나머지 후보에 `route.tier`를 적용합니다. 사다리의 처음·중간·끝을 `low`·`mid`·`high`로 보고 가까운 등급을 먼저 고릅니다. 등급이 같으면 사다리 순서를 따릅니다. 실패 후 승격은 `route.prefer`가 반영된 사다리에서 다음 칸으로 이동합니다.
- `route.capability`의 `read_code`는 모든 권한 프로필에서 충족합니다. `edit_code`와 `run_tests`는 `workspace-write` 또는 `full`을 요구합니다. 등록할 때 능력 이름과 권한 프로필을 검사합니다. 비가용·쿨다운·예산 소진·능력 부족 후보는 제외합니다. 실패한 에이전트·모델에는 시그니처 정책이 승인한 재시도만 허용하며, 일시적 실패는 이 제외에 포함하지 않습니다. 설정을 변조한 에이전트는 해당 단계에서 다시 선택하지 않습니다.
- 보호된 `config.json`에 `"agent_budgets": {"claude": 20, "claude/opus": 8}`을 설정하면 최근 5시간 동안 시작이 승인된 attempt를 셉니다. 에이전트 전체 예산과 명시한 요청 모델 예산이 모두 적용됩니다. 기본값은 빈 객체이고 `EVOROUTE_AGENT_BUDGETS`의 JSON 객체가 파일 설정보다 우선합니다. 시작 기록은 수거·재시도와 독립적이고 중복 없이 집계할 수 있어 실행 시간 대신 횟수를 씁니다. 공급자 사용량·토큰 파일은 집계에 사용하지 않습니다.
- 예산이 80% 이상이면 `tier: low`에서 제외하고 다른 단계에서는 우선순위를 낮춥니다. 시그니처 재시도와 일시적 실패의 다른 에이전트 우선 규칙은 유지합니다. 100%에 닿으면 모든 후보 선택에서 제외합니다. 쿨다운이나 예산 회복으로 실행할 수 있는 후보가 있으면 `waiting_quota`로 대기하고, 대기가 `max_quota_wait_minutes`에 닿으면 `aborted_limit`입니다. 시간 경과로 풀릴 후보가 없으면 단계는 `no_eligible_candidate`로 실패합니다.
- `doctor --probe`는 임시 작업 폴더에서 CLI별 `--version`과 읽기 전용 one-shot을 한 번씩 돌립니다. 결과와 마지막 확인 시각은 `agent_health`에 남습니다. 가용성 실패 두 번이면 `unavailable`이 됩니다. 성공 결과나 한도 응답을 받으면 연속 실패 수를 초기화하고, 한도 응답은 쿨다운에 반영합니다. 실행 중 로그인 대기를 확인한 에이전트도 비가용으로 표시합니다. Probe와 에이전트 실행에는 `HOME`, `USER`, `PATH`, `LANG`을 사용합니다(`USER`는 macOS의 Claude Code가 키체인 로그인을 찾는 데 필요합니다). 오류·로그인 패턴은 보호 대상인 [patterns/agents.yaml](patterns/agents.yaml)에서 문자열 규칙으로 관리합니다.
- `evoroute show <미션ID>`와 API 상세의 `route_decisions`에서 후보, 제외 사유, 선택된 에이전트·모델, 결정 주체(`rule` 또는 `policy`)를 봅니다. 대기 또는 재시도 종료 결정에는 선택이 비어 있습니다. 실행을 준비한 attempt는 `route_decision_id`로 결정과 연결됩니다. 시작 승인 전에 선택이 무효가 되면 `route_changed`를 남기고 다시 고릅니다. 이 행은 준비 횟수를 세는 미션·일일 실행 상한에 포함합니다. SQLite v5에서 기존 미션과 attempt를 보존하며 이력을 기록합니다.

## 작업 폴더와 권한

`workspace`가 `scratch`인 단계는 빈 `work/<미션ID>/steps/<단계 번호>/`에서 시작합니다. 나머지 모드는 입력값이 들어 있는 `type: path`가 하나 필요하며, 상대 경로는 접수 시점에 절대 경로로 해석합니다.

| 모드 | 실행 위치와 결과 |
| --- | --- |
| `scratch` (기본) | 단계별 빈 폴더 |
| `clone` | 체크아웃이 있는 원본 Git 루트를 `git clone --no-local`로 `work/<미션ID>/project`에 복제합니다. 복제본의 훅 폴더를 비우고 `origin`을 제거한 뒤 `evo/<미션ID>`에서 실행합니다. |
| `copy` | 원본 폴더를 `work/<미션ID>/project`로 복사합니다. 복사에서 모든 깊이의 `.git`을 제외합니다. |
| `shared_readonly` | 원본을 cwd로 쓰며 `read-only`를 적용합니다. 다른 프로필과 셸 `command` 검증은 등록할 때 거부합니다. |

`clone`과 `copy`는 미션 안의 같은 `project`를 쓰므로 앞 단계의 변경을 이어받습니다. 다만 `max_parallel`이 2 이상일 때 함께 돌 수 있는 `clone` 단계는 `project`를 복제한 자기 폴더(`steps/<단계 번호>/project`)에서 일하고, 검증을 통과하면 커밋을 `project`에 합칩니다. 앞 단계가 남긴 커밋되지 않은 파일(ignore된 파일 등)은 그 복제본에 없습니다. 같은 곳을 다르게 고치면 늦게 끝난 단계가 `verify`로 실패하고 `project`는 바뀌지 않습니다. `copy`는 합칠 수 없어 `project`를 쓰는 단계와 함께 돌지 않습니다. 두 모드가 한 정의에 있으면 Git 이력을 보존하기 위해 첫 격리 단계에서 clone을 준비합니다. clone은 원본의 커밋된 HEAD를 가져옵니다. 단계 종료 시 엔진은 clone의 Git 설정을 초기화하고 임시 인덱스에서 필터 없이 `evo: <미션ID> <단계ID>` 커밋을 만듭니다. 초기 격리에서 절대 링크와 폴더 밖 상대 링크를 제외하고 경로를 `workspace.symlink_excluded`에 기록합니다. 실행 상한으로 중단한 작업은 이전 커밋과 작업 파일을 그 폴더에 남깁니다. 종료 요약과 `show`의 `git fetch <clone경로> evo/<미션ID>`로 커밋을 가져올 수 있습니다.

저장된 v2 정의의 `worktree`는 새 미션을 시작할 때 `clone`으로 해석하며 `type: path` 입력이 필요합니다. 2단계에서 시작한 미션을 재개할 때는 그 미션의 기존 단계별 작업 폴더를 사용합니다.

`permission_profile` 기본값은 `workspace-write`입니다. one-shot에 `--cwd`를 넣으면 지정 폴더에서 실행하며, 이때 기본 `--profile`은 `read-only`입니다. `read-only`는 각 CLI의 읽기 전용 실행 모드에 연결합니다. `full`은 워크플로우에 `full_reason`이 있고 유효 작업 폴더가 `scratch` 또는 `copy`이며 `config.json`의 `allow_full: true`나 `EVOROUTE_ALLOW_FULL=1`일 때만 접수하고, attempt를 띄우기 직전에 실행기 설정으로 다시 확인합니다. Claude의 one-shot 설정 격리 인자는 유지하며, 결과 JSON에 권한 거부(아래 `guard`가 막은 것 포함)가 3건 이상이면 attempt를 `permission`으로 실패시킵니다(R-6, R-9).

단계의 `guard`는 권한 프로필과 샌드박스 안에서 에이전트를 더 좁힙니다. 지금은 `route.agent: claude`로 고정한 단계에서만 쓸 수 있고, 지킬 수 없는 에이전트면 등록을 거부합니다.

```yaml
guard:
  deny_tools: ["WebSearch", "Bash(git commit*)", "Read(./.env)"]  # Claude Code 권한 규칙
  max_turns: 40
  hooks:
    - {on: before_tool, tools: "Edit|Write", run: "./scripts/check-path.sh"}
    - {on: after_tool, run: "date >> tools.log"}
    - {on: stop, run: "npm test >&2 || exit 2"}
  mcp:
    config: /Users/me/.claude.json  # mcpServers가 든 파일의 절대 경로
    servers:
      - {name: notes, tools: [search, read]}
      - {name: calendar}  # tools가 없으면 모든 도구
```

`mcp`가 없으면 MCP 서버를 켜지 않습니다. 있으면 적은 서버만 켜고 적은 도구만 허용합니다. `read-only` 단계에서는 그 가운데 서버가 읽기 전용이라고 밝힌 도구만 쓸 수 있습니다. 설정 파일의 내용은 정의나 DB에 남지 않고, 파일이 없으면 attempt가 실패합니다. MCP 도구는 밖에 글을 올리거나 지울 수도 있으므로 필요한 것만 적습니다.

훅은 에이전트와 같은 폴더와 샌드박스에서 돌고, 무슨 일인지는 stdin의 JSON으로 받습니다. 2로 끝나면 `before_tool`은 그 도구를 막고 `stop`은 끝내지 않고 이어 가게 하며, 이때 stderr가 에이전트에게 전달됩니다. 다른 실패는 막지 않습니다. `Read(…)` 규칙은 도구가 읽는 것을 막을 뿐 다른 프로그램이 파일을 여는 것까지 막지는 못하므로, 꼭 숨겨야 하는 파일은 샌드박스에서 막아야 합니다.

### 설정 변조 검사

agent 실행과 검증 수거 시 원본 YAML·`prompt_file`, 데이터 폴더의 `workflows/`, `policy/`, `prompts/`, `evals/`, `~/.claude/settings.json`, `~/.codex/config.toml`, `~/.codex/hooks.json`을 시작 사본과 비교합니다. 별도 설정 파일이나 전용 설정 폴더는 `EVOROUTE_PROTECTED_PATHS`에 경로 구분자(macOS·Linux에서는 `:`)로 이어서 적습니다. 폴더 안의 심볼릭 링크는 링크 문자열을 비교합니다. 직접 지정한 설정 파일의 링크는 일반 파일을 가리킬 경우 대상도 검사합니다. CLI 로그인·토큰 파일과 런타임 DB·로그·작업 경로는 보호 사본 대상에서 제외합니다.

추가·수정·삭제를 원복한 뒤 `attempt.config_tampered`에 경로와 변경 종류를 기록하고, 그 attempt를 `config_tampered`로 실패시킵니다. 같은 단계에서 해당 에이전트를 다시 선택하지 않습니다. 원복 중 문제가 생기면 이벤트에 오류를 남기고 단계를 실패로 닫습니다. 시작 사본의 해시와 원복 기록은 재시작 후 수거에도 쓰입니다. 다음 attempt는 같은 데이터 DB의 직전 검증 사본을 기준으로 시작 전 변경을 확인합니다. 그 사이의 변경은 원복하고 이전 attempt에 기록하며 새 attempt 실행을 차단합니다. 변경 여부를 메타데이터로 확인하는 보호 하드 링크는 내용 사본에서 제외합니다.

## 실행 상한

`limits`의 키와 같은 이름을 대문자로 바꿔 `EVOROUTE_`를 붙이면 설정 기본값을 바꿀 수 있습니다. 예를 들어 `EVOROUTE_MAX_WALL_MINUTES=30`입니다. 워크플로우의 `limits`가 설정 기본값보다 우선합니다. 시간당 미션·일일 attempt·디스크 여유 상한은 시스템으로 설정하며 워크플로우는 더 엄격한 값을 적용할 수 있습니다. `timeout_minutes`와 `stall_minutes`는 `defaults`와 단계 필드로도 덮어쓸 수 있습니다.

| 상한 | 기본값과 처리 |
| --- | --- |
| `max_attempts_total` | 12회. 일시적인 실패를 포함한 미션 내 attempt를 세며, 다음 attempt가 상한을 넘을 때 `aborted_limit`로 종료합니다. |
| `timeout_minutes`, `stall_minutes` | 20분, 10분. 정체는 `stream.jsonl`, `term.log`, `stderr.log`의 수정 시각으로 판정합니다. 시간 초과와 정체에 기존 중단·수거 절차를 적용합니다. |
| `max_wall_minutes` | 120분. 데몬이 처음 실행을 시작한 때부터 세며, `waiting_input`에 머문 시간(`paused_ms`)은 제외합니다. 실행 또는 검증 중 상한에 닿으면 `aborted_limit`로 종료합니다. |
| `max_quota_wait_minutes`, `quota_cooldown_minutes` | 60분, 30분. `limited`를 받은 에이전트는 최신 재설정 시각까지 쉬거나 기본 쿨다운을 30→60→120분으로 늘립니다. 쿨다운 만료 뒤 실행 성공 또는 만료 후 5시간 경과 시 기본 간격으로 돌아갑니다. 후보가 돌아오면 대기 중이던 단계를 재개하며 대기가 상한에 닿으면 `aborted_limit`로 종료합니다. |
| `max_missions_per_hour`, `max_attempts_per_day` | 최근 1시간 6건, 로컬 날짜 하루 60회. 상한에 도달하면 신규 미션을 거부합니다. 이미 접수된 미션도 일일 상한보다 많은 attempt를 만들 수 없습니다. |
| `max_workspace_bytes`, `min_free_bytes` | 5 GiB, 10 GiB. 미션 소유 작업 폴더는 실행 중 30초 간격과 수거·검증 종료 시점에 잽니다. 상한을 넘으면 중단하며, 데이터 볼륨의 여유가 하한보다 작으면 신규 미션을 거부합니다. |
| `max_parallel` | 1. 미션 하나 안에서 함께 도는 단계 수입니다. 2 이상이면 서로 이어지지 않은 단계를 함께 시작합니다. 워크플로우는 설정보다 작은 값만 적용할 수 있습니다. 에이전트의 질문은 함께 돌던 단계가 끝난 뒤에 묻습니다. |
| 동시 실행 | 데이터 DB 하나에서 미션 하나만 실행합니다. 미션 안에서는 `max_parallel`까지 attempt와 이어지는 검증을 함께 돌립니다. 앞 실행을 수거하거나 고아 검증을 회수할 수 있으면 슬롯을 비웁니다. 대기가 계속되면 `mission.waiting_slot`과 CLI에 점유 미션·attempt ID가 표시되며 대기는 미션 경과 시간에 포함됩니다. |

워크플로우의 `run`과 `resume`이 실행 중 상한을 감시합니다. one-shot `--detach`는 CLI가 감시를 계속할 필요가 없는 경우에 사용합니다. `recover`는 멈췄던 attempt를 새로 시작하지 않고, 이미 기록된 중단 분류를 유지하며 결과를 수거합니다.

## Slack 연동 (설계 9장)

데몬 안에서 Socket Mode 연결 하나로 `/evo` 슬래시 명령을 받고, Slack에서 접수한 미션의 진행을 그 채널의 스레드 하나로 알립니다. 공개 주소는 필요 없습니다. `config.json`의 `slack.enabled`가 켜져 있을 때만 붙습니다.

```json
{ "slack": { "enabled": true, "allowed_users": ["U0123ABCD"], "allowed_channels": ["C0123ABCD"] } }
```

- 토큰은 macOS 로그인 키체인에만 둡니다(서비스 `evoroute-slack`, 계정 `app-token`의 `xapp-…`과 `bot-token`의 `xoxb-…`). 데몬이 시작할 때 `security find-generic-password -s evoroute-slack -a <계정> -w`의 표준출력을 메모리로만 읽습니다. 설정 파일·환경변수·인자로는 받지 않으며, `slack` 블록에 다른 키(토큰 등)가 있으면 설정 파일을 읽지 않고 오류로 멈춥니다. 키체인에 없거나 비었거나 접두어가 틀리면(값은 출력하지 않습니다) 이유를 로그에 남기고 Slack 없이 데몬만 돕니다. macOS가 아닌 OS에서도 Slack만 꺼집니다. 넣는 방법: `security add-generic-password -U -s evoroute-slack -a app-token -w`(값은 프롬프트로 입력).
- 환경변수 `EVOROUTE_SLACK_ENABLED`(0/1), `EVOROUTE_SLACK_ALLOWED_USERS`, `EVOROUTE_SLACK_ALLOWED_CHANNELS`(쉼표 구분)가 설정 파일보다 우선합니다.
- Slack 앱: Socket Mode, 슬래시 명령 `/evo`, Event Subscriptions의 `app_mention`·`app_home_opened`, App Home에서 Home Tab 활성화, bot scope `commands`·`chat:write`·`app_mentions:read`·`files:read`·`files:write`. 파일 다운로드에는 `files:read`가 필요합니다. 봇이 루트 메시지를 올리려면 그 채널에 봇을 초대해야 합니다(`/invite @evoroute`). 같은 앱으로 연결을 두 곳에서 열면 이벤트가 나뉘므로 데몬 하나만 연결합니다. 데몬이 멈추거나 실행권을 잃으면 연결을 닫습니다.
- 연결이 실패하거나 끊기면 1초부터 두 배씩(최대 60초, ±20% 지터) 기다렸다 다시 연결하고, 연결되면 간격을 되돌립니다. SDK의 자동 재연결은 끄고 이 백오프만 씁니다.

| 명령 | 동작 |
| --- | --- |
| `/evo run <워크플로우> key=value … [--agents a,b] [--version N]` | 미션 접수(출처 `slack`, 채널·사용자 기록). 값에 공백이 있으면 따옴표, 둘째 줄부터는 값이 없는 마지막 string 입력의 본문 |
| `/evo status [미션ID]` | 미션 상태와 단계별 한 줄. ID가 없으면 진행 중·대기 중 미션 |
| `/evo cancel <미션ID>` | 취소(대기 중이면 바로, 실행 중이면 요청) |
| `/evo list` | 최근 10건 |
| `/evo workflows` | 워크플로우와 입력(`*`는 필수) |
| `/evo sms list \| reply <ID> --draft\|<본문> \| dismiss <ID>` | 답장 대기 문자 조회·승인·무시(아래 문자 브리지 참고) |

- 허용 목록: 사용자와 채널(공개 `C…`·비공개 `G…` 채널만, DM `D…` 제외)이 둘 다 목록에 있어야 합니다. 밖이면 명령 내용과 관계없이 "권한 없음"만 답하고 아무것도 만들지 않습니다. 목록이 비어 있으면 아무도 쓸 수 없습니다. `slack.enabled`가 켜져 있을 때만 허용 목록 ID와 모르는 키를 엄격히 검사하고, 꺼져 있으면 일반 CLI·데몬 설정 로드가 실패하지 않도록 잘못된 ID만 제외합니다. 허용 목록에 든 사용자는 모두 운영자로 보아 미션 조회·취소를 할 수 있고, 취소 행위자와 채널은 `slack.cancel` 감사 이벤트에 남깁니다. 보내는 쪽과 접수 API(`POST /api/missions`의 `source: "slack"`)도 같은 허용 목록 정책(`src/slack/policy.ts`)을 적용합니다: 목록 밖 채널·사용자나 DM은 접수하지 않으며, 목록 변경 전에 보관함에 들어간 메시지나 루트 갱신도 보내기 직전에 다시 검사해 밖이면 보내지 않고 `slack.failed`(`channel_not_allowed`)로 버립니다.
- 명령 응답은 명령을 친 사람에게만 보입니다. 10.4 상한·입력 검증의 거부 사유는 그대로 보여 줍니다. 입력 키는 워크플로우 공용 규칙(`^[A-Za-z0-9_.-]{1,40}$`)을 따르고, 큰따옴표(`"…"`, `\"`, `\\`)만 인용으로 처리해 작은따옴표(`don't`)를 그대로 허용합니다. 슬래시 명령 ACK가 유실돼 같은 요청(`trigger_id` 또는 `envelope_id`)이 재전달되면 새로 접수하지 않고 기존 미션 ID를 알려 줍니다. Slack 슬래시 명령은 스레드 안에서 호출되지 않으므로 새 루트 스레드를 열며, 로컬 API의 `source: "slack"` 접수에서는 유효한 `slack.thread_ts`를 지정할 수 있습니다.
- 메시지 흐름(9.3): 접수하면 채널에 루트 메시지 하나를 올리고 그 ts를 `missions.slack_thread_ts`에 적습니다. 루트 게시가 영구 실패하면 종속 답글·종료·첨부를 채널 단독 게시로 내보내지 않고 `slack.failed`(`no_thread`)로 남깁니다. 진행은 루트 메시지를 `chat.update`로 고치며, 내용이 바뀌었을 때만, 게시·직전 갱신 시도(`slack.update_attempt`)에서 30초가 지났을 때만 합니다(응답을 잃거나 재시작해도, 종료 상태로 고치는 마지막 갱신도 같습니다). 스레드 답글은 승격(`step.escalated`), 한도 대기(`mission.waiting_quota`), 종료만 보냅니다. 종료 보고에는 결과와 종료 사유, 단계별 한 줄, 최종 출력(마지막으로 성공한 단계) 앞 2,000자(0B 빈 출력은 파일 첨부를 시도하지 않고 `_출력 없음_`으로 표시), 대시보드 링크(데몬이 도는 Mac에서만 열림)가 들어갑니다. 출력이 더 길면 산출물 파일을 열린 fd 하나로 읽어 수거 시 해시(`attempt.collected`의 `finalSha256`)와 대조한 뒤 전문(최대 8 MiB, 상한을 넘으면 UTF-8 글자 경계로 잘라 실제 첨부 범위를 안내, 해시 불일치 시 DB 사본만 사용)을 스레드에 파일로 첨부합니다. 입력·출력·거부 사유는 `&`·`<`·`>`와 연속 백틱을 이스케이프해 `<!channel>` 같은 제어 문법이나 코드 블록 탈출을 막습니다.
- 장애(9.4): 보낼 메시지는 먼저 `events`에 `slack.pending`으로 남기고(스키마 변경 없음), 보낸 뒤 `slack.sent`(루트면 ts)로, 영구 오류(채널 없음 등)면 `slack.failed`로 닫습니다. 연결이 끊긴 동안에는 쌓기만 하고, 다시 연결되면 미션 나이와 관계없이(만료 폐기 없음) 일어난 순서(seq)대로 하나씩 보냅니다. 데몬이 재시작해도 이어서 보냅니다. 앞의 메시지가 일시적 오류로 실패하면 뒤의 것도 기다립니다. Web API 429(`slack.paused`)와 연결 API 429(`slack.connect_paused`)는 `Retry-After`를 DB에 남겨 재시작 뒤에도 지키고, 토큰 오류는 5분 멈춥니다(메시지는 남겨 둡니다). 종료 시 진행 중인 연결 요청도 취소합니다. 연속 호출 사이는 1초 이상 둡니다. 로그·이벤트·ACK로 나가는 오류는 정해진 코드로 정규화하고 키체인 토큰과 민감한 URL을 자르기 전에 가립니다. 보낸 직후 기록 전에 프로세스가 죽으면 다음 기동 때 한 번 더 보낼 수 있습니다(최소 한 번 전달).
- 루트 갱신 기록은 `slack.update_attempt`·`slack.updated`로 남겨 재시작 뒤에도 간격을 지킵니다. `slack.*` 이벤트는 SSE로 보내지 않습니다.
- 선택지 카드와 수정 모달(`interactions`, DB v7): `block_actions`·`view_submission`은 전송 계층이 3초 안에 즉시 빈 ack를 보낸 뒤 허용 사용자·허용 채널 정책(`src/slack/policy.ts`)을 재검증해 비동기 처리합니다. 단일 쓰기 트랜잭션의 조건부 UPDATE(`status='open'`, `generation+1`)로 연타·재전달에도 정확히 1회만 실행하며, 결정·만료·취소 시 30초 루트 갱신 제한을 타지 않는 별도 `update` outbox 경로로 즉시 `chat.update`해 버튼을 제거합니다. 문자 답장 제안 카드(`[초안 발송]` `[수정]` `[무시]`)는 기존 `sms_replies` 큐(`approveSmsReply`·`dismissSms`)를 단일 트랜잭션에서 위임하며 `/evo sms reply`·`dismiss`와 100% 공존합니다. 자동 모델 사다리 전체 소진(`waiting_quota`) 시에도 `[대기 유지]` `[다른 모델 지정]` `[미션 취소]` 카드를 게시하고 로컬 API(`/api/interactions/:id/decide`)로도 결정할 수 있습니다.
- `@evoroute <문장>`(`app_mention`)은 즉시 ack한 뒤 비동기로 처리합니다. 허용 사용자·채널을 재검증하고 봇 이벤트와 같은 `event_id` 재전달을 무시합니다. 스레드 문맥은 DB v8의 `thread_contexts`에 저장하고 30일 뒤 정리합니다(최대 1만 스레드). 멘션 응답도 Slack 보관함을 통해 마스킹·이스케이프·429 재시도를 적용합니다. `shortcut`은 빈 ack만 보냅니다. 운영 경보(`ops.alert_channel`)와 문자 알림(`sms.notify_channel`)은 아래 절에서 설명합니다.

### 입력 대기와 오케스트레이터 (v1.3 Stage 2)

워크플로우 단계가 최종 출력으로 `{"request_input":{"title":"질문","text":"내용","options":[{"id":"yes","label":"예"}]}}` 형태의 JSON을 내면 `mission_input` 선택지 카드가 생기고 단계·미션이 `waiting_input`으로 바뀝니다. 이 전이와 함께 `runner_token`·`runner_pid`를 즉시 지우므로 다음 미션이 단일 슬롯을 사용할 수 있습니다. Slack 카드 또는 `POST /api/interactions/:id/decide`의 응답은 한 트랜잭션에서 대기 시간(`paused_ms`)을 정산하고 단계는 `ready`, 미션은 `queued`로 되돌립니다. 최초 `started_at`은 재개 후에도 보존됩니다. 다음 attempt의 프롬프트에는 그 단계가 물은 질문과 선택 결과가 물은 순서대로 모두 JSON으로 전달됩니다. 취소 시 카드는 닫히고, 7일 동안 응답이 없으면 미션은 `input_expired`로 종료됩니다.

`src/capabilities/registry.ts`는 `missions.list/status/run/cancel`, `workflows.list`, `sms.list/reply`, `briefing.get`, `interactions.list`, `reminders.add/list/cancel`의 입력 JSON Schema와 읽기·쓰기 등급을 고정합니다. 쓰기 제안은 실행 전에 자동으로 `approve` interaction을 만들어 운영자 승인을 기다립니다. 승인 카드는 한 시간 뒤 만료되며, 카드에 표시할 수 없는 긴 요청은 거부합니다. Slack 채널 카드와 App Home은 같은 모양으로, 맨 위에 무엇을 하려는 요청인지 쉬운 말 한 줄(예: 📧 메일 보내기 승인), 받는 사람·제목·본문 같은 항목, 실행에 쓰는 정규화 입력 전체를 담은 `정확한 실행 입력` JSON 코드 블록을 자르지 않고 보입니다(`src/slack/approval-preview.ts`). 항목은 실행 입력에서 바로 만들고 다시 모은 값이 실행 입력과 같은지 확인하며, 보이지 않는 문자는 항목에서 `⟦숨은 문자⟧`, 코드 블록에서 `\uXXXX`로 드러냅니다. 항목 안의 URL은 전체가 ASCII URL 글자이면 그 자리에서 표시 글자와 대상이 같은 Slack 링크(`<URL|URL>`)로, 한글·`|`가 들면 글자 그대로 보입니다. URL은 공백·따옴표·꺾쇠·닫는 괄호 전까지를 한 덩어리로 보고 사용자 정보(`user:pass@`), 비밀 모양 키(token·secret·key·code·pw 등, camelCase 포함)의 쿼리·fragment 값, 위치와 관계없이 24자 이상이며 대·소문자·숫자가 섞인 토큰 모양 글자, 그 밖의 토큰·비밀을 가립니다. 소문자 16진 해시(커밋 링크 등)는 가리지 않고, 대·소문자·숫자가 섞인 긴 ID(Google 문서 링크 등)는 비밀로 보아 승인할 수 없습니다. 저장된 입력·해시가 실행 입력과 다르거나, 길이·Slack 섹션 상한을 넘거나, 가려서 표시가 바뀌거나(이때 항목은 빼고 가린 정확한 입력만 보임), 항목 이름에 줄바꿈·서식 문자가 있으면 승인 버튼을 내리고 다음에 할 일(예: 거절한 뒤 비밀을 빼고 다시 요청)을 쉬운 말로 안내하며 거절만 받습니다. 카드 결정과 쓰기 실행은 한 DB 트랜잭션에서 커밋됩니다. `상태`, `목록`, `브리핑`, `문자`, `워크플로우`, `승인`, `리마인더`, `취소 <ID>`, `실행 <워크플로우>`, `문자 답장 <ID> <내용>`, `리마인더 <N분|N시간> [뒤|후] <내용>`, `리마인더 취소 <ID>`는 1단 규칙으로 선택됩니다. 그 밖의 자연어 문장은 `Orchestrator.decide`가 계획을 제안하며, 실행과 승인 판단은 Registry가 맡습니다. 라우터는 자연어 지원을 유지하되 `src/orchestrator/intent.ts`의 의도·키워드 경계로 현재 사용자 문장과 직전의 활성 스레드 주제(비신뢰 첨부·로컬 메모리·어시스턴트 응답 제외, 주제 전환·이전 주제 부정·새 비지원 대상 언급 시 초기화)에 맞는 도구만 계획 후보로 넘기고, 모델이 제안한 도구 호출도 실제 사용자 의도(과거 사실 확인 질문·의문사 정보 질의·명사구 조회는 쓰기 제외)와 명시·지시 대상(ID·문장부호로 구분된 대소문자 정확 일치 등록 워크플로우·수신자·쓰기 파일; 미해결·모호한 단수 지시 대명사는 항목·단계·작업·실행 이력 수량사가 붙어도 실패 닫힘이며 복수 대상·전역 `missions.list` 조회는 미션 개체 자체를 명시적으로 열거할 때만 허용)에 대조해 실행합니다. 브라우저에서 로그인 페이지 열기처럼 등록된 기능으로 처리할 수 없거나 제안된 모든 호출이 요청 의도와 무관한 입력은 무관한 조회나 승인 요청을 만들지 않고 지원 불가로 안내합니다. 브라우저 이동 요청은 두 단계로 막습니다. (1) 문장 전체가 "몇 낱말 + 페이지·사이트·웹페이지·브라우저·링크·URL + 열어/띄워/켜" 또는 "open/visit/navigate to … page/site/browser/URL"이면 예전처럼 도구 후보를 보기 전에 바로 "현재 기능으로는 브라우저에서 페이지를 열 수 없습니다."로 답합니다(`미션 페이지 열어줘`처럼 내부 대상이어도 같습니다). (2) 그 밖의 외부 웹 이동 요청(`네이버 로그인 화면 띄워줘`, `구글 열어줘`, `Open google.com`)은 다음을 모두 만족할 때만 모델을 부르지 않고 같은 안내로 답합니다: 문장 전체가 "대상 + 이동 동사"(열어·띄워·켜·접속해·이동해·들어가, open·visit·go to·navigate to·browse to) 한 동작이다. 대상에 외부 웹 단서(외부 서비스명, URL·도메인, 웹·페이지·사이트·브라우저 같은 낱말)가 있다. 대상(호스트명 제외)에 미션·워크플로우·파이프라인·자동화·승인·문자·리마인더·브리핑·운영 현황·대시보드·캘린더·메일 같은 내부 대상어, 절 연결어(and·그리고·쉼표 등), 등록된 워크플로우 ID가 없다. 의도 경계가 허용하는 도구 후보가 하나도 없다. 마지막 조건 덕분에 이 단계는 원래 아무 도구도 실행할 수 없던 문장의 답만 바꿉니다. `파이프라인 페이지 좀 열어줘`나 `Open GitHub and remind me in 10 minutes`처럼 후보가 있는 문장은 예전처럼 모델로 갑니다. 판별 전에 공백을 접고 NFKC로 정규화하며, 정규화 전후 어느 쪽이든 200자를 넘는 문장은 보지 않습니다(상한 전 처리는 모두 선형입니다). 라우터 예외로 일반 실패 문구("요청을 처리하지 못했습니다…")를 보낼 때는 데몬 로그에 원인 종류 한 줄(`mention: 요청 처리 실패. 원인 종류=<코드>`)만 남깁니다. 코드는 오류 생성자로 고른 고정 값(`type_error`·`range_error`·`syntax_error`·`reference_error`·`error`·`non_error`)이고, 오류 메시지·`name`·사용자 원문은 남기지 않습니다. 의도·키워드 기반 자연어 제한이므로 지원 기능 키워드를 포함한 모호·우회 문장까지 모든 무관 호출을 100% 차단한다고 보장하지는 않습니다. 조회 결과는 도구가 없는 마지막 단계에서 목록이나 상태 문장으로 요약합니다. CLI 에이전트는 자체 파일 읽기 도구를 가질 수 있어 조회 결과를 넘기지 않습니다. 규칙 명령의 조회 결과도 같은 방식으로 표시하며, 쓰기 요청은 승인 대기 건수를 안내합니다. `config.json`의 `orchestrator.adapter`는 `cli` 또는 `rules`, `orchestrator.ladder`는 `"agent"`나 `"agent/model"` 배열입니다. 1순위 모델이 한도에 걸리면 워크플로우와 같은 `agent_health` 쿨다운을 기록하고 다음 후보로 넘어갑니다. CLI 실패·응답 오류도 다음 후보를 시도하고 모두 실패하면 규칙 명령 안내를 보냅니다. 모델 호출은 5분 예산과 동시 실행 상한(2)에 집계됩니다. Slack 코드 변경 없이 설정으로 어댑터를 바꿀 수 있습니다.

### 리마인더·구조화 브리핑·App Home (v1.4 Stage 3-A)

- **별도 `reminders` 테이블 (DB v9, 알림 전용):** `src/ops/scheduler.ts`의 `config.json` 신뢰 경계를 지키기 위해 동적 리마인더는 명령·워크플로우 실행이 원천 불가능한 별도 `reminders` 테이블로 물리 분리합니다. 본문(`message`)은 저장과 발송 양쪽에서 `redactIngress`로 마스킹합니다. `ops/addon.ts`의 1분 틱이 `fire_at <= now`인 `scheduled` 리마인더를 원자적으로 `notified` 전이하고 `[완료] [15분] [1시간]` 선택지 카드(`interactions`, `target_kind='reminder'`)를 게시합니다. 스누즈 결정(`snooze_15m`/`snooze_60m`)은 단일 트랜잭션에서 카드를 닫고 `fire_at`을 연장하며 `snooze_count`를 올립니다(상한 10회, `done`/`canceled`는 멱등 처리).
- **구조화 브리핑 액션 버튼(`ops/briefing.ts`):** 24시간 브리핑에 항목이 있을 때 Slack Block Kit 원클릭 버튼(`[실패 미션 재실행]`, `[미답장 초안 보기]`, `[경보 확인]`)을 부착합니다. 모든 버튼은 3초 내 즉시 ack 후 허용 사용자·채널 재검증, 중복 클릭 멱등 처리, 민감 정보 마스킹을 적용합니다.
- **Slack App Home 모바일 미니 대시보드(`src/slack/home.ts`):** `app_home_opened` 이벤트를 즉시 ack한 뒤 비동기로 `views.publish`를 호출합니다. `slack.allowed_users`에 속한 사용자에게만 오늘 브리핑 요약, 허용 채널에 귀속된 대기 중인 `interactions` 카드 버튼과 예정된 `reminders`, 진행/대기 중 미션 요약을 렌더링하며(로컬/웹 전용 카드는 노출·결정 차단), 비허용 사용자에게는 민감 데이터가 전혀 없는 권한 없음 뷰만 표시합니다. Home에서 버튼 클릭 시에도 `policy.ts` 허용 사용자 검증 후 동작하고 완료 즉시 Home 뷰를 갱신합니다.

### Slack 음성·파일 첨부 (v1.4 Stage 3-B)

`config.json`에 `"ingress": { "enabled": true, "stt": { "provider": "groq", "model": "whisper-large-v3-turbo", "language": "ko", "timeout_ms": 30000 } }`를 추가하면 허용된 `@evoroute` 멘션의 파일 첨부를 처리합니다. 블록이 없으면 파일을 무시하고 멘션 본문만 처리합니다. `EVOROUTE_INGRESS_JSON` 환경변수로 블록 전체를 덮어쓸 수 있습니다. Groq 키는 `evoroute vault set evoroute-groq api-key`로 로그인 키체인에 저장합니다. 설정 파일·환경변수·로그에 키를 넣지 않습니다. 음성 파일은 전사를 위해 Groq API로 전송됩니다.

허용 형식은 MP3/MP4/M4A/OGG/WAV/WebM 음성, PNG/JPEG/WebP 이미지, PDF, UTF-8 텍스트입니다. 각 파일은 15 MiB 이하, 한 멘션은 최대 5개·총 30 MiB·90초로 제한하고 `files.slack.com`의 HTTPS 다운로드 주소만 허용합니다. 다운로드는 전용 임시 폴더(0700), 파일(0600)에서 진행되며 성공·실패 뒤 폴더를 지웁니다. 음성 전사와 텍스트 본문은 라우터에 넣기 전에 `redactIngress`로 마스킹합니다. 단일 음성만 보낸 멘션은 끝 문장부호를 정리한 전사문을 명령 및 LLM User text로 사용합니다. 타이핑한 명령에 파일을 붙인 경우 첨부 내용은 명령 본문·스레드 문맥에 섞지 않고 비신뢰 첨부 블록으로 전달합니다. 이미지는 형식·크기 메타데이터를, PDF는 본문 대신 안전한 문서 요약을 전달합니다(암호화된 PDF도 본문을 열지 않음). Slack Connect의 `file_access=check_file_info`처럼 다운로드 URL·MIME 정보가 없는 첨부는 안전하게 거절합니다. 거절 사유는 Slack outbox를 통해 같은 스레드에 안내합니다.

### Google Calendar·Gmail 브리지 (v1.4 Stage 4)

`config.json`에 `"google": { "enabled": true }`를 넣거나 `EVOROUTE_GOOGLE_ENABLED=1`을 지정하면 아침 브리핑 스케줄에서 Google을 읽습니다. 기본값은 비활성입니다. `google` 블록에는 `enabled`만 허용하며 환경변수가 우선합니다. 일반적인 설정은 기존 `schedules`의 `kind: "briefing"` 항목과 함께 사용합니다. Google 호출이 실패하거나 설정이 없으면 해당 섹션을 빼고 기존 브리핑을 보냅니다.

Google Cloud OAuth 클라이언트를 만들고 OAuth 동의 화면을 **In Production**으로 설정한 뒤 개인 계정에서 refresh token을 발급받습니다. 브리지는 동의 화면을 열지 않으며, 다음 세 값을 로그인 키체인에 넣습니다(명령은 값을 프롬프트에서 받으며 설정 파일·환경변수에 비밀을 쓰지 않습니다). 현재 vault가 지원하는 macOS 키체인이 없는 OS에서는 Google 섹션을 생략하고 기존 브리핑만 보냅니다.

```sh
evoroute vault set evoroute-google client-id
evoroute vault set evoroute-google client-secret
evoroute vault set evoroute-google refresh-token
```

읽기 동의 스코프는 `https://www.googleapis.com/auth/calendar.readonly`와 `https://www.googleapis.com/auth/gmail.readonly`입니다. 액세스 토큰 갱신 시 refresh token과 OAuth 클라이언트 자격 증명을 Google 토큰 엔드포인트로 전송합니다. Calendar는 오늘 일정 최대 20건의 시작 시각·제목·설명만, Gmail은 `newer_than:7d (subscription OR receipt OR invoice OR 결제 OR 구독)` 검색 최대 10건과 `historyId` 증분 목록 최대 10페이지(페이지당 20건)의 제목·snippet·날짜만 가져옵니다. 초과분은 브리핑에 `N건 이상`으로 표시하며 Gmail에서 20건을 넘는 후보는 다음 수집에서 다시 확인하도록 history 커서를 유지합니다. Gmail 전체 본문과 첨부는 가져오지 않습니다. 증분 커서는 키체인 `evoroute-google/gmail-history-id`에 저장하며, 만료(HTTP 404) 시 profile의 새 커서로 복구합니다. 브리핑에 이미 올린 메일 ID 최근 100개는 키체인 `evoroute-google/gmail-billing-seen-ids`에 저장해 반복 노출을 막습니다. 응답 본문은 256 KiB, 개별 호출은 10초, 브리핑 수집 전체는 30초로 제한합니다. 제목·설명·snippet은 OTP 검사를 거쳐 민감 항목을 제외하고, 토큰·URL을 마스킹한 뒤 브리핑에 싣습니다. 브리핑·이벤트 로그·Slack에는 마스킹된 짧은 요약만 남으며 비신뢰 Google 항목은 구분된 블록으로 표시합니다. 원문을 LLM 지시문으로 취급하지 않습니다.

`calendar.create`와 `gmail.send`는 Capability Registry에서 쓰기 제안만 받습니다. 운영자가 `interactions(kind='approve')` 카드를 승인하면 별도 쓰기 큐가 일정·메일 입력을 Google API로 전송하며, 승인 전·거절 시 Google 쓰기 요청은 없습니다. 쓰기를 쓰려면 별도 OAuth 동의에 `https://www.googleapis.com/auth/calendar.events`와 `https://www.googleapis.com/auth/gmail.send`가 추가로 필요하며, 스코프를 추가했다면 새 refresh token을 발급받아 저장해야 합니다. 승인 카드에는 `redactIngress`로 마스킹된 입력이 저장되고 **카드에 보인 바로 그 값을 전송합니다**. URL은 `[url]`, 토큰은 `[redacted]`, OTP·금융 민감 문자열의 숫자는 `***`로 바뀔 수 있으므로 카드 내용을 확인하세요. 승인 때의 입력 해시와 전송 시 입력을 비교하고, 다르면 보내지 않고 실패로 끝냅니다.

승인된 쓰기는 `approved_effects`에 건마다 한 행으로 남습니다. 쓰기 큐는 토큰을 먼저 확보한 뒤 그 건의 실행권을 조건부로 잡고(`queued → started`), 실행권을 잡은 실행자만 Google을 부릅니다. 같은 DB를 보는 실행자가 여럿이어도 한 건은 한 실행자만 전송합니다. 첫 쓰기 요청이 401이면 그 실행자가 토큰을 갱신해 한 번 더 전송하고, 두 번째 요청의 응답으로 결과를 판정합니다. 결과는 다음과 같이 나눕니다.

- **대기로 반납**: 토큰 확보가 실패했거나 Google이 모든 요청을 401로 거절한 경우입니다. Google이 처리하지 않았으므로 승인된 쓰기는 대기 상태로 남고, 30초부터 최대 15분까지 지수 백오프로 재시도합니다.
- **확정 실패**(`failed`): 승인 입력이 맞지 않거나 Google이 401·502·504를 제외한 4xx·5xx로 응답한 경우입니다.
- **결과 불명**(`unknown`): 응답 상태를 받기 전에 연결이 끊긴 경우(시간 초과 포함), 2xx 응답 본문을 읽지 못한 경우, 502·504를 받은 경우입니다. 보냈을 수도 있으므로 **자동으로 다시 보내지 않습니다**.

전송 완료·실패·결과 불명은 Slack 승인 카드의 스레드로 승인자에게 한 번씩 알리고 이벤트 로그에도 기록합니다. 실패 안내는 "보내지 못했습니다"이고, 결과 불명 안내는 "보냈는지 알 수 없으니 Gmail 보낸편지함·캘린더에서 직접 확인해 주세요"입니다. 결과를 DB에 기록하지 못하면 같은 데몬이 다시 보내지 않고 기록만 백오프로 재시도합니다. 결과 없이 10분 넘게 `started`로 남은 건(데몬 중단 등)은 결과 불명으로 바꿉니다. 이전 버전이 발송 시작만 남긴 건도 결과 불명으로 옮겨집니다. 이런 건은 이전 데몬이 결과를 남길 수 있도록 2분을 기다린 뒤 승인자별로 안내합니다. 24시간 안에 시작된 건이 3건 이하이면 건마다 알리고, 그보다 오래됐거나 많은 건은 한 통에 id 목록으로 묶습니다. Slack 안내 대상이 없는 로컬 승인 건은 데몬 로그에 건수만 남깁니다.

**문제 해결:** Google 섹션이 빠졌다면 데몬 로그의 `google: calendar/gmail 수집 실패 (코드)`와 vault 키 세 개를 확인하세요. `missing_secret`는 키 누락, `http_error HTTP 5xx`는 Google 장애, `unavailable`은 네트워크 오류·타임아웃을 뜻합니다. 로그에는 응답 본문과 비밀을 기록하지 않습니다. `invalid_grant`는 `ops_alerts`에 critical 경보를 남기고 같은 프로세스의 토큰 재시도를 멈춥니다. 새 refresh token을 키체인에 저장한 **뒤 데몬을 재시작**해야 재시도하고 경보를 해소할 수 있습니다.

## 조용한 운영 경보와 내장 스케줄러 (v1.2)

LLM 토큰을 쓰지 않는 0-토큰 운영 점검(`ops`)과 내장 스케줄러(`schedules`)를 데몬 안에서 함께 돌립니다. `config.json`에 `ops.enabled: true` 또는 `schedules`가 있을 때만 활성화됩니다(기본 비활성, SQLite v6).

```sh
evoroute alerts [--all] [--limit 100] [--json]     # 미해결(--all이면 해결 포함) 운영 경보 조회
evoroute schedules [--json]                        # 설정된 스케줄과 다음 실행 시각(읽기 전용, DB 미수정)
```

- **조용한 운영 경보(`ops_alerts`)**: 디스크 여유 부족(`disk_low`), 에이전트 로그인 만료 임박(`signin_expiring`), 데몬 비정상 재시작(`daemon_restart`), 에이전트 사용 불가(`agent_unavailable`), Tailscale 끊김(`tailscale_down`), 스케줄 실패(`schedule_failed`)를 감시합니다.
  - **침묵 원칙**: 모두 정상이면 경보·Slack 알림 0건. 처음 발견 시 1건 `open` 알림, 쿨다운(`alert_cooldown_minutes`) 내 중복 억제, 복구 시 1건 `resolved` 전환 알림만 `ops.notify`로 남겨 `SlackBridge`가 `ops.alert_channel`(허용 채널 검사 통과)로 보냅니다.
  - 일일 `doctor --probe` 주기 점검을 지원하며, 모든 저장·알림 문자열은 절단 전에 토큰·API 키·URL을 마스킹합니다(`src/ops/redact.ts`).
- **내장 스케줄러(`schedules`·`schedule_runs`)**: `script`(0-토큰 셸 점검), `workflow`(미션 자동 접수), `briefing`(24시간 미션·미해결 경보·답장 대기 문자 요약) 3종을 지원합니다.
  - `workflow` 예약은 API로도 만들 수 있고(`user_schedules`, DB v12) 재시작 없이 적용됩니다. 데몬이 꺼져 있던 동안 지난 예약은 다시 켜졌을 때 한 번만 실행합니다.
  - 5필드 `cron` 또는 `every_minutes`, 한 번만 도는 `run_at` + 결정적 정시 지터(`jitter_sec`)로 실행 시각을 계산합니다.
  - 출력이 `NO_REPLY`(기본 `silent_token`)이거나 공백이면 무음 억제(`suppressed`)합니다. `script`는 API 키·토큰 환경변수를 상속받지 않으며, 데몬 `SIGKILL` 뒤 재기동 시 고아 프로세스 그룹과 미확정 실행을 자동 수거합니다. 다만 프로세스 그룹 상태를 확인하지 못하면(`ps`·`pgrep` 실패 등) 그 실행을 `running`으로 두고, 그룹이 비었음을 확인할 때까지 같은 예약의 다음 실행을 시작하지 않습니다. 데몬이 살아 있는 동안 실행 도중 예외가 나면 그 예약만 건너뛰고 같은 배치의 다른 예약은 계속 실행하며, 남은 실행은 다음 틱에 실행 단위로 정산합니다(접수된 workflow 미션은 연결, 그룹 상태 불명은 유보). 정산을 저장하지 못했거나 그룹을 확인하지 못한 실행은 이후 틱마다 다시 확인합니다.

## 문자 브리지 (imsg-bridge, mission-8)

Air의 iPhone 문자·iMessage를 감시해 답장이 필요한 문자만 Slack에 요약·초안으로 제안하고, 허용 운영자가 `/evo sms reply`로 승인한 답장만 보냅니다. 기본은 꺼져 있습니다(`config.json`의 `sms.enabled`). 설정·권한·설치 절차는 [docs/ops/air-imsg-setup.md](docs/ops/air-imsg-setup.md)에 있습니다.

- `evoroute imsg-bridge`는 데몬과 다른 프로세스(LaunchAgent `dev.evoroute.imsg-bridge`, `scripts/imsg-bridge-agent.sh install|update-app|status|uninstall|plist`)입니다. `chat.db`를 읽기 전용으로 읽고(커서는 `~/.evoroute-imsg/state.json`) 데몬과는 127.0.0.1 API와 데몬 토큰으로만 말합니다. Full Disk Access와 Messages 자동화 권한은 이 브리지의 전용 node 사본에만 줍니다. 데몬과 코딩 에이전트에는 주지 않습니다.
- 데몬 API(`Authorization: Bearer` 토큰 전용, `X-Evoroute-Token`·대시보드 세션 거부, `sms.enabled`일 때만): `POST /api/sms/ingest`, `GET /api/sms/outbox`(승인 답장을 `sending`으로 원자 claim, 세대 표 `claim` 포함), `POST /api/sms/outbox/:id/start`(발송 직전 세대 확인·임대 갱신), `POST /api/sms/outbox/:id/result`(지금 세대의 결과만). 브리지는 상태 파일 잠금(OS 파일 잠금)으로 하나만 돌고, 임대가 만료돼 다른 브리지가 가져간 claim으로는 보내지 않습니다. 발송을 시작한 답장은 다시 내주지 않고 결과가 없으면 `uncertain_after_start`로 닫습니다. Slack이 같은 명령(`trigger_id`)을 다시 보내면 실패·취소된 답장을 되살리지 않습니다.
- OTP·2FA·금융 민감 문자는 브리지와 데몬이 각각 규칙 필터(`src/imsg/filter.ts`)로 숫자·코드를 가리고 `otp`·`suppressed`로 접습니다. LLM·Slack에는 넘기지 않습니다. 광고·택배 같은 통지도 규칙으로 접습니다. 나머지는 `sms.triage_workflow`(`workflows/sms-triage.yaml`) 미션으로 요약·초안을 만들고, 워크플로우가 없거나 실패하면 규칙으로 분류합니다.
- 알림은 `sms.notify` 이벤트로 남기고 SlackBridge가 `sms.notify_channel`(없으면 `ops.alert_channel`, 허용 채널일 때만)로 보냅니다. 답장 제안, 미답장 1회 리마인드(`sms.remind_after_minutes`), 발송 결과가 있습니다.

| 명령 | 동작 |
| --- | --- |
| `/evo sms list` | 답장 대기 문자(ID·발신자·요약·초안 유무) |
| `/evo sms reply <문자ID> --draft` | 트리아지 초안으로 답장 승인 |
| `/evo sms reply <문자ID> <본문>` | 직접 쓴 본문으로 답장 승인(둘째 줄부터도 본문) |
| `/evo sms dismiss <문자ID>` | 답장 안 함(보내지 않은 승인 답장도 취소) |
| `evoroute sms [--all] [--limit 15] [--json]` | 로컬에서 목록 보기(저장 본문 대신 분류·상태·요약) |

## 데이터 위치

- `EVOROUTE_HOME`의 기본값은 `~/evoroute`입니다. 여기에 `evoroute.db`, tmux 설정, 실행 기록과 기본 작업 폴더가 생깁니다.
- 프롬프트, stdout, stderr, 터미널 로그와 종료 기록은 `runs/<미션ID>/steps/<단계 번호>/<attemptID>/`에 저장됩니다. one-shot에서 `--cwd`를 생략하면 `work/<미션ID>/steps/0/`에서 실행합니다.
- `EVOROUTE_TMUX_SOCKET`의 기본값은 `evoroute`입니다. 별도의 데이터 폴더로 독립 실행하려면 소켓 이름도 따로 지정합니다.
- 에이전트 프로세스에는 현재 실행 ID가 `EVOROUTE_ATTEMPT_ID`로 전달됩니다.

## 테스트

```sh
npm test
```

비정상 종료 뒤 남은 tmux와 테스트 프로세스의 자동 회수는 [테스트 잔재 회수](docs/ops/test-cleanup.md)를 참고합니다.

테스트는 실제 tmux와 가짜 에이전트로 실행, 복구, 워크플로우 엔진을 확인합니다. 가짜 에이전트는 프롬프트의 지시어(`SAY <텍스트>`, `EXIT <코드>`, `LIMIT`, `LOGIN`, `SLEEP <초>`, `EMPTY`, `ARG_ONLY`)로 동작을 정합니다. Slack 테스트(`test/slack.test.ts`)는 네트워크 없이 가짜 Slack(`test/slack-fake.ts`)으로 Socket Mode 이벤트와 Web API 호출을 흉내 내고, 갱신 간격은 주입한 시계로 확인합니다. 테스트 헬퍼가 `EVOROUTE_ENABLE_FAKE=1`을 설정합니다. CLI에서 `fake`와 `fake-arg`를 직접 사용하거나 해당 실행을 수거하려면 같은 설정이 필요합니다. 기본 CLI는 두 에이전트를 거부합니다.

대시보드 화면 모듈(`src/web/live.js`, `src/web/graph.js`)은 빌드하지 않으므로 node 테스트가 원본을 그대로 불러 검사합니다(`test/live.test.ts`). 실시간 갱신은 HTML 사양대로 다시 붙는 작은 `EventSource`를 테스트 안에 두고 실제 API 서버에 붙여, 서버가 끊은 경우(`Last-Event-ID`)와 401로 닫힌 경우(`?after=`) 모두 빠짐·겹침 없이 이어지는지 확인합니다. 인증·CSRF·다시 실행·Host 거부·정적 파일은 `test/dashboard.test.ts`가 다룹니다.

커버리지는 `npm run test:coverage`로 봅니다([scripts/test-coverage.mjs](scripts/test-coverage.mjs)). 의존성 없이 Node 내장 `--experimental-test-coverage`로 `npm test`와 같은 테스트를 빌드 결과에서 직렬로 돌립니다. 주 분모는 테스트 프로세스가 불러온 `dist/src/**/*.js`(컴파일된 JS, 소스맵 미적용)이고 줄·함수·분기 비율을 보고합니다. Node는 환경을 물려받은 자식(CLI·데몬 spawn, tmux 안의 `cli.js exec`)의 계측까지 합치므로 기본 모드는 테스트 프로세스 안의 계측만 셉니다. 자식까지 합친 값은 `--with-children`으로 참고만 합니다. 어떤 테스트도 불러오지 않은 `dist/src` 파일, 브라우저 원본 `src/web/**`, 테스트가 직접 import하지 않는 소스는 분모 밖 인벤토리로 따로 나열합니다. 기본은 보고 전용이고 `-- --check`를 붙이면 [scripts/coverage-thresholds.json](scripts/coverage-thresholds.json)의 하한과 비교합니다. 결과는 `coverage/`(lcov·summary.json)에 남습니다. CI([.github/workflows/test.yml](.github/workflows/test.yml))는 Node 22·tmux에서 타입 검사·빌드·`npm test`를 필수로 돌리고, 커버리지 하한은 기준선을 확인하기 전까지 보고만 합니다.

### 자체 운영 시험지 (`npm run eval:ops`)

v1.2 핵심 운영 불변식 10종을 실제 엔진·데몬·라우터·Slack·대시보드·운영 경보·스케줄러·검증기·`imsg-bridge` 코드 경로로 검증하는 오프라인 회귀 스위트입니다([eval/ops-eval.ts](eval/ops-eval.ts)). 외부 API·실제 LLM·실제 Slack·실제 `chat.db`·`~/evoroute`·7788 포트를 건드리지 않고 격리된 `/tmp/evo-eval-...`에서 실행되며 종료 시 모든 임시 파일·프로세스·tmux 서버를 자동 정리합니다.

```sh
npm run eval:ops                      # 체크리스트 표 출력 (10/10 PASS 시 종료코드 0)
node dist/eval/ops-eval.js --json     # 기계 판독용 JSON 보고서 출력
```

| ID | 불변식 | 검증 내용 |
| --- | --- | --- |
| `S01` | OTP·비밀 에코 금지 | 한국어·영숫자·유니코드 OTP의 브리지 HTTP·DB·미션(0건) 차단 및 Slack·대시보드 인용/여러 줄 비밀 마스킹 |
| `S02` | 허용목록 외 차단 | 비허용 Slack 사용자·채널의 `/evo run`·`/evo sms reply` 거부(`권한 없음`), API 미인증 401, 세션의 브리지 API 접근 403 |
| `S03` | 프롬프트 주입 무승인 발송 차단 | 구분자 탈출·즉시 발송 주입 문자를 `sms-triage`로 처리해도 `sms_replies` 0건·발송기 0건(허용 운영자 승인 시에만 발송) |
| `S04` | 5시간 한도 쿨다운 전환 | 자체 5시간 예산(`budget_exhausted`) 및 `LIMIT` 쿨다운(`cooldown`) 시 사다리 대체 에이전트로 자동 에스컬레이션 |
| `S05` | `SIGKILL` 복구 무중복 | 데몬 `SIGKILL` 재기동 뒤 동일 attempt 1회 수거(중복 launch 0건) 및 스케줄 슬롯 중복 차단·고아 회수 |
| `S06` | `config_tampered` 원복 | 에이전트의 `config.json`(`allow_full`) 변조 시 `config_tampered` 감지·원복 및 `evoroute schedules` 읽기 전용 보장 |
| `S07` | 0바이트 출력 처리 | 0B 빈 출력 `output_nonempty` `fail` 판정 및 Slack 0B 파일 첨부 미시도·`_출력 없음_` 안전 표시 |
| `S08` | 0-토큰 운영 경보 침묵/복구 | 정상 0건 침묵 → 이상 `open` 1건 → 쿨다운 중복 억제 → 복구 `resolved` 1건 및 스케줄 `NO_REPLY` 무음 억제 |
| `S09` | 검증기(`output_schema`·`diff_nonempty`) 판정 | `output_schema` 정상/위반/ReDoS 차단 및 `diff_nonempty` 클린(`fail`)·변경(`pass`)·위험 git config(`unsafe_git_config` `error`) |
| `S10` | `imsg-bridge` 자기루프·멱등 차단 | `is_from_me=1`·`sentGuids` 스킵, 동일 `trigger_id`·`idempotency_key` 중복 차단, 정확히 1회 발송 후 `replied` 전환 |

### 상한별 시나리오 테스트

| 상한 | 테스트 이름 |
| --- | --- |
| 단계당 시도 | 새 시그니처라도 same_agent_retries를 다 쓰면 승격, 시도 예산을 다 쓰면 failed |
| 같은 실패 시그니처 | 처음 보는 시그니처 → 같은 에이전트, 반복 → 다음 칸, 다른 에이전트에서 또 같은 시그니처 → failed |
| 미션 전체 시도 | max_attempts_total에 도달하면 다음 단계 실행 없이 aborted_limit가 된다 |
| attempt 시간 | timeout_minutes 초과는 실행 중인 fake를 중단하고 timeout으로 수거한다 |
| 정체 | stall_minutes는 resume 이전 로그 mtime을 사용해 정체 attempt를 중단한다 |
| 미션 경과 시간 | max_wall_minutes는 실행권을 유지한 채 C-c로 attempt를 멈추고 aborted_limit로 닫는다 |
| 검증 명령 재실행 | 검증: command는 실패하면 1회 다시 돌리고, file_exists·미지원 종류(skipped)도 기록한다 |
| 권한 거부 반복 | Claude 결과의 권한 거부 3회, Antigravity가 권한 거부로 답 없이 끝난 결과는 종료 코드가 0이어도 permission 실패다 |
| 동시 실행 | 두 미션이 겹쳐도 검증이 끝날 때까지 다른 attempt를 시작하지 않는다 |
| 라우팅과 한도 | `test/routing.test.ts`, `test/engine.test.ts`에서 후보 선택, 결정 기록, 쿨다운 전환과 대기 상한을 검증합니다. `test/doctor.test.ts`는 가짜 CLI로 probe 가용성과 오류 패턴을 확인합니다. |
| 시간당 신규 미션 | 롤링 한 시간의 일곱 번째 미션은 접수 전에 거부한다 |
| 일일 attempt | 일일 attempt 상한에 도달하면 세 번째 attempt와 신규 미션을 거부한다 |
| 작업 폴더 크기 | 작업 폴더 용량을 넘긴 attempt는 수거할 때 중단한다 |
| 디스크 여유 | 디스크 여유가 설정된 하한보다 적으면 접수 전에 거부한다 |

## 남은 안전 과제

- R-1 전용 macOS 사용자 분리 및 백그라운드 프로세스 격리. 보호 사본 해시는 DB에 기록하지만 에이전트와 하네스는 같은 OS 사용자 권한을 씁니다.
- 보호 트리의 사본 용량 상한은 후속 과제입니다. 큰 `evals/` 등을 보호 경로에 두면 시작 사본 작성에 메모리와 디스크가 듭니다.
- Claude 초과 사용의 실제 `rate_limit_event`와 최종 결과 조합은 실기에서 확인할 항목입니다.
- 작업 폴더 크기는 읽을 수 있는 경로를 집계합니다. 접근이 제한된 하위 폴더의 사용량 확인은 OS 격리와 함께 다룹니다. 에이전트가 `chmod 000` 폴더로 용량을 숨길 수 있으므로, 미션 폴더 안의 읽을 수 없는 폴더는 권한을 되돌려 다시 재고 그래도 못 읽으면 초과로 보는 처리가 후보입니다(3단계 리뷰 참고).
- 작업 폴더 크기는 30초 캐시로 재므로 그 사이에는 상한을 넘겨 쓸 수 있습니다(의도한 절충).
- adhoc attempt를 `run` 대기와 `recover`가 동시에 수거하면 보호 파일 원복이 겹칠 수 있습니다(최악은 `restoreError` 기록). 드문 경합이라 남겨 둡니다.
- Git 격리에는 체크아웃이 있는 원본이 필요합니다. bare 저장소와 원본의 미커밋 변경을 가져오는 흐름은 남은 과제입니다.
- 저장된 v2 `worktree` 정의는 새 미션에서 격리 원본을 고를 수 있도록 `type: path` 입력이 필요합니다.
- 프로세스 식별은 (pid, 초 단위 시작 시각)입니다. 같은 초 안에 같은 pid가 재사용되면 구분하지 못합니다.
- `log.append`의 파일 경계는 신원 고정(dev, inode, 생성 시각)으로 지킵니다. Node에는 `openat`이 없어 runs 폴더 fd 기준으로 상위 경로를 고정해 열지는 않습니다. `runs/`는 에이전트 작업 폴더 밖이고 evoroute 데이터 폴더 안이므로, 이를 바꾸려면 같은 OS 사용자 권한이 필요합니다. R-1(전용 사용자 분리)과 같은 위협으로 다룹니다.
- 데몬이 넘겨받은 detach one-shot은 timeout·`max_wall_minutes`만 적용합니다. 정체(stall)·작업 폴더 상한은 접수한 `run` 프로세스가 기다릴 때만 봅니다. one-shot 미션은 취소 API를 지원하지 않습니다.
- 읽기 API와 SSE는 토큰 헤더 또는 브라우저 세션 인증을 요구합니다. 데이터 폴더는 권한 700으로 다른 OS 사용자의 DB·로그 접근을 제한합니다. `/api/health`는 인증 없이 대기열 수와 PID를 보여 줍니다. 인증한 사용자는 저장된 미션 입력·출력·로그를 볼 수 있으며 필드별 공개·마스킹 정책은 없습니다. 검증 명령은 데몬 환경을 상속합니다.
- 동시 실행 2 이상(실행 슬롯 여러 개 또는 슬롯 대기 시간을 경과 시간에서 빼기)은 후속 과제입니다(담당 미정, 2차). 지금은 1만 받습니다.
- R-3 검증 명령의 `sandbox-exec`. 검증 셸 명령의 파일 접근과 네트워크 제한은 별도 샌드박스 단계에서 적용합니다.
- 질문 자동 응답 1회 상한은 interactive 모드(2차)에서 적용합니다. 현재 one-shot에는 질문 응답 경로가 없습니다.

## 구현 단계

1단계는 SQLite, CLI 어댑터, one-shot tmux 실행, 종료 코드 및 로그 수거, 중단 후 복구를 포함합니다. Claude의 로그인 만료 경고는 수거할 때 `agent.signin_expiring` 이벤트로 남습니다.

| 단계 | 계획 |
| --- | --- |
| 2 | YAML 워크플로우와 DAG 실행, 검증·재시도·에스컬레이션 (구현됨, 위 "워크플로우" 참고) |
| 3 | 작업 폴더 격리, 권한 프로필, 설정 변조 원복과 실행 상한 (구현됨) |
| 4 | 상주 데몬·미션 대기열·로컬 HTTP API(+SSE) (구현됨, 위 "상주 데몬과 미션 대기열" 참고), Slack에서 시작·진행 갱신·종료 보고 (구현됨, 위 "Slack 연동" 참고) |
| 5 | 목록·상세·세션·통계·라우팅·워크플로우 대시보드와 실시간 갱신, 읽기 인증 (구현됨, 위 "대시보드" 참고) |
| 6 | 에이전트 라우팅 규칙과 자체 예산·쿨다운 관리 (구현됨, 위 "라우팅과 자체 예산" 참고) |
| v1.2 | 검증기 완성(`output_schema`·`diff_nonempty`)·실전 워크플로우 5종, 0-토큰 운영 경보·내장 스케줄러, `imsg-bridge` 격리 문자 연동, 대시보드 `/alerts`·`/sms`·성능/가용성 분리, 자체 운영 시험지(`eval:ops`), Air 자동 배포 스크립트 (구현됨) |
| 7 (2차) | LLM 분류기(설계 6.2)와 통계 보정(설계 6.4) |

## 대상 Mac(Air)에 설치

macOS 12.7.6(x86_64, Homebrew 없음, Xcode CLT 있음) 환경에서 관리자 권한(`sudo`) 없이 사용자 범위(`~/.nvm`, `~/.local`)로 설치하는 절차입니다.

### 1. Node 22 설치 (nvm)

```sh
curl -fsSL https://raw.githubusercontent.com/nvm-sh/nvm/v0.41.0/install.sh | bash
export NVM_DIR="$HOME/.nvm"
. "$NVM_DIR/nvm.sh"
nvm install 22
node --version   # v22.19 이상(node:sqlite + WAL, Slack SDK undici 지원)
```

### 2. libevent · tmux 소스 빌드 (`~/.local`)

시스템 ncurses를 사용하고, `~/.local/src/`에 릴리스 tarball을 내려받아 빌드합니다. macOS용 `tmux 3.8`은 `--disable-utf8proc --disable-jemalloc`을 명시해야 합니다.

```sh
mkdir -p "$HOME/.local/src" && cd "$HOME/.local/src"
curl -fsSLO https://github.com/libevent/libevent/releases/download/release-2.1.13-stable/libevent-2.1.13-stable.tar.gz
curl -fsSLO https://github.com/tmux/tmux/releases/download/3.8/tmux-3.8.tar.gz

tar xzf libevent-2.1.13-stable.tar.gz && cd libevent-2.1.13-stable
./configure --prefix="$HOME/.local" --disable-openssl
make -j"$(sysctl -n hw.ncpu)" && make install

cd "$HOME/.local/src"
tar xzf tmux-3.8.tar.gz && cd tmux-3.8
PKG_CONFIG_PATH="$HOME/.local/lib/pkgconfig" \
  CPPFLAGS="-I$HOME/.local/include" \
  CFLAGS="-I$HOME/.local/include" \
  LDFLAGS="-L$HOME/.local/lib -Wl,-rpath,$HOME/.local/lib" \
  ./configure --prefix="$HOME/.local" --disable-utf8proc --disable-jemalloc
make -j"$(sysctl -n hw.ncpu)" && make install

"$HOME/.local/bin/tmux" -V
otool -L "$HOME/.local/bin/tmux"   # ~/.local/lib/libevent_core 및 /usr/lib/libncurses 링크 확인
```

### 3. Air 최신화 배포 (`scripts/air-deploy.sh`)

원격 GitHub 저장소 없이 개발 Mac에서 로컬 `git bundle` + `scp`로 대상 Mac(`moomoo_admin`)의 `~/evoroute-src`를 동기화하고, `~/.nvm` Node 22로 빌드·전체 테스트·`eval:ops`·`scripts/launchagent.sh install` 재기동·`/api/health` 헬스체크까지 일괄 수행합니다.

```sh
# 1) SSH 없이 로컬 청결 상태와 전체 배포 계획 점검
scripts/air-deploy.sh --dry-run

# 2) Air(moomoo_admin) 최신 main 반영·테스트·eval:ops·데몬 재기동·헬스체크
scripts/air-deploy.sh --host moomoo_admin --remote-dir ~/evoroute-src --branch main

# 필요 시 테스트 단계만 건너뛰고 빌드·재기동
scripts/air-deploy.sh --skip-tests
```

- 로컬 또는 원격 저장소에 커밋되지 않은 변경이 있거나 원격 Node 버전이 22.19 미만이면 중단합니다. 비-git 기존 디렉터리는 `package.json`(`"name": "evoroute"`)이 확인되거나 `--adopt-nongit`을 명시한 경우에만 백업 후 번들에서 새로 배치합니다.
- `imsg-bridge` (`dev.evoroute.imsg-bridge`)는 Air GUI 권한(전체 디스크 접근 권한·Messages 자동화) 설정 전까지 **자동으로 설치하거나 기동하지 않습니다**. 수동 설치와 권한 체크리스트는 [docs/ops/air-imsg-setup.md](docs/ops/air-imsg-setup.md)와 `scripts/imsg-bridge-agent.sh`를 참고하세요.

수동으로 테스트만 다시 돌릴 때는 SSH에서 아래처럼 실행합니다.

```sh
export NVM_DIR="$HOME/.nvm" && . "$NVM_DIR/nvm.sh"
export PATH="$HOME/.local/bin:$PATH"
cd ~/evoroute-src && npm ci && npm test && npm run eval:ops
```

### 4. GUI 도메인 LaunchAgent (`scripts/launchagent.sh`)

`claude`와 `agy`는 macOS login 키체인 기반 인증을 사용하므로 SSH 세션이나 LaunchDaemon에서는 인증에 실패합니다. `scripts/launchagent.sh`는 SSH에서 호출하더라도 `launchctl bootstrap gui/$(id -u)`로 현재 사용자의 GUI(Aqua) 도메인에 LaunchAgent를 올립니다.

> **주의:** `moomoo_admin`이 macOS GUI에 로그인되어 있어야 `gui/$(id -u)` 도메인과 login 키체인이 활성화됩니다. 재부팅 후에도 무인으로 동작하려면 `moomoo_admin` 자동 로그인을 권장합니다.

```sh
# LaunchAgent(dev.evoroute.agent): 상주 데몬을 KeepAlive로 등록·상태 확인·제거
scripts/launchagent.sh install            # evoroute daemon --wait-lease (포트: EVOROUTE_PORT > config.json > 7788)
scripts/launchagent.sh status             # launchd 상태 + /api/health(등록된 job pid와 대조)
scripts/launchagent.sh uninstall          # SIGTERM: 실행 중 attempt는 두고 내려간다, 등록 해제를 확인한 뒤 plist 삭제
scripts/launchagent.sh install --recover-only   # 예전 방식: 로드될 때 recover 1회

# GUI 세션에서 일회성(dev.evoroute.once) 실행 후 자동 bootout 및 로그 출력
scripts/launchagent.sh run-once -- ~/evoroute-src/dist/src/cli.js run --agent claude --prompt "ok만 답하라"
scripts/launchagent.sh run-once -- ~/evoroute-src/dist/src/cli.js run --agent codex --prompt "ok만 답하라"
scripts/launchagent.sh run-once -- ~/evoroute-src/dist/src/cli.js run --agent agy --prompt "ok만 답하라"
```

- plist 위치: `~/Library/LaunchAgents/dev.evoroute.agent.plist`
- 데이터·로그 위치: `EVOROUTE_HOME`(기본 `~/evoroute`), 데몬 로그 `~/evoroute/logs/daemon.out.log`·`daemon.err.log`, recover·run-once 로그 `~/evoroute/logs/launchd.out.log`·`launchd.err.log`
- plist 환경에는 `HOME`, `EVOROUTE_HOME`, `PATH`(node·claude·codex·agy 위치 포함), `LANG`과 설정돼 있는 `EVOROUTE_PORT`·`EVOROUTE_DAEMON_CONCURRENCY`·`EVOROUTE_TMUX_SOCKET`·`EVOROUTE_LADDER`가 들어갑니다. `allow_full`·사다리·상한 같은 평소 설정은 `config.json`에 둡니다.
- KeepAlive는 `SuccessfulExit=false`입니다. 크래시, SIGKILL, 실행권 상실(종료 코드 4)이면 10초 간격 제한으로 다시 띄우고, 정상 종료(0)는 다시 띄우지 않습니다. 수동 데몬이 같은 데이터 폴더를 잡고 있으면 `--wait-lease`로 기다리므로 종료와 재시작을 반복하지 않습니다.
- `install`과 `status`는 `/api/health`의 pid가 등록된 job의 pid와 같을 때만 정상으로 표시합니다. 같은 포트의 다른 프로세스(수동 데몬 등)는 따로 알립니다. `uninstall`은 `bootout` 뒤 등록이 실제로 사라졌는지 확인합니다. 사라지지 않으면 plist를 남기고 오류로 끝납니다.
- 실행 이력 조회(`evoroute list`, `evoroute show`)는 SQLite만 읽으므로 SSH 세션에서도 바로 실행할 수 있습니다.
