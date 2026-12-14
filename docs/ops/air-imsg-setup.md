# Air 문자 브리지(imsg-bridge) 설정 가이드

대상 Mac(Air)에서 iPhone 문자·iMessage를 감시하고, 답장 초안을 Slack에 제안하고, 운영자가 `/evo sms reply`로 승인한 답장만 보내는 방법이다. 기본은 **꺼져 있다**(`sms.enabled: false`). 켜기로 결정했을 때만 아래 순서대로 한다.

## 1. 구조와 권한 경계

```
chat.db ──(읽기 전용)──▶ imsg-bridge ──127.0.0.1 HTTP + 토큰──▶ evoroute daemon ──▶ sms-triage 미션(LLM)
 (Messages)              별도 LaunchAgent                         dev.evoroute.agent     요약·초안만
                         dev.evoroute.imsg-bridge                       │
   Messages.app ◀─osascript argv── imsg-bridge ◀── 승인 큐 ◀── /evo sms reply (Slack 허용 운영자)
```

| 프로세스 | Full Disk Access | Messages 자동화 | 하는 일 |
| --- | --- | --- | --- |
| imsg-bridge (`~/.evoroute-imsg/bin/evoroute-imsg-node` + `~/.evoroute-imsg/app`) | **있음** | **있음** | chat.db 읽기 전용 수집, 승인된 답장 발송 |
| evoroute daemon (nvm node) | 없음 | 없음 | 저장·분류·Slack 알림·승인 큐 |
| 코딩 에이전트(claude·codex·agy) | 없음 | 없음 | sms-triage 워크플로우로 요약·초안만 만든다(발송 도구 없음) |

지켜지는 것:

- chat.db는 `readOnly`(SQLITE_OPEN_READONLY)와 `PRAGMA query_only=ON`으로만 연다. 브리지 커서는 `~/.evoroute-imsg/state.json`(600)에만 둔다.
- `is_from_me=1` 문자와 브리지가 보낸 답장(guid)은 수집하지 않는다(자기 루프 차단).
- 인증번호·OTP·보안코드·승인번호·결제코드·`[Web발신]` 은행/카드 인증 문자는 브리지에서 먼저 숫자·코드를 `***`로 가린다(숫자 코드·`A1B2C3` 같은 영숫자 코드, 전각·다른 문자 체계의 숫자 포함. 길이 제한으로 자르기 전에 본문 전체로 판단한다). 데몬도 한 번 더 걸러 `otp_blocked=1`, `category='otp'`, `triage_status='suppressed'`로 접는다. LLM과 Slack에는 가지 않는다.
- 광고(`(광고)`, `무료수신거부` 등)·단순 통지(택배·배송·결제 완료·`[Web발신]` 등)는 규칙으로 조용히 접는다(연락처에 있는 사람이 보낸 문자는 접지 않는다).
- 문자는 `/evo sms reply`로만 나간다. 허용 목록(`slack.allowed_users`와 `slack.allowed_channels`) 밖이면 `권한 없음`. 같은 문자에 같은 본문은 몇 번 승인해도 한 번만 나간다(결정적 멱등키).
- 중복 발송 방지: 브리지는 상태 파일 잠금(`state.json.lock`, OS 파일 잠금이라 프로세스가 죽으면 저절로 풀린다)으로 하나만 돈다. 답장은 한 건씩 claim하고, 보내기 직전에 데몬에 그 claim이 아직 지금 세대인지 확인받는다(임대가 만료돼 다른 시도가 가져갔으면 보내지 않는다). 발송을 시작한 답장은 결과가 오지 않아도 다른 시도에 다시 내주지 않고, 5분 뒤 `uncertain_after_start`(결과 불명)로 닫아 알린다. 결과는 지금 세대일 때만 받는다. Slack이 같은 명령을 다시 보내면(재전달) 실패·취소된 답장을 되살리지 않는다. 다시 보내려면 명령을 새로 입력한다.
- 발송은 고정 AppleScript에 수신자·본문을 argv로만 넘긴다(`osascript - <수신자> <본문> <서비스>`, 셸 없음).

## 2. Apple ID와 문자 전달(iPhone)

