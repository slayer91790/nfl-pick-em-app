// 🔔 WEB PUSH NOTIFICATIONS — shared by push (API) and remind-scheduled (cron).
// Kept outside netlify/functions so it isn't deployed as its own public endpoint.
import { setVapidDetails, sendNotification } from "web-push";
import { getStore, getDeployStore } from "@netlify/blobs";
import { fetchDoc, fetchCollection } from "./backup.mts";

export const FIREBASE_WEB_API_KEY = "AIzaSyBBGnrgsHTTTmuCbkZeZZ7FPlkuRP3JGfI"; // public web config (matches src/firebase.js)
export const FOUNDER_ADMIN_EMAILS = ["slayer91790@gmail.com", "antoniodanielvazquez@gmail.com"];
export const APP_URL = "https://pickempro.netlify.app";
const MAX_DEVICES_PER_USER = 5;
const MAX_LOG_ENTRIES = 25;

export type PushDevice = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  addedAt: string;
  userAgent?: string;
};

export type UserSubRecord = {
  uid: string;
  email: string;
  updatedAt: string;
  devices: PushDevice[];
};

export type PushPayload = {
  title: string;
  body: string;
  url?: string;
  tag?: string;
};

export type ReminderLogEntry = {
  at: string;
  week: number;
  trigger: string; // "opener" | "sunday" | "lastcall" | "manual"
  by?: string;
  targetCount: number;
  reachedCount: number;
  sent: number;
  failed: number;
  pruned: number;
  message?: string;
};

export type ReminderWindow = {
  key: "opener" | "sunday" | "lastcall";
  kickoffMs: number;
  label: string;
};

export type EspnEvent = {
  id?: string;
  date?: string;
  status?: { type?: { state?: string; shortDetail?: string } };
  competitions?: Array<{
    competitors?: Array<{
      winner?: boolean;
      team?: { abbreviation?: string };
    }>;
  }>;
};

export type MissingPlayer = {
  uid: string;
  email: string;
  name: string;
  confirmed: boolean;
  missingWeekly: boolean;
  missingSurvivor: boolean;
};

export function pushStore() {
  return Netlify.context?.deploy?.context === "production" ? getStore("push") : getDeployStore("push");
}

export function getVapidConfig() {
  const publicKey = Netlify.env.get("VAPID_PUBLIC_KEY")?.trim() || "";
  const privateKey = Netlify.env.get("VAPID_PRIVATE_KEY")?.trim() || "";
  const subject = Netlify.env.get("VAPID_SUBJECT")?.trim() || "mailto:slayer91790@gmail.com";
  if (!publicKey || !privateKey) return null;
  return { publicKey, privateKey, subject };
}

export const isPushConfigured = () => !!getVapidConfig();

// Verify the Firebase ID token and return its authoritative uid + email so callers
// can never register or remove another player's push subscription.
export async function lookupFirebaseUser(idToken: string): Promise<{ uid: string; email: string } | null> {
  if (!idToken) return null;
  try {
    const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_WEB_API_KEY}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken }),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { users?: Array<{ localId?: string; email?: string }> };
    const u = data.users?.[0];
    if (!u?.localId) return null;
    return { uid: u.localId, email: String(u.email || "").toLowerCase().trim() };
  } catch {
    return null;
  }
}

export async function getUserSub(uid: string): Promise<UserSubRecord | null> {
  const store = pushStore();
  return (await store.get(`subs/${uid}.json`, { type: "json" })) as UserSubRecord | null;
}

export function isValidPushSubscription(sub: unknown): sub is { endpoint: string; keys: { p256dh: string; auth: string } } {
  if (!sub || typeof sub !== "object") return false;
  const s = sub as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  if (typeof s.endpoint !== "string" || !s.endpoint.startsWith("https://")) return false;
  if (!s.keys || typeof s.keys.p256dh !== "string" || !s.keys.p256dh.trim()) return false;
  if (typeof s.keys.auth !== "string" || !s.keys.auth.trim()) return false;
  return true;
}

