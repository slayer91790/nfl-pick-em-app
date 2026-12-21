// 🔔 /api/push — Player push subscription management + admin manual reminders.
import type { Context, Config } from "@netlify/functions";
import { CURRENT_SEASON, bearer, isAdmin, readServiceAccount } from "../lib/backup.mts";
import { isMember } from "../lib/booth.mts";
import {
  APP_URL,
  getVapidConfig,
  isPushConfigured,
  lookupFirebaseUser,
  getUserSub,
  isValidPushSubscription,
  saveUserSub,
  removeUserSub,
  listAllSubs,
  sendPushToUser,
  getReminderLog,
  appendReminderLog,
  type UserSubRecord,
} from "../lib/push.mts";

const json = (data: unknown, status = 200) => Response.json(data, { status });

type RemindTarget = {
  uid?: string;
  email?: string;
  name?: string;
  missingWeekly?: boolean;
  missingSurvivor?: boolean;
};

export default async (req: Request, _context: Context) => {
  const token = bearer(req);
  if (!token) return json({ error: "Sign in first" }, 401);

  const authUser = await lookupFirebaseUser(token);
  if (!authUser) return json({ error: "Invalid session — sign in again" }, 401);

  const url = new URL(req.url);

  if (req.method === "GET") {
    if (!(await isMember(token, CURRENT_SEASON))) return json({ error: "Not on the league roster" }, 403);
    const cfg = getVapidConfig();
    const mySub = await getUserSub(authUser.uid);
    const base = {
      configured: !!cfg,
      vapidPublicKey: cfg?.publicKey || null,
      subscribed: !!(mySub && mySub.devices.length > 0),
      deviceCount: mySub?.devices.length || 0,
    };

    if (url.searchParams.get("scope") === "admin") {
      if (!(await isAdmin(token))) return json({ error: "Admins only" }, 403);
      const [subs, recentLog] = await Promise.all([listAllSubs(), getReminderLog(CURRENT_SEASON)]);
      return json({
        ...base,
        cronReady: !!cfg && !!readServiceAccount(),
        subscribers: subs.map((s) => ({
          uid: s.uid,
          email: s.email,
          deviceCount: s.devices.length,
          updatedAt: s.updatedAt,
        })),
        recentLog,
      });
    }

    return json(base);
  }

  if (req.method === "POST") {
    const raw = await req.text();
    if (raw.length > 100_000) return json({ error: "Payload too large" }, 413);
    let body: Record<string, unknown> = {};
    try {
      body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }

    const action = String(body.action || "");

    if (action === "subscribe") {
      if (!(await isMember(token, CURRENT_SEASON))) return json({ error: "Not on the league roster" }, 403);
      if (!isValidPushSubscription(body.subscription)) return json({ error: "Invalid push subscription" }, 400);
      const saved = await saveUserSub(
        authUser.uid,
        authUser.email,
        body.subscription,
        req.headers.get("user-agent") || undefined,
      );
      return json({ ok: true, subscribed: true, deviceCount: saved.devices.length });
    }

    if (action === "unsubscribe") {
      if (!(await isMember(token, CURRENT_SEASON))) return json({ error: "Not on the league roster" }, 403);
      const endpoint = typeof body.endpoint === "string" ? body.endpoint : undefined;
      const updated = await removeUserSub(authUser.uid, endpoint);
      const count = updated?.devices.length || 0;
      return json({ ok: true, subscribed: count > 0, deviceCount: count });
    }

    if (action === "test") {
      if (!(await isMember(token, CURRENT_SEASON))) return json({ error: "Not on the league roster" }, 403);
      if (!isPushConfigured()) return json({ error: "Push notifications are not configured yet (add VAPID keys in Netlify)." }, 503);
      const result = await sendPushToUser(authUser.uid, {
        title: "🏈 Pick 'Em Pro Reminders Active",
        body: "You're all set! You'll get alerts before kickoff if your picks aren't in.",
        url: "/?tab=picks",
        tag: "pickem-test",
      });
      if (result.sent === 0) {
        return json({ ok: false, error: "No active device received the test push — try turning reminders off and back on.", ...result }, 400);
      }
      return json({ ok: true, ...result });
    }

    if (action === "remind") {
      if (!(await isAdmin(token))) return json({ error: "Admins only" }, 403);
      if (!isPushConfigured()) return json({ error: "Push notifications are not configured yet (add VAPID keys in Netlify)." }, 503);

      const week = Number.isInteger(body.week) ? Number(body.week) : 1;
      const customMessage = typeof body.message === "string" ? body.message.trim().slice(0, 400) : "";
      const targets = Array.isArray(body.targets) ? (body.targets.slice(0, 60) as RemindTarget[]) : [];
      if (!targets.length) return json({ error: "No target players provided" }, 400);

      const allSubs = await listAllSubs();
      const byUid = new Map<string, UserSubRecord>(allSubs.map((s) => [s.uid, s]));
      const byEmail = new Map<string, UserSubRecord>(allSubs.map((s) => [s.email.toLowerCase().trim(), s]));

      const seenSubs = new Set<string>();
      let sent = 0;
      let failed = 0;
      let pruned = 0;
      let reachedCount = 0;
      let noPushCount = 0;

      for (const t of targets) {
        const sub =
          (t.uid ? byUid.get(t.uid) : undefined) ||
          (t.email ? byEmail.get(t.email.toLowerCase().trim()) : undefined);
        if (!sub) {
          noPushCount++;
          continue;
        }
        if (seenSubs.has(sub.uid)) continue;
        seenSubs.add(sub.uid);

        const needW = !!t.missingWeekly;
        const needS = !!t.missingSurvivor;
        const title =
          needW && needS
            ? `🚨 Week ${week} & Survivor Picks Needed!`
            : needS
              ? `🛡️ Week ${week} Survivor Pick Needed!`
              : `🏈 Week ${week} Picks Reminder`;
        const defaultBody =
          needW && needS
            ? `You haven't locked in your Week ${week} or Survivor pick yet — tap to submit before kickoff!`
            : needS
              ? `Your Week ${week} Survivor pick isn't in yet — miss a week and you're out!`
              : `Your Week ${week} picks aren't in yet — tap to lock them in before kickoff!`;
        const targetTab = needS && !needW ? "survivor" : "picks";
        const bodyText = customMessage ? customMessage.replace(new RegExp(`${APP_URL}\\S*`, "gi"), "").replace(/\s{2,}/g, " ").trim() : defaultBody;

        const r = await sendPushToUser(
          sub.uid,
          {
            title,
            body: bodyText || defaultBody,
            url: `/?tab=${targetTab}`,
            tag: `pickem-manual-w${week}`,
          },
          sub,
        );
        sent += r.sent;
        failed += r.failed;
        pruned += r.pruned;
        if (r.sent > 0) reachedCount++;
      }

      await appendReminderLog(CURRENT_SEASON, {
        at: new Date().toISOString(),
        week,
        trigger: "manual",
        by: authUser.email,
        targetCount: targets.length,
        reachedCount,
        sent,
        failed,
        pruned,
        ...(customMessage ? { message: customMessage.slice(0, 140) } : {}),
      });

      return json({ ok: true, sent, failed, pruned, reachedCount, noPushCount });
    }

    return json({ error: "Unknown action" }, 400);
  }

  return json({ error: "Method not allowed" }, 405);
};

export const config: Config = { path: "/api/push" };
