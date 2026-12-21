import React, { useState, useEffect, useRef, useMemo } from 'react';
import { signInWithGoogle, completeRedirectSignIn, db, auth } from './firebase';
import { getGameSlot, analyzeWeek, rangeLabel } from './recap';
import { doc, setDoc, collection, updateDoc, deleteField, deleteDoc, getDoc, getDocs, arrayUnion, arrayRemove, writeBatch, onSnapshot, serverTimestamp, Timestamp } from 'firebase/firestore';
import { onAuthStateChanged } from 'firebase/auth';

// --- SEASON CONFIGURATION ---
// 👉 To roll over to a new season, change SEASON below. Everything else
// (Firestore collection, week detection, archives) follows automatically.
const SEASON = 2026;
const PICKS_COLLECTION = `picks_${SEASON}`;
const ENTRY_FEE = 10;
const DOUBLE_FEE_WEEK = 12; // Thanksgiving "Double Gobble" week ($20) — Nov 26, 2026 is NFL Week 12; re-check each season!
const SURVIVOR_FEE = 20;    // 🛡️ Survivor Pool: optional, one-time entry for the whole season
const SEASON_POT_FEE = 20;  // 👑 Season Champ: one-time, most correct picks across the season wins
const SEASON_KICKOFF = new Date('2026-09-09T20:20:00-04:00'); // Week 1 opener; the 🚀 Kickoff tab shows until then

// Admins — keep in sync with the list in firestore.rules
const ADMIN_EMAILS = ["slayer91790@gmail.com", "antoniodanielvazquez@gmail.com"];

// Design preview: dev-only mock mode so the UI can be viewed without logging in.
// Run `npm run dev` and open http://localhost:5173/?preview  (stripped from prod builds)
const PREVIEW = import.meta.env.DEV && typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('preview');

// Add ?intro to any URL to replay the first-visit intro (video + welcome page)
const FORCE_INTRO = typeof window !== 'undefined' && new URLSearchParams(window.location.search).has('intro');
const INTRO_SEEN_KEY = `pep_intro_seen_${SEASON}`;
// Until one week before the season opener (Sept 9), the intro plays on EVERY visit;
// after this date, once per device.
const INTRO_EVERY_VISIT_UNTIL = new Date('2026-09-02T00:00:00');

// --- 2025 ARCHIVE (frozen history; ignored for other seasons) ---
const LEGACY_WEEKLY_WINNERS = SEASON === 2025 ? [
  { week: 3, winner: "Omar" }, { week: 4, winner: "Luis" }, { week: 5, winner: "Albert" },
  { week: 6, winner: "Roman" }, { week: 7, winner: "Albert" }, { week: 8, winner: "Albert" },
  { week: 9, winner: "Andy" }, { week: 10, winner: "Albert" }, { week: 11, winner: "Albert" },
  { week: 12, winner: "Albert Holguin" },
  { week: 13, winner: "Timothy Anguiano" }
] : [];

const OLD_WEEKS = SEASON === 2025 ? {
  3: { games: "BUF,MIN,PIT,PHI,TB,WSH,ATL,JAX,GB,IND,LAC,SEA,SF,CHI,KC,DET".split(",").map((w,i)=>({id:String(i), shortName:`G${i+1}`, winner:w})), picks: [] },
  10: { games: [{ id: '1', shortName: 'LV@DEN', winner: 'DEN', away: 'LV', home: 'DEN' },{ id: '2', shortName: 'ATL@IND', winner: 'IND', away: 'ATL', home: 'IND' },{ id: '3', shortName: 'BUF@MIA', winner: 'BUF', away: 'BUF', home: 'MIA' },{ id: '4', shortName: 'BAL@MIN', winner: 'BAL', away: 'BAL', home: 'MIN' },{ id: '5', shortName: 'CLE@NYJ', winner: 'CLE', away: 'CLE', home: 'NYJ' },{ id: '6', shortName: 'NE@TB', winner: 'NE', away: 'NE', home: 'TB' },{ id: '7', shortName: 'NO@CAR', winner: 'NO', away: 'NO', home: 'CAR' },{ id: '8', shortName: 'JAX@HOU', winner: 'JAX', away: 'JAX', home: 'HOU' },{ id: '9', shortName: 'NYG@CHI', winner: 'NYG', away: 'NYG', home: 'CHI' },{ id: '10', shortName: 'ARI@SEA', winner: 'ARI', away: 'ARI', home: 'SEA' },{ id: '11', shortName: 'LAR@SF', winner: 'LAR', away: 'LAR', home: 'SF' },{ id: '12', shortName: 'DET@WSH', winner: 'DET', away: 'DET', home: 'WSH' },{ id: '13', shortName: 'PIT@LAC', winner: 'PIT', away: 'PIT', home: 'LAC' },{ id: '14', shortName: 'PHI@GB', winner: 'PHI', away: 'PHI', home: 'GB' }], picks: [] }
} : {};

// 🔊 SOUNDS
const FUNNY_SOUND_FILES = ['/funny.mp3', '/ack.mp3', '/huh.mp3', '/fart.mp3', '/baddecision.mp3', '/hailmary.mp3'];

const isAdminEmail = (email) => !!email && ADMIN_EMAILS.some(e => e.toLowerCase() === email.toLowerCase());
const sanitizeEmail = (email) => email ? email.replace(/\./g, '_') : "";

// 🌐 Same-origin ESPN fetch (via Netlify _redirects / Vite proxy) with direct fallback,
// so adblockers & tracker shields blocking site.api.espn.com don't blank out the games.
const espnJson = async (path) => {
  try {
    const res = await fetch(`/api/espn/${path}`);
    if (res.ok && (res.headers.get('content-type') || '').includes('json')) return await res.json();
  } catch { /* fall back to direct ESPN URL */ }
  const direct = await fetch(`https://site.api.espn.com/apis/site/v2/sports/football/nfl/${path}`);
  if (!direct.ok) throw new Error(`ESPN HTTP ${direct.status}`);
  return await direct.json();
};

