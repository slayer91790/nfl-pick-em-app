// 💾 /api/backups — Admin-only cloud backup listing, download, and manual/finalize save.
import type { Context, Config } from "@netlify/functions";
import {
  CURRENT_SEASON,
  backupStore,
  bearer,
  isAdmin,
  readServiceAccount,
  getServiceAccountToken,
  exportSeasonFromFirestore,
  isValidBackup,
  saveCloudBackup,
  listCloudBackups,
  type BackupSource,
} from "../lib/backup.mts";

const json = (data: unknown, status = 200) => Response.json(data, { status });
const validSeason = (s: unknown) => /^20\d\d$/.test(String(s));

export default async (req: Request, _context: Context) => {
  const token = bearer(req);
  if (!token) return json({ error: "Sign in first" }, 401);
  if (!(await isAdmin(token))) return json({ error: "Admins only" }, 403);

  const url = new URL(req.url);

  if (req.method === "GET") {
    const seasonParam = url.searchParams.get("season") || String(CURRENT_SEASON);
    if (!validSeason(seasonParam)) return json({ error: "Invalid season" }, 400);
    const season = Number(seasonParam);
    const key = url.searchParams.get("key");

    if (key) {
      if (!key.startsWith(`${season}/`) || key.includes("..")) return json({ error: "Invalid backup key" }, 400);
      const snapshot = await backupStore().get(key, { type: "json" });
      if (!snapshot) return json({ error: "Snapshot not found" }, 404);
      return json(snapshot);
    }

    const items = await listCloudBackups(season);
    return json({ cronConfigured: !!readServiceAccount(), items });
  }

  if (req.method === "POST") {
    const raw = await req.text();
    if (raw.length > 5_000_000) return json({ error: "Payload too large" }, 413);
    let body: { season?: number; source?: BackupSource; backup?: unknown } = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }

    const season = validSeason(body.season) ? Number(body.season) : CURRENT_SEASON;
    const source: BackupSource = body.source === "finalize" ? "finalize" : "admin";

    // Prefer a server-side Firestore export when FIREBASE_SERVICE_ACCOUNT is configured
    // and no explicit snapshot payload was supplied; otherwise store the admin client's snapshot.
    if (!body.backup) {
      const saToken = await getServiceAccountToken();
      if (!saToken) return json({ error: "No backup payload provided and FIREBASE_SERVICE_ACCOUNT is not set" }, 400);
      const exported = await exportSeasonFromFirestore(season, saToken, source);
      const saved = await saveCloudBackup(exported, source);
      return json(saved);
    }

    if (!isValidBackup(body.backup, season)) return json({ error: "Invalid backup snapshot" }, 400);
    const saved = await saveCloudBackup(body.backup, source);
    return json(saved);
  }

  return json({ error: "Method not allowed" }, 405);
};

export const config: Config = { path: "/api/backups" };
