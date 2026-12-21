// 💾 CLOUD BACKUPS — shared by backup-scheduled (cron) and backups (admin API).
// Kept outside netlify/functions so it isn't deployed as its own public endpoint.
import { getStore, getDeployStore } from "@netlify/blobs";

export const FIREBASE_PROJECT = "nfl-pick-em-2025";
export const CURRENT_SEASON = 2026; // keep in sync with SEASON in src/App.jsx
export const MAX_CLOUD_BACKUPS = 40; // ~20 weeks of twice-weekly snapshots per season

const FIRESTORE_BASE = `https://firestore.googleapis.com/v1/projects/${FIREBASE_PROJECT}/databases/(default)/documents`;

export type BackupSource = "scheduled" | "finalize" | "admin";

export type BackupPayload = {
  app: "pickempro";
  season: number;
  exportedAt: string;
  source?: BackupSource;
  collections: Record<string, Record<string, unknown>>;
};

export function backupStore() {
  return Netlify.context?.deploy?.context === "production" ? getStore("backups") : getDeployStore("backups");
}

export const bearer = (req: Request) => req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") || "";

// Verify league admin via Firestore's own rules: config/private is admin-only
// (200 if present, 404 if not yet created; non-admins always get 401/403).
export async function isAdmin(idToken: string): Promise<boolean> {
  if (!idToken) return false;
  const res = await fetch(`${FIRESTORE_BASE}/config/private`, {
    headers: { Authorization: `Bearer ${idToken}` },
  });
  return res.status === 200 || res.status === 404;
}

type ServiceAccount = { client_email: string; private_key: string; project_id?: string };

export function readServiceAccount(): ServiceAccount | null {
  const raw = Netlify.env.get("FIREBASE_SERVICE_ACCOUNT")?.trim();
  if (!raw) return null;
  try {
    const jsonText = raw.startsWith("{") ? raw : Buffer.from(raw, "base64").toString("utf8");
    const parsed = JSON.parse(jsonText);
    if (!parsed?.client_email || !parsed?.private_key) return null;
    return parsed as ServiceAccount;
  } catch (e) {
    console.error("backup: invalid FIREBASE_SERVICE_ACCOUNT JSON", e);
    return null;
  }
}

// Mint a short-lived Google OAuth2 access token from FIREBASE_SERVICE_ACCOUNT
// using Web Crypto (zero extra npm dependencies).
export async function getServiceAccountToken(): Promise<string | null> {
  const sa = readServiceAccount();
  if (!sa) return null;

  const pem = sa.private_key.replace(/\\n/g, "\n");
  const body = pem
    .replace(/-----BEGIN [A-Z ]+-----/g, "")
    .replace(/-----END [A-Z ]+-----/g, "")
    .replace(/\s+/g, "");
  const der = Buffer.from(body, "base64");

  const key = await crypto.subtle.importKey(
    "pkcs8",
    der,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );

  const now = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(
    JSON.stringify({
      iss: sa.client_email,
      scope: "https://www.googleapis.com/auth/datastore",
      aud: "https://oauth2.googleapis.com/token",
      iat: now,
      exp: now + 300,
    }),
  ).toString("base64url");

  const signingInput = `${header}.${payload}`;
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(signingInput));
  const assertion = `${signingInput}.${Buffer.from(sig).toString("base64url")}`;

  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!res.ok) {
    console.error("backup: token exchange failed", res.status, await res.text());
    return null;
  }
  const data = (await res.json()) as { access_token?: string };
  return data.access_token || null;
}

type FirestoreValue = {
  nullValue?: null;
  booleanValue?: boolean;
  integerValue?: string | number;
  doubleValue?: number;
  stringValue?: string;
  timestampValue?: string;
  arrayValue?: { values?: FirestoreValue[] };
  mapValue?: { fields?: Record<string, FirestoreValue> };
};

// Matches Firebase JS SDK's Timestamp.toJSON() shape so cloud & manual backups are identical.
export function parseFirestoreTimestamp(iso: string) {
  const fracMatch = iso.match(/\.(\d+)/);
  const nanoseconds = fracMatch ? Number(fracMatch[1].padEnd(9, "0").slice(0, 9)) : 0;
  const cleanIso = iso.replace(/\.\d+/, "");
  const seconds = Math.floor(Date.parse(cleanIso) / 1000);
  return { type: "firestore/timestamp/1.0", seconds, nanoseconds };
}

