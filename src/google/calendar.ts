import { redactIngress } from "../security/redact-ingress.js";
import { GoogleError, type GoogleOAuth } from "./oauth.js";

export interface CalendarItem { id: string; start: string; summary: string; description: string }
export type CalendarItems = CalendarItem[] & { totalMinimum?: number; hasMore?: boolean };

/** Readonly, one-day bounded event list. External text is screened before leaving this module. */
export async function collectTodayCalendar(oauth: GoogleOAuth, now = Date.now()): Promise<CalendarItems> {
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const end = new Date(day);
  end.setDate(end.getDate() + 1);
  const url = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
  url.searchParams.set("timeMin", day.toISOString());
  url.searchParams.set("timeMax", end.toISOString());
  url.searchParams.set("singleEvents", "true");
  url.searchParams.set("orderBy", "startTime");
  url.searchParams.set("maxResults", "20");
  url.searchParams.set("fields", "nextPageToken,items(id,summary,description,start(dateTime,date))");
  const body = await oauth.request(url.toString());
  if (!body || typeof body !== "object" || !Array.isArray((body as { items?: unknown }).items)) throw new GoogleError("invalid_response");
  const raw = body as { items: unknown[]; nextPageToken?: unknown };
  const items: CalendarItems = raw.items.slice(0, 20).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const row = item as { id?: unknown; summary?: unknown; description?: unknown; start?: { dateTime?: unknown; date?: unknown } };
    const start = row.start?.dateTime ?? row.start?.date;
    if (typeof row.id !== "string" || typeof start !== "string" || !/^\d{4}-\d{2}-\d{2}(?:T[\d:.+-]+Z?)?$/.test(start) || !Number.isFinite(Date.parse(start))) return [];
    const rawTitle = typeof row.summary === "string" ? row.summary : "(제목 없음)";
    const rawDetail = typeof row.description === "string" ? row.description : "";
    if (redactIngress(`${rawTitle}\n${rawDetail}`, { max: 1 }).sensitive) return [];
    const title = redactIngress(rawTitle, { max: 120, forPrompt: true });
    const detail = redactIngress(rawDetail, { max: 300, forPrompt: true });
    if (title.sensitive || detail.sensitive) return [];
    return [{ id: redactIngress(row.id, { max: 128 }).text, start: redactIngress(start, { max: 40 }).text, summary: title.text, description: detail.text }];
  });
  items.totalMinimum = raw.items.length;
  items.hasMore = typeof raw.nextPageToken === "string" && raw.nextPageToken.length > 0;
  return items;
}
