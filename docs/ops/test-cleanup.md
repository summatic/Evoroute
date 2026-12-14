# 테스트 잔재 회수

`npm test`의 `pretest`는 러너 PID가 사라진 `evoroute-test-<pid>-*` tmux 서버와, 환경에서 같은 소켓이 확인된 현재 사용자 소유의 고아 프로세스를 회수합니다. `node scripts/reap-test-resources.mjs --dry-run`은 종료 예정 목록만 출력하고, `--socket <이름>`을 붙이면 해당 이름으로 한정합니다. 임시 홈은 수동 정리 대상이며 `npm run test:coverage`는 `pretest`를 호출하지 않습니다.

macOS 실동작을 확인했습니다. 서버 조회에는 `netstat`, 환경 조회에는 시스템 `/usr/bin/perl`을 통한 `KERN_PROCARGS2` 호출을 사용합니다. Linux는 각각 `/proc/net/unix`와 `/proc/<pid>/environ`을 사용하며 실동작은 아직 확인하지 못했습니다. 두 OS 모두 프로세스 식별에는 `ps`를 사용합니다. 각 조회가 실패하면 해당 후보를 조용히 건너뜁니다. 예를 들어 macOS에서 Perl을 쓸 수 없으면 서버만 회수합니다. 두 OS 외에서는 스크립트가 곧바로 종료합니다.

프로세스 회수는 현재 부모 PID가 1인 경우로 제한합니다. Linux에서 subreaper가 고아를 인수하면 그 프로세스는 건너뛰고 해당 tmux 서버는 계속 회수합니다.
