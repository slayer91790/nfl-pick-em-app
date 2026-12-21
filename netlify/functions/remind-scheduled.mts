// ⏰ Scheduled pick-reminder push job — runs at the top of every hour Wed–Sun.
// Fires automatically during opener (TNF/Wed/Thanksgiving), Sunday morning, and
// Sunday last-call windows, deduped per week/window in Netlify Blobs.
// Requires Netlify env vars: VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY, FIREBASE_SERVICE_ACCOUNT.
import type { Config } from "@netlify/functions";
import { CURRENT_SEASON, getServiceAccountToken } from "../lib/backup.mts";
import {
  FOUNDER_ADMIN_EMAILS,
  isPushConfigured,
  listAllSubs,
  sendPushToUser,
  computeReminderWindow,
  hasSentWindow,
  markSentWindow,
  computeMissingForWeek,
  appendReminderLog,
  type EspnEvent,
  type UserSubRecord,
} from "../lib/push.mts";

export default async () => {
  if (!isPushConfigured()) {
    console.warn("remind-scheduled: VAPID keys are not configured; skipping.");
    return;
  }
  const saToken = await getServiceAccountToken();
  if (!saToken) {
    console.warn("remind-scheduled: FIREBASE_SERVICE_ACCOUNT is not configured; skipping.");
    return;
  }

  try {
    const res = await fetch("https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard");
    if (!res.ok) {
      console.warn(`remind-scheduled: ESPN scoreboard HTTP ${res.status}`);
      return;
    }
    const data = (await res.json()) as {
      season?: { type?: number; year?: number };
      week?: { number?: number };
      events?: EspnEvent[];
    };
    const week = Number(data?.week?.number);
    if (data?.season?.type !== 2 || Number(data?.season?.year) !== CURRENT_SEASON || week < 1 || week > 18) {
      return;
    }

    const events = data.events || [];
    const win = computeReminderWindow(events, Date.now());
    if (!win) return;

    if (await hasSentWindow(CURRENT_SEASON, week, win.key)) return;

    const [{ players, settings }, allSubs] = await Promise.all([
      computeMissingForWeek(CURRENT_SEASON, week, events, saToken),
      listAllSubs(),
    ]);
    if (!allSubs.length) {
      await markSentWindow(CURRENT_SEASON, week, win.key, { skipped: "no-subscribers" });
      return;
    }

    const byUid = new Map<string, UserSubRecord>(allSubs.map((s) => [s.uid, s]));
    const byEmail = new Map<string, UserSubRecord>(allSubs.map((s) => [s.email.toLowerCase().trim(), s]));

    // If any players are marked confirmed for the season, target confirmed roster; otherwise all players.
    const hasConfirmed = players.some((p) => p.confirmed);
    const activePlayers = hasConfirmed ? players.filter((p) => p.confirmed) : players;
    const missingPlayers = activePlayers.filter((p) => p.missingWeekly || p.missingSurvivor);

    const minsLeft = Math.max(1, Math.round((win.kickoffMs - Date.now()) / 60_000));
    const leftText = minsLeft >= 90 ? `${Math.round(minsLeft / 60)}h` : `${minsLeft}m`;
    const isUrgent = win.key === "lastcall";

    let sent = 0;
    let failed = 0;
    let pruned = 0;
    let reachedCount = 0;
    const notifiedSubs = new Set<string>();

    for (const p of missingPlayers) {
      const sub = byUid.get(p.uid) || (p.email ? byEmail.get(p.email) : undefined);
      if (!sub || notifiedSubs.has(sub.uid)) continue;
      notifiedSubs.add(sub.uid);

      const title = isUrgent
        ? p.missingWeekly && p.missingSurvivor
          ? `🚨 Last Call! Week ${week} & Survivor`
          : p.missingSurvivor
            ? `🚨 Last Call! Week ${week} Survivor`
            : `🚨 Last Call! Week ${week} Picks`
        : p.missingWeekly && p.missingSurvivor
          ? `⏰ Week ${week} Picks & Survivor Due`
          : p.missingSurvivor
            ? `🛡️ Week ${week} Survivor Pick Due`
            : `🏈 Week ${week} Picks Reminder`;

      const what =
        p.missingWeekly && p.missingSurvivor
          ? "weekly picks & Survivor pick"
          : p.missingSurvivor
            ? "Survivor pick (miss a week and you're out!)"
            : `Week ${week} picks`;

      const body = `${win.label[0].toUpperCase()}${win.label.slice(1)} kick off in ~${leftText} — lock in your ${what} now!`;
      const tab = p.missingSurvivor && !p.missingWeekly ? "survivor" : "picks";

      const r = await sendPushToUser(
        sub.uid,
        { title, body, url: `/?tab=${tab}`, tag: `pickem-${win.key}-w${week}` },
        sub,
      );
      sent += r.sent;
      failed += r.failed;
      pruned += r.pruned;
      if (r.sent > 0) reachedCount++;
    }

    // Send an admin summary alert whenever at least one player is missing picks.
    if (missingPlayers.length > 0) {
      const extraAdmins = Array.isArray(settings.adminEmails)
        ? (settings.adminEmails as unknown[]).map((e) => String(e).toLowerCase().trim())
        : [];
      const adminEmailSet = new Set([...FOUNDER_ADMIN_EMAILS, ...extraAdmins]);
      const names = missingPlayers.slice(0, 5).map((p) => p.name).join(", ");
      const more = missingPlayers.length > 5 ? ` +${missingPlayers.length - 5} more` : "";
      for (const sub of allSubs) {
        if (!adminEmailSet.has(sub.email.toLowerCase().trim())) continue;
        const r = await sendPushToUser(
          sub.uid,
          {
            title: `👑 ${missingPlayers.length} Missing Week ${week} Picks`,
            body: `${names}${more} haven't submitted before ${win.label} (~${leftText}). Tap to nudge them.`,
            url: "/?tab=admin",
            tag: `pickem-admin-${win.key}-w${week}`,
          },
          sub,
        );
        sent += r.sent;
        failed += r.failed;
        pruned += r.pruned;
      }
    }

    await markSentWindow(CURRENT_SEASON, week, win.key, {
      targetCount: missingPlayers.length,
      reachedCount,
      sent,
      failed,
      pruned,
    });
    await appendReminderLog(CURRENT_SEASON, {
      at: new Date().toISOString(),
      week,
      trigger: win.key,
      targetCount: missingPlayers.length,
      reachedCount,
      sent,
      failed,
      pruned,
    });
    console.log(
      `remind-scheduled: w${week}/${win.key} missing=${missingPlayers.length} reached=${reachedCount} sent=${sent}`,
    );
  } catch (e) {
    console.error("remind-scheduled: failed", e);
  }
};

export const config: Config = {
  schedule: "0 * * * 0,3,4,5,6",
};