export function fromFirestoreValue(v: FirestoreValue): unknown {
  if ("nullValue" in v) return null;
  if ("booleanValue" in v) return Boolean(v.booleanValue);
  if ("integerValue" in v) return Number(v.integerValue);
  if ("doubleValue" in v) return Number(v.doubleValue);
  if ("stringValue" in v) return v.stringValue;
  if ("timestampValue" in v && v.timestampValue) return parseFirestoreTimestamp(v.timestampValue);
  if ("arrayValue" in v) return (v.arrayValue?.values || []).map(fromFirestoreValue);
  if ("mapValue" in v) return fromFirestoreFields(v.mapValue?.fields || {});
  return null;
}

export function fromFirestoreFields(fields: Record<string, FirestoreValue>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(fields)) out[k] = fromFirestoreValue(v);
  return out;
}

export async function fetchDoc(path: string, accessToken: string): Promise<Record<string, unknown>> {
  const res = await fetch(`${FIRESTORE_BASE}/${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (res.status === 404) return {};
  if (!res.ok) throw new Error(`Firestore read ${path} failed: ${res.status}`);
  const doc = (await res.json()) as { fields?: Record<string, FirestoreValue> };
  return fromFirestoreFields(doc.fields || {});
}

export async function fetchCollection(col: string, accessToken: string): Promise<Record<string, Record<string, unknown>>> {
  const out: Record<string, Record<string, unknown>> = {};
  let pageToken = "";
  do {
    const url = new URL(`${FIRESTORE_BASE}/${col}`);
    url.searchParams.set("pageSize", "300");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) throw new Error(`Firestore list ${col} failed: ${res.status}`);
    const data = (await res.json()) as {
      documents?: Array<{ name: string; fields?: Record<string, FirestoreValue> }>;
      nextPageToken?: string;
    };
    for (const d of data.documents || []) {
      const id = d.name.split("/").pop() || "";
      if (id) out[id] = fromFirestoreFields(d.fields || {});
    }
    pageToken = data.nextPageToken || "";
  } while (pageToken);
  return out;
}

export async function exportSeasonFromFirestore(
  season: number,
  accessToken: string,
  source: BackupSource = "scheduled",
): Promise<BackupPayload> {
  const picksCol = `picks_${season}`;
  const [players, settings, priv] = await Promise.all([
    fetchCollection(picksCol, accessToken),
    fetchDoc("config/settings", accessToken),
    fetchDoc("config/private", accessToken),
  ]);
  return {
    app: "pickempro",
    season,
    exportedAt: new Date().toISOString(),
    source,
    collections: {
      [picksCol]: players,
      "config/settings": settings,
      "config/private": priv,
    },
  };
}

export function isValidBackup(data: unknown, season: number): data is BackupPayload {
  if (!data || typeof data !== "object") return false;
  const b = data as Partial<BackupPayload>;
  if (b.app !== "pickempro" || Number(b.season) !== season) return false;
  if (!b.collections || typeof b.collections !== "object") return false;
  const players = b.collections[`picks_${season}`];
  return !!players && typeof players === "object" && !Array.isArray(players);
}

export async function saveCloudBackup(backup: BackupPayload, source: BackupSource) {
  const store = backupStore();
  const exportedAt = backup.exportedAt || new Date().toISOString();
  const safeTs = exportedAt.replace(/[:.]/g, "-");
  const key = `${backup.season}/${safeTs}-${source}.json`;
  const players = backup.collections[`picks_${backup.season}`] || {};
  const playerCount = Object.keys(players).length;
  const metadata = { exportedAt, source, season: backup.season, playerCount };

  await store.setJSON(key, { ...backup, exportedAt, source }, { metadata });

  // Retain the newest MAX_CLOUD_BACKUPS snapshots per season so Blobs stays bounded.
  const { blobs } = await store.list({ prefix: `${backup.season}/` });
  const sorted = [...blobs].sort((a, b) => b.key.localeCompare(a.key));
  if (sorted.length > MAX_CLOUD_BACKUPS) {
    await Promise.all(sorted.slice(MAX_CLOUD_BACKUPS).map(old => store.delete(old.key)));
  }

  return { key, ...metadata };
}

export async function listCloudBackups(season: number) {
  const store = backupStore();
  const { blobs } = await store.list({ prefix: `${season}/` });
  const items = await Promise.all(
    blobs
      .sort((a, b) => b.key.localeCompare(a.key))
      .slice(0, MAX_CLOUD_BACKUPS)
      .map(async b => {
        const meta = (await store.getMetadata(b.key))?.metadata as
          | { exportedAt?: string; source?: BackupSource; playerCount?: number }
          | undefined;
        return {
          key: b.key,
          exportedAt: meta?.exportedAt || "",
          source: meta?.source || "scheduled",
          playerCount: meta?.playerCount ?? null,
        };
      }),
  );
  return items;
}
