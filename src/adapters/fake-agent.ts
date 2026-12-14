/**
 * 가짜 에이전트 프로세스. 프롬프트의 지시어로 동작을 정한다.
 *   SLEEP <초>     그만큼 기다린 뒤 진행
 *   GATE <파일>    그 파일이 생길 때까지(최대 120초) 기다린 뒤 진행(테스트가 진행 시점을 정한다)
 *   EXIT <코드>    결과 줄을 쓰고 그 코드로 종료
 *   LOGIN          로그인 실패 흉내(hint=sign_in, 종료 코드 1)
 *   AGY_LOGIN_WAIT  agy의 사용자 인증 대기 화면을 stderr에 쓰고 멈춘다
 *   EMPTY          빈 결과로 성공
 *   SAY <텍스트>   그 줄의 나머지를 그대로 결과로 낸다(JSON 출력 흉내)
 *   LIMIT          사용량 한도 흉내(hint=limit, 종료 코드 1)
 *   ARG_ONLY       프롬프트를 stdin으로 받았으면 실패(종료 코드 4). fake → fake-arg 승격이 성공하는 경로용
 * 그 밖의 텍스트는 "echo: <프롬프트>"를 결과로 돌려준다.
 */
import fs from "node:fs";

function readModel(): string | undefined {
  const i = process.argv.indexOf("--model");
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function readPrompt(): string {
  const i = process.argv.indexOf("--prompt");
  if (i >= 0) return process.argv[i + 1] ?? "";
  try {
    return fs.readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function emit(obj: unknown): void {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

async function main(): Promise<void> {
  if (process.argv.includes("--version")) {
    console.log("fake-agent 1.0.0");
    return;
  }
  const prompt = readPrompt();
  const model = readModel();
  emit({ type: "init", pid: process.pid, cwd: process.cwd(), attempt: process.env.EVOROUTE_ATTEMPT_ID, ...(model ? { model } : {}) });

  const writeFile = /^[ \t]*WRITE_FILE (\S+) (.+)$/m.exec(prompt);
  if (writeFile && !fs.existsSync(writeFile[1]!)) {
    fs.writeFileSync(writeFile[1]!, writeFile[2]!);
  }
  const writeFor = [...prompt.matchAll(/^[ \t]*WRITE_FILE_FOR (\S+) (\S+) (.+)$/gm)];
  for (const w of writeFor) {
    if (model && w[1] === model) {
      fs.writeFileSync(w[2]!, w[3]!);
    }
  }

  const mutations = /^[ 	]*MUTATE_FILES (.+)$/m.exec(prompt);
  if (mutations && !process.argv.includes("--prompt")) {
    const files = JSON.parse(mutations[1]!) as Record<string, string | null>;
    for (const [file, body] of Object.entries(files)) {
      if (body === null) fs.unlinkSync(file);
      else fs.writeFileSync(file, body);
    }
  }
  const sleep = /SLEEP (\d+(?:\.\d+)?)/.exec(prompt);
  if (sleep) await new Promise((r) => setTimeout(r, Number(sleep[1]) * 1000));
  const gate = /^[ \t]*GATE (\S+)$/m.exec(prompt);
  if (gate) {
    const until = Date.now() + 120_000;
    while (!fs.existsSync(gate[1]!) && Date.now() < until) await new Promise((r) => setTimeout(r, 100));
  }

  if (/\bAGY_LOGIN_WAIT\b/.test(prompt)) {
    process.stderr.write("Waiting for authentication (timeout 60s)...\n");
    await new Promise((resolve) => setTimeout(resolve, 30_000));
    process.stderr.write("error: authentication failed or timed out\n");
    process.exitCode = 1;
    return;
  }
  if (/\bLOGIN\b/.test(prompt)) {
    emit({ type: "result", ok: false, text: "Not logged in · Please run /login", hint: "sign_in", session: "s-fake" });
    process.exitCode = 1;
    return;
  }
  const limitModels = [...prompt.matchAll(/^[ \t]*LIMIT_MODEL (\S+)(?: (.+))?$/gm)];
  for (const m of limitModels) {
    if (model && m[1] === model) {
      const partial = m[2]?.trim() || `Model quota exceeded for ${model}`;
      process.stderr.write(`partial log before limit (${model}): ${partial}\n`);
      emit({ type: "result", ok: false, text: partial, hint: "limit", quotaScope: "model", model, session: "s-fake" });
      process.exitCode = 1;
      return;
    }
  }
  const limitAccounts = [...prompt.matchAll(/^[ \t]*LIMIT_ACCOUNT (\S+)(?: (.+))?$/gm)];
  for (const m of limitAccounts) {
    if (model && m[1] === model) {
      const partial = m[2]?.trim() || `Account session limit reached on ${model}`;
      process.stderr.write(`partial log before account limit (${model}): ${partial}\n`);
      emit({ type: "result", ok: false, text: partial, hint: "limit", quotaScope: "account", model, session: "s-fake" });
      process.exitCode = 1;
      return;
    }
  }
  if (/\bLIMIT\b/.test(prompt)) {
    emit({ type: "result", ok: false, text: "Usage limit reached, try again later", hint: "limit", ...(model ? { model } : {}), session: "s-fake" });
    process.exitCode = 1;
    return;
  }
  if (/\bARG_ONLY\b/.test(prompt) && !process.argv.includes("--prompt")) {
    emit({ type: "result", ok: false, text: "needs argv prompt", session: "s-fake" });
    process.exitCode = 4;
    return;
  }
  const denials = /CLAUDE_DENIALS (\d+)/.exec(prompt);
  if (denials) {
    emit({ type: "result", subtype: "success", result: "ok", permission_denials: Array.from({ length: Number(denials[1]) }, () => ({})) });
    return;
  }
  const exit = /EXIT (\d+)/.exec(prompt);
  if (exit) {
    emit({ type: "result", ok: false, text: `exit ${exit[1]}`, session: "s-fake" });
    process.exitCode = Number(exit[1]);
    return;
  }
  const say = /^[ \t]*SAY (.*)$/m.exec(prompt);
  const ask = /^[ \t]*ASK_INPUT (.*)$/m.exec(prompt);
  if (ask) {
    const text = prompt.includes("사용자 입력 응답(JSON):") ? (say ? say[1]! : "resumed") : ask[1]!;
    emit({ type: "result", ok: true, text, ...(model ? { model } : {}), session: "s-fake" });
    return;
  }
  const text = say ? say[1]! : /\bEMPTY\b/.test(prompt) ? "" : `echo: ${prompt.trim()}`;
  emit({ type: "result", ok: true, text, ...(model ? { model } : {}), session: "s-fake" });
}

void main();
