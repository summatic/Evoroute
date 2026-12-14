import { execFile } from "node:child_process";

/**
 * 통합 macOS 로그인 키체인 금고(v1.3 Stage 0).
 *
 *  - `vault.get`은 내부 브리지·런타임 메모리 전용이다. CLI 출력·로그·에이전트 환경변수로 평문을 절대 내보내지 않는다.
 *  - `vault.set`은 macOS `security -i` 표준입력 + `-X <hex>`로 기록하므로 비밀 평문이 프로세스 인자(argv)에 남지 않는다.
 *    macOS `security -i`는 한 줄을 약 4 KiB(4,090자)에서 분할하므로 `VAULT_VALUE_MAX_BYTES`(1,536 B, hex 3,072자)와
 *    `VAULT_INTERACTIVE_LINE_MAX`(3,800자)로 이중 상한을 강제해 절단 덮어쓰기를 방지한다.
 *  - `vault.set`과 `vault.get`은 저장·조회 대칭성을 위해 값 앞뒤 공백을 제거(`trim()`)한다.
 *  - `vault.check`는 `-w` 없이 속성 조회(`find-generic-password -s <svc> -a <acc>`)만 수행해 평문을 메모리에 읽지 않고
 *    존재 여부를 확인한다(`vault.set`이 빈 값을 거부하므로 금고 관리 항목은 비어 있지 않다).
 *  - macOS(`darwin`) 외 OS에서는 키체인을 호출하지 않고 `unsupported`를 돌려준다.
 */

/** security(1)이 "항목 없음"으로 끝날 때의 종료 코드(errSecItemNotFound) */
export const KEYCHAIN_ITEM_NOT_FOUND = 44;

/** 서비스·계정 이름 규칙: 공백·따옴표·제어문자·앞쪽 하이픈(-) 금지 */
export const VAULT_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * 단일 비밀 값 최대 바이트(1,536 B = 1.5 KiB).
 * hex 인코딩(2배 = 3,072 B) + 명령·키 최대 오버헤드(292 B) = 최대 3,364 B로 macOS `security -i` 4 KiB 줄 한도 안에 안전하게 머문다.
 */
export const VAULT_VALUE_MAX_BYTES = 1_536;

/** `security -i` 단일 명령줄 안전 상한(바이트) */
export const VAULT_INTERACTIVE_LINE_MAX = 3_800;

export type VaultErrorCode = "unsupported" | "invalid" | "missing" | "empty" | "error";

export type VaultGetResult =
  | { ok: true; value: string }
  | { ok: false; code: VaultErrorCode; message: string };

export type VaultCheckResult =
  | { ok: true; present: true }
  | { ok: false; present: false; code: VaultErrorCode; message: string };

export type VaultMutateResult =
  | { ok: true }
  | { ok: false; code: VaultErrorCode; message: string };

/** `security`를 부르는 자리(테스트에서 바꾼다). 표준출력을 돌려주고, 실패면 exitCode를 담아 던진다. */
export type SecurityExec = (args: string[], opts?: { input?: string }) => Promise<string>;

export interface VaultOptions {
  platform?: NodeJS.Platform;
  exec?: SecurityExec;
}

export const execSecurity: SecurityExec = (args, opts) =>
  new Promise((resolve, reject) => {
    // 키체인 잠금 해제 대화상자가 뜨면 사람이 답할 때까지 기다리므로 시간 제한을 둔다.
    const child = execFile(
      "/usr/bin/security",
      args,
      { timeout: 30_000, maxBuffer: 64 * 1024, encoding: "utf8" },
      (err, stdout) => {
        if (err) {
          // err.message에는 명령줄과 stderr가 들어갈 수 있으므로 그대로 넘기지 않고 종료 코드만 전달한다.
          const e = err as NodeJS.ErrnoException & { code?: number | string; signal?: string | null };
          const code = e.code ?? e.signal ?? "unknown";
          reject(Object.assign(new Error(`security 종료 코드 ${String(code)}`), { exitCode: e.code }));
          return;
        }
        resolve(stdout);
      },
    );
    if (opts?.input !== undefined && child.stdin) {
      child.stdin.on("error", () => {
        // 프로세스가 일찍 종료해 EPIPE가 나더라도 execFile 콜백의 종료 코드로 처리한다.
      });
      child.stdin.end(opts.input, "utf8");
    }
  });

