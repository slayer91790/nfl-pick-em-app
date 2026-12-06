// ⏰ Scheduled cloud backup — snapshots Firestore into Netlify Blobs twice a week:
//   • Sunday 21:30 UTC (1:30 PM PT / 4:30 PM ET) — after Sunday afternoon picks lock
//   • Tuesday 21:30 UTC (1:30 PM PT / 4:30 PM ET) — after Monday Night Football wraps
// Requires Netlify env var FIREBASE_SERVICE_ACCOUNT (Firebase service account JSON).
import type { Config } from "@netlify/functions";
import { CURRENT_SEASON, getServiceAccountToken, exportSeasonFromFirestore, saveCloudBackup } from "../lib/backup.mts";

export default async () => {
  const token = await getServiceAccountToken();
  if (!token) {
    console.warn("backup-scheduled: FIREBASE_SERVICE_ACCOUNT is not configured; skipping scheduled snapshot.");
    return;
  }
  try {
    const backup = await exportSeasonFromFirestore(CURRENT_SEASON, token, "scheduled");
    const saved = await saveCloudBackup(backup, "scheduled");
    console.log(`backup-scheduled: saved ${saved.key} (${saved.playerCount} players)`);
  } catch (e) {
    console.error("backup-scheduled: failed", e);
  }
};

export const config: Config = {
  schedule: "30 21 * * 0,2",
};