1. Air의 **메시지** 앱에서 iPhone과 같은 Apple ID로 로그인한다(메시지 > 설정 > iMessage).
2. iPhone **설정 > 앱 > 메시지 > 문자 메시지 전달**에서 Air를 켠다(일반 SMS·MMS도 Air의 chat.db에 들어오게 한다).
3. Air 메시지 앱에서 iPhone으로 온 문자 하나가 보이는지 확인한다.

## 3. 설정 파일

`~/evoroute/config.json`(600)에 `sms` 블록을 넣는다. Slack 허용 목록이 이미 있어야 한다.

```json
{
  "slack": { "enabled": true, "allowed_users": ["U0123ABCD"], "allowed_channels": ["C0123ABCD"] },
  "sms": {
    "enabled": true,
    "contacts_file": "contacts.yaml",
    "remind_after_minutes": 60,
    "triage_workflow": "sms-triage",
    "notify_channel": "C0123ABCD",
    "bridge_poll_seconds": 30
  }
}
```

- `notify_channel`은 `slack.allowed_channels` 안이어야 게시된다(없으면 `ops.alert_channel`을 쓴다).
- `triage_workflow`를 비우거나 워크플로우가 등록돼 있지 않으면 규칙 기반 폴백(질문·요청 말투이거나 연락처에 있는 사람이면 답장 필요)으로 분류하고 초안은 만들지 않는다.
- 워크플로우 등록: `node dist/src/cli.js workflow add workflows/sms-triage.yaml`

### 연락처(contacts.yaml)

`~/evoroute/contacts.yaml`(반드시 `chmod 600`, 심볼릭 링크·그룹/다른 사용자 권한이 있으면 읽지 않는다):

```yaml
contacts:
  - name: 홍길동
    phones: ["010-1234-5678"]
    emails: ["hong@example.com"]
  - name: 팀장님
    phones: ["+82 10 9999 8888"]
```

번호는 `+821012345678`, `010-1234-5678`, `01012345678`이 모두 같은 사람으로 맞춰진다. 파일을 고치면 데몬이 다음 수신 때 다시 읽는다.

## 4. 설치

```bash
cd ~/evoroute-src && npm run build
scripts/launchagent.sh install            # 데몬(이미 돌고 있으면 재시작해 sms 설정을 읽게 한다)
scripts/imsg-bridge-agent.sh install      # 브리지: node 사본을 만들고 dev.evoroute.imsg-bridge 등록
```

`imsg-bridge-agent.sh install`은 `sms.enabled`가 true가 아니면 거부한다. 하는 일:

- node를 `~/.evoroute-imsg/bin/evoroute-imsg-node`로 복사해 `dev.evoroute.imsg-bridge` 식별자로 ad-hoc 재서명한다. 데몬이 쓰는 node와 TCC 식별이 달라서 아래 권한이 데몬에 번지지 않는다.
- 빌드 결과(`dist/src`·`package.json`·`patterns/`·`node_modules/yaml`)를 `~/.evoroute-imsg/app`(700)에 스냅샷으로 복사하고 그 사본만 실행한다(복사 원본·결과에 심볼릭 링크가 있으면 거부). 권한을 가진 프로세스가 에이전트가 고칠 수 있는 저장소의 `dist/`를 직접 싣지 않게 하려는 것이다. 코드를 바꾸면 빌드한 뒤 `scripts/imsg-bridge-agent.sh update-app`으로 스냅샷만 바꾼다(node 사본이 그대로라 권한을 다시 주지 않아도 된다).
- plist에는 `NODE_OPTIONS`·`NODE_PATH`를 넣지 않고(launchd는 셸 환경을 상속하지 않는다) `--disallow-code-generation-from-strings`로 띄운다.

남는 위험: 같은 macOS 사용자로 도는 프로세스는 `~/.evoroute-imsg`와 `~/Library/LaunchAgents`를 고칠 수 있다. 에이전트는 `read-only`·`workspace-write` 권한 프로필로 작업 폴더 밖을 쓰지 않게 돌리고, 더 강한 분리가 필요하면 브리지를 별도 macOS 사용자로 돌린다.

## 5. Air GUI에서 줄 권한 2개(체크리스트)

Air 화면 앞에서(원격이면 화면 공유로) 한다.