export function validateVaultKey(service: string, account: string): string | null {
  if (!VAULT_KEY_RE.test(service)) {
    return "service 이름은 영문·숫자로 시작하는 1~128자(영문·숫자·.·_·-)여야 합니다";
  }
  if (!VAULT_KEY_RE.test(account)) {
    return "account 이름은 영문·숫자로 시작하는 1~128자(영문·숫자·.·_·-)여야 합니다";
  }
  return null;
}

/** 비밀 값 정규화: 끝 개행 제거 후 제어문자 거부, 앞뒤 공백은 조회(vaultGet)와 대칭으로 trim()한다. */
function normalizeSecretValue(raw: string): { ok: true; value: string } | { ok: false; code: "empty" | "invalid"; message: string } {
  const stripped = raw.replace(/(?:\r?\n)+$/, "");
  if (/[\u0000-\u0008\u000a-\u001f\u007f]/.test(stripped)) {
    return { ok: false, code: "invalid", message: "비밀 값에 줄바꿈이나 제어 문자를 넣을 수 없습니다" };
  }
  const value = stripped.trim();
  if (!value) {
    return { ok: false, code: "empty", message: "비밀 값이 비어 있습니다" };
  }
  if (Buffer.byteLength(value, "utf8") > VAULT_VALUE_MAX_BYTES) {
    return { ok: false, code: "invalid", message: `비밀 값이 너무 큽니다(최대 ${VAULT_VALUE_MAX_BYTES}바이트)` };
  }
  return { ok: true, value };
}

/**
 * 내부 브리지·런타임 메모리 전용 키체인 조회.
 * 반환한 평문은 메모리에서만 사용하고 CLI·로그·에이전트 환경변수로 절대 내보내지 않는다.
 * 저장(vaultSet)과 대칭으로 앞뒤 공백을 제거해 돌려준다.
 */
export async function vaultGet(service: string, account: string, opts: VaultOptions = {}): Promise<VaultGetResult> {
  const keyErr = validateVaultKey(service, account);
  if (keyErr) return { ok: false, code: "invalid", message: keyErr };
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") {
    return { ok: false, code: "unsupported", message: `키체인 금고는 macOS에서만 지원합니다(지금 OS: ${platform})` };
  }
  const exec = opts.exec ?? execSecurity;
  let raw: string;
  try {
    raw = await exec(["find-generic-password", "-s", service, "-a", account, "-w"]);
  } catch (e) {
    const exitCode = (e as { exitCode?: unknown }).exitCode;
    if (exitCode === KEYCHAIN_ITEM_NOT_FOUND) {
      return { ok: false, code: "missing", message: `키체인에 ${service}/${account} 항목이 없습니다` };
    }
    return { ok: false, code: "error", message: `키체인에서 ${service}/${account}을 읽지 못했습니다 (${(e as Error).message})` };
  }
  // `-w`는 값 끝에 줄바꿈을 붙인다.
  const value = raw.replace(/\r?\n$/, "").trim();
  if (!value) {
    return { ok: false, code: "empty", message: `키체인의 ${service}/${account} 값이 비어 있습니다` };
  }
  return { ok: true, value };
}

/**
 * 키체인에 항목을 저장하거나 갱신한다.
 * `security -i` 표준입력 + `-X <hex>`를 써서 비밀 평문이 프로세스 인자(argv)에 노출되지 않게 한다.
 */
export async function vaultSet(service: string, account: string, value: string, opts: VaultOptions = {}): Promise<VaultMutateResult> {
  const keyErr = validateVaultKey(service, account);
  if (keyErr) return { ok: false, code: "invalid", message: keyErr };
  const checked = normalizeSecretValue(value);
  if (!checked.ok) return checked;
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") {
    return { ok: false, code: "unsupported", message: `키체인 금고는 macOS에서만 지원합니다(지금 OS: ${platform})` };
  }
  const exec = opts.exec ?? execSecurity;
  const hex = Buffer.from(checked.value, "utf8").toString("hex");
  const script = `add-generic-password -U -s ${service} -a ${account} -X ${hex}\n`;
  if (Buffer.byteLength(script, "utf8") > VAULT_INTERACTIVE_LINE_MAX) {
    return { ok: false, code: "invalid", message: `비밀 값이 키체인 입력 줄 상한(${VAULT_VALUE_MAX_BYTES}바이트)을 초과합니다` };
  }
  try {
    await exec(["-i"], { input: script });
  } catch (e) {
    return { ok: false, code: "error", message: `키체인에 ${service}/${account}을 저장하지 못했습니다 (${(e as Error).message})` };
  }
  return { ok: true };
}

