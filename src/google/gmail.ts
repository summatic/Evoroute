import { redactIngress } from "../security/redact-ingress.js";
import { GoogleError, type GoogleOAuth } from "./oauth.js";

export const BILLING_QUERY = "newer_than:7d (subscription OR receipt OR invoice OR 결제 OR 구독)";
const BILLING_TERMS = /subscription|receipt|invoice|payment|billing|구독|결제|영수증|청구/i;
export interface GmailItem { id: string; subject: string; snippet: string; date: string }
export type GmailItems = GmailItem[] & { totalMinimum?: number; hasMore?: boolean };
export interface GmailCollection { items: GmailItems; historyId: string | null }

function validId(value: unknown): value is string { return typeof value === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(value); }
function header(payload: unknown, name: string): string {
  const hs = (payload as { headers?: unknown } | null)?.headers;
  if (!Array.isArray(hs)) return "";
  const h = hs.find((x) => x && typeof x === "object" && (x as { name?: unknown }).name?.toString().toLowerCase() === name);
  return typeof h?.value === "string" ? h.value : "";
}

/** Incremental history plus a bounded subscription/payment search. Cursor advances only after all reads succeed. */
export async function collectBillingMail(oauth: GoogleOAuth): Promise<GmailCollection> {
  const cursor = await oauth.cursor();
  const seen = await oauth.seenBillingIds();
  const historyIds = new Set<string>();
  let historyId: string | null = null;
  if (cursor) {
    try {
      let pageToken: string | undefined;
      for (let page = 0; page < 10; page++) {
        const url = new URL("https://gmail.googleapis.com/gmail/v1/users/me/history");
        url.searchParams.set("startHistoryId", cursor);
        url.searchParams.set("historyTypes", "messageAdded");
        url.searchParams.set("maxResults", "20");
        if (pageToken) url.searchParams.set("pageToken", pageToken);
        const body = await oauth.request(url.toString());
        if (!body || typeof body !== "object") throw new GoogleError("invalid_response");
        const b = body as { history?: unknown; historyId?: unknown; nextPageToken?: unknown };
        if (b.history !== undefined && !Array.isArray(b.history)) throw new GoogleError("invalid_response");
        if (Array.isArray(b.history)) for (const h of b.history) {
          const added = (h as { messagesAdded?: unknown } | null)?.messagesAdded;
          if (Array.isArray(added)) for (const m of added) {
            const id = (m as { message?: { id?: unknown } } | null)?.message?.id;
            if (validId(id)) historyIds.add(id);
          }
        }
        if (typeof b.historyId === "string") historyId = b.historyId;
        if (b.nextPageToken === undefined) break;
        if (typeof b.nextPageToken !== "string" || !b.nextPageToken || page === 9) throw new GoogleError("too_large");
        pageToken = b.nextPageToken;
      }
    } catch (e) {
      if (!(e instanceof GoogleError) || e.status !== 404) throw e;
      historyIds.clear();
      historyId = null;
    }
  }
  const listUrl = new URL("https://gmail.googleapis.com/gmail/v1/users/me/messages");
  listUrl.searchParams.set("q", BILLING_QUERY);
  listUrl.searchParams.set("maxResults", "10");
  const list = await oauth.request(listUrl.toString());
  if (!list || typeof list !== "object") throw new GoogleError("invalid_response");
  const messages = (list as { messages?: unknown }).messages;
  if (messages !== undefined && !Array.isArray(messages)) throw new GoogleError("invalid_response");
  const ids = new Set<string>();
  for (const m of (messages ?? []) as unknown[]) {
    const id = (m as { id?: unknown } | null)?.id;
    if (validId(id)) ids.add(id);
  }
  for (const id of historyIds) ids.add(id);
  if (!historyId) {
    const profile = await oauth.request("https://gmail.googleapis.com/gmail/v1/users/me/profile");
    const id = (profile as { historyId?: unknown } | null)?.historyId;
    if (typeof id !== "string") throw new GoogleError("invalid_response");
    historyId = id;
  }
  const items: GmailItems = [];
  let eligible = 0;
  for (const id of ids) {
    if (seen.includes(id)) continue;
    const url = new URL(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}`);
    url.searchParams.set("format", "metadata");
    url.searchParams.set("metadataHeaders", "Subject");
    url.searchParams.append("metadataHeaders", "Date");
    const raw = await oauth.request(url.toString());
    if (!raw || typeof raw !== "object") throw new GoogleError("invalid_response");
    const row = raw as { snippet?: unknown; payload?: unknown; historyId?: unknown };
    const rawSubject = header(row.payload, "subject");
    const rawSnippet = typeof row.snippet === "string" ? row.snippet : "";
    if (!BILLING_TERMS.test(`${rawSubject}\n${rawSnippet}`)) continue;
    if (redactIngress(`${rawSubject}\n${rawSnippet}`, { max: 1 }).sensitive) continue;
    const subject = redactIngress(rawSubject, { max: 160, forPrompt: true });
    const snippet = redactIngress(rawSnippet, { max: 240, forPrompt: true });
    if (subject.sensitive || snippet.sensitive) continue;
    eligible++;
    if (items.length < 20) items.push({ id, subject: subject.text, snippet: snippet.text, date: redactIngress(header(row.payload, "date"), { max: 80 }).text });
  }
  if (eligible > items.length) {
    items.totalMinimum = eligible;
    items.hasMore = true;
  }
  // An overflow is revisited on the next collection; only displayed IDs are marked seen.
  if (historyId && !items.hasMore) await oauth.saveCursor(historyId);
  if (items.length) await oauth.saveSeenBillingIds([...seen, ...items.map((item) => item.id)]);
  return { items, historyId };
}
