import type { Db } from "../db/db.js";
import { collectTodayCalendar, type CalendarItems } from "./calendar.js";
import { collectBillingMail, type GmailItems } from "./gmail.js";
import { GoogleOAuth, type GoogleOAuthOptions } from "./oauth.js";

export interface GoogleBriefingSections { calendar?: CalendarItems; billing?: GmailItems }

/** Each source fails independently; scheduled briefing still goes out. */
export async function collectGoogleBriefing(db: Db, now = Date.now(), options: Partial<Omit<GoogleOAuthOptions, "db">> & { log?: (line: string) => void } = {}): Promise<GoogleBriefingSections> {
  const oauth = new GoogleOAuth({ ...options, db, signal: options.signal ?? AbortSignal.timeout(30_000) });
  const sections: GoogleBriefingSections = {};
  const logFailure = (section: string, error: unknown) => {
    const code = error instanceof Error && "code" in error ? String((error as { code: unknown }).code) : "unavailable";
    const status = error instanceof Error && "status" in error ? (error as { status?: number }).status : undefined;
    options.log?.(`google: ${section} 수집 실패 (${code}${status ? ` HTTP ${status}` : ""})`);
  };
  try { sections.calendar = await collectTodayCalendar(oauth, now); } catch (e) { logFailure("calendar", e); }
  try { sections.billing = (await collectBillingMail(oauth)).items; } catch (e) { logFailure("gmail", e); }
  return sections;
}