/**
 * 키체인 항목이 존재하는지 속성 조회(`-w` 없음)로만 확인한다.
 * 평문을 메모리에 읽지 않으므로 키체인 암호 승인 팝업을 줄이고 노출 표면을 최소화한다.
 */
export async function vaultCheck(service: string, account: string, opts: VaultOptions = {}): Promise<VaultCheckResult> {
  const keyErr = validateVaultKey(service, account);
  if (keyErr) return { ok: false, present: false, code: "invalid", message: keyErr };
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") {
    return { ok: false, present: false, code: "unsupported", message: `키체인 금고는 macOS에서만 지원합니다(지금 OS: ${platform})` };
  }
  const exec = opts.exec ?? execSecurity;
  try {
    await exec(["find-generic-password", "-s", service, "-a", account]);
  } catch (e) {
    const exitCode = (e as { exitCode?: unknown }).exitCode;
    if (exitCode === KEYCHAIN_ITEM_NOT_FOUND) {
      return { ok: false, present: false, code: "missing", message: `키체인에 ${service}/${account} 항목이 없습니다` };
    }
    return { ok: false, present: false, code: "error", message: `키체인에서 ${service}/${account}을 확인하지 못했습니다 (${(e as Error).message})` };
  }
  return { ok: true, present: true };
}

/** 키체인 항목을 삭제한다. */
export async function vaultDelete(service: string, account: string, opts: VaultOptions = {}): Promise<VaultMutateResult> {
  const keyErr = validateVaultKey(service, account);
  if (keyErr) return { ok: false, code: "invalid", message: keyErr };
  const platform = opts.platform ?? process.platform;
  if (platform !== "darwin") {
    return { ok: false, code: "unsupported", message: `키체인 금고는 macOS에서만 지원합니다(지금 OS: ${platform})` };
  }
  const exec = opts.exec ?? execSecurity;
  try {
    await exec(["delete-generic-password", "-s", service, "-a", account]);
  } catch (e) {
    const exitCode = (e as { exitCode?: unknown }).exitCode;
    if (exitCode === KEYCHAIN_ITEM_NOT_FOUND) {
      return { ok: false, code: "missing", message: `키체인에 ${service}/${account} 항목이 없습니다` };
    }
    return { ok: false, code: "error", message: `키체인에서 ${service}/${account}을 삭제하지 못했습니다 (${(e as Error).message})` };
  }
  return { ok: true };
}

export const vault = {
  get: vaultGet,
  set: vaultSet,
  check: vaultCheck,
  delete: vaultDelete,
} as const;

const TTY_PASTE_DRAIN_MS = 25;

/** 표준입력(TTY면 에코 끔, 파이프면 EOF까지)에서 비밀 값을 읽는다. */
export async function readSecretFromStdin(promptLabel: string, stderr: (s: string) => void = (s) => process.stderr.write(s)): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    const chunks: Buffer[] = [];
    for await (const chunk of stdin) {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer));
      const total = chunks.reduce((n, b) => n + b.length, 0);
      if (total > VAULT_VALUE_MAX_BYTES + 64) {
        throw new Error(`비밀 값이 너무 큽니다(최대 ${VAULT_VALUE_MAX_BYTES}바이트)`);
      }
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  stderr(`${promptLabel}: `);
  return new Promise<string>((resolve, reject) => {
    const wasRaw = stdin.isRaw;
    let buf = "";
    let finishing = false;
    let extraNonNewline = false;
    let drainTimer: ReturnType<typeof setTimeout> | undefined;
    const cleanup = () => {
      if (drainTimer) clearTimeout(drainTimer);
      stdin.off("data", onData);
      stdin.off("error", onError);
      if (typeof stdin.setRawMode === "function") stdin.setRawMode(Boolean(wasRaw));
      stdin.pause();
    };
    const finishNow = () => {
      cleanup();
      stderr("\n");
      if (extraNonNewline) {
        reject(new Error("비밀 값에 줄바꿈이나 제어 문자를 넣을 수 없습니다"));
        return;
      }
      resolve(buf);
    };
    const scheduleDrain = () => {
      finishing = true;
      if (drainTimer) clearTimeout(drainTimer);
      // 여러 줄 붙여넣기 시 남은 바이트가 셸로 새지 않도록 잠깐 비운 뒤 종료한다.
      drainTimer = setTimeout(finishNow, TTY_PASTE_DRAIN_MS);
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const ch of text) {
        if (ch === "\u0003") {
          cleanup();
          stderr("\n");
          reject(new Error("입력이 취소되었습니다"));
          return;
        }
        if (finishing) {
          if (ch !== "\r" && ch !== "\n" && ch !== "\u0004") extraNonNewline = true;
          scheduleDrain();
          continue;
        }
        if (ch === "\r" || ch === "\n" || ch === "\u0004") {
          scheduleDrain();
          continue;
        }
        if (ch === "\u007f" || ch === "\b") {
          buf = Array.from(buf).slice(0, -1).join("");
          continue;
        }
        buf += ch;
        if (Buffer.byteLength(buf, "utf8") > VAULT_VALUE_MAX_BYTES + 64) {
          cleanup();
          stderr("\n");
          reject(new Error(`비밀 값이 너무 큽니다(최대 ${VAULT_VALUE_MAX_BYTES}바이트)`));
          return;
        }
      }
    };
    if (typeof stdin.setRawMode === "function") stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    stdin.on("error", onError);
  });
}