export async function saveUserSub(
  uid: string,
  email: string,
  subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
  userAgent?: string,
): Promise<UserSubRecord> {
  const store = pushStore();
  const existing = await getUserSub(uid);
  const now = new Date().toISOString();
  const filtered = (existing?.devices || []).filter((d) => d.endpoint !== subscription.endpoint);
  const nextDevice: PushDevice = {
    endpoint: subscription.endpoint,
    keys: { p256dh: subscription.keys.p256dh, auth: subscription.keys.auth },
    addedAt: now,
    ...(userAgent ? { userAgent: userAgent.slice(0, 160) } : {}),
  };
  const devices = [...filtered, nextDevice].slice(-MAX_DEVICES_PER_USER);
  const record: UserSubRecord = {
    uid,
    email: email.toLowerCase().trim(),
    updatedAt: now,
    devices,
  };
  await store.setJSON(`subs/${uid}.json`, record);
  return record;
}

export async function removeUserSub(uid: string, endpoint?: string): Promise<UserSubRecord | null> {
  const store = pushStore();
  if (!endpoint) {
    await store.delete(`subs/${uid}.json`);
    return null;
  }
  const existing = await getUserSub(uid);
  if (!existing) return null;
  const devices = existing.devices.filter((d) => d.endpoint !== endpoint);
  if (!devices.length) {
    await store.delete(`subs/${uid}.json`);
    return null;
  }
  const updated: UserSubRecord = { ...existing, updatedAt: new Date().toISOString(), devices };
  await store.setJSON(`subs/${uid}.json`, updated);
  return updated;
}

export async function listAllSubs(): Promise<UserSubRecord[]> {
  const store = pushStore();
  const { blobs } = await store.list({ prefix: "subs/" });
  const records = await Promise.all(
    blobs.map((b) => store.get(b.key, { type: "json" }) as Promise<UserSubRecord | null>),
  );
  return records.filter((r): r is UserSubRecord => !!r && Array.isArray(r.devices) && r.devices.length > 0);
}

export async function sendPushToUser(
  uid: string,
  payload: PushPayload,
  preloaded?: UserSubRecord | null,
): Promise<{ sent: number; failed: number; pruned: number }> {
  const cfg = getVapidConfig();
  if (!cfg) return { sent: 0, failed: 0, pruned: 0 };
  const record = preloaded !== undefined ? preloaded : await getUserSub(uid);
  if (!record || !record.devices.length) return { sent: 0, failed: 0, pruned: 0 };

  setVapidDetails(cfg.subject, cfg.publicKey, cfg.privateKey);
  const body = JSON.stringify({
    title: payload.title,
    body: payload.body,
    url: payload.url || "/?tab=picks",
    tag: payload.tag || "pickem-reminder",
  });

  let sent = 0;
  let failed = 0;
  const deadEndpoints = new Set<string>();

  await Promise.all(
    record.devices.map(async (device) => {
      try {
        await sendNotification(
          { endpoint: device.endpoint, keys: device.keys },
          body,
          { TTL: 3600, urgency: "high" },
        );
        sent++;
      } catch (err) {
        const statusCode = (err as { statusCode?: number })?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          deadEndpoints.add(device.endpoint);
        } else {
          failed++;
          console.warn(`push: send failed for ${uid} (${statusCode || "unknown"})`);
        }
      }
    }),
  );

  if (deadEndpoints.size > 0) {
    const store = pushStore();
    const remaining = record.devices.filter((d) => !deadEndpoints.has(d.endpoint));
    if (remaining.length) {
      await store.setJSON(`subs/${uid}.json`, { ...record, updatedAt: new Date().toISOString(), devices: remaining });
    } else {
      await store.delete(`subs/${uid}.json`);
    }
  }

  return { sent, failed, pruned: deadEndpoints.size };
}

export async function getReminderLog(season: number): Promise<ReminderLogEntry[]> {
  const store = pushStore();
  const data = (await store.get(`log/${season}.json`, { type: "json" })) as ReminderLogEntry[] | null;
  return Array.isArray(data) ? data : [];
}

