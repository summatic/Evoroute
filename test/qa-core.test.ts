import { describe, it } from "node:test";
import { qa01 } from "./qa/core/qa01-doctor.js";
import { qa02 } from "./qa/core/qa02-run-collect.js";
import { qa03 } from "./qa/core/qa03-recover.js";
import { qa04 } from "./qa/core/qa04-dashboard.js";
import { qa08 } from "./qa/core/qa08-schedule.js";
import { repeatCount, runQa } from "./qa/support/scenario.js";

/**
 * 격리 QA 핵심 시나리오(리뷰 종합 §5 QA01·02·03·04·08).
 * 실제 dist CLI·데몬 프로세스를 임시 EVOROUTE_HOME·전용 tmux 소켓·루프백 임시 포트에서 돌리고, 시나리오마다 성공·실패 보고와
 * 회수 증거(QA-REPORT 진단 줄)를 남긴다. EVOROUTE_QA_REPEAT=n이면 전체를 n번 반복한다. EVOROUTE_QA_REPORT_DIR이 있으면 보고를 파일로도 쓴다.
 */

const SCENARIO_TIMEOUT = { timeout: 180_000 };

for (let round = 1; round <= repeatCount(); round++) {
  describe(`격리 QA 핵심 시나리오${repeatCount() > 1 ? ` · ${round}회차` : ""}`, () => {
    it("QA01 · 진단과 시작 전 검사", SCENARIO_TIMEOUT, async (t) => {
      await runQa(t, "QA01", "진단과 시작 전 검사", qa01, round);
    });
    it("QA02 · 실행 → 수거", SCENARIO_TIMEOUT, async (t) => {
      await runQa(t, "QA02", "실행→수거", qa02, round);
    });
    it("QA03 · 중단·회수·슬롯 양도", SCENARIO_TIMEOUT, async (t) => {
      await runQa(t, "QA03", "중단·회수·슬롯 양도", qa03, round);
    });
    it("QA04 · 데몬과 대시보드", SCENARIO_TIMEOUT, async (t) => {
      await runQa(t, "QA04", "데몬과 대시보드", qa04, round);
    });
    it("QA08 · 예약 예외 후 재개", SCENARIO_TIMEOUT, async (t) => {
      await runQa(t, "QA08", "예약 예외 후 재개", qa08, round);
    });
  });
}
