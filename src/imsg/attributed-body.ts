/**
 * macOS Messages `message.attributedBody` 디코더(순수 TypeScript).
 *
 * attributedBody는 NSArchiver(typedstream, 머리글 "streamtyped") 바이너리다. 최근 macOS는 `message.text`를 비워 두고
 * 본문을 여기에만 넣는 경우가 많다. 전체 typedstream 해석기 대신 본문 문자열이 담긴 자리만 찾는다:
 *
 *   … "NSString" 클래스 이름 → 몇 바이트의 클래스 버전·참조 표식 → '+'(0x2B, C 문자열 타입) → 길이 → UTF-8 바이트
 *
 * 길이는 typedstream 정수 표기를 따른다: 0x00~0x7F는 그 값, 0x81이면 뒤 2바이트(LE), 0x82면 뒤 4바이트(LE).
 * 경계 밖·모양이 다른 블롭은 예외 없이 null을 돌려준다(깨진 바이너리 안전 fallback). 호출부는 null을 "본문 없음"으로 다룬다.
 */

const NSSTRING = Buffer.from("NSString", "latin1");
/** 클래스 이름 뒤 '+' 표식을 찾을 거리(바이트) */
const MARKER_WINDOW = 16;
/** 문자 하나의 상한(바이트). 이보다 긴 길이 값은 깨진 블롭으로 본다 */
const MAX_TEXT_BYTES = 1024 * 1024;
const MAX_CANDIDATES = 8;

export function decodeAttributedBody(blob: Uint8Array | null | undefined): string | null {
  if (!blob || !(blob instanceof Uint8Array) || blob.byteLength < NSSTRING.length + 3) return null;
  try {
    const buf = Buffer.from(blob.buffer, blob.byteOffset, blob.byteLength);
    let from = 0;
    for (let n = 0; n < MAX_CANDIDATES; n++) {
      const at = buf.indexOf(NSSTRING, from);
      if (at < 0) return null;
      const text = readStringAfter(buf, at + NSSTRING.length);
      if (text !== null) return text;
      from = at + 1;
    }
    return null;
  } catch {
    return null;
  }
}

function readStringAfter(buf: Buffer, pos: number): string | null {
  const end = Math.min(buf.length, pos + MARKER_WINDOW);
  let i = pos;
  while (i < end && buf[i] !== 0x2b) i++;
  if (i >= end) return null;
  i++;
  if (i >= buf.length) return null;
  const tag = buf[i]!;
  let len: number;
  if (tag === 0x81) {
    if (i + 3 > buf.length) return null;
    len = buf.readUInt16LE(i + 1);
    i += 3;
  } else if (tag === 0x82) {
    if (i + 5 > buf.length) return null;
    len = buf.readUInt32LE(i + 1);
    i += 5;
  } else if (tag < 0x80) {
    len = tag;
    i += 1;
  } else {
    return null;
  }
  if (len <= 0 || len > MAX_TEXT_BYTES || i + len > buf.length) return null;
  const text = new TextDecoder("utf-8", { fatal: false }).decode(buf.subarray(i, i + len));
  // 대체 문자만 남은 결과(바이너리 조각)는 본문으로 보지 않는다
  const cleaned = text.replace(/\u0000/g, "");
  return cleaned.replace(/�/g, "").trim() ? cleaned : null;
}

/** 테스트·픽스처용: 본문 하나를 Messages가 쓰는 모양의 attributedBody 블롭으로 만든다. */
export function encodeAttributedBodyForTest(text: string): Buffer {
  const body = Buffer.from(text, "utf8");
  let len: Buffer;
  if (body.length < 0x80) len = Buffer.from([body.length]);
  else if (body.length <= 0xffff) {
    len = Buffer.alloc(3);
    len[0] = 0x81;
    len.writeUInt16LE(body.length, 1);
  } else {
    len = Buffer.alloc(5);
    len[0] = 0x82;
    len.writeUInt32LE(body.length, 1);
  }
  return Buffer.concat([
    Buffer.from([0x04, 0x0b]),
    Buffer.from("streamtyped", "latin1"),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84, 0x19]),
    Buffer.from("NSMutableAttributedString", "latin1"),
    Buffer.from([0x00, 0x84, 0x84, 0x12]),
    Buffer.from("NSAttributedString", "latin1"),
    Buffer.from([0x00, 0x84, 0x84, 0x08]),
    Buffer.from("NSObject", "latin1"),
    Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84, 0x84, 0x08]),
    NSSTRING,
    Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]),
    len,
    body,
    Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x01, 0x05, 0x92, 0x84, 0x84, 0x84, 0x0c]),
    Buffer.from("NSDictionary", "latin1"),
    Buffer.from([0x00, 0x86, 0x86]),
  ]);
}
