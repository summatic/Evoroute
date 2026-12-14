import { execFile } from "node:child_process";

/**
 * 답장 발송기(mission-8 imsg-bridge). imsg-bridge 프로세스만 쓴다. 데몬·LLM·트리아지 워크플로우에는 발송 수단이 없다.
 *
 * 실제 발송(OsascriptSender)은 AppleScript 주입을 원천 차단한다:
 *  - 스크립트는 고정 문자열(SEND_SCRIPT) 하나이고 표준 입력으로 넘긴다. 수신자·본문은 스크립트에 보간하지 않고
 *    `osascript - <수신자> <본문> <서비스>`의 argv로만 넘겨 `on run argv`에서 꺼낸다.
 *  - execFile(셸 없음)로 띄우므로 따옴표·줄바꿈·백슬래시·$(…)·`…`가 그대로 글자로 전달된다.
 *  - `-` 뒤의 인자는 osascript 옵션으로 해석되지 않는다. 수신자는 그래도 전화번호·이메일 모양만 받는다(앞 '-' 불가).
 */

export type SmsService = "iMessage" | "SMS";

export interface OutgoingSms {
  recipient: string;
  body: string;
  service: SmsService;
}

export interface SmsSender {
  send(msg: OutgoingSms): Promise<void>;
}

/** 발송 본문 상한(글자) */
export const REPLY_MAX = 1_000;
const PHONE = /^\+?[0-9]{3,20}$/;
const EMAIL = /^[A-Za-z0-9._%+][A-Za-z0-9._%+-]*@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;

export function validRecipient(r: unknown): r is string {
  return typeof r === "string" && r.length <= 200 && (PHONE.test(r) || EMAIL.test(r));
}

/** 발송 본문 검사. 문제가 있으면 사유, 없으면 null */
export function replyBodyError(body: unknown): string | null {
  if (typeof body !== "string" || !body.trim()) return "본문이 비어 있습니다";
  if (Array.from(body).length > REPLY_MAX) return `본문은 ${REPLY_MAX}자 이하여야 합니다`;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(body)) return "본문에 제어 문자가 있습니다";
  return null;
}

/** chat_guid 앞부분("iMessage;-;…", "SMS;-;…")으로 서비스를 정한다. 모르면 iMessage */
export function serviceOf(chatGuid: string | null | undefined): SmsService {
  return typeof chatGuid === "string" && /^(?:SMS|RCS);/i.test(chatGuid) ? "SMS" : "iMessage";
}

/** 고정 AppleScript. 값은 argv로만 받는다. */
export const SEND_SCRIPT = `on run argv
  if (count of argv) is not 3 then error "evoroute imsg-bridge: argv must be recipient, body, service"
  set theRecipient to item 1 of argv
  set theBody to item 2 of argv
  set theService to item 3 of argv
  tell application "Messages"
    if theService is "SMS" then
      set targetService to 1st account whose service type = SMS
    else
      set targetService to 1st account whose service type = iMessage
    end if
    set targetBuddy to participant theRecipient of targetService
    send theBody to targetBuddy
  end tell
end run
`;

type ExecFileLike = (
  file: string,
  args: readonly string[],
  options: { timeout: number; maxBuffer: number; windowsHide: boolean; shell: false; env: NodeJS.ProcessEnv },
  callback: (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void,
) => { stdin: NodeJS.WritableStream | null };

export interface OsascriptOptions {
  /** osascript 경로(기본 /usr/bin/osascript). 테스트는 argv를 기록하는 가짜 실행 파일을 넣는다 */
  osascript?: string;
  timeoutMs?: number;
  execFile?: ExecFileLike;
}

export class OsascriptSender implements SmsSender {
  private readonly bin: string;
  private readonly timeoutMs: number;
  private readonly run: ExecFileLike;

  constructor(o: OsascriptOptions = {}) {
    this.bin = o.osascript ?? "/usr/bin/osascript";
    this.timeoutMs = o.timeoutMs ?? 30_000;
    this.run = o.execFile ?? (execFile as unknown as ExecFileLike);
  }

  /** execFile에 넘길 인자(테스트·감사용). 스크립트는 표준 입력으로 간다 */
  static argv(msg: OutgoingSms): string[] {
    return ["-", msg.recipient, msg.body, msg.service];
  }

  send(msg: OutgoingSms): Promise<void> {
    if (!validRecipient(msg.recipient)) return Promise.reject(new Error("수신자가 전화번호·이메일 모양이 아닙니다"));
    const bodyErr = replyBodyError(msg.body);
    if (bodyErr) return Promise.reject(new Error(bodyErr));
    if (msg.service !== "iMessage" && msg.service !== "SMS") return Promise.reject(new Error("서비스는 iMessage 또는 SMS입니다"));
    return new Promise((resolve, reject) => {
      const child = this.run(
        this.bin,
        OsascriptSender.argv(msg),
        // 셸을 거치지 않는다. 환경은 최소로(PATH·HOME·LANG)
        { timeout: this.timeoutMs, maxBuffer: 64 * 1024, windowsHide: true, shell: false, env: { PATH: "/usr/bin:/bin", HOME: process.env.HOME ?? "", LANG: "en_US.UTF-8" } },
        (err, _stdout, stderr) => {
          if (err) {
            const detail = String(stderr ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
            reject(new Error(`osascript 실패: ${detail || err.message}`));
            return;
          }
          resolve();
        },
      );
      child.stdin?.on("error", () => {});
      child.stdin?.end(SEND_SCRIPT);
    });
  }
}
