import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";

/**
 * 발신자 표시 이름 매핑(contacts.yaml). 데몬이 수집 때 sender → sender_label을 채운다.
 *
 * 형식(둘 다 받는다)
 *
 *   contacts:
 *     - name: 홍길동
 *       phones: ["010-1234-5678", "+82 10 1234 5678"]
 *       emails: ["hong@example.com"]
 *
 *   # 또는 간단히
 *   "010-9999-8888": 김철수
 *   boss@example.com: 팀장님
 *
 * 번호는 숫자만 남겨 비교한다. 한국 국가번호(+82 / 82)로 시작하면 앞자리 0으로 바꾼다: +821012345678 ↔ 010-1234-5678 ↔ 01012345678.
 * 이메일은 소문자로 비교한다.
 *
 * 파일 경계: 심볼릭 링크·일반 파일이 아닌 것·다른 사용자 소유·그룹이나 다른 사용자에게 권한이 있는 파일(chmod 600 아님)은 읽지 않는다.
 * 연락처는 개인 정보라 운영자만 읽고 쓸 수 있어야 한다.
 */

export const CONTACTS_FILE = "contacts.yaml";
const MAX_BYTES = 256 * 1024;
const MAX_ENTRIES = 5_000;
const NAME_MAX = 60;

/** 번호·이메일을 비교용 키로. 모양이 아니면 null */
export function normalizeAddress(raw: string): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s || s.length > 200) return null;
  if (s.includes("@")) {
    const e = s.toLowerCase().replace(/^mailto:/, "");
    return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : null;
  }
  if (/[^\d\s+().-]/.test(s.replace(/^tel:/i, ""))) return null;
  let d = s.replace(/\D/g, "");
  if (d.startsWith("82") && d.length >= 11 && d.length <= 13) d = `0${d.slice(2)}`;
  if (d.startsWith("00")) d = d.replace(/^00+/, "");
  return d.length >= 3 && d.length <= 20 ? d : null;
}

function cleanName(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const n = v.replace(/[\u0000-\u001f\u007f<>`*_~|]/g, "").trim();
  if (!n) return null;
  const chars = Array.from(n);
  return chars.length <= NAME_MAX ? n : chars.slice(0, NAME_MAX).join("");
}

/** 안전 검사를 거쳐 파일을 읽는다. 없으면 null. */
function readGuarded(file: string): string | null {
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return null;
    if (code === "ELOOP") throw new Error(`${file}: 심볼릭 링크는 연락처 파일로 읽지 않습니다`);
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file}: 일반 파일이 아닙니다`);
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${file}: 이 사용자 소유가 아닙니다`);
    if (st.mode & 0o077) throw new Error(`${file}: 그룹·다른 사용자에게 권한이 있습니다(chmod 600 ${file})`);
    if (st.size > MAX_BYTES) throw new Error(`${file}: 너무 큽니다(${MAX_BYTES}바이트 이하)`);
    return fs.readFileSync(fd, "utf8");
  } finally {
    fs.closeSync(fd);
  }
}

/** contacts.yaml 내용을 매핑으로. 모양이 틀린 항목은 버리고, 전체 모양이 틀리면 던진다. */
export function parseContacts(text: string, where = CONTACTS_FILE): Map<string, string> {
  let doc: unknown;
  try {
    doc = YAML.parse(text, { maxAliasCount: 10 });
  } catch (e) {
    throw new Error(`${where}: YAML이 아닙니다 (${(e as Error).message})`);
  }
  const out = new Map<string, string>();
  if (doc === null || doc === undefined) return out;
  if (typeof doc !== "object" || Array.isArray(doc)) throw new Error(`${where}: 최상위는 객체(contacts: [...] 또는 "번호": 이름)입니다`);
  const add = (addr: unknown, name: string) => {
    if (out.size >= MAX_ENTRIES) return;
    const key = normalizeAddress(String(addr ?? ""));
    if (key && !out.has(key)) out.set(key, name);
  };
  const o = doc as Record<string, unknown>;
  if (Array.isArray(o.contacts)) {
    for (const c of o.contacts) {
      if (!c || typeof c !== "object" || Array.isArray(c)) continue;
      const e = c as Record<string, unknown>;
      const name = cleanName(e.name);
      if (!name) continue;
      for (const k of ["phones", "numbers", "emails", "handles"]) {
        const list = e[k];
        if (Array.isArray(list)) for (const a of list) add(a, name);
        else if (typeof list === "string") add(list, name);
      }
      for (const k of ["phone", "number", "email", "handle"]) if (typeof e[k] === "string") add(e[k], name);
    }
  }
  for (const [k, v] of Object.entries(o)) {
    if (k === "contacts") continue;
    const name = cleanName(v);
    if (name) add(k, name);
  }
  return out;
}

/** sms.contacts_file(상대 경로는 데이터 폴더 기준, ~는 사용자 홈). 없으면 <데이터 폴더>/contacts.yaml */
export function contactsPath(cfg: { home: string; userHome: string; sms: { contactsFile: string | null } }): string {
  const configured = cfg.sms.contactsFile;
  if (!configured) return path.join(cfg.home, CONTACTS_FILE);
  return path.resolve(cfg.home, configured.replace(/^~(?=\/|$)/, cfg.userHome));
}

/**
 * 파일이 바뀌면(mtime·크기·inode) 다시 읽는 연락처 책. 읽기 실패는 한 번만 로그로 남기고 매핑 없이 계속한다(수집을 멈추지 않는다).
 */
export class ContactBook {
  private map = new Map<string, string>();
  private stamp = "";
  private lastError: string | null = null;

  constructor(
    readonly file: string,
    private readonly log: (line: string) => void = () => {},
  ) {}

  private refresh(): void {
    let stamp = "missing";
    try {
      const st = fs.lstatSync(this.file);
      stamp = `${st.ino}:${st.size}:${st.mtimeMs}:${st.mode}`;
    } catch {
      /* 없음 */
    }
    if (stamp === this.stamp) return;
    this.stamp = stamp;
    try {
      const text = readGuarded(this.file);
      this.map = text === null ? new Map() : parseContacts(text, this.file);
      this.lastError = null;
    } catch (e) {
      this.map = new Map();
      const msg = (e as Error).message;
      if (msg !== this.lastError) this.log(`sms: 연락처를 읽지 않습니다: ${msg}`);
      this.lastError = msg;
    }
  }

  label(address: string): string | null {
    this.refresh();
    const key = normalizeAddress(address);
    return key ? (this.map.get(key) ?? null) : null;
  }

  get size(): number {
    this.refresh();
    return this.map.size;
  }

  get error(): string | null {
    this.refresh();
    return this.lastError;
  }
}
