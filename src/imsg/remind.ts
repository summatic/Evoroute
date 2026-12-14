import { type Db, tx } from "../db/db.js";
import { appendSmsNotice, type SmsRowForNotice, suggestionText, who } from "./notify.js";

/**
 * 미답장 1회 리마인드(mission-8 imsg-bridge).
 *
 *   need_reply = 1 AND triage_status IN ('pending','triaged') AND reminded_at IS NULL AND received_at <= now - remind_after_minutes
 *
 * 인 문자마다 정확히 한 번 sms.notify(remind)를 남기고 reminded_at을 적는다. 조건 확인과 기록은 한 쓰기 트랜잭션(BEGIN IMMEDIATE)이고
 * UPDATE도 reminded_at IS NULL을 다시 보므로, 데몬이 겹쳐 돌거나 재시작해도 두 번 알리지 않는다.
 */
export function remindDueSms(db: Db, o: { remindAfterMinutes: number; now: number; limit?: number }): string[] {
  const due = o.now - o.remindAfterMinutes * 60_000;
  return tx(db, () => {
    const rows = db.prepare(`SELECT id, sender, sender_label, category, urgency, summary, draft_reply FROM sms_messages
      WHERE need_reply = 1 AND triage_status IN ('pending','triaged') AND reminded_at IS NULL AND otp_blocked = 0 AND received_at <= ?
      ORDER BY received_at LIMIT ?`).all(due, o.limit ?? 20) as unknown as SmsRowForNotice[];
    const done: string[] = [];
    for (const r of rows) {
      const ch = db.prepare("UPDATE sms_messages SET reminded_at = ?, updated_at = ? WHERE id = ? AND reminded_at IS NULL").run(o.now, o.now, r.id);
      if (Number(ch.changes) !== 1) continue;
      appendSmsNotice(db, { smsId: r.id, state: "remind", title: `아직 답장하지 않은 문자 · ${who(r)}`, text: suggestionText(r, `${o.remindAfterMinutes}분 경과`) }, o.now);
      done.push(r.id);
    }
    return done;
  });
}