export async function appendReminderLog(season: number, entry: ReminderLogEntry): Promise<ReminderLogEntry[]> {
  const store = pushStore();
  const existing = await getReminderLog(season);
  const next = [entry, ...existing].slice(0, MAX_LOG_ENTRIES);
  await store.setJSON(`log/${season}.json`, next);
  return next;
}

export async function hasSentWindow(season: number, week: number, windowKey: string): Promise<boolean> {
  const store = pushStore();
  const existing = await store.get(`sent/${season}/w${week}/${windowKey}.json`, { type: "json" });
  return !!existing;
}

export async function markSentWindow(season: number, week: number, windowKey: string, meta: Record<string, unknown>) {
  const store = pushStore();
  await store.setJSON(`sent/${season}/w${week}/${windowKey}.json`, { at: new Date().toISOString(), ...meta });
}

// Pure kickoff window detector (exported for direct Node testing):
//  - "opener": TNF, Wed opener, or Thanksgiving early game (>12h before main Sunday slate)
//  - "sunday": Sunday main slate, 90–180m before kickoff (~10–11 AM ET)
//  - "lastcall": Sunday main slate, 15–90m before kickoff (~12 PM ET)
// Sunday UTC hours >= 15 skips 9:30 AM ET London games so US friends aren't woken up at 4 AM PT.
export function computeReminderWindow(events: EspnEvent[], nowMs: number = Date.now()): ReminderWindow | null {
  const HOUR = 3_600_000;
  const MIN = 60_000;

  const timed = (events || [])
    .map((e) => ({ e, ms: e?.date ? Date.parse(e.date) : NaN }))
    .filter((x) => Number.isFinite(x.ms))
    .sort((a, b) => a.ms - b.ms);
  if (!timed.length) return null;

  const hasUnlocked = timed.some(({ e, ms }) => {
    const state = e.status?.type?.state;
    return (!state || state === "pre") && ms > nowMs;
  });
  if (!hasUnlocked) return null;

  const firstKickoff = timed[0].ms;
  const mainSunday = timed.find(({ ms }) => {
    const d = new Date(ms);
    return d.getUTCDay() === 0 && d.getUTCHours() >= 15;
  });
  const mainSundayKickoff = mainSunday ? mainSunday.ms : null;

  if (mainSundayKickoff === null || mainSundayKickoff - firstKickoff > 12 * HOUR) {
    const diff = firstKickoff - nowMs;
    if (diff > 30 * MIN && diff <= 180 * MIN) {
      return { key: "opener", kickoffMs: firstKickoff, label: "first game" };
    }
  }

  if (mainSundayKickoff !== null) {
    const diff = mainSundayKickoff - nowMs;
    if (diff > 90 * MIN && diff <= 180 * MIN) {
      return { key: "sunday", kickoffMs: mainSundayKickoff, label: "Sunday games" };
    }
    if (diff > 15 * MIN && diff <= 90 * MIN) {
      return { key: "lastcall", kickoffMs: mainSundayKickoff, label: "Sunday kickoff" };
    }
  }

  return null;
}

type WeekResult = { winners: string[]; ties: string[]; losers: string[]; allDone: boolean };