export interface VaultCliDeps {
  vaultOpts?: VaultOptions;
  readSecret?: (promptLabel: string) => Promise<string>;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
}

const VAULT_USAGE = "사용법: evoroute vault <set|check|delete> <service> <account>";

/** `evoroute vault set|check|delete <service> <account>` CLI 처리기. 평문 조회(`get`) 및 평문 인자는 금지한다. */
export async function runVaultCli(args: string[], deps: VaultCliDeps = {}): Promise<number> {
  const out = deps.stdout ?? ((line: string) => console.log(line));
  const err = deps.stderr ?? ((line: string) => console.error(line));
  const [sub, ...rest] = args;

  if (sub === "get" || sub === "read" || sub === "dump" || sub === "print") {
    err("evoroute vault get은 지원하지 않습니다: 키체인 평문은 CLI로 출력하지 않고 내부 브리지·런타임 메모리에서만 읽습니다");
    return 2;
  }
  if (sub !== "set" && sub !== "check" && sub !== "delete") {
    err(VAULT_USAGE);
    return 2;
  }
  if (sub === "set") {
    if (rest.some((a) => a.startsWith("-")) || rest.length > 2) {
      err("비밀 값은 명령줄 인자나 옵션으로 넘길 수 없습니다. 프롬프트 또는 표준입력(stdin)으로 입력하세요");
      return 2;
    }
  } else if (rest.some((a) => a.startsWith("-")) || rest.length > 2) {
    err(VAULT_USAGE);
    return 2;
  }
  const [service, account] = rest;
  if (!service || !account) {
    err(VAULT_USAGE);
    return 2;
  }
  const keyErr = validateVaultKey(service, account);
  if (keyErr) {
    err(`오류: ${keyErr}`);
    return 2;
  }

  if (sub === "set") {
    const read = deps.readSecret ?? ((label: string) => readSecretFromStdin(label));
    let secret: string;
    try {
      secret = await read(`비밀 값 입력 (${service}/${account})`);
    } catch (e) {
      err(`오류: ${(e as Error).message}`);
      return 2;
    }
    const res = await vaultSet(service, account, secret, deps.vaultOpts);
    if (!res.ok) {
      err(`오류: ${res.message}`);
      return res.code === "unsupported" ? 2 : 1;
    }
    out(`저장 완료: ${service}/${account}`);
    return 0;
  }

  if (sub === "check") {
    const res = await vaultCheck(service, account, deps.vaultOpts);
    if (!res.ok) {
      err(`${res.message}`);
      return res.code === "missing" || res.code === "empty" ? 1 : 2;
    }
    out(`확인됨: ${service}/${account} (존재·비어있지 않음)`);
    return 0;
  }

  const res = await vaultDelete(service, account, deps.vaultOpts);
  if (!res.ok) {
    err(`${res.message}`);
    return res.code === "missing" ? 1 : 2;
  }
  out(`삭제 완료: ${service}/${account}`);
  return 0;
}