- [ ] **전체 디스크 접근 권한(Full Disk Access)**: 시스템 설정 > 개인정보 보호 및 보안 > 전체 디스크 접근 권한 > `+` > `⌘⇧G`로 `~/.evoroute-imsg/bin/evoroute-imsg-node`를 추가하고 켠다.
  - 터미널·iTerm·nvm의 node·`dev.evoroute.agent`에는 **주지 않는다**.
  - 확인: `scripts/imsg-bridge-agent.sh status`의 로그에 `chat.db를 읽기 전용으로 열지 못했습니다`가 더 나오지 않는다.
- [ ] **Messages 자동화**: 첫 답장을 보낼 때 "evoroute-imsg-node이(가) Messages를 제어하려고 합니다" 창이 뜨면 **허용**. 놓쳤으면 시스템 설정 > 개인정보 보호 및 보안 > 자동화 > `evoroute-imsg-node` > **Messages**를 켠다.

node를 올리거나 `install`을 다시 하면 사본의 서명이 바뀌어 두 권한을 다시 줘야 한다.

## 6. 확인

```bash
scripts/imsg-bridge-agent.sh status           # 등록·pid·최근 로그
node dist/src/cli.js sms --all --limit 5      # 수집된 문자(저장 본문 대신 분류·상태·요약)
```

1. 다른 휴대폰에서 Air로 "내일 3시 회의 가능할까요?"를 보낸다 → Slack `notify_channel`에 `💬 [답장 제안]`과 초안이 뜬다.
2. Slack에서 `/evo sms list` → 대기 목록. `/evo sms reply sms_000001 --draft` → `📤 답장을 승인했습니다`. 다음 폴링(기본 30초) 안에 문자가 나가고 `📤 [답장 보냄]`이 뜬다.
3. 인증번호 문자를 받아 본다 → Slack에 아무것도 뜨지 않고 `evoroute sms --all`에 `otp`·`suppressed`로 보인다.
4. 답장하지 않으면 `remind_after_minutes` 뒤 `⏰ [미답장 리마인드]`가 한 번 뜬다. 답장할 필요가 없으면 `/evo sms dismiss <ID>`.

처음 실행한 브리지는 그때까지 쌓인 문자를 보내지 않고 그 다음 문자부터 읽는다.

## 7. 중지·제거

```bash
scripts/imsg-bridge-agent.sh uninstall   # 브리지만 내린다(데몬은 그대로)
```

`config.json`의 `sms.enabled`를 `false`로 바꾸고 데몬을 다시 시작하면 데몬도 문자 API(`/api/sms/*`)를 닫는다. 권한까지 거두려면 시스템 설정에서 node 사본의 전체 디스크 접근 권한과 Messages 자동화를 끄고 `~/.evoroute-imsg`를 지운다(커서 상태도 사라진다).

## 8. 문제 해결

| 증상 | 확인 |
| --- | --- |
| 로그에 `chat.db를 읽기 전용으로 열지 못했습니다` | node 사본에 전체 디스크 접근 권한이 없다(5번). |
| 로그에 `데몬 토큰을 읽지 못했습니다` | 데몬을 먼저 띄운다(`scripts/launchagent.sh install`). |
| 로그에 `sms_disabled` | `config.json`의 `sms.enabled`를 켜고 데몬을 다시 시작한다. 브리지는 그 자리에서 기다렸다가 이어 읽는다. |
| 답장이 `⚠️ [답장 실패] … osascript 실패` | Messages 자동화 권한, Messages 로그인 상태를 확인하고 같은 `/evo sms reply` 명령을 다시 친다. |
| `uncertain_after_crash` 실패 | 보내던 중 브리지가 멈췄고 chat.db에서 발송을 확인하지 못했다. 중복을 피하려고 다시 보내지 않았다. 메시지 앱에서 확인한 뒤 필요하면 다시 승인한다. |
| `imsg-bridge가 이미 실행 중입니다` | 같은 상태 파일로 다른 브리지가 돌고 있다. LaunchAgent와 손으로 띄운 브리지가 겹쳤는지 `imsg-bridge-agent.sh status`로 확인한다. 잠금은 OS 파일 잠금이라 쥔 프로세스가 끝나면 풀리므로 잠금 파일을 지울 필요는 없다. |
| `uncertain_after_start` 실패 | 브리지가 발송을 시작했는데 5분 안에 결과를 보고하지 않았다. 중복을 피하려고 다른 시도에 넘기지 않았다. 원래 브리지가 나중에 보냄을 보고하면 `sent`로 바뀐다. 메시지 앱에서 확인한 뒤 필요하면 다시 승인한다. |
