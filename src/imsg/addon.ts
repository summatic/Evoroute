import type { DaemonAddon } from "../daemon/daemon.js";
import { redactOpsText } from "../ops/redact.js";
import type { Runner } from "../runner/runner.js";
import { remindDueSms } from "./remind.js";
import { expireStartedSms, syncSmsTriage } from "./store.js";

/**
 * 데몬에 붙는 문자 후처리 애드온(mission-8 imsg-bridge). sms.enabled일 때만 cli.ts가 붙인다.
 *  - 끝난 sms-triage 미션의 출력 JSON을 문자에 반영하고 답장 제안 알림(sms.notify)을 남긴다.
 *  - 미답장 문자에 1회 리마인드를 남긴다.
 * 데몬 실행권을 쥔 동안만 돈다. chat.db·발송과는 관계없다(그건 별도 imsg-bridge 프로세스).
 */
export function smsAddon(runner: Runner, log: (line: string) => void, o: { tickMs?: number; now?: () => number } = {}): DaemonAddon {
  const now = o.now ?? Date.now;
  let timer: NodeJS.Timeout | null = null;
  let holds: () => boolean = () => true;
  const safeLog = (line: string) => log(redactOpsText(line));
  const tick = () => {
    if (!holds()) return;
    try {
      const done = syncSmsTriage(runner, { now: now(), log: safeLog });
      if (done.length) safeLog(`sms: 트리아지 반영 ${done.join(", ")}`);
      const reminded = remindDueSms(runner.db, { remindAfterMinutes: runner.cfg.sms.remindAfterMinutes, now: now() });
      if (reminded.length) safeLog(`sms: 미답장 리마인드 ${reminded.join(", ")}`);
      // 발송을 시작했는데 결과 없이 임대가 끝난 답장은 브리지가 다시 claim하지 않아도 여기서 결과 불명으로 닫고 알린다
      const expired = expireStartedSms(runner.db, { now: now() });
      if (expired.length) safeLog(`sms: 결과 불명으로 닫은 답장 ${expired.join(", ")}`);
    } catch (e) {
      safeLog(`sms: 후처리 오류(다음 틱에 다시): ${(e as Error).message}`);
    }
  };
  return {
    name: "sms",
    start(ctx) {
      if (!runner.cfg.sms.enabled) return;
      holds = ctx.holdsLease ?? holds;
      timer = setInterval(tick, o.tickMs ?? 5_000);
      timer.unref?.();
      tick();
    },
    async stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}