// 🔔 Notifications, PWA & SMS helpers
const APP_URL = 'https://pickempro.netlify.app';
const VALID_TABS = ['kickoff', 'dashboard', 'picks', 'matrix', 'survivor', 'winners', 'admin'];
const PUSH_DISMISSED_KEY = 'pep_push_dismissed';
const urlBase64ToUint8Array = (base64) => {
  const pad = '='.repeat((4 - (base64.length % 4)) % 4);
  const raw = atob((base64 + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
};
const formatCountdown = (ms) => {
  if (ms === null || ms === undefined || ms <= 0) return 'now';
  const totalMin = Math.floor(ms / 60000);
  if (totalMin < 1) return '< 1m';
  if (totalMin < 60) return `${totalMin}m`;
  const totalHr = Math.floor(totalMin / 60);
  if (totalHr < 24) return `${totalHr}h ${totalMin % 60}m`;
  return `${Math.floor(totalHr / 24)}d ${totalHr % 24}h`;
};
const isIosDevice = () => typeof navigator !== 'undefined' && (/iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1));
const isStandalonePwa = () => typeof window !== 'undefined' && (window.matchMedia?.('(display-mode: standalone)').matches || window.navigator?.standalone === true);
const normalizeSmsPhone = (raw) => {
  const s = String(raw || '').trim();
  const hasPlus = s.startsWith('+');
  const digits = s.replace(/\D/g, '');
  return digits ? `${hasPlus ? '+' : ''}${digits}` : '';
};
const buildSmsHref = (phones, body, ios = isIosDevice()) => {
  const list = [...new Set((phones || []).map(normalizeSmsPhone).filter(Boolean))];
  if (!list.length) return null;
  const sep = ios ? '&' : '?';
  return `sms:${list.join(',')}${sep}body=${encodeURIComponent(body || '')}`;
};

// Rehydrate serialized Firestore Timestamps when restoring a JSON backup so
// server-side rules (like survivor_week*_lockAt comparisons) keep working.
const reviveTimestamps = (val) => {
  if (!val || typeof val !== 'object') return val;
  if (Array.isArray(val)) return val.map(reviveTimestamps);
  if (val.type === 'firestore/timestamp/1.0' && typeof val.seconds === 'number') {
    return new Timestamp(val.seconds, val.nanoseconds || 0);
  }
  if (typeof val.seconds === 'number' && typeof val.nanoseconds === 'number' && Object.keys(val).length === 2) {
    return new Timestamp(val.seconds, val.nanoseconds);
  }
  return Object.fromEntries(Object.entries(val).map(([k, v]) => [k, reviveTimestamps(v)]));
};

// 🕐 Broadcast window badge: TNF / Sun AM / Sun PM / SNF / MNF
const SlotChip = ({ game, block = false }) => {
  const slot = getGameSlot(game);
  if (!slot) return null;
  return <span className={`slot-chip slot-${slot.key}`} style={block ? { display: 'inline-block', marginBottom: '4px' } : { marginRight: '8px' }}>{slot.label}</span>;
};

const Avatar = ({ src, name, size = 38 }) => src
  ? <img src={src} alt="" referrerPolicy="no-referrer" className="avatar" style={{ width: size, height: size }} />
  : <div className="avatar-fallback" style={{ width: size, height: size }}>{(name || '?').split(' ').map(w => w[0]).filter(Boolean).slice(0, 2).join('').toUpperCase()}</div>;

// 🎉 Hand-rolled confetti burst: 14 CSS particles fanned out via custom properties
const CONFETTI_COLORS = ['#00e589', '#ffc94d', '#4f8cff', '#ff5c6c', '#ffffff'];
const ConfettiBurst = () => (
  <span className="confetti-burst" aria-hidden="true">
    {Array.from({ length: 14 }, (_, i) => {
      const angle = (i / 14) * 2 * Math.PI;
      const dist = 42 + (i % 3) * 24;
      return <i key={i} style={{
        '--dx': `${Math.round(Math.cos(angle) * dist)}px`,
        '--dy': `${Math.round(Math.sin(angle) * dist - 34)}px`,
        background: CONFETTI_COLORS[i % CONFETTI_COLORS.length],
        animationDelay: `${(i % 4) * 45}ms`
      }} />;
    })}
  </span>
);

function App() {
  const [user, setUser] = useState(null);
  const [allowed, setAllowed] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);

  const [games, setGames] = useState([]);
  const [news, setNews] = useState([]);
  const [leadersRaw, setLeadersRaw] = useState([]);
  // Display list: a roster-spot placeholder is hidden once its person has a real account
  const leaders = useMemo(() => {
    const isPh = (l) => String(l.userId).startsWith('guest_');
    const realEmails = new Set(leadersRaw.filter(l => !isPh(l)).map(l => (l.email || '').toLowerCase()));
    return leadersRaw.filter(l => !(isPh(l) && realEmails.has((l.placeholderFor || l.email || '').toLowerCase())));
  }, [leadersRaw]);
  const [currentWeek, setCurrentWeek] = useState(1);
  const [liveNflWeek, setLiveNflWeek] = useState(null);
  const [view, setView] = useState(() => {
    if (typeof window !== 'undefined') {
      const t = new URLSearchParams(window.location.search).get('tab');
      if (t && VALID_TABS.includes(t)) return t;
    }
    return new Date() < SEASON_KICKOFF ? 'kickoff' : 'dashboard';
  });

  const [picks, setPicks] = useState({});
  const [tiebreaker, setTiebreaker] = useState("");
  const [hasSubmitted, setHasSubmitted] = useState(false);

  const [guestList, setGuestList] = useState([]);
  const [adminEmails, setAdminEmails] = useState([]); // extra admins managed in-app (founders are hardcoded)
  const [adminTab, setAdminTab] = useState('overview');
  const [nicknames, setNicknames] = useState({});
  const [phoneNumbers, setPhoneNumbers] = useState({}); // admin-only (config/private)
  const [databaseWinners, setDatabaseWinners] = useState({});
  const [picksVisible, setPicksVisible] = useState(false);
  const [powerScores, setPowerScores] = useState({});   // ⚡ finalized odds-weighted scores per week (config)
  const [pastResults, setPastResults] = useState({});   // 🛡️ { week: { winners:[], ties:[], losers:[], allDone:bool } } for Survivor

  const [newEmailInput, setNewEmailInput] = useState("");
  const [newNicknameInput, setNewNicknameInput] = useState("");
  const [newPhoneInput, setNewPhoneInput] = useState("");
  const [selectedPaidUsers, setSelectedPaidUsers] = useState([]);

  const [adminTargetUser, setAdminTargetUser] = useState(null);
  const [adminTargetPicks, setAdminTargetPicks] = useState({});
  const [adminTargetTiebreaker, setAdminTargetTiebreaker] = useState("");
  const [adminProfileEmail, setAdminProfileEmail] = useState("");
  const [adminProfilePhone, setAdminProfilePhone] = useState("");
  const [adminProfileName, setAdminProfileName] = useState("");

  const [skullPop, setSkullPop] = useState(null); // 💀 { gameId, side } — synced to the underdog sound
  const skullTimerRef = useRef(null);
  const [introStage, setIntroStage] = useState(null); // 🎬 null | 'video' | 'welcome' (first visit of the season)
  const [introMuted, setIntroMuted] = useState(true);
  const introVideoRef = useRef(null);
  const [rowFx, setRowFx] = useState({});         // 🎉 { userId: 'confetti' | 'shake' } when a game goes final
  const prevWinnersRef = useRef({});              // last-seen winner per game id, to spot newly-final games
  const rowFxTimerRef = useRef(null);
  const [weekScores, setWeekScores] = useState({}); // config: finalized correct-counts per week (feeds XP)
  const standingRowRefs = useRef(new Map());      // 🏁 FLIP rank-swap animation on the standings
  const prevRowTopsRef = useRef(new Map());

  const [gamesError, setGamesError] = useState(null);
  const [picksError, setPicksError] = useState(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [cloudBackups, setCloudBackups] = useState([]);
  const [cloudCronConfigured, setCloudCronConfigured] = useState(null);
  const [cloudBusy, setCloudBusy] = useState(false);

  // 🔔 Notification, push subscription & admin nudge state
  const [nowTick, setNowTick] = useState(() => Date.now());
  const [pushConfigured, setPushConfigured] = useState(() => PREVIEW);
  const [vapidPublicKey, setVapidPublicKey] = useState(null);
  const [pushSubscribed, setPushSubscribed] = useState(false);
  const [pushDeviceCount, setPushDeviceCount] = useState(0);
  const [pushBusy, setPushBusy] = useState(false);
  const [pushModalOpen, setPushModalOpen] = useState(false);
  const [pushFeedback, setPushFeedback] = useState(null);
  const [pushBannerDismissed, setPushBannerDismissed] = useState(() => {
    try { return !!localStorage.getItem(PUSH_DISMISSED_KEY); } catch { return false; }
  });
  const [adminPushInfo, setAdminPushInfo] = useState(() => PREVIEW ? {
    cronReady: true,
    subscribers: [
      { uid: 'preview-me', email: ADMIN_EMAILS[0], deviceCount: 1, updatedAt: new Date().toISOString() },
      { uid: 'preview-1', email: 'albert@example.com', deviceCount: 2, updatedAt: new Date().toISOString() },
      { uid: 'preview-6', email: 'andy@example.com', deviceCount: 1, updatedAt: new Date().toISOString() },
    ],
    recentLog: [
      { at: new Date(Date.now() - 86400_000).toISOString(), week: 1, trigger: 'opener', targetCount: 3, reachedCount: 2, sent: 2, failed: 0, pruned: 0 },
      { at: new Date(Date.now() - 3600_000).toISOString(), week: 1, trigger: 'manual', by: ADMIN_EMAILS[0], targetCount: 2, reachedCount: 1, sent: 1, failed: 0, pruned: 0 },
    ],
  } : { cronReady: false, subscribers: [], recentLog: [] });
  const [nudgeBusy, setNudgeBusy] = useState(false);
  const [nudgeResult, setNudgeResult] = useState(null);
  const [nudgeScope, setNudgeScope] = useState('confirmed');
  const [nudgeTone, setNudgeTone] = useState('standard');
  const [nudgeDraft, setNudgeDraft] = useState({ key: '', text: '' });
  const [nudgeCopied, setNudgeCopied] = useState(false);

  const lineCacheRef = useRef({}); // gameId -> pre-game line, kept after ESPN's scoreboard drops it
  const liveWeekInitRef = useRef(false); // only snap currentWeek to liveNflWeek once on initial load
  const liveWeekGamesRef = useRef({}); // week -> processedGames cache so Season Standings keep live week pts
  const legacyPhonesRef = useRef(null); // phones found in config/settings (pre-migration)
  const fetchedWeeksRef = useRef(new Set()); // past weeks already fetched for Survivor results

  // 🔊 Audio Logic (Shuffle Bag — lazy refs so Audio isn't allocated on every render)
  const introRef = useRef(null);
  const selectSoundRef = useRef(null); // plays on regular pick clicks
  const getIntroAudio = () => introRef.current || (introRef.current = new Audio('/intro.mp3'));
  const getSelectAudio = () => selectSoundRef.current || (selectSoundRef.current = new Audio('/teamselect.mp3'));
  const funnySounds = useMemo(() => FUNNY_SOUND_FILES.map(file => new Audio(file)), []);
  const soundQueueRef = useRef([]);
  const musicPlayedRef = useRef(false);

  // --- 1. Auth listener ---
  useEffect(() => {
    if (PREVIEW) {
      setUser({ uid: 'preview-me', displayName: 'Luis S.', email: ADMIN_EMAILS[0], photoURL: '' });
      setAllowed(true);
      setIsAdmin(true);
      return;
    }
    completeRedirectSignIn(); // finish mobile redirect sign-in (no-op otherwise)
    const unsubscribe = onAuthStateChanged(auth, (currentUser) => {
      setUser(currentUser);
      if (!currentUser) { setAllowed(false); setIsAdmin(false); }
    });
    return () => unsubscribe();
  }, []);

  // --- 2. League config (live) + allowlist gate ---
  useEffect(() => {
    if (!user || PREVIEW) return;
    const configRef = doc(db, "config", "settings");
    const unsubscribe = onSnapshot(configRef, async (snap) => {
      if (!snap.exists()) {
        if (isAdminEmail(user.email)) {
          await setDoc(configRef, { allowedEmails: [], nicknames: {}, winners: {}, picksVisible: false });
        } else {
          alert("🚫 Access Denied"); auth.signOut();
        }
        return;
      }
      const data = snap.data();
      setGuestList(data.allowedEmails || []);
      setAdminEmails(data.adminEmails || []);
      setNicknames(data.nicknames || {});
      setDatabaseWinners(data.winners || {});
      setPicksVisible(data.picksVisible || false);
      setPowerScores(data.powerScores || {});
      setWeekScores(data.weekScores || {});
      if (data.phones) legacyPhonesRef.current = data.phones;

      const email = user.email.toLowerCase().trim();
      const isDynamicAdmin = (data.adminEmails || []).some(e => String(e).toLowerCase().trim() === email);
      const ok = isAdminEmail(email) || isDynamicAdmin || (data.allowedEmails || []).some(e => String(e).toLowerCase().trim() === email);
      if (!ok) {
        alert(`🚫 Access Denied for:\n${user.email}\n\nIf that's the wrong account, sign in again and pick the right Google account. Otherwise, send this exact email to the commissioner to get added.`);
        auth.signOut(); return;
      }

      setAllowed(true);
      setIsAdmin(isAdminEmail(email) || isDynamicAdmin);
      if (!musicPlayedRef.current) {
        musicPlayedRef.current = true;
        try { const a = getIntroAudio(); a.volume = 0.5; a.play().catch(() => {}); } catch { /* autoplay blocked */ }
      }
    }, (err) => {
      console.error("Config load failed", err);
      alert("Could not load league settings. If this persists, check the Firestore rules deployment.");
    });
    return () => unsubscribe();
  }, [user]);

  // --- 2b. 🎬 First visit of the season: intro clip → welcome page ---
  useEffect(() => {
    if (!allowed) return;
    let seen = false;
    try { seen = !!localStorage.getItem(INTRO_SEEN_KEY); } catch { /* storage unavailable */ }
    const preseason = new Date() < INTRO_EVERY_VISIT_UNTIL;
    if (FORCE_INTRO || preseason || !seen) {
      musicPlayedRef.current = true; // the video IS the intro — don't stack intro.mp3 on top
      setIntroStage('video');
    }
  }, [allowed]);

  const dismissIntro = () => {
    setIntroStage(null);
    try { localStorage.setItem(INTRO_SEEN_KEY, '1'); } catch { /* storage unavailable */ }
  };

  // --- 3. Picks collection (live — with one-shot getDocs fallback if WebChannel streaming is blocked) ---
  useEffect(() => {
    if (!allowed || PREVIEW) { if (!PREVIEW) setLeadersRaw([]); return; }
    let cancelled = false;
    const unsubscribe = onSnapshot(collection(db, PICKS_COLLECTION), (snap) => {
      setPicksError(null);
      setLeadersRaw(snap.docs.map(d => d.data()));
    }, async (err) => {
      console.error("Picks listener failed", err);
      try {
        const snap = await getDocs(collection(db, PICKS_COLLECTION));
        if (!cancelled) {
          setPicksError(null);
          setLeadersRaw(snap.docs.map(d => d.data()));
        }
      } catch (e2) {
        if (!cancelled) setPicksError(e2?.message || err?.message || "Could not load league picks.");
      }
    });
    return () => { cancelled = true; unsubscribe(); };
  }, [allowed, reloadTick]);

  // --- 3b. Preview mode: fabricate a league from live ESPN games ---
  useEffect(() => {
    if (!PREVIEW || !games.length) return;
    const names = ['Luis S.', 'Albert H.', 'Osvaldo S.', 'Art V.', 'Roman G.', 'Timothy A.', 'Andy R.', 'Louis G.'];
    setLeadersRaw(names.map((n, idx) => {
      const weekPicks = {};
      if (idx < 6) {
        games.forEach((g, i) => {
          const comp = g.competitions[0].competitors;
          weekPicks[g.id] = comp[(idx + i) % 2]?.team.abbreviation;
        });
      }
      const firstGame = games[idx % games.length];
      return {
        userId: idx === 0 ? 'preview-me' : `preview-${idx}`,
        userName: n, photo: '', email: `${n.split(' ')[0].toLowerCase()}@example.com`,
        ...(idx < 6 ? { [`week${currentWeek}`]: weekPicks, [`tiebreaker_week${currentWeek}`]: String(38 + idx * 3) } : {}),
        [`paid_week${currentWeek}`]: idx % 3 !== 0,
        survivor_optIn: idx < 7,
        survivor_paid: idx < 7 && idx % 2 === 0,
        season_paid: idx % 4 !== 1,
        confirmed: idx < 7,
        ...(idx < 5 && games[idx % games.length] ? { [`survivor_week${currentWeek}`]: weekPicks[firstGame.id] } : {})
      };
    }));
    const uid = (i) => i === 0 ? 'preview-me' : `preview-${i}`;
    // A stale roster spot for Albert (who has a real account above) — should be hidden by the dedupe
    setLeadersRaw(prev => [...prev, { userId: 'guest_albert@example_com', userName: 'Albert', photo: '', email: 'albert@example.com', placeholderFor: 'albert@example.com', confirmed: true, prepaid_weekly: true }]);
    setPowerScores({ [currentWeek]: Object.fromEntries(names.map((_, i) => [uid(i), 22 - i * 2])) });
    setWeekScores({ 101: Object.fromEntries(names.map((_, i) => [uid(i), 12 - i])), 102: Object.fromEntries(names.map((_, i) => [uid(i), 11 - i])) });
    setGuestList(['albert@example.com', 'ozzy@example.com', 'art@example.com', 'roman@example.com', 'andy@example.com', 'louis@example.com']);
    setNicknames({ 'albert@example_com': 'Albert', 'ozzy@example_com': 'Ozzy', 'art@example_com': 'Art', 'roman@example_com': 'Roman', 'andy@example_com': 'Andy', 'louis@example_com': 'Louis' });
    setPhoneNumbers({ 'albert@example_com': '+15551234567', 'andy@example_com': '+15559876543', 'timothy@example_com': '+15552223333' });
    setAdminEmails(['albert@example.com']);
  }, [games, currentWeek]);

  // --- 4. Phones (admin-only doc, with one-time migration from config/settings) ---
  useEffect(() => {
    if (!allowed || !isAdmin || PREVIEW) return;
    const privateRef = doc(db, "config", "private");
    const migrate = async () => {
      const snap = await getDoc(privateRef);
      if (!snap.exists()) {
        await setDoc(privateRef, { phones: legacyPhonesRef.current || {} });
        if (legacyPhonesRef.current) {
          await updateDoc(doc(db, "config", "settings"), { phones: deleteField() });
        }
      }
    };
    migrate().catch((e) => console.error("Phone migration failed", e));
    const unsubscribe = onSnapshot(privateRef, (snap) => {
      setPhoneNumbers(snap.exists() ? (snap.data().phones || {}) : {});
    }, (err) => console.error("Private config listener failed", err));
    return () => unsubscribe();
  }, [allowed, isAdmin]);

  // --- 4c. ⏰ Live clock tick (keeps kickoff countdowns fresh) ---
  useEffect(() => {
    const id = setInterval(() => setNowTick(Date.now()), 60000);
    return () => clearInterval(id);
  }, []);

  // --- 4d. 🔔 Deep-link when a player taps a push notification in an open tab ---
  useEffect(() => {
    if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onMsg = (e) => {
      const tab = e.data?.type === 'NAVIGATE_TAB' ? e.data.tab : null;
      if (tab && VALID_TABS.includes(tab)) setView(tab);
    };
    navigator.serviceWorker.addEventListener('message', onMsg);
    return () => navigator.serviceWorker.removeEventListener('message', onMsg);
  }, []);

  // --- 4e. 🔔 Check push configuration + this user's subscription ---
  useEffect(() => {
    if (!allowed || PREVIEW || !auth.currentUser) return;
    let cancelled = false;
    const loadPush = async () => {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch('/api/push', { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) return;
        const data = await res.json();
        if (cancelled) return;
        setPushConfigured(!!data.configured);
        setVapidPublicKey(data.vapidPublicKey || null);
        setPushSubscribed(!!data.subscribed);
        setPushDeviceCount(data.deviceCount || 0);
      } catch (e) { console.warn('Push status load failed', e); }
    };
    loadPush();
    return () => { cancelled = true; };
  }, [allowed, user]);

  // --- 4b. Past weeks' winners (fetched once per completed week, for Survivor eliminations) ---
  useEffect(() => {
    if (!allowed && !PREVIEW) return;
    let cancelled = false;
    const upper = liveNflWeek ? Math.min(currentWeek, liveNflWeek) : currentWeek;
    const load = async () => {
      for (let w = 1; w < upper; w++) {
        if (fetchedWeeksRef.current.has(w)) continue;
        fetchedWeeksRef.current.add(w);
        try {
          const data = await espnJson(`scoreboard?week=${w}&seasontype=2&dates=${SEASON}`);
          const events = data.events || [];
          const allDone = events.length > 0 && events.every(g => g.status?.type?.state === 'post');
          const winners = [], ties = [], losers = [];
          events.forEach(g => {
            const comp = g.competitions?.[0]?.competitors || [];
            const win = comp.find(c => c.winner === true);
            if (win) {
              winners.push(win.team.abbreviation);
              comp.forEach(c => { if (c.team.abbreviation !== win.team.abbreviation) losers.push(c.team.abbreviation); });
            } else if (g.status?.type?.state === 'post') {
              comp.forEach(c => ties.push(c.team.abbreviation));
            }
          });
          if (!allDone) fetchedWeeksRef.current.delete(w); // re-fetch later if week wasn't fully final yet
          if (!cancelled) setPastResults(prev => ({ ...prev, [w]: { winners, ties, losers, allDone } }));
        } catch { fetchedWeeksRef.current.delete(w); /* retry next time */ }
      }
    };
    load();
    return () => { cancelled = true; };
  }, [allowed, currentWeek, liveNflWeek]);

  // --- 5. Auto-detect the current NFL week on load ---
  useEffect(() => {
    let retryTimer;
    const detectWeek = async (attempt = 0) => {
      try {
        const data = await espnJson('scoreboard');
        if (data?.season?.type === 2 && data?.week?.number) {
          const w = Number(data.week.number);
          setLiveNflWeek(w);
          if (!liveWeekInitRef.current) {
            liveWeekInitRef.current = true;
            setCurrentWeek(w);
          }
        }
      } catch {
        if (attempt < 2) retryTimer = setTimeout(() => detectWeek(attempt + 1), 2500);
      }
    };
    detectWeek();
    return () => clearTimeout(retryTimer);
  }, [reloadTick]);

  // --- 6. Reset local pick state when changing weeks ---
  useEffect(() => {
    setHasSubmitted(false);
    setPicks({});
    setTiebreaker("");
    prevWinnersRef.current = {}; // don't fire confetti/shake across week switches
    setRowFx({});
    if (adminTargetUser) {
      const fresh = leaders.find(l => l.userId === adminTargetUser.userId) || adminTargetUser;
      setAdminTargetPicks(fresh[`week${currentWeek}`] || {});
      setAdminTargetTiebreaker(getTiebreakerFor(fresh, currentWeek) || "");
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentWeek]);

  // --- 6b. 🎉 Confetti / 😖 shake when a game flips to final (from the live ESPN poll) ---
  useEffect(() => {
    if (!games.length) return;
    const prev = prevWinnersRef.current;
    const hadBaseline = Object.keys(prev).length > 0;
    const newlyFinal = games.filter(g => g.winner && prev[g.id] === null);
    prevWinnersRef.current = Object.fromEntries(games.map(g => [g.id, g.winner || null]));
    if (!hadBaseline || !newlyFinal.length) return;
    const fx = {};
    newlyFinal.forEach(g => {
      leaders.forEach(p => {
        const pick = (p[`week${currentWeek}`] || {})[g.id];
        if (!pick) return;
        if (pick === g.winner) fx[p.userId] = 'confetti';           // a win always celebrates…
        else if (fx[p.userId] !== 'confetti') fx[p.userId] = 'shake'; // …and outranks a same-tick loss
      });
    });
    if (Object.keys(fx).length) {
      setRowFx(fx);
      clearTimeout(rowFxTimerRef.current);
      rowFxTimerRef.current = setTimeout(() => setRowFx({}), 1600);
    }
  }, [games, leaders, currentWeek]);

  // --- 6c. 🏁 FLIP rank-swap animation: rows glide to new standings positions ---
  useEffect(() => {
    const prevTops = prevRowTopsRef.current;
    standingRowRefs.current.forEach((el, uid) => {
      if (!el || !el.isConnected) return;
      const top = el.getBoundingClientRect().top;
      const oldTop = prevTops.get(uid);
      if (oldTop !== undefined && Math.abs(oldTop - top) > 4) {
        el.style.transition = 'none';
        el.style.transform = `translateY(${oldTop - top}px)`;
        requestAnimationFrame(() => {
          el.style.transition = 'transform 0.6s cubic-bezier(0.22, 1, 0.36, 1)';
          el.style.transform = 'translateY(0)';
        });
      }
      prevTops.set(uid, top);
    });
  }, [leaders, weekScores, powerScores, currentWeek, view]);

  // --- 7. Hydrate my submitted picks from the live data ---
  useEffect(() => {
    if (!user) return;
    const mine = leaders.find(l => l.userId === user.uid);
    const dbPicks = mine ? mine[`week${currentWeek}`] : null;
    if (dbPicks && Object.keys(dbPicks).length > 0) {
      setPicks(dbPicks);
      setTiebreaker(getTiebreakerFor(mine, currentWeek) ?? "");
      setHasSubmitted(true);
    } else if (mine && hasSubmitted) {
      setPicks({});
      setTiebreaker("");
      setHasSubmitted(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leaders, currentWeek, user]);

  // --- 8. ESPN games + news (poll every 60s for live scores) ---
  useEffect(() => {
    let quickRetry;
    const fetchData = async (isRetry = false) => {
      if (OLD_WEEKS[currentWeek]) {
        const archive = OLD_WEEKS[currentWeek];
        setGamesError(null);
        setGames(archive.games.map((g, i) => ({
            id: g.id || String(i),
            status: { type: { shortDetail: 'Final', state: 'post' } },
            winner: g.winner,
            competitions: [{ competitors: [
                { homeAway: 'home', team: { abbreviation: g.home || g.winner, logo: '' }, score: g.winner===g.home?'W':'-' },
                { homeAway: 'away', team: { abbreviation: g.away || 'OPP', logo: '' }, score: g.winner===g.away?'W':'-' }
            ] }]
        })));
        return;
      }
      try {
        const gamesData = await espnJson(`scoreboard?week=${currentWeek}&seasontype=2&dates=${SEASON}`);
        const processedGames = (gamesData.events || []).map(g => {
            const winner = g.competitions[0].competitors.find(c => c.winner === true)?.team.abbreviation;
            const odds = g.competitions[0].odds && g.competitions[0].odds[0] ? g.competitions[0].odds[0].details : "";
            // Pin the line at kickoff so in-game line moves don't shift the breakdown.
            const pre = g.status?.type?.state === 'pre';
            if (odds && pre) lineCacheRef.current[g.id] = odds;
            return { ...g, winner, oddsString: odds, pregameLine: (pre ? odds : lineCacheRef.current[g.id]) || odds || "" };
        }).sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0)); // kickoff order: TNF → Sunday → MNF
        liveWeekGamesRef.current[currentWeek] = processedGames;
        setGames(processedGames);
        setGamesError(null);

        // The scoreboard drops a game's line once it ends, but the per-game summary
        // keeps it. The breakdown snapshots need it to price games as of Sunday.
        const missing = processedGames.filter(g => !g.pregameLine && !(g.id in lineCacheRef.current));
        if (missing.length) {
          await Promise.all(missing.map(async g => {
            try {
              const d = await espnJson(`summary?event=${g.id}`);
              lineCacheRef.current[g.id] = d.pickcenter?.[0]?.details || "";
            } catch { /* try again on the next poll */ }
          }));
          const withLines = processedGames.map(g => g.pregameLine ? g : { ...g, pregameLine: lineCacheRef.current[g.id] || "" });
          liveWeekGamesRef.current[currentWeek] = withLines;
          setGames(withLines);
        }

        try {
          const newsData = await espnJson('news');
          setNews(newsData.articles || []);
        } catch { /* news ticker is non-critical */ }
      } catch (error) {
        console.error("API Error", error);
        setGamesError("Couldn't reach the NFL schedule/scores feed. If an adblocker or shield is active, pause it or tap Retry.");
        if (!isRetry) quickRetry = setTimeout(() => fetchData(true), 3500);
      }
    };
    const refreshInterval = setInterval(() => fetchData(false), 60000);
    fetchData(false);
    return () => { clearInterval(refreshInterval); clearTimeout(quickRetry); };
  }, [currentWeek, reloadTick]);

  // --- HELPERS ---
  const getWeeklyFee = () => (currentWeek === DOUBLE_FEE_WEEK ? 20 : ENTRY_FEE);
  // Paid for a given week either directly or via the season-long weekly prepay
  const isWeekPaid = (player, week) => player[`paid_week${week}`] === true || player.prepaid_weekly === true;
  const getWeekEntrants = () => leaders.filter(l => l[`week${currentWeek}`] && Object.keys(l[`week${currentWeek}`]).length > 0);
  // In for the week = submitted picks OR already paid for it (prepay counts before kickoff)
  const getWeekPlayers = () => leaders.filter(l =>
    (l[`week${currentWeek}`] && Object.keys(l[`week${currentWeek}`]).length > 0) || isWeekPaid(l, currentWeek));
  const getCurrentPot = () => getWeekPlayers().length * getWeeklyFee();
  const getDisplayName = (player) => nicknames[sanitizeEmail(player.email)] || nicknames[sanitizeEmail(player.userId)] || nicknames[player.userId] || player.userName || "Player";

  // A game locks at kickoff — no picking it after it starts.
  const isGameLocked = (game) => {
    const state = game.status?.type?.state;
    if (state && state !== 'pre') return true;
    if (game.date) return new Date(game.date) <= new Date();
    return false;
  };
  const getUnlockedGames = () => games.filter(g => !isGameLocked(g));

  // Per-week tiebreaker (falls back to the old single field for 2025 history)
  const getTiebreakerFor = (player, week) => {
    if (!player) return undefined;
    const val = player[`tiebreaker_week${week}`];
    return val !== undefined ? val : player.tiebreaker;
  };

  const getCorrectCountForPlayer = (player) => {
    const weekPicks = player[`week${currentWeek}`] || {};
    let correct = 0;
    games.forEach((game) => { if (game.winner && weekPicks[game.id] === game.winner) correct++; });
    return correct;
  };
  // Expected wins: real correct picks + the live win probability of every unfinished pick
  const getProjectedWins = (player) => {
    const weekPicks = player[`week${currentWeek}`] || {};
    let exp = getCorrectCountForPlayer(player);
    games.forEach(g => {
        if (g.status?.type?.state !== 'post' && weekPicks[g.id]) exp += getTeamWinProb(g, weekPicks[g.id]);
    });
    return exp;
  };

  // 🔥 Current streak: consecutive correct picks in kickoff order, counting back
  // from the most recent finished game (unfinished games don't break the run).
  const getCurrentStreak = (player) => {
    const weekPicks = player[`week${currentWeek}`] || {};
    const ordered = [...games].sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0));
    let streak = 0;
    for (let i = ordered.length - 1; i >= 0; i--) {
      const g = ordered[i];
      if (!g.winner) continue;
      if (weekPicks[g.id] === g.winner) streak++;
      else break;
    }
    return streak;
  };

  // 👑 Season total: correct picks from finalized weeks + any live/unfinalized weeks loaded.
  const getSeasonCorrectTotal = (player) => {
    const scoredWeeks = new Set(Object.keys(weekScores).map(Number));
    let correct = 0;
    scoredWeeks.forEach(w => {
      correct += (weekScores[w] && weekScores[w][player.userId]) || 0;
    });
    const cached = { ...liveWeekGamesRef.current, ...(games.length ? { [currentWeek]: games } : {}) };
    Object.entries(cached).forEach(([wStr, wGames]) => {
      const w = Number(wStr);
      if (scoredWeeks.has(w)) return;
      const wp = player[`week${w}`] || {};
      wGames.forEach(g => { if (g.winner && wp[g.id] === g.winner) correct++; });
    });
    return correct;
  };
  // Season Championship is opt-in: only players who bought in (season_paid) compete
  const getSeasonPotPlayers = () => leaders.filter(l => l.season_paid === true);
  const getSeasonStandings = () => getSeasonPotPlayers()
    .map(p => ({ player: p, correct: getSeasonCorrectTotal(p) }))
    .sort((a, b) => b.correct - a.correct);

  // 🆙 XP: 100 per correct pick across the season. Every 500 XP = 1 level.
  const getXpInfo = (player) => {
    const xp = getSeasonCorrectTotal(player) * 100;
    return { xp, level: Math.floor(xp / 500) + 1, progress: (xp % 500) / 500 };
  };

  // Each team's own line from the game odds, e.g. "LAC -11.5" → LAC "-11.5", ARI "+11.5"
  const getTeamSpread = (game, abbr) => {
    const match = (game.pregameLine || game.oddsString || "").match(/([A-Z]{2,3})\s*-(\d+\.?\d*)/);
    if (!match) return null;
    const [, fav, num] = match;
    return abbr === fav ? `-${num}` : `+${num}`;
  };

  // ⚡ POWER POINTS (experimental 2026): same picks, odds-weighted scoring.
  // Win with a favorite = 1 pt · underdog by less than 7 = 2 pts · 7+ point underdog = 3 pts.
  const getPickPointValue = (game, pick) => {
    if (!pick) return 0;
    // pregameLine, not oddsString: ESPN drops the line once a game ends, which used to
    // turn every finished underdog hit into a 1-pointer.
    const match = (game.pregameLine || game.oddsString || "").match(/([A-Z]{2,3})\s*-(\d+\.?\d*)/); // ESPN details, e.g. "KC -7.5"
    if (!match) return 1; // pick'em or no line posted
    const [, favTeam, numStr] = match;
    if (pick === favTeam) return 1;
    return parseFloat(numStr) >= 7 ? 3 : 2;
  };
  const getPowerPointsForPlayer = (player) => {
    const weekPicks = player[`week${currentWeek}`] || {};
    let pts = 0;
    games.forEach(g => { if (g.winner && weekPicks[g.id] === g.winner) pts += getPickPointValue(g, weekPicks[g.id]); });
    return pts;
  };
  const getSeasonPowerStandings = () => {
    const totals = {};
    Object.values(powerScores).forEach(weekMap => {
      Object.entries(weekMap || {}).forEach(([uid, pts]) => { totals[uid] = (totals[uid] || 0) + pts; });
    });
    return Object.entries(totals)
      .map(([uid, pts]) => ({ uid, pts, player: leaders.find(l => l.userId === uid) }))
      .filter(e => e.player)
      .sort((a, b) => b.pts - a.pts);
  };

  // 🛡️ SURVIVOR POOL
  const findGameForTeam = (abbr, list = games) => list.find(g => (g.competitions?.[0]?.competitors || []).some(c => c.team.abbreviation === abbr));
  const getSurvivorPlayers = () => leaders.filter(l => l.survivor_optIn === true);
  const getSurvivorState = (player) => {
    if (!player || player.survivor_optIn !== true) return { joined: false, alive: false, teamsUsed: [], usedElsewhere: [], eliminatedWeek: null, currentPick: null };
    const teamsUsed = [];
    const usedElsewhere = [];
    for (let w = 1; w <= 18; w++) {
      const p = player[`survivor_week${w}`];
      if (!p) continue;
      if (w <= currentWeek) teamsUsed.push(p);
      if (w !== currentWeek) usedElsewhere.push(p);
    }
    const checkUpTo = liveNflWeek ? Math.min(currentWeek, liveNflWeek) : currentWeek;
    let alive = true, eliminatedWeek = null;
    for (let w = 1; w <= checkUpTo; w++) {
      const pick = player[`survivor_week${w}`];
      const isPastWeek = liveNflWeek ? w < liveNflWeek : w < currentWeek;
      if (isPastWeek) {
        if (!pick) { alive = false; eliminatedWeek = w; break; } // missed a completed week = out
        const results = pastResults[w];
        if (!results) continue; // results still loading — assume alive for now
        if (results.losers?.includes(pick)) { alive = false; eliminatedWeek = w; break; }
        if (results.allDone && !results.winners.includes(pick) && !results.ties.includes(pick)) { alive = false; eliminatedWeek = w; break; }
      } else {
        const wGames = (w === currentWeek ? games : liveWeekGamesRef.current[w]) || [];
        if (!pick) {
          if (wGames.length > 0 && wGames.every(g => isGameLocked(g))) { alive = false; eliminatedWeek = w; break; }
        } else {
          const g = findGameForTeam(pick, wGames);
          if (g && g.winner && g.winner !== pick) { alive = false; eliminatedWeek = w; break; } // lost live
        }
      }
    }
    return { joined: true, alive, eliminatedWeek, teamsUsed, usedElsewhere, currentPick: player[`survivor_week${currentWeek}`] || null };
  };

  // Monday Night game = latest kickoff of the week; total only counts once it's final
  const getMnfGame = () => {
    if (!games.length) return null;
    return [...games].sort((a, b) => new Date(a.date || 0) - new Date(b.date || 0))[games.length - 1];
  };
  const getMnfActualTotal = () => {
    const g = getMnfGame();
    if (!g || g.status?.type?.state !== 'post') return null;
    const scores = (g.competitions?.[0]?.competitors || []).map(c => parseInt(c.score, 10));
    if (scores.length < 2 || scores.some(isNaN)) return null;
    return scores.reduce((a, b) => a + b, 0);
  };

  // 🎲 LIVE WIN ODDS
  // Each team's chance to win its game: finals are certain; pre-game comes from the
  // Vegas line (normal model, sigma ~13.5 pts); live games blend the current margin
  // with the rest of the line over the time remaining.
  const NFL_SIGMA = 13.5;
  const normCdf = (x) => 1 / (1 + Math.exp(-1.702 * x)); // logistic approx of Φ
  // Points abbr is favored by (negative = underdog); 0 when there's no line.
  const getLineFor = (game, abbr, line = game.oddsString) => {
    const match = (line || "").match(/([A-Z]{2,3})\s*-(\d+\.?\d*)/);
    return match ? (match[1] === abbr ? parseFloat(match[2]) : -parseFloat(match[2])) : 0;
  };
  // Pre-game chance from the line alone — pregameLine survives the game ending.
  const getPregameWinProb = (game, abbr) => normCdf(getLineFor(game, abbr, game.pregameLine || game.oddsString) / NFL_SIGMA);
  const getTeamWinProb = (game, abbr) => {
    const state = game.status?.type?.state;
    if (state === 'post') {
      if (game.winner === abbr) return 1;
      return game.winner ? 0 : 0.5; // tie
    }
    const comp = game.competitions?.[0]?.competitors || [];
    const me = comp.find(c => c.team.abbreviation === abbr);
    const opp = comp.find(c => c.team.abbreviation !== abbr);
    if (!me || !opp) return 0.5;
    const spread = getLineFor(game, abbr, game.pregameLine || game.oddsString);
    if (state !== 'in') return normCdf(spread / NFL_SIGMA);
    const margin = (parseInt(me.score, 10) || 0) - (parseInt(opp.score, 10) || 0);
    const period = game.status?.period || 1;
    const clock = typeof game.status?.clock === 'number' ? game.status.clock : 900;
    const secsLeft = period >= 5 ? Math.min(clock, 600) : Math.max(0, (4 - period) * 900 + clock);
    const frac = Math.max(0.001, Math.min(1, secsLeft / 3600));
    return normCdf((margin + spread * frac) / (NFL_SIGMA * Math.sqrt(frac)));
  };

  // Pure calculation of the week's winner from entrants who submitted picks.
  const calculateWeekWinner = () => {
      const entrants = getWeekEntrants();
      if (!games.length || !entrants.length) return null;

      const scored = entrants.map(p => ({ p, correct: getCorrectCountForPlayer(p) }));
      // A tie is final with no winner — count by game state, or a tied week never ends
      const remaining = games.filter(g => g.status?.type?.state !== 'post').length;
      const top = Math.max(...scored.map(s => s.correct));
      const contenders = scored.filter(s => s.correct === top);

      if (remaining === 0) {
          if (contenders.length === 1) return contenders[0].p;
          const actualTotal = getMnfActualTotal();
          if (actualTotal !== null) {
              const withDist = contenders.map(c => {
                  const tb = parseInt(getTiebreakerFor(c.p, currentWeek), 10);
                  return { ...c, dist: isNaN(tb) ? Infinity : Math.abs(tb - actualTotal) };
              });
              const best = Math.min(...withDist.map(c => c.dist));
              const closest = withDist.filter(c => c.dist === best);
              if (closest.length === 1 && best !== Infinity) return closest[0].p;
          }
          return { userName: "Multiple Winners (Tie)", userId: 'tie' };
      }

      // Mid-week: only if the leader can no longer be caught
      if (contenders.length === 1) {
          const secondBest = Math.max(0, ...scored.filter(s => s.p !== contenders[0].p).map(s => s.correct));
          if (top > secondBest + remaining) return contenders[0].p;
      }
      return null;
  };

  // A winner is only declared when it's real: admin-finalized, all games final,
  // or mathematically clinched — never from a rounded 100% probability.
  const getDeclaredWinner = () => {
      const savedName = databaseWinners[currentWeek];
      if (savedName) {
          const target = String(savedName).toLowerCase().trim();
          const matched = leaders.find(l =>
              getDisplayName(l).toLowerCase().trim() === target ||
              (l.userName || '').toLowerCase().trim() === target
          );
          return matched || { userName: savedName, userId: 'db' };
      }
      return calculateWeekWinner();
  };

  const getSimilarSelections = () => {
    if (!user || !picks || Object.keys(picks).length === 0) return [];
    return leaders.filter(p => p.userId !== user.uid).map(player => {
        const theirPicks = player[`week${currentWeek}`] || {};
        let diff = 0;
        games.forEach(g => { if (picks[g.id] && theirPicks[g.id] && picks[g.id] !== theirPicks[g.id]) diff++; });
        return { name: getDisplayName(player), diff };
    }).sort((a, b) => a.diff - b.diff);
  };

  const getCombinedWeeklyWinners = () => {
      const history = [...LEGACY_WEEKLY_WINNERS];
      Object.keys(databaseWinners).forEach(week => {
          if (!history.find(h => h.week === Number(week))) {
              history.push({ week: Number(week), winner: databaseWinners[week] });
          }
      });
      return history.sort((a, b) => a.week - b.week);
  };

  // 🎲 Odds of winning the week: 2,000 Monte Carlo simulations of the remaining games.
  // Ties split the win. Seeded RNG so the numbers are stable between re-renders.
  const weekWinOdds = useMemo(() => {
    if (!games.length || !leaders.length) return {};
    const players = leaders.filter(l => l[`week${currentWeek}`] && Object.keys(l[`week${currentWeek}`]).length > 0);
    if (!players.length) return {};
    const open = games.filter(g => g.status?.type?.state !== 'post');
    const gameProbs = open.map(g => {
      const comp = g.competitions?.[0]?.competitors || [];
      const away = comp.find(c => c.homeAway === 'away')?.team.abbreviation;
      const home = comp.find(c => c.homeAway === 'home')?.team.abbreviation;
      return { id: g.id, away, home, pAway: away ? getTeamWinProb(g, away) : 0.5 };
    });
    const picks = players.map(p => p[`week${currentWeek}`] || {});
    const baseCorrect = players.map(p => getCorrectCountForPlayer(p));
    let seed = 0xA5EED + Number(currentWeek) | 0;
    const rand = () => { seed = (seed + 0x6D2B79F5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const N = 2000;
    const wins = new Array(players.length).fill(0);
    for (let s = 0; s < N; s++) {
      const totals = baseCorrect.slice();
      for (const gp of gameProbs) {
        const winner = rand() < gp.pAway ? gp.away : gp.home;
        for (let i = 0; i < players.length; i++) if (picks[i][gp.id] === winner) totals[i]++;
      }
      let max = -1;
      for (const t of totals) if (t > max) max = t;
      const tied = [];
      for (let i = 0; i < totals.length; i++) if (totals[i] === max) tied.push(i);
      const share = 1 / tied.length;
      for (const i of tied) wins[i] += share;
    }
    return Object.fromEntries(players.map((p, i) => [p.userId, wins[i] / N]));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [games, leaders, currentWeek]);

  // 📣 How-to-win breakdown. Keyed on final results and lines only, so the 60s score
  // poll doesn't recompute it — it refreshes when a game goes final.
  const finalsKey = games.map(g => `${g.id}:${g.status?.type?.state === 'post' ? (g.winner || 'tie') : ''}:${g.pregameLine || ''}`).join('|');
  const weekBreakdown = useMemo(() => {
    if (!games.length || !leaders.length) return null;
    const players = leaders
      .filter(l => l[`week${currentWeek}`] && Object.keys(l[`week${currentWeek}`]).length > 0)
      .map(l => ({ userId: l.userId, name: getDisplayName(l), picks: l[`week${currentWeek}`], tb: getTiebreakerFor(l, currentWeek) }));
    return analyzeWeek({ games, players, pregameProb: getPregameWinProb });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finalsKey, leaders, currentWeek]);
  // Win paths name results in unplayed games, which gives away picks. Everyone can see
  // them once picks are revealed or every game has kicked off.
  const pathsPublic = picksVisible || (games.length > 0 && games.every(g => isGameLocked(g)));

  // 🎙️ THE BOOTH — Claude roasts the week after each final. The facts below are the
  // same for every viewer (nothing viewer-specific, nothing still hidden), so the
  // server writes one roast per state and everyone shares it.
  const boothFacts = useMemo(() => {
    const finals = games.filter(g => g.status?.type?.state === 'post');
    const players = leaders.filter(l => l[`week${currentWeek}`] && Object.keys(l[`week${currentWeek}`]).length > 0)
      .sort((a, b) => getDisplayName(a).localeCompare(getDisplayName(b)));
    if (!finals.length || !players.length) return null;
    const pickOf = (p, g) => p[`week${currentWeek}`][g.id];
    const results = finals.map(g => {
      const comp = g.competitions[0].competitors;
      const away = comp.find(c => c.homeAway === 'away'), home = comp.find(c => c.homeAway === 'home');
      const line = g.pregameLine || '';
      return {
        game: `${away.team.abbreviation} @ ${home.team.abbreviation}`,
        when: getGameSlot(g)?.label || '',
        final: `${away.team.abbreviation} ${away.score}, ${home.team.abbreviation} ${home.score}`,
        line: line || 'no line',
        underdogWon: !!(g.winner && line && getLineFor(g, g.winner, line) < 0),
        gotItRight: players.filter(p => g.winner && pickOf(p, g) === g.winner).map(getDisplayName),
        gotItWrong: players.filter(p => pickOf(p, g) && pickOf(p, g) !== g.winner).map(getDisplayName),
      };
    });
    const facts = {
      results,
      standings: players.map(p => ({ name: getDisplayName(p), correct: getCorrectCountForPlayer(p) }))
        .sort((a, b) => b.correct - a.correct || a.name.localeCompare(b.name)),
      gamesLeft: games.length - finals.length,
      pot: `$${getCurrentPot()}`,
      unpaid: players.filter(p => !isWeekPaid(p, currentWeek)).map(getDisplayName),
    };
    if (weekBreakdown?.lines.length) {
      facts.winOdds = weekBreakdown.lines.map(l => ({ name: l.name, chance: `${Math.round(l.pct * 100)}%`, ...(pathsPublic ? { path: l.text } : { standing: l.standing }) }));
      facts.eliminated = weekBreakdown.out;
      if (!pathsPublic) facts.note = 'Picks for unplayed games are still hidden — no win paths yet.';
      // Tie scenarios name who ties and how, so they wait for the same reveal as the paths.
      if (pathsPublic && weekBreakdown.ties.length) {
        facts.tiebreaker = {
          rule: "Ties at the top go to whoever guessed closest to the last MNF game's combined score. Over or under doesn't matter, only distance. Equal distance stays a tie.",
          scenarios: weekBreakdown.ties.map(t => ({ when: t.when || 'in some outcomes', chance: `${Math.round(t.pct * 100)}%`, tied: t.names, breaks: t.text })),
        };
      }
    }
    return facts;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [finalsKey, leaders, currentWeek, weekBreakdown, pathsPublic]);
  const boothFactsKey = boothFacts ? JSON.stringify(boothFacts) : '';
  const [booth, setBooth] = useState(null); // { lines, at, pending? }
  useEffect(() => { setBooth(null); }, [currentWeek]);
  useEffect(() => {
    if (!boothFactsKey || !user || PREVIEW) return;
    let stopped = false, timer;
    const ask = async (attempt) => {
      try {
        const token = await auth.currentUser.getIdToken();
        const res = await fetch('/api/booth', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ season: SEASON, week: currentWeek, facts: JSON.parse(boothFactsKey) }),
        });
        if (!res.ok) return;
        const data = await res.json();
        if (stopped) return;
        if (data.lines?.length) setBooth(data); // keeps the last roast up while the next one is written
        if (data.pending && attempt < 12) timer = setTimeout(() => ask(attempt + 1), 5000);
      } catch (e) { console.warn('booth', e); }
    };
    timer = setTimeout(() => ask(0), 1500); // let a burst of finals settle first
    return () => { stopped = true; clearTimeout(timer); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [boothFactsKey, user]);

  // --- ACTIONS ---
  const handleLogin = async () => { try { await signInWithGoogle(); } catch (e) { console.error(e); } };
  const handleLogout = () => { auth.signOut(); setView('dashboard'); };

  const selectTeam = (game, teamAbbr, targetPicksState, setTargetPicksState, adminMode = false) => {
    if (!adminMode) {
      if (hasSubmitted) return;
      if (isGameLocked(game)) return; // kickoff has passed — pick locked
    }
    const setPicksFunc = setTargetPicksState || setPicks;
    setPicksFunc((prev) => ({ ...prev, [game.id]: teamAbbr }));

    let playedUnderdogSound = false;
    const oddsString = game.oddsString || "";
    if (oddsString && (oddsString.includes('+') || oddsString.includes('-'))) {
      const match = oddsString.match(/([A-Z]{2,3})\s*([+-]?)(\d+\.?\d*)/);
      if (match) {
        const [, teamInOdds, sign, num] = match;
        const magnitude = parseFloat(num);
        if (magnitude >= 7) { // same threshold as the ⚡3 Power Points tier
            let isUnderdogPick = false;
            if (sign === '-' && teamAbbr !== teamInOdds) isUnderdogPick = true;
            if (sign === '+' && teamAbbr === teamInOdds) isUnderdogPick = true;

            if (isUnderdogPick) {
                playedUnderdogSound = true;
                // 💀 Skull pop synced with the funny sound
                setSkullPop({ gameId: game.id, side: teamAbbr });
                clearTimeout(skullTimerRef.current);
                skullTimerRef.current = setTimeout(() => setSkullPop(null), 1200);

                // 🃏 SHUFFLE BAG LOGIC
                let queue = soundQueueRef.current;
                if (queue.length === 0) {
                    queue = Array.from({ length: funnySounds.length }, (_, i) => i);
                    for (let i = queue.length - 1; i > 0; i--) {
                        const j = Math.floor(Math.random() * (i + 1));
                        [queue[i], queue[j]] = [queue[j], queue[i]];
                    }
                    soundQueueRef.current = queue;
                }
                const indexToPlay = queue.pop();
                try {
                    funnySounds[indexToPlay].currentTime = 0;
                    funnySounds[indexToPlay].play();
                } catch { /* audio not ready */ }
            }
        }
      }
    }

    // 🎧 Team-select stinger — once per week per device, and never over the underdog clip
    if (!playedUnderdogSound) {
      const playedKey = `pep_teamselect_${SEASON}_w${currentWeek}`;
      try {
        if (!localStorage.getItem(playedKey)) {
          const s = getSelectAudio();
          s.currentTime = 0;
          s.volume = 0.6;
          s.play().catch(() => {});
          localStorage.setItem(playedKey, '1');
        }
      } catch { /* audio or storage not available */ }
    }
  };

  const submitPicks = async () => {
    if (!user) return;
    const unlocked = getUnlockedGames();
    const missingUnlocked = unlocked.filter(g => !picks[g.id]);
    if (missingUnlocked.length > 0) { alert(`Incomplete! ${missingUnlocked.length} game(s) still need a pick.`); return; }
    if (!tiebreaker) { alert("Enter Tiebreaker Score"); return; }
    const missedGames = games.filter(g => isGameLocked(g) && !picks[g.id]).length;
    if (missedGames > 0 && !window.confirm(`${missedGames} game(s) already kicked off and can't be picked. Submit anyway?`)) return;
    try {
      await setDoc(doc(db, PICKS_COLLECTION, user.uid), {
        userId: user.uid, userName: user.displayName, photo: user.photoURL, email: user.email,
        [`week${currentWeek}`]: picks,
        [`tiebreaker_week${currentWeek}`]: tiebreaker,
        [`week${currentWeek}_submittedAt`]: serverTimestamp()
      }, { merge: true });
      alert("✅ Picks Saved!");
      setHasSubmitted(true);
    } catch (error) { console.error(error); alert("Error saving picks: " + error.message); }
  };

  // --- SURVIVOR ACTIONS ---
  // A rules denial arrives as a bare "Missing or insufficient permissions", which tells
  // a player nothing. Name the two guards that can actually trip here.
  const survivorError = (e) => e?.code === 'permission-denied'
    ? "Couldn't save that — either that team's game already kicked off, or your email isn't on the league roster yet. Ask an admin to check the roster."
    : 'Error: ' + e.message;
  const joinSurvivor = async () => {
    if (!user) return;
    if (!window.confirm(`Join the Survivor Pool? One-time $${SURVIVOR_FEE} entry (pay on Venmo).\n\nPick ONE team each week — win and you survive, lose and you're out. Each team can only be used once all season.`)) return;
    try {
      await setDoc(doc(db, PICKS_COLLECTION, user.uid), {
        userId: user.uid, userName: user.displayName, photo: user.photoURL, email: user.email,
        survivor_optIn: true
      }, { merge: true });
    } catch (e) { console.error(e); alert(survivorError(e)); }
  };
  const pickSurvivorTeam = async (game, abbr) => {
    if (!user) return;
    const me = leaders.find(l => l.userId === user.uid);
    const state = getSurvivorState(me);
    if (!state.joined || !state.alive) return;
    if (isGameLocked(game)) { alert("That game already kicked off."); return; }
    if (state.currentPick) {
      const curGame = findGameForTeam(state.currentPick);
      if (curGame && isGameLocked(curGame)) { alert("Your pick is locked — that team's game already started."); return; }
    }
    if (state.usedElsewhere.includes(abbr)) { alert(`You already used ${abbr} this season.`); return; }
    if (!window.confirm(`Use ${abbr} for Week ${currentWeek}? You won't be able to pick them again this season.`)) return;
    try {
      if (!game.date) { alert("Can't lock this game's kickoff time — try again in a minute."); return; }
      await setDoc(doc(db, PICKS_COLLECTION, user.uid), {
        userId: user.uid, userName: user.displayName, photo: user.photoURL, email: user.email,
        [`survivor_week${currentWeek}`]: abbr,
        [`survivor_week${currentWeek}_pickedAt`]: serverTimestamp(),
        [`survivor_week${currentWeek}_lockAt`]: new Date(game.date) // server-side lock: rules refuse changes after kickoff
      }, { merge: true });
    } catch (e) { console.error(e); alert(survivorError(e)); }
  };

  // --- ADMIN ACTIONS ---
  const isPlayerAdmin = (email) => !!email && (isAdminEmail(email) || adminEmails.some(e => e.toLowerCase() === email.toLowerCase()));
  const toggleAdminRole = async (email) => {
    if (isAdminEmail(email)) return; // founders are managed in code + rules
    const has = adminEmails.some(e => e.toLowerCase() === email.toLowerCase());
    const msg = has
      ? `Remove admin access from ${email}?`
      : `Make ${email} an admin? They'll be able to manage payments, picks, winners, and members.`;
    if (!window.confirm(msg)) return;
    try {
      await updateDoc(doc(db, "config", "settings"), { adminEmails: has ? arrayRemove(email) : arrayUnion(email) });
    } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  // 💾 Backups: full JSON snapshot of the season (picks, payments, config) + cloud history + restore
  const buildBackupSnapshot = async () => {
    const snap = await getDocs(collection(db, PICKS_COLLECTION));
    const players = {};
    snap.forEach(d => { players[d.id] = d.data(); });
    const settings = (await getDoc(doc(db, "config", "settings"))).data() || {};
    const priv = (await getDoc(doc(db, "config", "private"))).data() || {};
    return {
      app: 'pickempro', season: SEASON, exportedAt: new Date().toISOString(),
      collections: { [PICKS_COLLECTION]: players, 'config/settings': settings, 'config/private': priv }
    };
  };
  const triggerJsonDownload = (backup, suffix = '') => {
    const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    const stamp = (backup.exportedAt || new Date().toISOString()).slice(0, 16).replace(/[:T]/g, '-');
    a.download = `pickempro-backup-${SEASON}-${stamp}${suffix}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const downloadBackup = async () => {
    try {
      triggerJsonDownload(await buildBackupSnapshot());
    } catch (e) { console.error(e); alert("Backup failed: " + e.message); }
  };
  const applyBackupSnapshot = async (data) => {
    const players = data.collections && data.collections[PICKS_COLLECTION];
    if (data.app !== 'pickempro' || !players) { alert(`Not a valid ${PICKS_COLLECTION} backup file.`); return false; }
    if (!window.confirm(`Restore snapshot from ${data.exportedAt}?\n\nThis OVERWRITES all current picks, payments, and league settings with the backup's contents.`)) return false;
    const batch = writeBatch(db);
    Object.entries(players).forEach(([id, d]) => batch.set(doc(db, PICKS_COLLECTION, id), reviveTimestamps(d)));
    if (data.collections['config/settings']) batch.set(doc(db, "config", "settings"), reviveTimestamps(data.collections['config/settings']));
    if (data.collections['config/private']) batch.set(doc(db, "config", "private"), reviveTimestamps(data.collections['config/private']));
    await batch.commit();
    alert("✅ Snapshot restored.");
    return true;
  };
  const restoreBackup = async (file) => {
    try {
      await applyBackupSnapshot(JSON.parse(await file.text()));
    } catch (e) { console.error(e); alert("Restore failed: " + e.message); }
  };
  const loadCloudBackups = async () => {
    if (!isAdmin || PREVIEW || !auth.currentUser) return;
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch(`/api/backups?season=${SEASON}`, { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      const data = await res.json();
      setCloudBackups(data.items || []);
      setCloudCronConfigured(!!data.cronConfigured);
    } catch (e) { console.warn("Cloud backups list failed", e); }
  };
  const saveCloudSnapshot = async (source = 'admin', silent = false) => {
    if (!isAdmin || PREVIEW || !auth.currentUser) return;
    setCloudBusy(true);
    try {
      const backup = await buildBackupSnapshot();
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/backups', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ season: SEASON, source, backup })
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      await loadCloudBackups();
      if (!silent) alert("☁️ Cloud snapshot saved!");
    } catch (e) {
      console.error("Cloud backup failed", e);
      if (!silent) alert("Cloud backup failed: " + e.message);
    } finally { setCloudBusy(false); }
  };
  const fetchCloudSnapshot = async (key) => {
    const token = await auth.currentUser.getIdToken();
    const res = await fetch(`/api/backups?season=${SEASON}&key=${encodeURIComponent(key)}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.json();
  };
  const downloadCloudSnapshot = async (key) => {
    try { triggerJsonDownload(await fetchCloudSnapshot(key), '-cloud'); }
    catch (e) { console.error(e); alert("Download failed: " + e.message); }
  };
  const restoreCloudSnapshot = async (key) => {
    try { await applyBackupSnapshot(await fetchCloudSnapshot(key)); }
    catch (e) { console.error(e); alert("Restore failed: " + e.message); }
  };
  useEffect(() => {
    if (view === 'admin' && adminTab === 'overview' && isAdmin && !PREVIEW) {
      loadCloudBackups();
      loadAdminPushInfo();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [view, adminTab, isAdmin]);

  // 🔔 Push notifications & Admin Nudge Center actions
  const getPlayerPhone = (email) => {
    const e = String(email || '').trim();
    if (!e) return '';
    return phoneNumbers[sanitizeEmail(e.toLowerCase())] || phoneNumbers[sanitizeEmail(e)] || '';
  };
  const dismissPushBanner = () => {
    setPushBannerDismissed(true);
    try { localStorage.setItem(PUSH_DISMISSED_KEY, '1'); } catch { /* storage unavailable */ }
  };
  const loadAdminPushInfo = async () => {
    if (!isAdmin || PREVIEW || !auth.currentUser) return;
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/push?scope=admin', { headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok) return;
      const data = await res.json();
      setPushConfigured(!!data.configured);
      setVapidPublicKey(data.vapidPublicKey || null);
      setAdminPushInfo({
        cronReady: !!data.cronReady,
        subscribers: Array.isArray(data.subscribers) ? data.subscribers : [],
        recentLog: Array.isArray(data.recentLog) ? data.recentLog : [],
      });
    } catch (e) { console.warn('Admin push info load failed', e); }
  };
  const enablePushReminders = async () => {
    setPushFeedback(null);
    if (PREVIEW) {
      setPushSubscribed(true);
      setPushDeviceCount(1);
      setPushFeedback({ ok: true, msg: '✅ Preview mode: reminders toggled on!' });
      return;
    }
    if (isIosDevice() && !isStandalonePwa()) {
      setPushFeedback({ ok: false, msg: 'On iPhone/iPad, add Pick \'Em Pro to your Home Screen first, then open it from the icon.' });
      return;
    }
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      setPushFeedback({ ok: false, msg: 'This browser doesn\'t support push notifications. Try Chrome, Edge, or Safari (Home Screen app on iOS).' });
      return;
    }
    if (!pushConfigured || !vapidPublicKey) {
      setPushFeedback({ ok: false, msg: 'Push alerts aren\'t turned on by the commissioner yet (VAPID keys needed in Netlify).' });
      return;
    }
    setPushBusy(true);
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') {
        setPushFeedback({ ok: false, msg: perm === 'denied' ? 'Notifications are blocked in your browser/phone settings. Allow them for this site and try again.' : 'Permission dismissed — tap Enable when ready.' });
        return;
      }
      const reg = await navigator.serviceWorker.register('/sw.js', { scope: '/' });
      await navigator.serviceWorker.ready;
      const existing = await reg.pushManager.getSubscription();
      const sub = existing || await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(vapidPublicKey),
      });
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'subscribe', subscription: sub.toJSON() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setPushSubscribed(true);
      setPushDeviceCount(data.deviceCount || 1);
      setPushBannerDismissed(true);
      setPushFeedback({ ok: true, msg: '✅ Reminders enabled! Tap "Send Test Alert" to verify your phone gets it.' });
      if (isAdmin) loadAdminPushInfo();
    } catch (e) {
      console.error('Enable push failed', e);
      setPushFeedback({ ok: false, msg: `Couldn't enable push: ${e.message}` });
    } finally { setPushBusy(false); }
  };
  const disablePushReminders = async () => {
    setPushFeedback(null);
    if (PREVIEW) {
      setPushSubscribed(false);
      setPushDeviceCount(0);
      setPushFeedback({ ok: true, msg: 'Preview mode: reminders turned off.' });
      return;
    }
    setPushBusy(true);
    try {
      let endpoint;
      if ('serviceWorker' in navigator) {
        const reg = await navigator.serviceWorker.getRegistration('/sw.js');
        const sub = reg ? await reg.pushManager.getSubscription() : null;
        if (sub) {
          endpoint = sub.endpoint;
          await sub.unsubscribe().catch(() => {});
        }
      }
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'unsubscribe', endpoint }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setPushSubscribed(!!data.subscribed);
      setPushDeviceCount(data.deviceCount || 0);
      setPushFeedback({ ok: true, msg: 'Turned off reminders on this device.' });
      if (isAdmin) loadAdminPushInfo();
    } catch (e) {
      console.error('Disable push failed', e);
      setPushFeedback({ ok: false, msg: `Couldn't disable push: ${e.message}` });
    } finally { setPushBusy(false); }
  };
  const sendTestPush = async () => {
    setPushFeedback(null);
    if (PREVIEW) {
      setPushFeedback({ ok: true, msg: '✅ Preview mode: test alert simulated!' });
      return;
    }
    setPushBusy(true);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'test' }),
      });
      const data = await res.json();
      if (!res.ok || !data.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setPushFeedback({ ok: true, msg: `📲 Test alert sent to ${data.sent} device${data.sent === 1 ? '' : 's'}!` });
    } catch (e) {
      console.error('Test push failed', e);
      setPushFeedback({ ok: false, msg: e.message });
    } finally { setPushBusy(false); }
  };
  const sendAdminPushRemind = async (targets, customMessage) => {
    if (!targets.length) return;
    setNudgeResult(null);
    if (PREVIEW) {
      const subEmails = new Set(adminPushInfo.subscribers.map(s => s.email.toLowerCase()));
      const reached = targets.filter(t => subEmails.has(String(t.email || '').toLowerCase())).length;
      setNudgeResult({ ok: true, msg: `Preview: would push ${reached} player${reached === 1 ? '' : 's'} · ${targets.length - reached} have push off` });
      return;
    }
    setNudgeBusy(true);
    try {
      const token = await auth.currentUser.getIdToken();
      const res = await fetch('/api/push', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'remind', week: currentWeek, targets, message: customMessage }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setNudgeResult({
        ok: true,
        msg: `🔔 Sent to ${data.reachedCount} player${data.reachedCount === 1 ? '' : 's'} (${data.sent} device${data.sent === 1 ? '' : 's'})${data.noPushCount ? ` · ${data.noPushCount} have push off` : ''}${data.pruned ? ` · ${data.pruned} stale removed` : ''}`,
      });
      loadAdminPushInfo();
    } catch (e) {
      console.error('Admin push remind failed', e);
      setNudgeResult({ ok: false, msg: `Push failed: ${e.message}` });
    } finally { setNudgeBusy(false); }
  };
  const copyNudgeText = async (text) => {
    try {
      await navigator.clipboard.writeText(text);
      setNudgeCopied(true);
      setTimeout(() => setNudgeCopied(false), 2000);
    } catch {
      alert('Copy failed — select the message text above and copy it manually.');
    }
  };
  const openEditPhoneFor = (email) => {
    const clean = String(email || '').toLowerCase().trim();
    const matched = guestList.find(g => g.toLowerCase().trim() === clean) || clean;
    setAdminProfileEmail(matched);
    setAdminProfilePhone(phoneNumbers[sanitizeEmail(matched)] || '');
    setAdminProfileName(nicknames[sanitizeEmail(matched)] || '');
    setAdminTab('players');
  };

  // Roster management: works even for members who haven't logged in yet (placeholder docs)
  const findRealPlayerByEmail = (email) => leaders.find(l => !String(l.userId).startsWith('guest_') && (l.email || '').toLowerCase() === email.toLowerCase());
  const findPlaceholderByEmail = (email) => leadersRaw.find(l => l.userId === `guest_${sanitizeEmail(email.toLowerCase())}`);
  const toggleRosterConfirm = async (email) => {
    const target = findRealPlayerByEmail(email) || findPlaceholderByEmail(email);
    try {
      if (target) {
        await updateDoc(doc(db, PICKS_COLLECTION, target.userId), { confirmed: target.confirmed !== true });
      } else {
        const phId = `guest_${sanitizeEmail(email.toLowerCase())}`;
        await setDoc(doc(db, PICKS_COLLECTION, phId), {
          userId: phId, userName: nicknames[sanitizeEmail(email)] || email.split('@')[0], photo: '',
          email: email.toLowerCase(), placeholderFor: email.toLowerCase(), confirmed: true
        });
      }
    } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const togglePrepaidWeekly = async (player) => {
    try { await updateDoc(doc(db, PICKS_COLLECTION, player.userId), { prepaid_weekly: player.prepaid_weekly !== true }); }
    catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const toggleSurvivorPackage = async (player) => {
    // Paying for survivor also joins them; unpaying leaves them in the game but owing
    try {
      await updateDoc(doc(db, PICKS_COLLECTION, player.userId), player.survivor_paid === true
        ? { survivor_paid: false }
        : { survivor_paid: true, survivor_optIn: true });
    } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const toggleAllInPaid = async (player) => {
    const isAllIn = player.prepaid_weekly === true && player.season_paid === true && player.survivor_paid === true;
    try {
      await updateDoc(doc(db, PICKS_COLLECTION, player.userId), isAllIn
        ? { prepaid_weekly: false, season_paid: false, survivor_paid: false }
        : { prepaid_weekly: true, season_paid: true, survivor_paid: true, survivor_optIn: true });
    } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const deletePlaceholder = async (email) => {
    const ph = findPlaceholderByEmail(email);
    if (!ph) return;
    if (!window.confirm(`Remove the roster spot for ${email}? (Their real account, if any, is untouched — re-mark payments there.)`)) return;
    try { await deleteDoc(doc(db, PICKS_COLLECTION, ph.userId)); }
    catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  // Carry roster/payment flags + any admin-entered picks from a placeholder onto the real account (real's own values win), then drop the placeholder
  const ROSTER_MERGE_KEYS = [
    'confirmed', 'prepaid_weekly', 'season_paid', 'survivor_paid', 'survivor_optIn',
    ...Array.from({ length: 18 }, (_, i) => [
      `paid_week${i + 1}`,
      `week${i + 1}`, `tiebreaker_week${i + 1}`, `week${i + 1}_submittedAt`, `week${i + 1}_enteredBy`,
      `survivor_week${i + 1}`, `survivor_week${i + 1}_pickedAt`, `survivor_week${i + 1}_lockAt`
    ]).flat()
  ];
  const mergePlaceholderInto = async (ph, real) => {
    const patch = {};
    ROSTER_MERGE_KEYS.forEach(k => {
      const rv = real[k];
      const realHas = rv !== undefined && !(typeof rv === 'object' && rv !== null && !(rv instanceof Timestamp) && Object.keys(rv).length === 0);
      if (ph[k] !== undefined && !realHas) patch[k] = ph[k];
    });
    if (Object.keys(patch).length) await updateDoc(doc(db, PICKS_COLLECTION, real.userId), patch);
    await deleteDoc(doc(db, PICKS_COLLECTION, ph.userId));
  };
  const mergePlaceholder = async (email) => {
    const ph = findPlaceholderByEmail(email);
    const real = findRealPlayerByEmail(email);
    if (!ph || !real) return;
    if (!window.confirm(`Move ${getDisplayName(real)}'s roster flags and picks from the placeholder onto their real account and remove the placeholder?`)) return;
    try { await mergePlaceholderInto(ph, real); }
    catch (e) { console.error(e); alert("Error: " + e.message); }
  };

  // 🤝 Auto-merge: when an admin is online and a roster spot's person has signed in, merge silently
  const autoMergedRef = useRef(new Set());
  useEffect(() => {
    if (!isAdmin || PREVIEW) return;
    const isPh = (l) => String(l.userId).startsWith('guest_');
    leadersRaw.filter(l => isPh(l) && l.placeholderFor).forEach(ph => {
      const email = String(ph.placeholderFor).toLowerCase();
      if (autoMergedRef.current.has(email)) return;
      const real = leadersRaw.find(l => !isPh(l) && (l.email || '').toLowerCase() === email);
      if (!real) return;
      autoMergedRef.current.add(email); // once per session, even if it fails — no retry storms
      mergePlaceholderInto(ph, real).catch(e => console.error("Auto-merge failed for " + email, e));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [leadersRaw, isAdmin]);
  const resetSurvivorPick = async (userId) => {
    if (!window.confirm(`Clear this player's Week ${currentWeek} survivor pick?`)) return;
    try {
      await updateDoc(doc(db, PICKS_COLLECTION, userId), { [`survivor_week${currentWeek}`]: deleteField() });
    } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const toggleSeasonPaid = async (userId, currentStatus) => {
     try {
       await updateDoc(doc(db, PICKS_COLLECTION, userId), { season_paid: !currentStatus });
     } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const toggleSurvivorPaid = async (userId, currentStatus) => {
     try {
       await updateDoc(doc(db, PICKS_COLLECTION, userId), { survivor_paid: !currentStatus });
     } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const toggleSelectUser = (userId) => { setSelectedPaidUsers(prev => prev.includes(userId) ? prev.filter(id => id !== userId) : [...prev, userId]); };
  const toggleSelectAll = () => { if (selectedPaidUsers.length === leaders.length) { setSelectedPaidUsers([]); } else { setSelectedPaidUsers(leaders.map(l => l.userId)); } };

  const markSelectedPaid = async () => {
    if (!selectedPaidUsers.length) return;
    try {
      const batch = writeBatch(db);
      selectedPaidUsers.forEach((uid) => { batch.update(doc(db, PICKS_COLLECTION, uid), { [`paid_week${currentWeek}`]: true }); });
      await batch.commit();
      setSelectedPaidUsers([]);
    } catch (e) { console.error(e); alert("Error marking paid: " + e.message); }
  };
  const toggleWeekPayment = async (userId, weekNum, currentStatus) => {
     try {
       await updateDoc(doc(db, PICKS_COLLECTION, userId), { [`paid_week${weekNum}`]: !currentStatus });
     } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const submitAdminPicks = async () => {
    if (!adminTargetUser) return;
    try {
      await setDoc(doc(db, PICKS_COLLECTION, adminTargetUser.userId), {
          userId: adminTargetUser.userId, userName: adminTargetUser.userName, photo: adminTargetUser.photo || null,
          [`week${currentWeek}`]: adminTargetPicks,
          [`tiebreaker_week${currentWeek}`]: adminTargetTiebreaker,
          [`week${currentWeek}_submittedAt`]: serverTimestamp(),
          [`week${currentWeek}_enteredBy`]: user.email
        }, { merge: true });
      alert(`✅ Saved for ${getDisplayName(adminTargetUser)}!`);
    } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const updateGuestInfo = async () => {
     if (!adminProfileEmail) return;
     try {
       const name = adminProfileName.trim();
       await updateDoc(doc(db, "config", "settings"), {
         [`nicknames.${sanitizeEmail(adminProfileEmail)}`]: name ? name : deleteField()
       });
       await setDoc(doc(db, "config", "private"), { phones: { [sanitizeEmail(adminProfileEmail)]: adminProfilePhone } }, { merge: true });
       alert(`✅ Updated ${name || adminProfileEmail}`);
       setAdminProfileEmail(""); setAdminProfilePhone(""); setAdminProfileName("");
     } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const finalizeWeekWinner = async () => {
      const winner = calculateWeekWinner() || getDeclaredWinner();
      if (!winner) { alert("No winner calculated yet."); return; }
      const name = getDisplayName(winner);
      if (!window.confirm(`Declare ${name} as Week ${currentWeek} Winner?`)) return;
      try {
        await updateDoc(doc(db, "config", "settings"), {
          [`winners.${currentWeek}`]: name,
          // snapshot this week's ⚡ Power Points so season standings survive ESPN odds disappearing
          [`powerScores.${currentWeek}`]: Object.fromEntries(leaders.map(p => [p.userId, getPowerPointsForPlayer(p)])),
          // snapshot correct counts too — feeds the season 🆙 XP / level system
          [`weekScores.${currentWeek}`]: Object.fromEntries(leaders.map(p => [p.userId, getCorrectCountForPlayer(p)]))
        });
        saveCloudSnapshot('finalize', true);
        alert("✅ Winner Saved!");
      } catch (e) { console.error(e); alert("Error finalizing winner: " + e.message); }
  };
  const addGuest = async () => {
    if (!newEmailInput) return;
    const email = newEmailInput.toLowerCase().trim();
    const nickname = newNicknameInput.trim();
    const phone = newPhoneInput.trim();
    try {
      await updateDoc(doc(db, "config", "settings"), {
          allowedEmails: arrayUnion(email),
          [`nicknames.${sanitizeEmail(email)}`]: nickname
      });
      if (phone) {
        await setDoc(doc(db, "config", "private"), { phones: { [sanitizeEmail(email)]: phone } }, { merge: true });
      }
      setNewEmailInput(""); setNewNicknameInput(""); setNewPhoneInput("");
      alert(`✅ Added ${email}`);
    } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const removeGuest = async (email) => {
    if (!window.confirm(`Remove ${email}?`)) return;
    try {
      await updateDoc(doc(db, "config", "settings"), {
          allowedEmails: arrayRemove(email),
          [`nicknames.${sanitizeEmail(email)}`]: deleteField()
      });
      await updateDoc(doc(db, "config", "private"), { [`phones.${sanitizeEmail(email)}`]: deleteField() }).catch(() => {});
    } catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const togglePicksVisibility = async () => {
    try { await updateDoc(doc(db, "config", "settings"), { picksVisible: !picksVisible }); }
    catch (e) { console.error(e); alert("Error: " + e.message); }
  };
  const resetPicks = async (userId) => {
    if (!window.confirm("Reset this player's picks for the week?")) return;
    try {
      await updateDoc(doc(db, PICKS_COLLECTION, userId), {
        [`week${currentWeek}`]: deleteField(),
        [`tiebreaker_week${currentWeek}`]: deleteField()
      });
    } catch (e) { console.error(e); alert("Error: " + e.message); }
  };

  // --- RENDER HELPERS ---
  const renderPicksGrid = (targetPicks, setTargetPicks, targetTiebreaker, setTargetTiebreaker, adminMode = false) => (
    <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))', gap: '14px', maxWidth: '820px', margin: '0 auto' }}>
        {games.map((game, i) => {
          const home = game.competitions[0].competitors.find(c => c.homeAway === 'home');
          const away = game.competitions[0].competitors.find(c => c.homeAway === 'away');
          if (!home || !away) return null;
          const odds = game.pregameLine || game.oddsString || "";
          const myPick = targetPicks[game.id];
          const locked = !adminMode && (hasSubmitted || isGameLocked(game));
          const pickTeam = (abbr) => selectTeam(game, abbr, targetPicks, setTargetPicks, adminMode);
          const tile = (side) => {
            const abbr = side.team.abbreviation;
            const ptVal = getPickPointValue(game, abbr);
            const spread = getTeamSpread(game, abbr);
            return (
              <div
                className={`team-tile ${myPick === abbr ? 'selected' : ''} ${locked ? 'noclick' : ''}`}
                onClick={locked ? undefined : () => pickTeam(abbr)}
              >
                {side.team.logo ? <img src={side.team.logo} alt={abbr} /> : <div className="team-logo-fallback">🏈</div>}
                <div>{abbr}</div>
                <div style={{ display: 'flex', gap: '5px', alignItems: 'center' }}>
                  {spread && <span className={`odds-tag ${spread.startsWith('+') ? 'dog' : ''}`}>{spread}</span>}
                  {odds && <span className={`pt-badge ${ptVal === 3 ? 'pt3' : ptVal === 2 ? 'pt2' : ''}`}>⚡{ptVal}</span>}
                </div>
                {skullPop && skullPop.gameId === game.id && skullPop.side === abbr && <span className="skull-pop">💀</span>}
              </div>
            );
          };
          return (
            <div key={game.id} className={`game-card ${locked ? 'locked' : ''}`} style={{ animationDelay: `${Math.min(i * 40, 400)}ms` }}>
              <div className="game-card-top">
                <span>{isGameLocked(game) && !adminMode ? '🔒 ' : ''}<SlotChip game={game} />{game.status.type.shortDetail}</span>
                <span className="odds">{odds}</span>
              </div>
              <div className="game-card-teams">
                {tile(away)}
                <div className="vs">@</div>
                {tile(home)}
              </div>
            </div>
          );
        })}
        <div className="glass tb-card">
          {(() => {
            const mnf = getMnfGame();
            const comp = mnf?.competitions?.[0]?.competitors || [];
            const tbAway = comp.find(c => c.homeAway === 'away')?.team.abbreviation;
            const tbHome = comp.find(c => c.homeAway === 'home')?.team.abbreviation;
            const nightGames = mnf?.date ? games.filter(g => g.date && new Date(g.date).toDateString() === new Date(mnf.date).toDateString()).length : 0;
            const when = mnf?.date ? new Date(mnf.date).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' }) : '';
            return (<>
              <h3 style={{ margin: '0 0 6px 0' }}>Tiebreaker · MNF Total</h3>
              {mnf && tbAway && tbHome && (
                <div style={{ fontSize: '14px', color: 'var(--accent)', fontWeight: 800, marginBottom: '4px' }}>{tbAway} @ {tbHome}{when ? ` · ${when}` : ''}</div>
              )}
              {nightGames > 1 && tbAway && (
                <div style={{ fontSize: '12px', color: 'var(--gold)', fontWeight: 700, marginBottom: '6px' }}>⚠ {nightGames} games that night — the tiebreaker is the LAST one: {tbAway} @ {tbHome}</div>
              )}
              <div style={{ fontSize: '11px', color: 'var(--muted)', marginBottom: '12px', lineHeight: 1.6 }}>
                Guess both teams' combined final score (a 24–21 game = 45). Closest guess wins if the week ends in a tie.
              </div>
              <input type="number" className="tb-input" value={targetTiebreaker} onChange={(e) => { if (adminMode || !hasSubmitted) setTargetTiebreaker(e.target.value); }} placeholder="45" readOnly={!adminMode && hasSubmitted} />
            </>);
          })()}
        </div>
    </div>
  );

  const declaredWinner = getDeclaredWinner();
  const mnfActualTotal = getMnfActualTotal();
  const mnfLocked = games.length > 0 && isGameLocked(getMnfGame());

  // 🔔 Derived missing-pick & reminder state
  const unlockedGames = getUnlockedGames();
  const nextUnlockedGame = unlockedGames[0] || null;
  const nextGameComp = nextUnlockedGame?.competitions?.[0]?.competitors || [];
  const nextAwayAbbr = nextGameComp.find(c => c.homeAway === 'away')?.team?.abbreviation || '';
  const nextHomeAbbr = nextGameComp.find(c => c.homeAway === 'home')?.team?.abbreviation || '';
  const msUntilNextKickoff = nextUnlockedGame?.date ? new Date(nextUnlockedGame.date).getTime() - nowTick : null;
  const isActiveWeek = !liveNflWeek || currentWeek === liveNflWeek;
  const myPlayer = user ? leaders.find(l => l.userId === user.uid) : null;
  const mySurvivorState = myPlayer ? getSurvivorState(myPlayer) : { joined: false, alive: false, currentPick: null };
  const myMissingWeekly = isActiveWeek && games.length > 0 && unlockedGames.length > 0 && !hasSubmitted;
  const myMissingSurvivor = isActiveWeek && games.length > 0 && unlockedGames.length > 0 && mySurvivorState.joined && mySurvivorState.alive && !mySurvivorState.currentPick;
  const missingUrgency = msUntilNextKickoff !== null && msUntilNextKickoff <= 3 * 3600_000
    ? 'urgent'
    : msUntilNextKickoff !== null && msUntilNextKickoff <= 24 * 3600_000
      ? 'soon'
      : 'open';
  const myDraftCount = !hasSubmitted ? Object.keys(picks).filter(id => unlockedGames.some(g => g.id === id)).length : 0;
  const hasAnyConfirmed = leaders.some(l => l.confirmed === true);
  const adminRosterPool = (hasAnyConfirmed && nudgeScope === 'confirmed') ? leaders.filter(l => l.confirmed === true) : leaders;
  const adminMissingEntries = adminRosterPool.map(p => {
    const missingWeekly = !p[`week${currentWeek}`] || Object.keys(p[`week${currentWeek}`]).length === 0;
    const sv = getSurvivorState(p);
    const missingSurvivor = sv.joined && sv.alive && !sv.currentPick;
    return { player: p, missingWeekly, missingSurvivor };
  }).filter(x => x.missingWeekly || x.missingSurvivor);
  const adminMissingCount = unlockedGames.length > 0 ? adminMissingEntries.length : 0;
  const showIosPrompt = isIosDevice() && !isStandalonePwa();
  const nextWhenShort = nextUnlockedGame?.date
    ? new Date(nextUnlockedGame.date).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })
    : '';
  const showBannerWeekly = myMissingWeekly && view !== 'picks';
  const showBannerSurvivor = myMissingSurvivor && view !== 'survivor';
  const showReminderBanner = view !== 'kickoff' && (showBannerWeekly || showBannerSurvivor);

  return (
    <div style={{ minHeight: '100vh', paddingBottom: '110px' }}>
      <header className="topbar">
        <div className="logo">🏈 <span>Pick 'Em <em>Pro</em></span><span className="season-chip">{SEASON} Season</span></div>
        {user && allowed && (
          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
            <button
              className={`bell-btn ${pushSubscribed ? 'on' : pushConfigured ? 'prompt' : ''}`}
              onClick={() => { setPushFeedback(null); setPushModalOpen(true); }}
              title={pushSubscribed ? 'Kickoff reminders enabled' : 'Set up kickoff reminders'}
              aria-label="Kickoff reminders"
            >
              <span>{pushSubscribed ? '🔔 On' : '🔔'}</span>
              {pushSubscribed && <span className="bell-dot bell-dot-green" />}
              {!pushSubscribed && (pushConfigured || showIosPrompt) && <span className="bell-dot bell-dot-gold" />}
            </button>
            <Avatar src={user.photoURL} name={user.displayName} size={34} />
            <button className="btn btn-danger" style={{ padding: '6px 14px', fontSize: '12px' }} onClick={handleLogout}>Logout</button>
          </div>
        )}
      </header>

      {!user || !allowed ? (
        <div className="hero">
          <div className="hero-ball">🏈</div>
          <h1 className="hero-title">Pick 'Em <span>Pro</span></h1>
          <p className="hero-sub">Weekly NFL picks · One pot · Bragging rights included</p>
          <button className="cta" onClick={handleLogin}>Enter League</button>
        </div>
      ) : (
        <>
          <nav className="tabs">
            {new Date() < SEASON_KICKOFF && <button className={`tab ${view === 'kickoff' ? 'active' : ''}`} onClick={() => setView('kickoff')}>🚀 Kickoff</button>}
            <button className={`tab ${view === 'dashboard' ? 'active' : ''}`} onClick={() => setView('dashboard')}>Dashboard</button>
            <button className={`tab ${view === 'picks' ? 'active' : ''}`} onClick={() => setView('picks')}>
              {hasSubmitted ? "✅ My Picks" : "Make Picks"}
              {myMissingWeekly && <span className={`tab-dot ${missingUrgency === 'urgent' ? 'tab-dot-red' : 'tab-dot-gold'}`} />}
            </button>
            <button className={`tab ${view === 'matrix' ? 'active' : ''}`} onClick={() => setView('matrix')}>All Picks</button>
            <button className={`tab ${view === 'survivor' ? 'active' : ''}`} onClick={() => setView('survivor')}>
              🛡️ Survivor
              {myMissingSurvivor && <span className={`tab-dot ${missingUrgency === 'urgent' ? 'tab-dot-red' : 'tab-dot-gold'}`} />}
            </button>
            <button className={`tab ${view === 'winners' ? 'active' : ''}`} onClick={() => setView('winners')}>Winners</button>
            {isAdmin && (
              <button className={`tab admin ${view === 'admin' ? 'active' : ''}`} onClick={() => setView('admin')}>
                👑 Admin
                {adminMissingCount > 0 && <span className="tab-count">{adminMissingCount}</span>}
              </button>
            )}
          </nav>
          <div style={{ textAlign: 'center', margin: '14px 0 22px 0' }}>
            <select className="select" value={currentWeek} onChange={(e) => setCurrentWeek(Number(e.target.value))}>
              {[...Array(18)].map((_, i) => <option key={i+1} value={i+1}>Week {i+1}</option>)}
            </select>
          </div>

          <main style={{ maxWidth: '900px', margin: '0 auto', padding: '0 16px' }}>
            {(gamesError || picksError) && (
              <div className="glass" style={{ padding: '12px 16px', marginBottom: '18px', borderColor: 'rgba(255,92,108,0.45)', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
                <span style={{ fontSize: '13px', color: 'var(--red)' }}>⚠️ {gamesError || picksError}</span>
                <button className="btn btn-ghost" style={{ padding: '6px 14px', fontSize: '12px' }} onClick={() => setReloadTick(t => t + 1)}>↻ Retry</button>
              </div>
            )}

            {showReminderBanner && (
              <div className={`reminder-banner ${missingUrgency === 'urgent' ? 'urgent' : missingUrgency === 'soon' ? 'soon' : showBannerSurvivor && !showBannerWeekly ? 'survivor' : ''}`}>
                <div className="reminder-banner-main">
                  <div className="reminder-banner-top">
                    <span className={`pill ${missingUrgency === 'urgent' ? 'pill-red' : missingUrgency === 'soon' ? 'pill-gold' : 'pill-green'}`}>
                      {missingUrgency === 'urgent' ? '🚨 LOCKING SOON' : missingUrgency === 'soon' ? '⏰ PICKS DUE' : `🏈 WEEK ${currentWeek} OPEN`}
                    </span>
                    <span className="reminder-banner-title">
                      {showBannerWeekly && showBannerSurvivor
                        ? `Your Week ${currentWeek} & Survivor picks aren't in`
                        : showBannerSurvivor
                          ? `Your Week ${currentWeek} Survivor pick isn't in`
                          : `Your Week ${currentWeek} picks aren't in yet`}
                    </span>
                  </div>
                  <div className="reminder-banner-sub">
                    {nextUnlockedGame && nextAwayAbbr && nextHomeAbbr && (
                      <>Next kickoff: <b style={{ color: 'var(--text)' }}>{nextAwayAbbr} @ {nextHomeAbbr}</b>{msUntilNextKickoff !== null ? ` · in ${formatCountdown(msUntilNextKickoff)}` : ''}</>
                    )}
                    {showBannerWeekly && myDraftCount > 0 && (
                      <> · <span style={{ color: 'var(--gold)' }}>{myDraftCount}/{unlockedGames.length} picked — don't forget to submit!</span></>
                    )}
                    {showBannerSurvivor && !showBannerWeekly && (
                      <> · Miss a week and you're eliminated from Survivor</>
                    )}
                  </div>
                </div>
                <div className="reminder-banner-actions">
                  {showBannerWeekly && (
                    <button className="btn btn-green" style={{ padding: '8px 15px', fontSize: '12px' }} onClick={() => setView('picks')}>Make Picks →</button>
                  )}
                  {showBannerSurvivor && (
                    <button className="btn btn-gold" style={{ padding: '8px 15px', fontSize: '12px' }} onClick={() => setView('survivor')}>Pick Survivor →</button>
                  )}
                </div>
              </div>
            )}

            {/* === 🚀 KICKOFF (pre-season lobby: confirm, costs, rules, tab guide) === */}
            {view === 'kickoff' && (() => {
              const msLeft = Math.max(0, SEASON_KICKOFF - new Date());
              const days = Math.floor(msLeft / 86400000);
              const hours = Math.floor((msLeft % 86400000) / 3600000);
              const mins = Math.floor((msLeft % 3600000) / 60000);
              const me = user ? leaders.find(l => l.userId === user.uid) : null;
              const confirmedPlayers = leaders.filter(l => l.confirmed === true);
              const survPool = getSurvivorPlayers();
              const weeklySeasonTotal = 17 * ENTRY_FEE + 20; // 17 normal weeks + Thanksgiving
              const allInTotal = weeklySeasonTotal + SEASON_POT_FEE + SURVIVOR_FEE;
              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '20px', maxWidth: '680px', margin: '0 auto' }}>

                  {/* ⏳ Countdown + confirm */}
                  <div className="pot-card">
                    <div className="pot-label">🏈 Season {SEASON} kicks off in</div>
                    <div className="pot-amount" style={{ fontSize: '44px' }}>{days}d {hours}h {mins}m</div>
                    <div className="pot-sub">Wednesday, Sept 9 · picks lock at each game's kickoff</div>
                    {me?.confirmed === true
                      ? <span className="pill pill-green" style={{ fontSize: '13px', padding: '8px 18px' }}>✅ YOU'RE ON THE {SEASON} ROSTER</span>
                      : <span style={{ fontSize: '13px', color: 'var(--muted)' }}>Roster spots are added by the commissioner — ping Luis to get in 🏈</span>}
                  </div>

                  {/* 💰 Live pots per game */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: '14px' }}>
                    <div className="glass" style={{ padding: '16px', textAlign: 'center' }}>
                      <div className="section-label" style={{ margin: 0 }}>🏈 Weekly Pot</div>
                      <div style={{ fontFamily: 'var(--font-display)', fontSize: '32px', fontWeight: 700, color: 'var(--accent)' }}>${confirmedPlayers.length * ENTRY_FEE}</div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>every week · {confirmedPlayers.length} in</div>
                    </div>
                    <div className="glass" style={{ padding: '16px', textAlign: 'center' }}>
                      <div className="section-label" style={{ margin: 0, color: 'var(--gold)' }}>👑 Season Pot</div>
                      <div style={{ fontFamily: 'var(--font-display)', fontSize: '32px', fontWeight: 700, color: 'var(--gold)' }}>${getSeasonPotPlayers().length * SEASON_POT_FEE}</div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>whole season · {getSeasonPotPlayers().length} in</div>
                    </div>
                    <div className="glass" style={{ padding: '16px', textAlign: 'center' }}>
                      <div className="section-label" style={{ margin: 0, color: 'var(--gold)' }}>🛡️ Survivor Pot</div>
                      <div style={{ fontFamily: 'var(--font-display)', fontSize: '32px', fontWeight: 700, color: 'var(--gold)' }}>${survPool.length * SURVIVOR_FEE}</div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>last standing · {survPool.length} entered</div>
                    </div>
                    <div className="glass" style={{ padding: '16px', textAlign: 'center', borderColor: 'rgba(0,229,137,0.35)' }}>
                      <div className="section-label" style={{ margin: 0, color: 'var(--accent)' }}>💰 Total In Play</div>
                      <div style={{ fontFamily: 'var(--font-display)', fontSize: '32px', fontWeight: 700, color: 'var(--accent)', textShadow: '0 0 25px var(--accent-glow)' }}>${confirmedPlayers.length * ENTRY_FEE + getSeasonPotPlayers().length * SEASON_POT_FEE + survPool.length * SURVIVOR_FEE}</div>
                      <div style={{ fontSize: '11px', color: 'var(--muted)' }}>weekly + season + survivor</div>
                    </div>
                  </div>

                  {/* 👥 Who's playing */}
                  <div className="glass" style={{ overflow: 'hidden' }}>
                    <div className="row" style={{ background: 'rgba(255,255,255,0.03)' }}>
                      <span className="section-label" style={{ margin: 0 }}>Who's Playing</span>
                      <span className="section-label" style={{ margin: 0 }}>{confirmedPlayers.length} confirmed</span>
                    </div>
                    {confirmedPlayers.length === 0 && <div style={{ padding: '18px', textAlign: 'center', color: 'var(--muted)' }}>Nobody yet — be the first 🚀</div>}
                    {confirmedPlayers.map(p => (
                      <div key={p.userId} className="row">
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                          <Avatar src={p.photo} name={getDisplayName(p)} />
                          <span style={{ fontWeight: 700 }}>{getDisplayName(p)}</span>
                        </div>
                        <span style={{ fontSize: '12px', color: 'var(--gold)' }}>{[p.season_paid === true ? '👑 Season' : null, p.survivor_optIn === true ? '🛡️ Survivor' : null].filter(Boolean).join(' · ')}</span>
                      </div>
                    ))}
                  </div>

                  {/* 💵 What it costs */}
                  <div className="glass" style={{ padding: '20px 22px' }}>
                    <h3 style={{ marginTop: 0, fontSize: '15px', color: 'var(--muted)' }}>💵 What It Costs</h3>
                    <div className="welcome-game"><span className="wg-icon">🏈</span><div><b>Weekly Pick 'Em</b> — ${ENTRY_FEE} each week you play ($20 on Thanksgiving, Week {DOUBLE_FEE_WEEK}). All 18 weeks = ${weeklySeasonTotal}.</div></div>
                    <div className="welcome-game"><span className="wg-icon">👑</span><div><b>Season Championship</b> — ${SEASON_POT_FEE} once, covers the whole season.</div></div>
                    <div className="welcome-game"><span className="wg-icon">🛡️</span><div><b>Survivor Pool</b> — ${SURVIVOR_FEE} once. Totally optional.</div></div>
                    <div className="welcome-game"><span className="wg-icon">⚡</span><div><b>Power Points</b> — free, runs automatically on your weekly picks.</div></div>
                    <div style={{ marginTop: '12px', textAlign: 'center', fontSize: '14px' }}>
                      🎯 All-in for the season: <b style={{ color: 'var(--gold)' }}>${allInTotal}</b> &nbsp;·&nbsp; Weekly picks only: <b style={{ color: 'var(--accent)' }}>${weeklySeasonTotal}</b>
                    </div>
                    <div style={{ textAlign: 'center', marginTop: '14px' }}>
                      <a className="btn btn-gold" style={{ textDecoration: 'none', display: 'inline-block' }} href="https://venmo.com/u/MrDoom" target="_blank" rel="noreferrer">Pay on Venmo → @MrDoom</a>
                    </div>
                  </div>

                  {/* 📜 Rules */}
                  <div className="glass" style={{ padding: '20px 22px' }}>
                    <h3 style={{ marginTop: 0, fontSize: '15px', color: 'var(--muted)' }}>📜 The Rules</h3>
                    <ul style={{ margin: 0, paddingLeft: '20px', fontSize: '13px', color: 'var(--muted)', lineHeight: 1.9 }}>
                      <li>Pick a winner for every game each week, plus the MNF total-score tiebreaker.</li>
                      <li>Every game locks at its kickoff — no picks or changes after a game starts.</li>
                      <li>Everyone's picks reveal automatically at each kickoff.</li>
                      <li>Most correct picks wins the week; closest MNF total breaks ties.</li>
                      <li>Survivor: one team per week, never reuse a team, lose and you're out.</li>
                    </ul>
                  </div>

                  {/* 🗺️ Tab guide */}
                  <div className="glass" style={{ padding: '20px 22px' }}>
                    <h3 style={{ marginTop: 0, fontSize: '15px', color: 'var(--muted)' }}>🗺️ Around the App</h3>
                    <div style={{ fontSize: '13px', lineHeight: 2.1 }}>
                      <div><b style={{ color: 'var(--accent)' }}>Dashboard</b> — live scores, this week's pot, who's paid and picked</div>
                      <div><b style={{ color: 'var(--accent)' }}>Make Picks</b> — lock in your weekly picks and tiebreaker</div>
                      <div><b style={{ color: 'var(--accent)' }}>All Picks</b> — everyone's picks, standings, and win odds</div>
                      <div><b style={{ color: 'var(--accent)' }}>Survivor</b> — the optional last-one-standing side game</div>
                      <div><b style={{ color: 'var(--accent)' }}>Winners</b> — weekly winners, season championship, power standings</div>
                    </div>
                  </div>
                </div>
              );
            })()}

            {/* === DASHBOARD === */}
            {view === 'dashboard' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '28px' }}>
                {new Date() < SEASON_KICKOFF && user && leaders.find(l => l.userId === user.uid)?.confirmed !== true && (
                  <div className="glass" style={{ padding: '14px 18px', display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap' }}>
                    <span style={{ fontSize: '14px' }}>⏳ The {SEASON} season kicks off Sept 9 — you're not on the roster yet. Ping the commissioner!</span>
                    <button className="btn btn-green" style={{ padding: '8px 16px', fontSize: '13px' }} onClick={() => setView('kickoff')}>🚀 View Kickoff</button>
                  </div>
                )}
                {!pushSubscribed && !pushBannerDismissed && (pushConfigured || showIosPrompt) && (
                  <div className="glass push-setup-strip">
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px', flex: '1 1 240px' }}>
                      <span style={{ fontSize: '20px' }}>🔔</span>
                      <div style={{ fontSize: '13px', lineHeight: 1.45 }}>
                        <b>Get phone alerts before kickoff</b>
                        <div style={{ fontSize: '11px', color: 'var(--muted)' }}>
                          {showIosPrompt ? 'iPhone/iPad: Add to Home Screen once to turn on lock-screen reminders.' : 'Automatic reminders if your picks or Survivor pick aren\'t in before TNF & Sunday.'}
                        </div>
                      </div>
                    </div>
                    <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                      <button className="btn btn-green" style={{ padding: '7px 14px', fontSize: '12px' }} onClick={() => { setPushFeedback(null); setPushModalOpen(true); }}>
                        {showIosPrompt ? 'How to enable' : 'Enable'}
                      </button>
                      <button className="btn btn-ghost" style={{ padding: '6px 10px', fontSize: '12px' }} onClick={dismissPushBanner} aria-label="Dismiss reminder prompt">✕</button>
                    </div>
                  </div>
                )}
                <div>
                  <div className="section-label">Live Scores</div>
                  <div className="score-strip">
                    {games.map((game) => {
                      const home = game.competitions[0].competitors.find(c => c.homeAway === 'home');
                      const away = game.competitions[0].competitors.find(c => c.homeAway === 'away');
                      if (!home || !away) return null;
                      const state = game.status?.type?.state;
                      return (
                        <div key={game.id} className="score-card">
                          <div className="score-row"><span>{away.team.abbreviation}</span><span style={{ color: game.winner === away.team.abbreviation ? 'var(--accent)' : 'inherit' }}>{away.score}</span></div>
                          <div className="score-row"><span>{home.team.abbreviation}</span><span style={{ color: game.winner === home.team.abbreviation ? 'var(--accent)' : 'inherit' }}>{home.score}</span></div>
                          <div className={`score-status ${state === 'in' ? 'live' : ''}`}>{state === 'in' && <span className="live-dot" />}{game.status.type.shortDetail}</div>
                        </div>
                      );
                    })}
                  </div>
                </div>

                {/* POT */}
                <div className="pot-card">
                  <div className="pot-label">Week {currentWeek} Pot</div>
                  <div className="pot-amount">${getCurrentPot()}</div>
                  <div className="pot-sub">{getWeekPlayers().length} players in · ${getWeeklyFee()} entry{currentWeek === DOUBLE_FEE_WEEK ? ' · 🦃 Double Gobble Week' : ''}</div>
                  <a className="btn btn-gold" style={{ textDecoration: 'none', display: 'inline-block' }} href="https://venmo.com/u/MrDoom" target="_blank" rel="noreferrer">Pay ${getWeeklyFee()} on Venmo ↗</a>
                </div>

                {/* RULES */}
                <div className="glass" style={{ padding: '20px 22px' }}>
                  <h3 style={{ margin: '0 0 12px 0', color: 'var(--muted)', fontSize: '15px' }}>📜 League Rules</h3>
                  <ul style={{ margin: 0, paddingLeft: '20px', fontSize: '13px', color: 'var(--muted)', lineHeight: 1.8 }}>
                    <li>Each game locks at its kickoff — no picks after a game starts.</li>
                    <li>Thanksgiving Week (Week {DOUBLE_FEE_WEEK}) fee is $20 (Double Gobble Week).</li>
                    <li>Tiebreaker: both teams' combined score in the LAST Monday night game (when there are two MNF games, it's the late one).</li>
                    <li>No changes after submission.</li>
                  </ul>
                </div>

                {/* PLAYER STATUS */}
                <div className="glass" style={{ overflow: 'hidden' }}>
                  <div className="row" style={{ background: 'rgba(255,255,255,0.03)' }}>
                    <span className="section-label" style={{ margin: 0 }}>Player Status · Week {currentWeek}</span>
                    <span className="section-label" style={{ margin: 0 }}>Paid / Picked</span>
                  </div>
                  {leaders.map((player) => {
                    const weekPicks = player[`week${currentWeek}`] ? Object.keys(player[`week${currentWeek}`]).length : 0;
                    const isPaid = isWeekPaid(player, currentWeek);
                    const streak = getCurrentStreak(player);
                    const fx = rowFx[player.userId];
                    return (
                      <div key={player.userId} className={`row ${fx === 'shake' ? 'fx-shake' : ''}`} style={{ position: 'relative' }}>
                        {fx === 'confetti' && <ConfettiBurst />}
                        <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                          <Avatar src={player.photo} name={getDisplayName(player)} />
                          <div style={{ fontWeight: 700 }}>
                            {getDisplayName(player)}
                            {streak >= 2 && <span className="streak-badge" style={{ marginLeft: '8px' }}>🔥 {streak} in a row</span>}
                          </div>
                        </div>
                        <div style={{ display: 'flex', gap: '12px', alignItems: 'center' }}>
                          <span className={`pill ${isPaid ? 'pill-green' : 'pill-red'}`}>{isPaid ? 'PAID' : 'UNPAID'}</span>
                          <span style={{ fontSize: '18px' }}>{weekPicks > 0 ? '✅' : '⏳'}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* === MATRIX (ALL PICKS + WIN %) === */}
            {view === 'matrix' && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                {getSimilarSelections().length > 0 && (
                  <div>
                    <div className="section-label">🔗 Similar Selections</div>
                    <div style={{ display: 'flex', flexWrap: 'wrap', gap: '8px' }}>
                      {getSimilarSelections().map((sim, i) => (
                        <div key={i} className="glass" style={{ padding: '8px 14px', borderRadius: '12px', fontSize: '12px' }}>
                          <span style={{ fontWeight: 800, color: 'var(--accent)' }}>{sim.diff} diff</span>&nbsp;· {sim.name}
                        </div>
                      ))}
                    </div>
                  </div>
                )}
                <div className="glass" style={{ padding: '14px', overflowX: 'auto' }}>
                  <div style={{ textAlign: 'center', padding: '4px 0 12px 0', color: 'var(--muted)', fontSize: '12px', fontWeight: 700, letterSpacing: '1px' }}>
                    {picksVisible ? "✅ ALL PICKS REVEALED" : "🔒 PICKS REVEAL PER GAME AT KICKOFF"}
                  </div>
                  <table className="matrix-table">
                    <thead><tr>
                      <th className="matrix-sticky">Player</th>
                      {games.map(g => {
                        const away = g.competitions[0].competitors.find(c => c.homeAway === 'away')?.team.abbreviation;
                        const home = g.competitions[0].competitors.find(c => c.homeAway === 'home')?.team.abbreviation;
                        return <th key={g.id}><SlotChip game={g} block /><div>{away}</div><div style={{ color: 'var(--muted)', fontWeight: 600 }}>@{home}</div></th>;
                      })}
                      <th>Tie</th><th>Correct</th><th style={{ color: 'var(--blue)' }}>⚡Pwr</th><th style={{ color: 'var(--gold)' }}>Proj</th><th style={{ color: 'var(--accent)' }}>Win %</th>
                    </tr></thead>
                    <tbody>
                      {[...leaders].sort((a,b) => getCorrectCountForPlayer(b) - getCorrectCountForPlayer(a)).map(player => {
                        const playerPicks = player[`week${currentWeek}`] || {};
                        const isSelf = user && player.userId === user.uid;
                        const odds = weekWinOdds[player.userId] || 0;
                        const pct = Math.round(odds * 100);
                        const isDeclared = declaredWinner && declaredWinner.userId === player.userId;
                        const playerTb = getTiebreakerFor(player, currentWeek);
                        const showTb = picksVisible || isAdmin || isSelf || mnfLocked;
                        return (
                          <tr key={player.userId}>
                            <td className="matrix-sticky">{isDeclared ? '🏆 ' : ''}{getDisplayName(player)}</td>
                            {games.map(g => {
                              const pick = playerPicks[g.id];
                              // A pick is visible once its game kicks off (or admin reveal / your own row)
                              const showPick = picksVisible || isAdmin || isSelf || isGameLocked(g);
                              let cls = 'cell-hidden', label = '🔒';
                              if (showPick) {
                                label = pick || '–';
                                cls = !pick ? 'cell-hidden' : g.winner ? (pick === g.winner ? 'cell-correct' : 'cell-wrong') : g.status?.type?.state === 'post' ? 'cell-wrong' : 'cell-pending';
                              }
                              return <td key={g.id}><span className={`cell-chip ${cls}`}>{label}</span></td>;
                            })}
                            <td>
                              {showTb ? (playerTb || "–") : "🔒"}
                              {showTb && playerTb && mnfActualTotal !== null && !isNaN(parseInt(playerTb, 10)) && (
                                <span style={{ fontSize: '10px', color: 'var(--muted)', display: 'block' }}>({Math.abs(parseInt(playerTb, 10) - mnfActualTotal)} off)</span>
                              )}
                            </td>
                            <td style={{ color: 'var(--accent)', fontWeight: 800 }}>{getCorrectCountForPlayer(player)}</td>
                            <td style={{ color: 'var(--blue)', fontWeight: 800 }}>{getPowerPointsForPlayer(player)}</td>
                            <td style={{ color: 'var(--gold)', fontWeight: 700 }}>{getProjectedWins(player).toFixed(1)}</td>
                            <td style={{ fontWeight: 800, color: odds > 0 ? 'var(--accent)' : 'var(--muted)' }}>
                              {isDeclared ? "🏆" : odds === 0 ? "❌" : pct >= 100 ? "99%" : pct === 0 ? "<1%" : `${pct}%`}
                            </td>
                          </tr>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
                {/* 🎙️ THE BOOTH: Claude's roast on top, the exact odds and win paths under it */}
                {(booth?.lines?.length > 0 || weekBreakdown) && (() => {
                  const fmt = (x) => x > 0.995 ? '99%' : x < 0.005 ? '<1%' : `${Math.round(x * 100)}%`;
                  const showPaths = pathsPublic || isAdmin;
                  const hasRoast = booth?.lines?.length > 0;
                  const andJoin = (xs) => xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
                  // Live MNF total marks which tiebreak ranges are already dead and who's in front.
                  const mnfGame = getMnfGame();
                  const mnfState = mnfGame?.status?.type?.state;
                  const mnfScores = (mnfGame?.competitions?.[0]?.competitors || []).map(c => parseInt(c.score, 10));
                  const mnfNow = (mnfState === 'in' || mnfState === 'post') && mnfScores.length === 2 && !mnfScores.some(isNaN)
                    ? mnfScores[0] + mnfScores[1] : null;
                  return (
                    <div className="glass recap-card booth-card">
                      <span className="section-label" style={{ margin: 0 }}>🎙️ The Booth · Week {currentWeek}</span>
                      {hasRoast && booth.lines.map((line, i) => <div key={i} className="booth-line">{line}</div>)}
                      {hasRoast && (
                        <div className="recap-foot">Written by Claude after each final{booth.pending ? ' · new take incoming…' : ''}. All in fun — mostly.</div>
                      )}
                      {weekBreakdown && <>
                      <div className={hasRoast ? 'booth-divider' : undefined}>
                        <span className="section-label" style={{ margin: 0 }}>📣 How to Win</span>
                      </div>
                      <div className="recap-headline">{weekBreakdown.headline}</div>
                      {weekBreakdown.pending > 0 && (
                        <div className="recap-out">Win paths show up once {weekBreakdown.pending} more game{weekBreakdown.pending === 1 ? '' : 's'} {weekBreakdown.pending === 1 ? 'finishes' : 'finish'} — usually a few early games into Sunday.</div>
                      )}
                      {weekBreakdown.lines.map(l => (
                        <div key={l.userId} className="recap-line">
                          <span className="recap-pct">{fmt(l.pct)}</span>
                          <div><b>{l.name}</b> — {showPaths ? l.text : l.standing}</div>
                        </div>
                      ))}
                      {!showPaths && weekBreakdown.lines.length > 0 && (
                        <div className="recap-out">🔒 Win paths unlock when picks are revealed — they'd give away picks for games that haven't kicked off.</div>
                      )}
                      {weekBreakdown.out.length > 0 && (
                        <div className="recap-out">❌ Out: {weekBreakdown.out.join(', ')} — can't reach the top even if every pick hits.</div>
                      )}
                      <div className="booth-divider">
                        <span className="section-label" style={{ margin: 0 }}>🎯 If It Ends in a Tie</span>
                      </div>
                      <div className="recap-out">
                        Closest guess to the last MNF game's combined score wins — over or under doesn't matter, only how far off.
                        Say you have 31 and they have 42: a 35 total puts you 4 off and them 7 off, so you win. Same distance = still tied.
                      </div>
                      {mnfNow !== null && weekBreakdown.ties.length > 0 && (
                        <div className="recap-out" style={{ color: 'var(--gold)' }}>
                          {mnfState === 'post' ? `MNF final total: ${mnfNow}.` : `MNF total right now: ${mnfNow} — it only goes up, so anything below that is gone.`}
                        </div>
                      )}
                      {showPaths && weekBreakdown.ties.map(t => (
                        <div key={t.names.join('|')} className="tb-scenario">
                          <div><b>{t.when || 'In some outcomes'}</b>: {andJoin(t.names)} tie at the top{t.pct < 0.995 ? ` · ${fmt(t.pct)} chance` : ''}</div>
                          <div className="tb-ranges">
                            {t.ranges.map(r => {
                              const gone = mnfNow !== null && r.hi !== null && mnfNow > r.hi;
                              const here = mnfNow !== null && mnfNow >= r.lo && (r.hi === null || mnfNow <= r.hi);
                              return (
                                <span key={r.tb} className={`tb-chip${gone ? ' tb-gone' : here ? ' tb-here' : ''}`}>
                                  <b>{r.names.join(' & ')}</b> ({r.tb}) wins on <b>{rangeLabel(r)}</b>{r.names.length > 1 ? ' — still tied' : ''}
                                </span>
                              );
                            })}
                          </div>
                          {t.ranges.length === 0 && <div className="recap-out">Nobody in this tie entered a tiebreaker — it stays a tie.</div>}
                          {t.deadHeats.length > 0 && <div className="recap-out">A total of exactly {andJoin(t.deadHeats.map(d => String(d.total))).replace(/ and (?=\d+$)/, ' or ')} lands dead even — still tied.</div>}
                          {t.missing.length > 0 && <div className="recap-out">{t.missing.join(', ')} never entered a tiebreaker, so can't win one.</div>}
                        </div>
                      ))}
                      {!showPaths && weekBreakdown.lines.length > 0 && (
                        <div className="recap-out">🔒 Tie scenarios show up with the win paths.</div>
                      )}
                      <div className="recap-foot">Updates each time a game goes final. Odds use each game's pre-game line; ties split the win. The Win % column above moves live during games.</div>
                      </>}
                    </div>
                  );
                })()}
              </div>
            )}

            {/* === WEEKLY WINNERS === */}
            {view === 'winners' && (
              <div style={{ maxWidth: '640px', margin: '0 auto' }}>
                {declaredWinner && (
                  <div className="winner-banner">
                    <div className="label">🏆 Week {currentWeek} Winner 🏆</div>
                    <div className="name">{getDisplayName(declaredWinner)}</div>
                  </div>
                )}
                <div className="glass" style={{ overflow: 'hidden' }}>
                  <div className="row" style={{ background: 'rgba(255,255,255,0.03)', justifyContent: 'center' }}>
                    <span className="section-label" style={{ margin: 0, color: 'var(--gold)' }}>🏅 Weekly Winners</span>
                  </div>
                  {getCombinedWeeklyWinners().length === 0 && <div style={{ padding: '18px', textAlign: 'center', color: 'var(--muted)' }}>No winners yet — season starts soon 🏈</div>}
                  {getCombinedWeeklyWinners().map(w => (
                    <div key={w.week} className="row">
                      <span style={{ color: 'var(--muted)', fontWeight: 700, fontSize: '13px' }}>Week {w.week}</span>
                      <span style={{ fontWeight: 800, fontSize: '15px' }}>{w.winner}</span>
                    </div>
                  ))}
                </div>

                {/* 👑 SEASON CHAMPIONSHIP (real-money season-long game) */}
                <div className="glass" style={{ overflow: 'hidden', marginTop: '20px' }}>
                  <div className="row" style={{ background: 'rgba(255,255,255,0.03)', justifyContent: 'center' }}>
                    <span className="section-label" style={{ margin: 0, color: 'var(--gold)' }}>👑 Season Championship · ${getSeasonPotPlayers().length * SEASON_POT_FEE} Pot</span>
                  </div>
                  <div style={{ padding: '10px 18px 0 18px', fontSize: '11px', color: 'var(--muted)', textAlign: 'center', lineHeight: 1.6 }}>
                    Most correct picks across the whole season takes the pot — ${SEASON_POT_FEE} buy-in, every single week counts. {getSeasonPotPlayers().length} in.
                  </div>
                  {getSeasonPotPlayers().length === 0
                    ? <div style={{ padding: '18px', textAlign: 'center', color: 'var(--muted)' }}>Nobody's bought into the season pot yet — see the commissioner.</div>
                    : getSeasonStandings().map((e, i) => (
                      <div key={e.player.userId} className="row standing-row" ref={el => { const k = `szn-${e.player.userId}`; if (el) standingRowRefs.current.set(k, el); else standingRowRefs.current.delete(k); }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                          <span style={{ color: 'var(--muted)', fontWeight: 700, width: '22px' }}>{i + 1}.</span>
                          <span style={{ fontWeight: 700 }}>{i === 0 ? '👑 ' : ''}{getDisplayName(e.player)}</span>
                        </div>
                        <span style={{ fontWeight: 800, color: 'var(--accent)' }}>{e.correct} correct</span>
                      </div>
                    ))}
                </div>

                {/* ⚡ POWER STANDINGS (experimental parallel game) */}
                <div className="glass" style={{ overflow: 'hidden', marginTop: '20px' }}>
                  <div className="row" style={{ background: 'rgba(255,255,255,0.03)', justifyContent: 'center' }}>
                    <span className="section-label" style={{ margin: 0, color: 'var(--blue)' }}>⚡ Power Standings · Trial Season</span>
                  </div>
                  <div style={{ padding: '10px 18px 0 18px', fontSize: '11px', color: 'var(--muted)', textAlign: 'center', lineHeight: 1.6 }}>
                    Same weekly picks, scored by risk: favorite win = 1 pt · underdog win = 2 pts · 7+ point underdog win = 3 pts. Bragging rights only this year.
                  </div>
                  {getSeasonPowerStandings().length === 0
                    ? <div style={{ padding: '18px', textAlign: 'center', color: 'var(--muted)' }}>Standings appear after the first week is finalized.</div>
                    : getSeasonPowerStandings().map((e, i) => {
                      const xpInfo = getXpInfo(e.player);
                      return (
                        <div key={e.uid} className="row standing-row" ref={el => { if (el) standingRowRefs.current.set(e.uid, el); else standingRowRefs.current.delete(e.uid); }}>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                            <span style={{ color: 'var(--muted)', fontWeight: 700, width: '22px' }}>{i + 1}.</span>
                            <div>
                              <div style={{ fontWeight: 700 }}>
                                {getDisplayName(e.player)}
                                <span className="pill pill-gold" style={{ marginLeft: '8px' }}>LV {xpInfo.level}</span>
                              </div>
                              <div className="xp-bar"><div className="xp-fill" style={{ width: `${Math.round(xpInfo.progress * 100)}%` }} /></div>
                              <div style={{ fontSize: '10px', color: 'var(--muted)', marginTop: '2px' }}>{xpInfo.xp} XP · {500 - (xpInfo.xp % 500)} to LV {xpInfo.level + 1}</div>
                            </div>
                          </div>
                          <span style={{ fontWeight: 800, color: 'var(--blue)' }}>⚡ {e.pts}</span>
                        </div>
                      );
                    })}
                </div>
              </div>
            )}

            {/* === 🛡️ SURVIVOR POOL === */}
            {view === 'survivor' && (() => {
              const me = user ? leaders.find(l => l.userId === user.uid) : null;
              const myState = getSurvivorState(me);
              const pool = getSurvivorPlayers();
              const aliveCount = pool.filter(p => getSurvivorState(p).alive).length;
              const usedBefore = myState.usedElsewhere;
              const myPickGame = myState.currentPick ? findGameForTeam(myState.currentPick) : null;
              const myPickLocked = myPickGame ? isGameLocked(myPickGame) : false;
              const canPick = myState.joined && myState.alive && !myPickLocked;
              return (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '24px' }}>
                  <div className="pot-card" style={{ borderColor: 'rgba(255,201,77,0.4)' }}>
                    <div className="pot-label" style={{ color: 'var(--gold)' }}>🛡️ Survivor Pool · Optional Side Game</div>
                    <div className="pot-amount">${pool.length * SURVIVOR_FEE}</div>
                    <div className="pot-sub">{pool.length} entered · {aliveCount} alive · ${SURVIVOR_FEE} one-time entry · last one standing takes all</div>
                    {!myState.joined
                      ? <button className="btn btn-gold" style={{ fontSize: '15px', padding: '13px 28px' }} onClick={joinSurvivor}>Join Survivor Pool (${SURVIVOR_FEE})</button>
                      : <span className={`pill ${myState.alive ? 'pill-green' : 'pill-red'}`} style={{ fontSize: '13px', padding: '8px 18px' }}>{myState.alive ? '💪 YOU ARE ALIVE' : `💀 ELIMINATED · WEEK ${myState.eliminatedWeek}`}</span>}
                  </div>

                  <div className="glass" style={{ padding: '18px 22px' }}>
                    <h3 style={{ margin: '0 0 10px 0', color: 'var(--muted)', fontSize: '14px' }}>How it works</h3>
                    <ul style={{ margin: 0, paddingLeft: '20px', fontSize: '13px', color: 'var(--muted)', lineHeight: 1.8 }}>
                      <li>Pick ONE team to win each week. Win → survive. Lose → out.</li>
                      <li>Each team can only be used ONCE all season — spend the big favorites wisely.</li>
                      <li>Miss a week and you're out. Join before Week 1 kickoff.</li>
                      <li>You can switch your pick until your chosen team's game kicks off. Picks reveal at kickoff.</li>
                      <li>If multiple players survive Week 18, the pot splits.</li>
                    </ul>
                  </div>

                  {myState.joined && myState.alive && games.length > 0 && (
                    <div>
                      <div className="section-label">
                        {myState.currentPick
                          ? `Week ${currentWeek} pick: ${myState.currentPick}${myPickLocked ? ' 🔒 locked in' : ' — tap another team to switch'}`
                          : `Pick your Week ${currentWeek} team`}
                      </div>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(290px, 1fr))', gap: '14px' }}>
                        {games.map(game => {
                          const home = game.competitions[0].competitors.find(c => c.homeAway === 'home');
                          const away = game.competitions[0].competitors.find(c => c.homeAway === 'away');
                          if (!home || !away) return null;
                          const locked = isGameLocked(game);
                          const tile = (side) => {
                            const abbr = side.team.abbreviation;
                            const used = usedBefore.includes(abbr);
                            const isSel = myState.currentPick === abbr;
                            const clickable = canPick && !locked && !used;
                            const spread = getTeamSpread(game, abbr);
                            return (
                              <div className={`team-tile ${isSel ? 'selected-gold' : ''} ${used ? 'used' : ''} ${clickable ? '' : 'noclick'}`} onClick={clickable ? () => pickSurvivorTeam(game, abbr) : undefined}>
                                {side.team.logo ? <img src={side.team.logo} alt={abbr} /> : <div className="team-logo-fallback">🏈</div>}
                                <div>{abbr}</div>
                                {used ? <span className="pt-badge">USED</span> : (spread && <span className={`odds-tag ${spread.startsWith('+') ? 'dog' : ''}`}>{spread}</span>)}
                              </div>
                            );
                          };
                          return (
                            <div key={game.id} className={`game-card ${locked ? 'locked' : ''}`}>
                              <div className="game-card-top">
                                <span>{locked ? '🔒 ' : ''}{game.status.type.shortDetail}</span>
                                <span className="odds">{game.pregameLine || game.oddsString || ""}</span>
                              </div>
                              <div className="game-card-teams">
                                {tile(away)}
                                <div className="vs">@</div>
                                {tile(home)}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

                  {/* Survivor board */}
                  <div className="glass" style={{ overflow: 'hidden' }}>
                    <div className="row" style={{ background: 'rgba(255,255,255,0.03)' }}>
                      <span className="section-label" style={{ margin: 0 }}>Survivor Board</span>
                      <span className="section-label" style={{ margin: 0 }}>Week {currentWeek} Pick</span>
                    </div>
                    {pool.length === 0 && <div style={{ padding: '20px', textAlign: 'center', color: 'var(--muted)' }}>Nobody has joined yet — be the first 🛡️</div>}
                    {[...pool].sort((a, b) => (getSurvivorState(b).alive ? 1 : 0) - (getSurvivorState(a).alive ? 1 : 0)).map(p => {
                      const st = getSurvivorState(p);
                      const isSelf = user && p.userId === user.uid;
                      const pickGame = st.currentPick ? findGameForTeam(st.currentPick) : null;
                      const showPick = picksVisible || isAdmin || isSelf || (pickGame && isGameLocked(pickGame));
                      const shownUsed = st.teamsUsed.filter(t => showPick || t !== st.currentPick);
                      return (
                        <div key={p.userId} className="row">
                          <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                            <Avatar src={p.photo} name={getDisplayName(p)} />
                            <div>
                              <div style={{ fontWeight: 700 }}>{getDisplayName(p)}{p.survivor_paid !== true && <span className="pill pill-red" style={{ marginLeft: '8px' }}>UNPAID</span>}</div>
                              {shownUsed.length > 0 && <div style={{ fontSize: '11px', color: 'var(--muted)' }}>Used: {shownUsed.join(' · ')}</div>}
                            </div>
                          </div>
                          <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                            <span style={{ fontWeight: 800 }}>{st.currentPick ? (showPick ? st.currentPick : '🔒') : '—'}</span>
                            <span className={`pill ${st.alive ? 'pill-green' : 'pill-red'}`}>{st.alive ? 'ALIVE' : `OUT W${st.eliminatedWeek}`}</span>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })()}

            {/* === PICKS === */}
            {view === 'picks' && (
              <div>
                {(() => {
                  const me = user ? leaders.find(l => l.userId === user.uid) : null;
                  const streak = me ? getCurrentStreak(me) : 0;
                  return streak >= 2 && (
                    <div style={{ textAlign: 'center', marginBottom: '16px' }}>
                      <span className="streak-badge" style={{ fontSize: '13px', padding: '6px 16px' }}>🔥 {streak} in a row — keep it rolling!</span>
                    </div>
                  );
                })()}
                {renderPicksGrid(picks, setPicks, tiebreaker, setTiebreaker, false)}
                {(() => {
                  const remaining = getUnlockedGames().filter(g => !picks[g.id]).length;
                  const ready = remaining === 0 && tiebreaker;
                  const cls = hasSubmitted ? 'submit-fab done' : ready ? 'submit-fab' : 'submit-fab disabled';
                  return (
                    <button className={cls} onClick={hasSubmitted ? undefined : submitPicks}>
                      {hasSubmitted ? "✅ Picks Locked In" : (remaining === 0 ? "Submit All Picks" : `Pick ${remaining} More`)}
                    </button>
                  );
                })()}
              </div>
            )}

            {/* === ADMIN === */}
            {view === 'admin' && isAdmin && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                {/* Admin sub-tabs */}
                <div className="tabs" style={{ margin: 0 }}>
                  {[['overview', '📊 Overview'], ['weekly', '🏈 Weekly Picks'], ['survivor', '🛡️ Survivor'], ['players', '👥 Players']].map(([key, label]) => (
                    <button key={key} className={`tab ${adminTab === key ? 'active' : ''}`} style={{ fontSize: '12px', padding: '7px 16px' }} onClick={() => setAdminTab(key)}>{label}</button>
                  ))}
                </div>

                {/* --- OVERVIEW: the at-a-glance admin dashboard --- */}
                {adminTab === 'overview' && (() => {
                  const entrants = getWeekEntrants();
                  const missing = leaders.filter(l => !l[`week${currentWeek}`] || Object.keys(l[`week${currentWeek}`]).length === 0);
                  const unpaid = entrants.filter(l => !isWeekPaid(l, currentWeek));
                  const pool = getSurvivorPlayers();
                  const aliveCount = pool.filter(p => getSurvivorState(p).alive).length;
                  const survUnpaid = pool.filter(p => p.survivor_paid !== true);
                  const seasonPotIn = leaders.filter(l => l.season_paid === true);
                  const confirmedPlayers = leaders.filter(l => l.confirmed === true);
                  const seasonNotIn = confirmedPlayers.filter(l => l.season_paid !== true);
                  const nameList = (arr) => arr.length ? arr.map(getDisplayName).join(', ') : 'None 🎉';
                  return (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '20px' }}>
                      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: '14px' }}>
                        <div className="glass" style={{ padding: '18px', textAlign: 'center' }}>
                          <div className="section-label" style={{ margin: 0 }}>Week {currentWeek} Pot</div>
                          <div style={{ fontFamily: 'var(--font-display)', fontSize: '38px', fontWeight: 700, color: 'var(--accent)' }}>${getCurrentPot()}</div>
                          <div style={{ fontSize: '12px', color: 'var(--muted)' }}>{entrants.length}/{getWeekPlayers().length} submitted · {leaders.filter(l => isWeekPaid(l, currentWeek)).length}/{getWeekPlayers().length} paid</div>
                        </div>
                        <div className="glass" style={{ padding: '18px', textAlign: 'center' }}>
                          <div className="section-label" style={{ margin: 0, color: 'var(--gold)' }}>🛡️ Survivor Pot</div>
                          <div style={{ fontFamily: 'var(--font-display)', fontSize: '38px', fontWeight: 700, color: 'var(--gold)' }}>${pool.length * SURVIVOR_FEE}</div>
                          <div style={{ fontSize: '12px', color: 'var(--muted)' }}>{pool.length} entered · {aliveCount} alive · {survUnpaid.length} unpaid</div>
                        </div>
                        <div className="glass" style={{ padding: '18px', textAlign: 'center' }}>
                          <div className="section-label" style={{ margin: 0, color: 'var(--gold)' }}>👑 Season Pot</div>
                          <div style={{ fontFamily: 'var(--font-display)', fontSize: '38px', fontWeight: 700, color: 'var(--gold)' }}>${seasonPotIn.length * SEASON_POT_FEE}</div>
                          <div style={{ fontSize: '12px', color: 'var(--muted)' }}>{seasonPotIn.length} bought in</div>
                        </div>
                        <div className="glass" style={{ padding: '18px', textAlign: 'center' }}>
                          <div className="section-label" style={{ margin: 0 }}>Week Status</div>
                          <div style={{ fontSize: '13px', marginTop: '8px', lineHeight: 1.9 }}>
                            <div>{picksVisible ? '👁️ All picks revealed' : '🔒 Auto-reveal at kickoff'}</div>
                            <div>{declaredWinner ? `🏆 Winner: ${getDisplayName(declaredWinner)}` : '⏳ No winner yet'}</div>
                          </div>
                        </div>
                      </div>
                      <div className="glass" style={{ padding: '18px 22px' }}>
                        <h3 style={{ marginTop: 0, fontSize: '15px', color: 'var(--muted)' }}>🚨 Needs Attention · Week {currentWeek}</h3>
                        <div style={{ fontSize: '13px', lineHeight: 2 }}>
                          <div>⏳ <b>Missing picks:</b> {nameList(missing)}</div>
                          <div>💸 <b>Submitted but unpaid:</b> {nameList(unpaid)}</div>
                          <div>🛡️ <b>Survivor unpaid:</b> {nameList(survUnpaid)}</div>
                          <div>👑 <b>Playing but not in the season pot:</b> {nameList(seasonNotIn)}</div>
                          <div>🚀 <b>Confirmed for {SEASON}:</b> {confirmedPlayers.length ? `${confirmedPlayers.length} — ${confirmedPlayers.map(getDisplayName).join(', ')}` : 'Nobody yet'}</div>
                        </div>
                      </div>

                      {/* 📣 Missing Picks & Nudge Center */}
                      {(() => {
                        const subByUid = new Set(adminPushInfo.subscribers.map(s => s.uid));
                        const subByEmail = new Set(adminPushInfo.subscribers.map(s => String(s.email || '').toLowerCase().trim()));
                        const hasPush = (p) => subByUid.has(p.userId) || (!!p.email && subByEmail.has(String(p.email).toLowerCase().trim()));
                        const kickoffPhrase = nextWhenShort ? ` before ${nextWhenShort}` : ' before kickoff';
                        const toneDefaults = {
                          standard: `🏈 Week ${currentWeek} picks reminder! Get your picks in${kickoffPhrase}: ${APP_URL}/?tab=picks`,
                          urgent: `🚨 FINAL CALL! Week ${currentWeek} locks soon${kickoffPhrase}. Submit right now so you don't miss out: ${APP_URL}/?tab=picks`,
                          roast: `😂 Clock is ticking, slackers — Week ${currentWeek} picks aren't in yet! Quit stalling and lock them in${kickoffPhrase}: ${APP_URL}/?tab=picks`,
                          survivor: `🛡️ Survivor Alert! Your Week ${currentWeek} Survivor pick isn't in yet — miss a week and you're eliminated: ${APP_URL}/?tab=survivor`,
                        };
                        const draftKey = `${currentWeek}:${nudgeTone}`;
                        const activeMsg = nudgeDraft.key === draftKey ? nudgeDraft.text : toneDefaults[nudgeTone];
                        const entries = adminMissingEntries.map(({ player, missingWeekly, missingSurvivor }) => ({
                          player,
                          name: getDisplayName(player),
                          email: player.email || '',
                          uid: player.userId,
                          phone: getPlayerPhone(player.email),
                          pushReady: hasPush(player),
                          missingWeekly,
                          missingSurvivor,
                        }));
                        const bulkPhones = entries.map(e => e.phone).filter(Boolean);
                        const bulkSmsHref = buildSmsHref(bulkPhones, activeMsg);
                        const pushTargets = entries.filter(e => e.pushReady);
                        const shameNames = entries.map(e => e.name).join(', ');
                        const shameText = entries.length
                          ? `Still missing Week ${currentWeek} picks: ${shameNames}\n\n${activeMsg}`
                          : activeMsg;
                        const toTargets = (list) => list.map(e => ({
                          uid: e.uid, email: e.email, name: e.name,
                          missingWeekly: e.missingWeekly, missingSurvivor: e.missingSurvivor,
                        }));
                        return (
                          <div className="glass nudge-card">
                            <div className="nudge-header">
                              <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' }}>
                                <h3 style={{ margin: 0, fontSize: '15px', color: 'var(--gold)' }}>📣 Missing Picks &amp; Nudge Center</h3>
                                <span className={`pill ${entries.length ? 'pill-red' : 'pill-green'}`}>
                                  {entries.length ? `${entries.length} MISSING` : 'ALL IN 🎉'}
                                </span>
                              </div>
                              <div style={{ display: 'flex', gap: '6px', flexWrap: 'wrap' }}>
                                <span className={`pill ${pushConfigured ? 'pill-green' : 'pill-gold'}`}>
                                  {pushConfigured ? `🔔 PUSH: ${adminPushInfo.subscribers.length} ON` : '⚙️ NEEDS VAPID KEYS'}
                                </span>
                                <span className={`pill ${adminPushInfo.cronReady ? 'pill-green' : 'pill-gold'}`}>
                                  {adminPushInfo.cronReady ? '⏰ AUTO: TNF & SUN' : '⚙️ CRON NEEDS KEYS'}
                                </span>
                              </div>
                            </div>

                            {hasAnyConfirmed && (
                              <div className="nudge-presets">
                                <span style={{ fontSize: '11px', color: 'var(--muted)', fontWeight: 700 }}>Target:</span>
                                <button className={`nudge-chip ${nudgeScope === 'confirmed' ? 'active' : ''}`} onClick={() => setNudgeScope('confirmed')}>Confirmed ({leaders.filter(l => l.confirmed === true).length})</button>
                                <button className={`nudge-chip ${nudgeScope === 'all' ? 'active' : ''}`} onClick={() => setNudgeScope('all')}>All ({leaders.length})</button>
                              </div>
                            )}

                            <div className="nudge-presets">
                              <span style={{ fontSize: '11px', color: 'var(--muted)', fontWeight: 700 }}>Tone:</span>
                              {[['standard', '🏈 Standard'], ['urgent', '🚨 Final Call'], ['roast', '🔥 Trash Talk'], ['survivor', '🛡️ Survivor']].map(([k, label]) => (
                                <button key={k} className={`nudge-chip ${nudgeTone === k ? 'active' : ''}`} onClick={() => { setNudgeTone(k); setNudgeDraft({ key: `${currentWeek}:${k}`, text: toneDefaults[k] }); }}>
                                  {label}
                                </button>
                              ))}
                            </div>

                            <textarea
                              className="nudge-textarea"
                              value={activeMsg}
                              onChange={(e) => setNudgeDraft({ key: draftKey, text: e.target.value })}
                              aria-label="Reminder message"
                            />

                            <div className="nudge-actions">
                              {bulkSmsHref ? (
                                <a className="btn btn-green" style={{ textDecoration: 'none', fontSize: '12px', padding: '9px 14px' }} href={bulkSmsHref}>
                                  📱 Text All Missing ({bulkPhones.length})
                                </a>
                              ) : (
                                <button className="btn btn-ghost" style={{ fontSize: '12px', padding: '9px 14px' }} disabled>
                                  📱 Text All Missing (0 phones)
                                </button>
                              )}
                              <button
                                className="btn btn-gold"
                                style={{ fontSize: '12px', padding: '9px 14px' }}
                                disabled={!pushConfigured || !pushTargets.length || nudgeBusy}
                                onClick={() => sendAdminPushRemind(toTargets(pushTargets), activeMsg)}
                              >
                                {nudgeBusy ? '⏳ Sending…' : `🔔 Push Missing (${pushTargets.length})`}
                              </button>
                              <button className="btn btn-ghost" style={{ fontSize: '12px', padding: '9px 14px' }} onClick={() => copyNudgeText(shameText)}>
                                {nudgeCopied ? '✅ Copied!' : '📋 Copy Shame List'}
                              </button>
                            </div>

                            {nudgeResult && (
                              <div style={{ fontSize: '12px', color: nudgeResult.ok ? 'var(--accent)' : 'var(--red)', fontWeight: 600 }}>
                                {nudgeResult.msg}
                              </div>
                            )}

                            {entries.length > 0 ? (
                              <div className="nudge-list">
                                {entries.map(e => {
                                  const singleHref = buildSmsHref([e.phone], `Hey ${e.name.split(' ')[0]} — ${activeMsg}`);
                                  return (
                                    <div key={e.uid} className="nudge-row">
                                      <div className="nudge-row-info">
                                        <Avatar src={e.player.photo} name={e.name} size={30} />
                                        <div>
                                          <div style={{ fontWeight: 700, fontSize: '13px' }}>{e.name}</div>
                                          <div style={{ display: 'flex', gap: '5px', flexWrap: 'wrap', marginTop: '3px' }}>
                                            {e.missingWeekly && <span className="pill pill-red" style={{ fontSize: '9px', padding: '2px 7px' }}>WEEKLY</span>}
                                            {e.missingSurvivor && <span className="pill pill-gold" style={{ fontSize: '9px', padding: '2px 7px' }}>SURVIVOR</span>}
                                            <span className={`pill ${e.pushReady ? 'pill-green' : ''}`} style={{ fontSize: '9px', padding: '2px 7px', color: e.pushReady ? undefined : 'var(--muted)', border: e.pushReady ? undefined : '1px solid var(--card-border)' }}>
                                              {e.pushReady ? '🔔 PUSH' : '🔕 NO PUSH'}
                                            </span>
                                          </div>
                                        </div>
                                      </div>
                                      <div className="nudge-row-actions">
                                        {singleHref ? (
                                          <a className="btn btn-green" style={{ textDecoration: 'none', padding: '5px 10px', fontSize: '11px' }} href={singleHref}>📱 Text</a>
                                        ) : e.email ? (
                                          <button className="btn btn-ghost" style={{ padding: '5px 10px', fontSize: '11px' }} onClick={() => openEditPhoneFor(e.email)}>＋ Add phone</button>
                                        ) : null}
                                        {e.pushReady && pushConfigured && (
                                          <button className="btn btn-gold" style={{ padding: '5px 10px', fontSize: '11px' }} disabled={nudgeBusy} onClick={() => sendAdminPushRemind(toTargets([e]), activeMsg)}>🔔 Push</button>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            ) : (
                              <div style={{ fontSize: '13px', color: 'var(--accent)', paddingTop: '4px' }}>Everyone in this list has their Week {currentWeek} picks in!</div>
                            )}

                            {!pushConfigured && (
                              <details className="nudge-setup">
                                <summary style={{ cursor: 'pointer', fontWeight: 700, color: 'var(--gold)' }}>⚙️ Activate phone push alerts (2-minute one-time setup)</summary>
                                <ol style={{ margin: '8px 0 0 0', paddingLeft: '18px' }}>
                                  <li>Run <code>npx web-push generate-vapid-keys</code> in your terminal to generate your free key pair.</li>
                                  <li>In Netlify → Site configuration → Environment variables, add <code>VAPID_PUBLIC_KEY</code> and <code>VAPID_PRIVATE_KEY</code> (optional: <code>VAPID_SUBJECT</code> like <code>mailto:you@gmail.com</code>), then redeploy.</li>
                                </ol>
                                <div style={{ marginTop: '6px' }}>Note: 1-tap <b>Text</b>, <b>Copy Shame List</b>, and all in-app banners work right now with zero setup. Automated TNF/Sunday pushes also use <code>FIREBASE_SERVICE_ACCOUNT</code> (same key as cloud backups).</div>
                              </details>
                            )}

                            {adminPushInfo.recentLog.length > 0 && (
                              <div style={{ borderTop: '1px solid var(--card-border)', paddingTop: '10px' }}>
                                <div className="section-label" style={{ margin: '0 0 6px 0', fontSize: '11px' }}>Recent Push Log</div>
                                {adminPushInfo.recentLog.slice(0, 5).map((entry, idx) => (
                                  <div key={`${entry.at}-${idx}`} style={{ display: 'flex', justifyContent: 'space-between', gap: '8px', fontSize: '11px', color: 'var(--muted)', padding: '3px 0', flexWrap: 'wrap' }}>
                                    <span>
                                      {new Date(entry.at).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
                                      {' · '}W{entry.week} · <b style={{ color: 'var(--text)' }}>{entry.trigger}</b>
                                    </span>
                                    <span>{entry.reachedCount}/{entry.targetCount} reached ({entry.sent} sent)</span>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                      {declaredWinner && !databaseWinners[currentWeek] && (
                        <button className="btn btn-gold" style={{ padding: '14px' }} onClick={finalizeWeekWinner}>🏆 Finalize Week {currentWeek} Winner: {getDisplayName(declaredWinner)}</button>
                      )}

                      {/* 💾 Backups (Scheduled Cloud + Local JSON) */}
                      <div className="glass" style={{ padding: '18px 22px' }}>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '10px', flexWrap: 'wrap', marginBottom: '12px' }}>
                          <h3 style={{ margin: 0, fontSize: '15px', color: 'var(--muted)' }}>💾 Backups</h3>
                          {cloudCronConfigured !== null && (
                            <span className={`pill ${cloudCronConfigured ? 'pill-green' : 'pill-gold'}`}>
                              {cloudCronConfigured ? '⏰ AUTO-BACKUP: SUN & TUE' : '⚙️ CRON NEEDS SERVICE KEY'}
                            </span>
                          )}
                        </div>
                        <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap', alignItems: 'center' }}>
                          <button className="btn btn-gold" disabled={cloudBusy} onClick={() => saveCloudSnapshot('admin', false)}>
                            {cloudBusy ? '☁️ Saving…' : '☁️ Save Cloud Snapshot'}
                          </button>
                          <button className="btn btn-green" onClick={downloadBackup}>⬇ Download JSON</button>
                          <label className="btn btn-danger" style={{ cursor: 'pointer' }}>
                            ⚠ Restore JSON…
                            <input type="file" accept="application/json,.json" style={{ display: 'none' }} onChange={(e) => { const f = e.target.files && e.target.files[0]; if (f) restoreBackup(f); e.target.value = ''; }} />
                          </label>
                        </div>
                        <div style={{ fontSize: '11px', color: 'var(--muted)', marginTop: '10px', lineHeight: 1.6 }}>
                          Cloud snapshots save automatically every Sunday &amp; Tuesday (and whenever you finalize a week).
                          {cloudCronConfigured === false && ' Add FIREBASE_SERVICE_ACCOUNT in Netlify env vars to enable unattended Sun/Tue cron runs.'}
                        </div>
                        {cloudBackups.length > 0 && (
                          <div style={{ marginTop: '14px', borderTop: '1px solid var(--card-border)', paddingTop: '10px', maxHeight: '240px', overflowY: 'auto' }}>
                            <div className="section-label" style={{ margin: '0 0 6px 0', fontSize: '11px' }}>☁️ Cloud Snapshot History ({cloudBackups.length})</div>
                            {cloudBackups.map(b => {
                              const when = b.exportedAt ? new Date(b.exportedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : b.key;
                              const tagCls = b.source === 'scheduled' ? 'pill-green' : b.source === 'finalize' ? 'pill-gold' : '';
                              return (
                                <div key={b.key} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px', padding: '7px 0', borderBottom: '1px solid rgba(255,255,255,0.04)', fontSize: '12px', flexWrap: 'wrap' }}>
                                  <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                    <span style={{ fontWeight: 700 }}>{when}</span>
                                    <span className={`pill ${tagCls}`}>{String(b.source || 'cloud').toUpperCase()}</span>
                                    {b.playerCount !== null && <span style={{ color: 'var(--muted)', fontSize: '11px' }}>{b.playerCount} players</span>}
                                  </div>
                                  <div style={{ display: 'flex', gap: '6px' }}>
                                    <button className="btn btn-ghost" style={{ padding: '4px 10px', fontSize: '11px' }} onClick={() => downloadCloudSnapshot(b.key)}>⬇ JSON</button>
                                    <button className="btn btn-danger" style={{ padding: '4px 10px', fontSize: '11px' }} onClick={() => restoreCloudSnapshot(b.key)}>↺ Restore</button>
                                  </div>
                                </div>
                              );
                            })}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {/* --- WEEKLY PICK CONTROLS --- */}
                {adminTab === 'weekly' && (<>
                 <div className="glass" style={{ padding: '20px', textAlign: 'center' }}>
                   <h3 style={{ marginTop: 0 }}>⚙️ Game Control</h3>
                   <button className={picksVisible ? 'btn btn-danger' : 'btn btn-green'} onClick={togglePicksVisibility} style={{ fontSize: '15px', padding: '13px 26px' }}>
                     {picksVisible ? "✅ All Picks Visible — Click to Hide" : "🔒 Auto-Reveal at Kickoff — Click to Reveal All"}
                   </button>
                 </div>

                 <div className="glass" style={{ padding: '20px', textAlign: 'center' }}>
                   <h3 style={{ marginTop: 0 }}>🏆 Finalize Winner</h3>
                   <button className="btn btn-gold" onClick={finalizeWeekWinner} style={{ fontSize: '15px', padding: '13px 26px' }}>Finalize Week {currentWeek} Winner</button>
                 </div>

                {/* 💸 PAYMENT MATRIX */}
                <div className="glass" style={{ padding: '20px', overflowX: 'auto' }}>
                  <h3 style={{ marginTop: 0 }}>💸 Season Payment Matrix</h3>
                  <div style={{ marginBottom: '15px', textAlign: 'center', display: 'flex', gap: '10px', justifyContent: 'center', flexWrap: 'wrap' }}>
                      <button className="btn btn-ghost" onClick={() => toggleSelectAll()}>{selectedPaidUsers.length === leaders.length ? "Deselect All" : "Select All (Current Week)"}</button>
                      <button className="btn btn-green" onClick={markSelectedPaid} disabled={selectedPaidUsers.length === 0}>Mark Selected as Paid</button>
                  </div>
                  <table className="matrix-table">
                    <thead><tr><th className="matrix-sticky">Player</th><th style={{ color: 'var(--gold)' }}>👑SZN</th>{[...Array(18)].map((_, i) => i + 1).map(w => <th key={w}>W{w}</th>)}</tr></thead>
                    <tbody>
                      {leaders.map(player => (
                        <tr key={player.userId}>
                          <td className="matrix-sticky">
                            <label style={{ display: 'flex', alignItems: 'center', gap: '8px', cursor: 'pointer' }}>
                              <input type="checkbox" checked={selectedPaidUsers.includes(player.userId)} onChange={() => toggleSelectUser(player.userId)} />
                              {getDisplayName(player)}{player.prepaid_weekly === true ? ' 💵' : ''}
                            </label>
                          </td>
                          <td>
                            <button onClick={() => toggleSeasonPaid(player.userId, player.season_paid === true)} className="cell-chip" style={{ cursor: 'pointer', border: 'none', background: player.season_paid === true ? 'var(--gold-dim)' : 'rgba(255,255,255,0.05)', color: player.season_paid === true ? 'var(--gold)' : 'var(--muted)' }}>{player.season_paid === true ? '$' : '–'}</button>
                          </td>
                          {[...Array(18)].map((_, i) => i + 1).map(w => {
                            const isPrepaid = player.prepaid_weekly === true;
                            const isPaid = isWeekPaid(player, w);
                            return (
                              <td key={w}>
                                <button disabled={isPrepaid} title={isPrepaid ? 'Covered by season weekly prepay (toggle on Players tab)' : undefined} onClick={isPrepaid ? undefined : () => toggleWeekPayment(player.userId, w, player[`paid_week${w}`] === true)} className={`cell-chip ${isPaid ? 'cell-correct' : 'cell-hidden'}`} style={{ cursor: isPrepaid ? 'default' : 'pointer', border: 'none', background: isPaid ? 'var(--accent-dim)' : 'rgba(255,255,255,0.05)' }}>{isPaid ? '$' : '–'}</button>
                              </td>
                            )
                          })}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Admin Pick Entry */}
                <div className="glass" style={{ padding: '20px' }}>
                  <h3 style={{ marginTop: 0 }}>✍️ Admin Pick Entry</h3>
                  <select className="select" style={{ width: '100%' }} onChange={(e) => { const userObj = leaders.find(l => l.userId === e.target.value); setAdminTargetUser(userObj || null); if (userObj) { setAdminTargetPicks(userObj[`week${currentWeek}`] || {}); setAdminTargetTiebreaker(getTiebreakerFor(userObj, currentWeek) || ""); } else { setAdminTargetPicks({}); setAdminTargetTiebreaker(""); } }}>
                    <option value="">-- Select Player --</option>
                    {leaders.map(p => <option key={p.userId} value={p.userId}>{getDisplayName(p)}</option>)}
                  </select>
                  {adminTargetUser && <>
                    <div style={{ margin: '16px 0' }}>{renderPicksGrid(adminTargetPicks, setAdminTargetPicks, adminTargetTiebreaker, setAdminTargetTiebreaker, true)}</div>
                    <button className="btn btn-green" style={{ width: '100%', padding: '14px' }} onClick={submitAdminPicks}>Submit for {getDisplayName(adminTargetUser)}</button>
                    <button className="btn btn-danger" style={{ width: '100%', padding: '12px', marginTop: '10px' }} onClick={() => resetPicks(adminTargetUser.userId)}>Reset Week {currentWeek} Picks for {getDisplayName(adminTargetUser)}</button>
                  </>}
                </div>
                </>)}

                {/* --- SURVIVOR CONTROLS --- */}
                {adminTab === 'survivor' && (() => {
                  const pool = getSurvivorPlayers();
                  return (
                    <div className="glass" style={{ overflow: 'hidden' }}>
                      <div className="row" style={{ background: 'rgba(255,255,255,0.03)' }}>
                        <span className="section-label" style={{ margin: 0 }}>🛡️ Survivor Management · ${pool.length * SURVIVOR_FEE} pot</span>
                        <span className="section-label" style={{ margin: 0 }}>Paid / Pick</span>
                      </div>
                      {pool.length === 0 && <div style={{ padding: '20px', textAlign: 'center', color: 'var(--muted)' }}>No survivor entries yet.</div>}
                      {pool.map(p => {
                        const st = getSurvivorState(p);
                        return (
                          <div key={p.userId} className="row">
                            <div style={{ display: 'flex', alignItems: 'center', gap: '12px' }}>
                              <Avatar src={p.photo} name={getDisplayName(p)} />
                              <div>
                                <div style={{ fontWeight: 700 }}>{getDisplayName(p)} <span className={`pill ${st.alive ? 'pill-green' : 'pill-red'}`} style={{ marginLeft: '6px' }}>{st.alive ? 'ALIVE' : `OUT W${st.eliminatedWeek}`}</span></div>
                                {st.teamsUsed.length > 0 && <div style={{ fontSize: '11px', color: 'var(--muted)' }}>Used: {st.teamsUsed.join(' · ')}</div>}
                              </div>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                              <button onClick={() => toggleSurvivorPaid(p.userId, p.survivor_paid === true)} className="btn" style={{ padding: '5px 12px', fontSize: '12px', color: p.survivor_paid === true ? 'var(--gold)' : 'var(--muted)' }}>{p.survivor_paid === true ? '💰 PAID' : '– UNPAID'}</button>
                              <span style={{ fontWeight: 800, minWidth: '40px', textAlign: 'center' }}>{st.currentPick || '—'}</span>
                              {st.currentPick && <button className="btn btn-danger" style={{ padding: '5px 10px', fontSize: '11px' }} onClick={() => resetSurvivorPick(p.userId)}>Reset</button>}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  );
                })()}

                {/* --- PLAYERS --- */}
                {adminTab === 'players' && (<>
                {/* Edit member (name + phone) */}
                <div className="glass" style={{ padding: '20px' }}>
                  <h3 style={{ marginTop: 0 }}>✏️ Edit Member</h3>
                  <select className="select" style={{ width: '100%', marginBottom: '14px' }} value={adminProfileEmail} onChange={(e) => { setAdminProfileEmail(e.target.value); setAdminProfilePhone(phoneNumbers[sanitizeEmail(e.target.value)] || ""); setAdminProfileName(nicknames[sanitizeEmail(e.target.value)] || ""); }}>
                      <option value="">-- Select Member --</option>
                      {guestList.map(email => <option key={email} value={email}>{nicknames[sanitizeEmail(email)] ? `${nicknames[sanitizeEmail(email)]} (${email})` : email}</option>)}
                  </select>
                  {adminProfileEmail && (
                      <div style={{ display: 'flex', gap: '10px', flexWrap: 'wrap' }}>
                          <input className="input" style={{ flex: '2 1 200px' }} value={adminProfileName} onChange={(e) => setAdminProfileName(e.target.value)} placeholder="First & Last Name (shown everywhere)" />
                          <input className="input" style={{ flex: '1 1 150px' }} value={adminProfilePhone} onChange={(e) => setAdminProfilePhone(e.target.value)} placeholder="Phone Number" />
                          <button className="btn btn-green" onClick={updateGuestInfo}>Save</button>
                      </div>
                  )}
                </div>

                {/* Guest list */}
                <div className="glass" style={{ padding: '20px' }}>
                  <h3 style={{ marginTop: 0 }}>👥 Guest List</h3>
                  <div style={{ display: 'flex', gap: '10px', marginBottom: '16px', flexDirection: 'column' }}>
                    <div style={{ display: 'flex', gap: '10px' }}>
                      <input className="input" style={{ flex: 2 }} value={newEmailInput} onChange={(e) => setNewEmailInput(e.target.value)} placeholder="Email" />
                      <input className="input" style={{ flex: 1 }} value={newNicknameInput} onChange={(e) => setNewNicknameInput(e.target.value)} placeholder="Nickname" />
                    </div>
                    <input className="input" value={newPhoneInput} onChange={(e) => setNewPhoneInput(e.target.value)} placeholder="Phone (+15551234567)" />
                    <button className="btn btn-green" style={{ width: '100%', padding: '12px' }} onClick={addGuest}>Add Member</button>
                  </div>
                  {guestList.map(email => {
                    const real = findRealPlayerByEmail(email);
                    const ph = findPlaceholderByEmail(email);
                    const target = real || ph;
                    const confirmed = target?.confirmed === true;
                    const allIn = target && target.prepaid_weekly === true && target.season_paid === true && target.survivor_paid === true;
                    return (
                    <div key={email} style={{ padding: '12px 4px', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <div>
                          <span>{email}</span>
                          {isPlayerAdmin(email) && <span className="pill pill-gold" style={{ marginLeft: '8px' }}>👑 ADMIN</span>}
                          {nicknames[sanitizeEmail(email)] && <span style={{ marginLeft: '10px', color: 'var(--accent)' }}>({nicknames[sanitizeEmail(email)]})</span>}
                          {phoneNumbers[sanitizeEmail(email)] && <div style={{ fontSize: '11px', color: 'var(--muted)' }}>📞 {phoneNumbers[sanitizeEmail(email)]}</div>}
                        </div>
                        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                          {!isAdminEmail(email) && (
                            <button className="btn btn-ghost" style={{ padding: '5px 10px', fontSize: '11px', color: 'var(--gold)', borderColor: 'rgba(255,201,77,0.35)' }} onClick={() => toggleAdminRole(email)}>
                              {isPlayerAdmin(email) ? 'Remove Admin' : 'Make Admin'}
                            </button>
                          )}
                          <button className="btn btn-danger" style={{ padding: '5px 12px', fontSize: '12px' }} onClick={() => removeGuest(email)}>✕</button>
                        </div>
                      </div>
                      {/* 2026 roster + payment quick-actions */}
                      <div style={{ display: 'flex', gap: '6px', marginTop: '9px', flexWrap: 'wrap', alignItems: 'center' }}>
                        <button className={`btn ${confirmed ? 'btn-green' : 'btn-ghost'}`} style={{ padding: '5px 11px', fontSize: '11px' }} onClick={() => toggleRosterConfirm(email)}>
                          {confirmed ? `✅ Playing ${SEASON}` : `＋ Mark as Playing ${SEASON}`}
                        </button>
                        {target && (
                          <button className={`btn ${target.prepaid_weekly === true ? 'btn-green' : 'btn-ghost'}`} style={{ padding: '5px 11px', fontSize: '11px' }} onClick={() => togglePrepaidWeekly(target)}>
                            {target.prepaid_weekly === true ? '💵 Weekly ✓' : `💵 Weekly ($${17 * ENTRY_FEE + 20})`}
                          </button>
                        )}
                        {target && (
                          <button className={`btn ${target.season_paid === true ? 'btn-green' : 'btn-ghost'}`} style={{ padding: '5px 11px', fontSize: '11px' }} onClick={() => toggleSeasonPaid(target.userId, target.season_paid === true)}>
                            {target.season_paid === true ? '👑 Season ✓' : `👑 Season ($${SEASON_POT_FEE})`}
                          </button>
                        )}
                        {target && (
                          <button className={`btn ${target.survivor_paid === true ? 'btn-green' : 'btn-ghost'}`} style={{ padding: '5px 11px', fontSize: '11px' }} onClick={() => toggleSurvivorPackage(target)}>
                            {target.survivor_paid === true ? '🛡️ Survivor ✓' : `🛡️ Survivor ($${SURVIVOR_FEE})`}
                          </button>
                        )}
                        {target && (
                          <button className={`btn ${allIn ? 'btn-gold' : 'btn-ghost'}`} style={{ padding: '5px 11px', fontSize: '11px' }} onClick={() => toggleAllInPaid(target)}>
                            {allIn ? '🎯 All-In ✓' : `🎯 All-In ($${17 * ENTRY_FEE + 20 + SEASON_POT_FEE + SURVIVOR_FEE})`}
                          </button>
                        )}
                        {real && ph && (
                          <button className="btn btn-gold" style={{ padding: '5px 11px', fontSize: '11px' }} onClick={() => mergePlaceholder(email)}>⚠ Merge duplicate ➜</button>
                        )}
                        {!target && <span style={{ fontSize: '11px', color: 'var(--muted)' }}>hasn't signed in yet — marking as playing creates their roster spot</span>}
                        {ph && !real && <span className="pill pill-gold" style={{ fontSize: '9px' }}>ROSTER SPOT</span>}
                        {ph && <button className="btn btn-ghost" style={{ padding: '5px 10px', fontSize: '11px' }} onClick={() => deletePlaceholder(email)}>🗑 Remove spot</button>}
                      </div>
                    </div>
                    );
                  })}
                  <div style={{ marginTop: '14px', fontSize: '11px', color: 'var(--muted)' }}>
                    👑 Founders (always admin): {ADMIN_EMAILS.join(' · ')}
                  </div>
                </div>
                </>)}
              </div>
            )}
          </main>
        </>
      )}

      {/* 🎬 FIRST-VISIT INTRO: video, then the season welcome page */}
      {introStage === 'video' && (
        <div className="intro-overlay">
          <video
            ref={introVideoRef}
            src="/introclip.mp4"
            autoPlay
            muted={introMuted}
            playsInline
            className="intro-video"
            onEnded={() => setIntroStage('welcome')}
            onError={() => setIntroStage('welcome')}
          />
          <button className="btn btn-ghost intro-sound" onClick={() => setIntroMuted(m => !m)}>
            {introMuted ? '🔇 Tap for sound' : '🔊 Sound on'}
          </button>
          <button className="btn btn-ghost intro-skip" onClick={() => setIntroStage('welcome')}>Skip ▸</button>
        </div>
      )}
      {introStage === 'welcome' && (
        <div className="intro-overlay" style={{ overflowY: 'auto' }}>
          <div className="glass welcome-card">
            <div style={{ fontSize: '52px' }}>🏈</div>
            <h1 style={{ margin: '6px 0 2px 0', fontSize: '30px' }}>Welcome to the <span style={{ color: 'var(--accent)' }}>{SEASON} Season</span></h1>
            <p style={{ margin: '0 0 18px 0', color: 'var(--muted)', fontSize: '13px' }}>Pick 'Em Pro · three pots, one champion</p>

            <div className="welcome-game"><span className="wg-icon">🏈</span><div><b>Weekly Pick 'Em</b> — ${ENTRY_FEE}/week (${20} on Thanksgiving Week {DOUBLE_FEE_WEEK}). Most correct picks wins the weekly pot; MNF total score breaks ties.</div></div>
            <div className="welcome-game"><span className="wg-icon">🛡️</span><div><b>Survivor Pool</b> — ${SURVIVOR_FEE} one-time, optional. Pick ONE team a week, never reuse a team, lose and you're out. Last one standing takes the pot.</div></div>
            <div className="welcome-game"><span className="wg-icon">👑</span><div><b>Season Championship</b> — ${SEASON_POT_FEE} one-time. Most correct picks across all 18 weeks takes it all.</div></div>
            <div className="welcome-game"><span className="wg-icon">⚡</span><div><b>Power Points</b> — free trial game. Favorites 1 pt, underdogs 2 pts, 7+ point dogs 3 pts. Bragging rights only… this year.</div></div>

            <div style={{ textAlign: 'left', margin: '16px 0 20px 0', fontSize: '12px', color: 'var(--muted)', lineHeight: 1.8 }}>
              <b style={{ color: 'var(--text)' }}>📜 House rules:</b> every game locks at its kickoff · picks reveal at kickoff · no changes after you submit · pay <a href="https://venmo.com/u/MrDoom" target="_blank" rel="noreferrer" style={{ color: 'var(--gold)' }}>@MrDoom on Venmo</a>
            </div>

            <button className="cta" style={{ fontSize: '17px', padding: '14px 44px' }} onClick={dismissIntro}>Let's Go</button>
          </div>
        </div>
      )}

      {/* 🔔 PUSH REMINDERS MODAL */}
      {pushModalOpen && (() => {
        const notifPermission = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
        const pushSupported = typeof navigator !== 'undefined' && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
        return (
          <div className="push-modal-backdrop" onClick={() => setPushModalOpen(false)}>
            <div className="glass push-modal" onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label="Kickoff Reminders">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
                <h3 style={{ margin: 0, fontSize: '18px' }}>🔔 Kickoff Reminders</h3>
                <button className="btn btn-ghost" style={{ padding: '5px 10px', fontSize: '12px' }} onClick={() => setPushModalOpen(false)} aria-label="Close">✕</button>
              </div>
              <p style={{ margin: '0 0 14px 0', fontSize: '13px', color: 'var(--muted)', lineHeight: 1.55 }}>
                Get a free lock-screen ping before <b style={{ color: 'var(--text)' }}>Thursday Night</b> and <b style={{ color: 'var(--text)' }}>Sunday morning</b> kickoffs — only when your weekly or Survivor pick isn't in yet.
              </p>

              {pushSubscribed && (
                <div style={{ marginBottom: '14px', padding: '10px 12px', borderRadius: '12px', background: 'var(--accent-dim)', border: '1px solid rgba(0,229,137,0.35)', fontSize: '13px', color: 'var(--accent)', fontWeight: 700 }}>
                  ✅ Reminders active on {pushDeviceCount} device{pushDeviceCount === 1 ? '' : 's'}
                </div>
              )}

              {showIosPrompt ? (
                <div>
                  <div style={{ fontSize: '13px', fontWeight: 700, color: 'var(--gold)' }}>📱 Quick 1-time iPhone / iPad setup</div>
                  <div style={{ fontSize: '12px', color: 'var(--muted)', marginTop: '4px', lineHeight: 1.5 }}>
                    Apple only delivers web push alerts to apps saved on your Home Screen:
                  </div>
                  <ol className="ios-steps">
                    <li>Tap the <b>Share</b> button (<span style={{ color: 'var(--accent)' }}>□↑</span>) in Safari.</li>
                    <li>Scroll down and tap <b>Add to Home Screen</b>, then <b>Add</b>.</li>
                    <li>Open <b>Pick 'Em Pro</b> from your new Home Screen icon, tap <b>🔔</b>, and tap <b>Enable</b>.</li>
                  </ol>
                </div>
              ) : !pushConfigured && !PREVIEW ? (
                <div className="nudge-setup">
                  <b style={{ color: 'var(--gold)' }}>Push alerts aren't switched on yet.</b><br />
                  The commissioner needs to add <code>VAPID_PUBLIC_KEY</code> and <code>VAPID_PRIVATE_KEY</code> in Netlify (see Admin → Overview → Nudge Center). You'll still see live countdown banners inside the app!
                </div>
              ) : !pushSupported && !PREVIEW ? (
                <div className="nudge-setup">
                  This browser doesn't support Web Push alerts. Try opening Pick 'Em Pro in Chrome, Edge, or Safari (via Home Screen on iPhone/iPad).
                </div>
              ) : notifPermission === 'denied' && !PREVIEW ? (
                <div className="nudge-setup">
                  <b style={{ color: 'var(--red)' }}>Notifications are blocked</b> in your browser or phone settings. Open Site Settings / Notifications for <b>pickempro.netlify.app</b>, switch it to Allow, then reload and tap Enable.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
                  {!pushSubscribed ? (
                    <button className="btn btn-green" style={{ width: '100%', padding: '13px', fontSize: '14px' }} disabled={pushBusy} onClick={enablePushReminders}>
                      {pushBusy ? '⏳ Turning on…' : '🔔 Enable Kickoff Reminders'}
                    </button>
                  ) : (
                    <>
                      <button className="btn btn-green" style={{ width: '100%', padding: '12px', fontSize: '13px' }} disabled={pushBusy} onClick={sendTestPush}>
                        {pushBusy ? '⏳ Sending…' : '📲 Send Test Alert'}
                      </button>
                      <button className="btn btn-ghost" style={{ width: '100%', padding: '10px', fontSize: '12px' }} disabled={pushBusy} onClick={enablePushReminders}>
                        ↻ Re-sync This Device
                      </button>
                      <button className="btn btn-danger" style={{ width: '100%', padding: '10px', fontSize: '12px' }} disabled={pushBusy} onClick={disablePushReminders}>
                        Turn Off Reminders
                      </button>
                    </>
                  )}
                </div>
              )}

              {pushFeedback && (
                <div style={{ marginTop: '12px', fontSize: '12px', lineHeight: 1.5, color: pushFeedback.ok ? 'var(--accent)' : 'var(--red)', fontWeight: 600 }}>
                  {pushFeedback.msg}
                </div>
              )}
              <div style={{ marginTop: '14px', fontSize: '11px', color: 'var(--muted)', lineHeight: 1.55 }}>
                Schedule: ~2h before Thursday/early opener · Sunday morning (~10–11 AM ET) · Sunday last call (~12 PM ET). Zero spam — we skip you once your picks are in.
              </div>
            </div>
          </div>
        );
      })()}

      {/* 🟢 NEWS TICKER */}
      <div className="ticker">
        <div className="ticker-tag"><span className="live-dot" />NFL Wire</div>
        <div className="ticker-track">
          {news.length > 0 ? news.map((n, i) => <span key={i}>🏈 {n.headline}</span>) : <span>Loading NFL news…</span>}
        </div>
      </div>
    </div>
  );
}

export default App;