async function getWeekResultsCached(season: number, week: number): Promise<WeekResult | null> {
  const store = pushStore();
  const key = `survivor-results/${season}/w${week}.json`;
  const cached = (await store.get(key, { type: "json" })) as WeekResult | null;
  if (cached?.allDone) return cached;

  try {
    const res = await fetch(
      `https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard?week=${week}&seasontype=2&dates=${season}`,
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { events?: EspnEvent[] };
    const events = data.events || [];
    const allDone = events.length > 0 && events.every((g) => g.status?.type?.state === "post");
    const winners: string[] = [];
    const ties: string[] = [];
    const losers: string[] = [];
    for (const g of events) {
      const comp = g.competitions?.[0]?.competitors || [];
      const win = comp.find((c) => c.winner === true)?.team?.abbreviation;
      if (win) {
        winners.push(win);
        for (const c of comp) {
          const abbr = c.team?.abbreviation;
          if (abbr && abbr !== win) losers.push(abbr);
        }
      } else if (g.status?.type?.state === "post") {
        // Tied game is final with no winner — ties survive in Survivor.
        for (const c of comp) {
          if (c.team?.abbreviation) ties.push(c.team.abbreviation);
        }
      }
    }
    const result: WeekResult = { winners, ties, losers, allDone };
    if (allDone) await store.setJSON(key, result);
    return result;
  } catch {
    return null;
  }
}

const sanitizeEmail = (email?: string) => (email ? email.replace(/\./g, "_") : "");

export async function computeMissingForWeek(
  season: number,
  week: number,
  events: EspnEvent[],
  accessToken: string,
): Promise<{
  players: MissingPlayer[];
  settings: Record<string, unknown>;
  missingWeekly: MissingPlayer[];
  missingSurvivor: MissingPlayer[];
}> {
  const [rawDocs, settings] = await Promise.all([
    fetchCollection(`picks_${season}`, accessToken),
    fetchDoc("config/settings", accessToken),
  ]);

  const allDocs = Object.entries(rawDocs).map(([id, data]) => ({ ...data, userId: String(data.userId || id) }));
  const isPh = (d: Record<string, unknown>) => String(d.userId || "").startsWith("guest_");
  const realEmails = new Set(
    allDocs.filter((d) => !isPh(d)).map((d) => String(d.email || "").toLowerCase().trim()).filter(Boolean),
  );
  const docs = allDocs.filter((d) => {
    if (!isPh(d)) return true;
    const target = String(d.placeholderFor || d.email || "").toLowerCase().trim();
    return !realEmails.has(target);
  });

  const nicknames = (settings.nicknames || {}) as Record<string, string>;
  const displayNameOf = (d: Record<string, unknown>) => {
    const email = String(d.email || "");
    const uid = String(d.userId || "");
    return (
      nicknames[sanitizeEmail(email)] ||
      nicknames[sanitizeEmail(email.toLowerCase().trim())] ||
      nicknames[sanitizeEmail(uid)] ||
      nicknames[uid] ||
      String(d.userName || email || "Player")
    );
  };

  const pastResults: Record<number, WeekResult | null> = {};
  const hasSurvivorPlayers = docs.some((d) => d.survivor_optIn === true && !d[`survivor_week${week}`]);
  if (hasSurvivorPlayers && week > 1) {
    await Promise.all(
      Array.from({ length: week - 1 }, (_, i) => i + 1).map(async (w) => {
        pastResults[w] = await getWeekResultsCached(season, w);
      }),
    );
  }

  const nowMs = Date.now();
  const allCurrentLocked =
    events.length > 0 &&
    events.every((e) => {
      const state = e.status?.type?.state;
      if (state && state !== "pre") return true;
      return e.date ? Date.parse(e.date) <= nowMs : false;
    });

  const isSurvivorAlive = (d: Record<string, unknown>) => {
    if (d.survivor_optIn !== true) return false;
    for (let w = 1; w < week; w++) {
      const pick = d[`survivor_week${w}`] as string | undefined;
      if (!pick) return false;
      const res = pastResults[w];
      if (!res) continue;
      if (res.losers.includes(pick)) return false;
      if (res.allDone && !res.winners.includes(pick) && !res.ties.includes(pick)) return false;
    }
    if (!d[`survivor_week${week}`] && allCurrentLocked) return false;
    return true;
  };

  const players: MissingPlayer[] = docs.map((d) => {
    const weekPicks = d[`week${week}`];
    const hasWeekly = !!weekPicks && typeof weekPicks === "object" && Object.keys(weekPicks as Record<string, unknown>).length > 0;
    const missingSurvivor = isSurvivorAlive(d) && !d[`survivor_week${week}`];
    return {
      uid: String(d.userId || ""),
      email: String(d.email || "").toLowerCase().trim(),
      name: displayNameOf(d),
      confirmed: d.confirmed === true,
      missingWeekly: !hasWeekly,
      missingSurvivor,
    };
  });

  return {
    players,
    settings,
    missingWeekly: players.filter((p) => p.missingWeekly),
    missingSurvivor: players.filter((p) => p.missingSurvivor),
  };
}
