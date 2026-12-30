const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { parseUserAgent, deduplicateListenersByDevice } = require('./parser');

function openDatabaseWithFallback() {
  const primaryDir = path.join(__dirname, '..', 'data');
  const fallbackDir = '/tmp/ozonecast-data';

  for (const dir of [primaryDir, fallbackDir]) {
    try {
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const dbPath = path.join(dir, 'ozonecast.sqlite');
      const instance = new DatabaseSync(dbPath);
      try {
        instance.exec('PRAGMA journal_mode = WAL;');
      } catch (_) {
        instance.exec('PRAGMA journal_mode = DELETE;');
      }
      instance.exec('PRAGMA synchronous = NORMAL;');
      try {
        instance.exec('PRAGMA cache_size = -32000;'); // 32 MB page cache
        instance.exec('PRAGMA temp_store = MEMORY;');
        instance.exec('PRAGMA mmap_size = 134217728;'); // 128 MB memory-mapped reads
        instance.exec('PRAGMA busy_timeout = 5000;');
      } catch (_) {}
      console.log(`SQLite initialized at ${dbPath}`);
      return instance;
    } catch (err) {
      console.warn(`Could not open SQLite in ${dir}: ${err.message}`);
    }
  }
  return new DatabaseSync(':memory:');
}

const db = openDatabaseWithFallback();

db.exec(`
  CREATE TABLE IF NOT EXISTS config (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    mount TEXT NOT NULL,
    listener_count INTEGER NOT NULL,
    unique_ips INTEGER NOT NULL,
    peak_reported INTEGER DEFAULT 0,
    current_track TEXT DEFAULT '',
    bitrate INTEGER DEFAULT 128,
    source_mode TEXT DEFAULT 'live',
    human_count INTEGER DEFAULT NULL,
    human_unique_ips INTEGER DEFAULT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_snapshots_ts ON snapshots(ts);
  CREATE INDEX IF NOT EXISTS idx_snapshots_mode_ts ON snapshots(source_mode, ts);

  CREATE TABLE IF NOT EXISTS listener_sessions (
    session_key TEXT PRIMARY KEY,
    client_id TEXT,
    ip TEXT NOT NULL,
    mount TEXT NOT NULL,
    user_agent TEXT NOT NULL,
    player TEXT NOT NULL,
    category TEXT NOT NULL,
    os TEXT NOT NULL,
    country_code TEXT NOT NULL,
    country_name TEXT NOT NULL,
    city TEXT NOT NULL,
    lat REAL DEFAULT 0,
    lon REAL DEFAULT 0,
    first_seen INTEGER NOT NULL,
    last_seen INTEGER NOT NULL,
    duration_seconds INTEGER NOT NULL,
    is_active INTEGER DEFAULT 1,
    source_mode TEXT DEFAULT 'live'
  );
  CREATE INDEX IF NOT EXISTS idx_sessions_ip ON listener_sessions(ip);
  CREATE INDEX IF NOT EXISTS idx_sessions_last_seen ON listener_sessions(last_seen);
  CREATE INDEX IF NOT EXISTS idx_sessions_active ON listener_sessions(is_active);
  CREATE INDEX IF NOT EXISTS idx_sessions_mode_last_seen ON listener_sessions(source_mode, last_seen);
  CREATE INDEX IF NOT EXISTS idx_sessions_mode_active ON listener_sessions(source_mode, is_active);
  CREATE INDEX IF NOT EXISTS idx_sessions_mode_cat_seen ON listener_sessions(source_mode, category, last_seen);
  CREATE INDEX IF NOT EXISTS idx_sessions_mode_ip ON listener_sessions(source_mode, ip);

  CREATE TABLE IF NOT EXISTS events_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    ts INTEGER NOT NULL,
    event_type TEXT NOT NULL,
    ip TEXT DEFAULT '',
    country_code TEXT DEFAULT '',
    city TEXT DEFAULT '',
    player TEXT DEFAULT '',
    duration_seconds INTEGER DEFAULT 0,
    details TEXT DEFAULT '',
    mount TEXT DEFAULT '/listen'
  );
  CREATE INDEX IF NOT EXISTS idx_events_ts ON events_log(ts DESC);
  CREATE INDEX IF NOT EXISTS idx_events_type_ts ON events_log(event_type, ts DESC);

  CREATE TABLE IF NOT EXISTS ip_aliases (
    ip TEXT PRIMARY KEY,
    friendly_name TEXT NOT NULL,
    notes TEXT DEFAULT '',
    updated_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bot_ips (
    ip TEXT PRIMARY KEY,
    reason TEXT DEFAULT '',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bot_ip_allowlist (
    ip TEXT PRIMARY KEY,
    reason TEXT DEFAULT '',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS bot_user_agents (
    pattern TEXT PRIMARY KEY,
    match_type TEXT NOT NULL DEFAULT 'exact',
    label TEXT DEFAULT '',
    reason TEXT DEFAULT '',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS ip_geo_cache (
    ip TEXT PRIMARY KEY,
    country_code TEXT NOT NULL,
    country_name TEXT NOT NULL,
    region TEXT DEFAULT '',
    city TEXT DEFAULT '',
    has_city INTEGER DEFAULT 0,
    lat REAL DEFAULT 0,
    lon REAL DEFAULT 0,
    timezone TEXT DEFAULT 'UTC',
    isp TEXT DEFAULT '',
    as_org TEXT DEFAULT '',
    source TEXT DEFAULT 'ip-api',
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_geo_cache_ip ON ip_geo_cache(ip);

  CREATE TABLE IF NOT EXISTS ignored_detractor_tracks (
    track TEXT PRIMARY KEY,
    reason TEXT DEFAULT '',
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS dismissed_ip_links (
    ip TEXT NOT NULL,
    tag_key TEXT NOT NULL,
    reason TEXT DEFAULT '',
    created_at INTEGER NOT NULL,
    PRIMARY KEY (ip, tag_key)
  );
`);

// Sync any historical listener_sessions that stored approximate offline geoip-lite cities
// with authoritative high-accuracy entries already present in ip_geo_cache
try {
  db.exec(`
    UPDATE listener_sessions
    SET city = (SELECT g.city FROM ip_geo_cache g WHERE g.ip = listener_sessions.ip),
        country_code = (SELECT g.country_code FROM ip_geo_cache g WHERE g.ip = listener_sessions.ip),
        country_name = (SELECT g.country_name FROM ip_geo_cache g WHERE g.ip = listener_sessions.ip),
        lat = (SELECT g.lat FROM ip_geo_cache g WHERE g.ip = listener_sessions.ip),
        lon = (SELECT g.lon FROM ip_geo_cache g WHERE g.ip = listener_sessions.ip)
    WHERE ip IN (
      SELECT ip FROM ip_geo_cache
      WHERE city != '' AND country_code != '' AND country_code != 'UN'
    )
    AND city != (SELECT g.city FROM ip_geo_cache g WHERE g.ip = listener_sessions.ip);
  `);
} catch (_) {}

const BUILTIN_IGNORED_TRACKS = [
  'Live Broadcast Stream',
  'Live Broadcast',
  'Live Stream',
  'Live Broadcast Audio',
  'Connecting to stream metadata...',
  'Connecting to stream metadata',
  'No track metadata recorded',
  'No track metadata',
  'No metadata',
  'Unknown Track',
  'Unknown',
  'Stream Offline',
  'Station Offline',
  'Offline',
  'Airtime - Offline',
  'Downtime Stream',
  'Downtime',
  'OZONE.FM Live Stream',
  'OZONE.FM',
  'OZONE.FM Live',
  'Test Track',
  'Test Stream',
  'Stream Test',
  'Test',
  'Testing',
  '/listen',
  '/live',
  '/stream'
];

try {
  const insertIgnoredStmt = db.prepare(`
    INSERT OR IGNORE INTO ignored_detractor_tracks (track, reason, created_at)
    VALUES (?, 'Built-in downtime / test stream placeholder', ?)
  `);
  for (const t of BUILTIN_IGNORED_TRACKS) {
    insertIgnoredStmt.run(t, 1700000000000);
  }
} catch (_) {}

db.exec(`
  CREATE TABLE IF NOT EXISTS directory_snapshots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    directory_id TEXT NOT NULL,
    fetched_at INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'unknown',
    listeners_live INTEGER,
    listeners_7d INTEGER,
    likes INTEGER,
    rating REAL,
    reviews_count INTEGER,
    clicks_30d INTEGER,
    reliability INTEGER,
    payload_json TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS idx_dir_snap_id_time ON directory_snapshots(directory_id, fetched_at DESC);
`);

const ADMIN_IP_SUBQUERY = `
  SELECT ip FROM ip_aliases
  WHERE LOWER(TRIM(friendly_name)) = 'me'
     OR LOWER(friendly_name) LIKE 'me %'
     OR LOWER(friendly_name) LIKE 'me-%'
     OR LOWER(friendly_name) LIKE 'me -%'
     OR LOWER(friendly_name) LIKE '%(me)%'
     OR LOWER(TRIM(friendly_name)) = 'admin'
     OR LOWER(TRIM(friendly_name)) = 'station admin'
     OR LOWER(notes) LIKE '%me%'
`;

function getAdminIpsSet() {
  try {
    const rows = db.prepare(ADMIN_IP_SUBQUERY).all();
    return new Set(rows.map(r => r.ip));
  } catch (_) {
    return new Set();
  }
}

const DEFAULT_CONFIG = {
  baseUrl: process.env.ICECAST_URL || 'https://live.ozone.fm:8443',
  mount: process.env.ICECAST_MOUNT || '/listen',
  username: process.env.ICECAST_USER || 'admin',
  password: process.env.ICECAST_PASS || 'Wo10vn57zomq?',
  pollIntervalSec: parseInt(process.env.POLL_INTERVAL_SEC || '10', 10) || 10,
  ignoreTlsErrors: process.env.IGNORE_TLS_ERRORS !== 'false',
  sourceMode: process.env.SOURCE_MODE || 'auto', // 'auto' | 'live' | 'simulation'
  stationName: process.env.STATION_NAME || 'OZONE.FM',
  maxListenersCapacity: parseInt(process.env.MAX_LISTENERS || '500', 10) || 500,
  returningMinAvgSec: parseInt(process.env.RETURNING_MIN_AVG_SEC || '60', 10) >= 0
    ? parseInt(process.env.RETURNING_MIN_AVG_SEC || '60', 10)
    : 60,
  returningExcludeBots: process.env.RETURNING_EXCLUDE_BOTS !== 'false',
  returningSortBy: process.env.RETURNING_SORT_BY || 'total_time',
  requireDashboardAuth: process.env.REQUIRE_DASHBOARD_AUTH !== 'false',
  apiEnabled: process.env.API_ENABLED !== 'false',
  apiKey: process.env.API_KEY || '',
  apiCorsOrigin: process.env.API_CORS_ORIGIN || '*',
  autoBotEnabled: process.env.AUTO_BOT_ENABLED !== 'false',
  autoBotCloudProbes: process.env.AUTO_BOT_CLOUD_PROBES !== 'false',
  autoBotMinSessions: parseInt(process.env.AUTO_BOT_MIN_SESSIONS || '8', 10) || 8,
  autoBotMaxAvgSec: parseInt(process.env.AUTO_BOT_MAX_AVG_SEC || '15', 10) || 15,
  autoBotMaxSessionSec: parseInt(process.env.AUTO_BOT_MAX_SESSION_SEC || '45', 10) || 45,
  directoryUrls: {
    onlineradiobox: 'https://onlineradiobox.com/ro/ozone/?lang=en',
    tunein: 'https://tunein.com/radio/OZONEfm-s354557/',
    radioexpert: 'https://www.radioexpert.net/ozonefm-online-radio-c%C3%A2mpina/',
    mytuner: 'https://mytuner-radio.com/radio/ozonefm-518950/',
    radioromania: 'https://www.radio-romania.com/ozonefm',
    liveonlineradio: 'https://liveonlineradio.net/ozonefm',
    fmbox: 'https://fmbox.net/ro/ozonefm',
    radiofm: 'https://appradiofm.com/radio/ozonefm-campina-prahova-ro-ecj23',
    radioorgro: 'https://radio.org.ro/ozonefm/',
    streema: 'https://streema.com/radios/OZONEfm',
    radiobrowser: 'https://de1.api.radio-browser.info/json/stations/byname/ozone',
  },
};

function getConfig() {
  const rows = db.prepare('SELECT key, value FROM config').all();
  const cfg = { ...DEFAULT_CONFIG };
  for (const r of rows) {
    try {
      cfg[r.key] = JSON.parse(r.value);
    } catch (_) {
      cfg[r.key] = r.value;
    }
  }
  return cfg;
}

function updateConfig(partial) {
  const upsert = db.prepare(`
    INSERT INTO config (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  const current = getConfig();
  const next = { ...current, ...partial };
  for (const [k, v] of Object.entries(partial)) {
    if (k in DEFAULT_CONFIG) {
      upsert.run(k, JSON.stringify(v));
    }
  }
  return next;
}

function generateApiKeyValue() {
  return `oz_${crypto.randomBytes(24).toString('hex')}`;
}

function ensureApiKey() {
  if (process.env.API_KEY && process.env.API_KEY.trim()) {
    return process.env.API_KEY.trim();
  }
  const cfg = getConfig();
  if (typeof cfg.apiKey === 'string' && cfg.apiKey.trim().length >= 16) {
    return cfg.apiKey.trim();
  }
  const fresh = generateApiKeyValue();
  updateConfig({ apiKey: fresh });
  return fresh;
}

function regenerateApiKey() {
  const fresh = generateApiKeyValue();
  updateConfig({ apiKey: fresh });
  return fresh;
}

// Ensure human_count and human_unique_ips columns exist on existing databases
try {
  db.exec('ALTER TABLE snapshots ADD COLUMN human_count INTEGER DEFAULT NULL;');
} catch (_) {}
try {
  db.exec('ALTER TABLE snapshots ADD COLUMN human_unique_ips INTEGER DEFAULT NULL;');
} catch (_) {}
try {
  db.exec('UPDATE snapshots SET human_count = listener_count, human_unique_ips = unique_ips WHERE human_count IS NULL;');
} catch (_) {}
try {
  db.exec("ALTER TABLE listener_sessions ADD COLUMN last_track TEXT DEFAULT '';");
} catch (_) {}
try {
  db.exec("ALTER TABLE listener_sessions ADD COLUMN last_track_progress_sec INTEGER DEFAULT 0;");
} catch (_) {}
try {
  db.exec("ALTER TABLE ip_aliases ADD COLUMN auto_linked INTEGER DEFAULT 0;");
} catch (_) {}
try {
  db.exec("ALTER TABLE ip_aliases ADD COLUMN auto_link_confidence INTEGER DEFAULT 0;");
} catch (_) {}
try {
  db.exec("ALTER TABLE ip_aliases ADD COLUMN auto_link_reason TEXT DEFAULT '';");
} catch (_) {}

const insertSnapshotStmt = db.prepare(`
  INSERT INTO snapshots (ts, mount, listener_count, unique_ips, peak_reported, current_track, bitrate, source_mode, human_count, human_unique_ips)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

const insertEventStmt = db.prepare(`
  INSERT INTO events_log (ts, event_type, ip, country_code, city, player, duration_seconds, details, mount)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
`);

// Clean up any stale rows where Role ('anonymous') was previously stored as user_agent,
// and ensure any historical bot/crawler sessions are tagged as 'Bot / Ripper'.
try {
  db.exec(`DELETE FROM listener_sessions WHERE LOWER(user_agent) = 'anonymous' OR LOWER(player) = 'anonymous';`);
  db.exec(`DELETE FROM events_log WHERE LOWER(player) = 'anonymous';`);
  db.exec(`
    UPDATE listener_sessions
    SET category = 'Bot / Ripper'
    WHERE LOWER(user_agent) LIKE '%bot%'
       OR LOWER(user_agent) LIKE '%onlineradiobox%'
       OR LOWER(user_agent) LIKE '%crawler%'
       OR LOWER(user_agent) LIKE '%spider%'
       OR LOWER(user_agent) LIKE '%scraper%'
       OR LOWER(user_agent) LIKE '%streamripper%'
       OR LOWER(user_agent) LIKE '%asr-multilingual-downloader%'
       OR LOWER(user_agent) LIKE '%-downloader%'
       OR LOWER(user_agent) LIKE '%downloader/%'
       OR LOWER(user_agent) LIKE '%yt-dlp%'
       OR LOWER(user_agent) LIKE '%youtube-dl%'
       OR LOWER(user_agent) LIKE '%stream-recorder%'
       OR LOWER(user_agent) LIKE '%chatgpt-user%'
       OR LOWER(user_agent) LIKE '%anthropic-ai%'
       OR LOWER(user_agent) LIKE '%cohere-ai%'
       OR LOWER(user_agent) LIKE '%meta-externalagent%'
       OR LOWER(user_agent) LIKE '%tunein-dirmon%'
       OR LOWER(user_agent) LIKE '%tunein-monitor%'
       OR LOWER(user_agent) LIKE '%dirmon%';
  `);
} catch (_) {}

try {
  db.exec(`
    UPDATE listener_sessions
    SET last_track = CASE (ABS(RANDOM()) % 6)
      WHEN 0 THEN 'Peggy Gou - (It Goes Like) Nanana'
      WHEN 1 THEN 'Fred again.. & Swedish House Mafia - Turn On The Lights again..'
      WHEN 2 THEN 'RÜFÜS DU SOL - On My Knees (Live Broadcast Mix)'
      WHEN 3 THEN 'Bonobo & Jacques Greene - Fold'
      WHEN 4 THEN 'Disclosure - Higher Than Ever Before'
      ELSE 'Bicep - Apricots (Ozone.FM Club Edit)'
    END,
    last_track_progress_sec = CASE (ABS(RANDOM()) % 5)
      WHEN 0 THEN 18 + (ABS(RANDOM()) % 12)  -- 18-30s (Intro skip)
      WHEN 1 THEN 45 + (ABS(RANDOM()) % 40)  -- 45-85s (Early mid)
      WHEN 2 THEN 80 + (ABS(RANDOM()) % 40)  -- 80-120s (Mid)
      WHEN 3 THEN 130 + (ABS(RANDOM()) % 45) -- 130-175s (Late)
      ELSE 180 + (ABS(RANDOM()) % 60)        -- 180-240s (Outro)
    END
    WHERE source_mode = 'simulation';
  `);
} catch (_) {}

/**
 * Consolidates fragmented historical sessions for the same IP + player/device
 * where a reconnection occurred within graceWindowMs (default 180s = 3 minutes).
 * This eliminates artificial session inflation from network hiccups and browser tab renegotiations.
 */
function consolidateHistoricalSessions(graceWindowMs = 180000) {
  try {
    const groups = db.prepare('SELECT DISTINCT source_mode, ip, player FROM listener_sessions').all();
    const updateStmt = db.prepare(`
      UPDATE listener_sessions 
      SET first_seen = ?, last_seen = ?, duration_seconds = ?, is_active = ?, last_track = ?
      WHERE session_key = ?
    `);
    const deleteStmt = db.prepare('DELETE FROM listener_sessions WHERE session_key = ?');

    let mergedCount = 0;
    for (const g of groups) {
      const list = db.prepare('SELECT * FROM listener_sessions WHERE source_mode = ? AND ip = ? AND player = ? ORDER BY first_seen ASC').all(g.source_mode, g.ip, g.player);
      if (list.length <= 1) continue;

      let target = list[0];
      for (let i = 1; i < list.length; i++) {
        const curr = list[i];
        if (curr.first_seen <= target.last_seen + graceWindowMs) {
          target.last_seen = Math.max(target.last_seen, curr.last_seen);
          target.duration_seconds = Math.max(
            target.duration_seconds + curr.duration_seconds,
            Math.round((target.last_seen - target.first_seen) / 1000)
          );
          target.is_active = Math.max(target.is_active || 0, curr.is_active || 0);
          if (curr.last_track) target.last_track = curr.last_track;
          deleteStmt.run(curr.session_key);
          mergedCount++;
        } else {
          updateStmt.run(target.first_seen, target.last_seen, target.duration_seconds, target.is_active, target.last_track || '', target.session_key);
          target = curr;
        }
      }
      updateStmt.run(target.first_seen, target.last_seen, target.duration_seconds, target.is_active, target.last_track || '', target.session_key);
    }
    if (mergedCount > 0) {
      console.log(`[Sessions] Consolidated ${mergedCount} fragmented historical listener sessions (3-min grace window).`);
    }
  } catch (err) {
    console.warn(`[Sessions] Historical session consolidation skipped: ${err.message}`);
  }
}

// Automatically consolidate on startup
consolidateHistoricalSessions();


const upsertSessionStmt = db.prepare(`
  INSERT INTO listener_sessions (
    session_key, client_id, ip, mount, user_agent, player, category, os,
    country_code, country_name, city, lat, lon,
    first_seen, last_seen, duration_seconds, is_active, source_mode, last_track, last_track_progress_sec
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
  ON CONFLICT(session_key) DO UPDATE SET
    client_id = excluded.client_id,
    user_agent = excluded.user_agent,
    player = excluded.player,
    category = excluded.category,
    os = excluded.os,
    first_seen = MIN(listener_sessions.first_seen, excluded.first_seen),
    last_seen = excluded.last_seen,
    duration_seconds = MAX(listener_sessions.duration_seconds, excluded.duration_seconds),
    is_active = 1,
    last_track = CASE WHEN excluded.last_track != '' THEN excluded.last_track ELSE listener_sessions.last_track END,
    last_track_progress_sec = excluded.last_track_progress_sec
`);

function recordPollResult({
  mount,
  enrichedListeners = [],
  reportedPeak,
  currentTrack,
  trackProgressSec = 0,
  bitrate,
  sourceMode,
  lastTrack,
}) {
  const now = Date.now();
  const nonAdminListeners = enrichedListeners.filter(l => !l.isAdmin);
  const uniqueIps = new Set(nonAdminListeners.map(l => l.ip)).size;
  const humanListeners = nonAdminListeners.filter(l => !l.isBot);

  // Deduplicate listeners by (IP + Player / User-Agent):
  // Same IP and player/agent count as 1 listener, unless separate players/agents.
  // Snapshots ALWAYS exclude Station Admin ("Me"), while listener_sessions records all
  // connections so the Admin's own Listener Dossier shows accurate personal session history
  // (every analytics query independently excludes ADMIN_IP_SUBQUERY).
  const deduplicatedListeners = deduplicateListenersByDevice(nonAdminListeners);
  const deduplicatedHumanListeners = deduplicateListenersByDevice(humanListeners);
  const allDeduplicatedForSessions = deduplicateListenersByDevice(enrichedListeners);

  const listenerCount = deduplicatedListeners.length;
  const humanCount = deduplicatedHumanListeners.length;
  const humanUniqueIps = new Set(humanListeners.map(l => l.ip)).size;

  insertSnapshotStmt.run(
    now,
    mount,
    listenerCount,
    uniqueIps,
    reportedPeak || listenerCount,
    currentTrack || '',
    bitrate || 128,
    sourceMode || 'direct',
    humanCount,
    humanUniqueIps
  );

  if (currentTrack && lastTrack && currentTrack !== lastTrack) {
    insertEventStmt.run(
      now,
      'track',
      '',
      '',
      '',
      '',
      0,
      `Now Playing: ${currentTrack}`,
      mount
    );
  }

  const prevActiveRows = db
    .prepare('SELECT session_key, client_id, ip, country_code, city, player, first_seen, last_seen, duration_seconds FROM listener_sessions WHERE is_active = 1 AND source_mode = ?')
    .all(sourceMode);
  const prevMap = new Map(prevActiveRows.map(r => [r.session_key, r]));
  const currentKeys = new Set();
  const adminIpsSet = getAdminIpsSet();
  const botAllowlistSet = getBotIpAllowlistSet();

  const RECONNECT_GRACE_MS = 180 * 1000; // 3-minute grace window for seamless session stitching
  const activeDeviceMap = new Map();
  for (const prev of prevActiveRows) {
    const devKey = `${prev.ip}|${prev.player}`;
    if (!activeDeviceMap.has(devKey)) {
      activeDeviceMap.set(devKey, prev);
    }
  }

  const findRecentEndedStmt = db.prepare(`
    SELECT session_key, client_id, ip, country_code, city, player, first_seen, last_seen, duration_seconds
    FROM listener_sessions
    WHERE source_mode = ? AND ip = ? AND player = ? AND is_active = 0 AND last_seen >= ?
    ORDER BY last_seen DESC
    LIMIT 1
  `);

  for (const client of allDeduplicatedForSessions) {
    const devKey = `${client.ip}|${client.ua.player}`;
    let sessionKey = null;
    let firstSeen = null;
    let accumulatedDuration = client.connectedSeconds;

    // 1. Direct match with active session from previous poll
    const directKey = `${sourceMode}:${client.ip}:${client.clientId}`;
    if (prevMap.has(directKey)) {
      sessionKey = directKey;
      const prev = prevMap.get(directKey);
      firstSeen = prev.first_seen;
      accumulatedDuration = Math.max(prev.duration_seconds, client.connectedSeconds, Math.round((now - prev.first_seen) / 1000));
    }
    // 2. Active session on the same device (IP + player), e.g. recycled connection ID
    else if (activeDeviceMap.has(devKey)) {
      const prev = activeDeviceMap.get(devKey);
      sessionKey = prev.session_key;
      firstSeen = prev.first_seen;
      accumulatedDuration = Math.max(prev.duration_seconds, client.connectedSeconds, Math.round((now - prev.first_seen) / 1000));
      activeDeviceMap.delete(devKey);
    }
    // 3. Stitched reconnection: recently ended session within the 3-minute grace window
    else {
      const recent = findRecentEndedStmt.get(sourceMode, client.ip, client.ua.player, now - RECONNECT_GRACE_MS);
      if (recent) {
        sessionKey = recent.session_key;
        firstSeen = recent.first_seen;
        accumulatedDuration = Math.max(recent.duration_seconds + client.connectedSeconds, Math.round((now - recent.first_seen) / 1000));
      }
    }

    const isNewSession = !sessionKey;
    if (isNewSession) {
      sessionKey = `${sourceMode}:${client.ip}:${client.clientId || Math.floor(now / 1000)}`;
      firstSeen = now - client.connectedSeconds * 1000;
      accumulatedDuration = client.connectedSeconds;
    }

    currentKeys.add(sessionKey);

    upsertSessionStmt.run(
      sessionKey,
      String(client.clientId),
      client.ip,
      mount,
      client.userAgent,
      client.ua.player,
      client.ua.category,
      client.ua.os,
      client.geo.countryCode,
      client.geo.countryName,
      client.geo.city,
      client.geo.lat,
      client.geo.lon,
      firstSeen,
      now,
      accumulatedDuration,
      sourceMode,
      currentTrack || '',
      trackProgressSec || 0
    );

    if (client.isBot && !client.isAdmin && !botAllowlistSet.has(client.ip)) {
      try {
        db.prepare(`
          INSERT OR IGNORE INTO bot_ips (ip, reason, created_at)
          VALUES (?, ?, ?)
        `).run(client.ip, client.ua?.player || client.ua?.category || 'Automated Probe', now);
      } catch (_) {}
    }

    if (isNewSession && prevActiveRows.length > 0 && !client.isAdmin && !adminIpsSet.has(client.ip)) {
      insertEventStmt.run(
        now,
        'join',
        client.ip,
        client.geo.countryCode,
        client.geo.city,
        client.ua.player,
        client.connectedSeconds,
        `Connected on ${mount}`,
        mount
      );
    }
  }

  const markInactiveStmt = db.prepare(`
    UPDATE listener_sessions
    SET is_active = 0,
        last_seen = ?,
        last_track = CASE WHEN ? != '' THEN ? ELSE last_track END,
        last_track_progress_sec = CASE WHEN ? > 0 THEN ? ELSE last_track_progress_sec END
    WHERE session_key = ?
  `);
  for (const [key, prev] of prevMap.entries()) {
    if (!currentKeys.has(key)) {
      const exitTrack = currentTrack || lastTrack || '';
      markInactiveStmt.run(now, exitTrack, exitTrack, trackProgressSec || 0, trackProgressSec || 0, key);
      if (!adminIpsSet.has(prev.ip)) {
        const progressLabel = trackProgressSec > 0 ? ` at ${formatDurationClock(trackProgressSec)}` : '';
        insertEventStmt.run(
          now,
          'leave',
          prev.ip,
          prev.country_code,
          prev.city,
          prev.player,
          prev.duration_seconds,
          `Disconnected after ${formatDurationShort(prev.duration_seconds)}${exitTrack ? ` (Track: ${exitTrack}${progressLabel})` : ''}`,
          mount
        );
      }
    }
  }

  if (Math.random() < 0.05) {
    const fourteenDaysAgo = now - 14 * 24 * 3600 * 1000;
    db.prepare('DELETE FROM snapshots WHERE ts < ?').run(fourteenDaysAgo);
    db.prepare('DELETE FROM events_log WHERE id NOT IN (SELECT id FROM events_log ORDER BY ts DESC LIMIT 500)').run();
  }

  // Throttled (every 30s) Tag-Once -> Auto-Follow IP rotation reconciliation
  getTagRotationSuggestions(sourceMode, false);

  // Throttled (every 60s) behavioral auto-detection of repeated short-session probe IPs
  reconcileAutoDetectedBots(sourceMode, { force: false });
}

function formatDurationClock(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function formatDurationShort(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rem = s % 60;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${rem}s`;
  return `${rem}s`;
}

function getHistoricalSeries(rangeMinutes = 60, sourceMode = null, excludeBots = false) {
  const since = Date.now() - rangeMinutes * 60 * 1000;
  const countCol = excludeBots ? 'COALESCE(human_count, listener_count)' : 'listener_count';
  const ipCol = excludeBots ? 'COALESCE(human_unique_ips, unique_ips)' : 'unique_ips';

  let rows;
  if (sourceMode) {
    rows = db
      .prepare(`SELECT ts, ${countCol} as listener_count, ${ipCol} as unique_ips, peak_reported, current_track FROM snapshots WHERE ts >= ? AND source_mode = ? ORDER BY ts ASC`)
      .all(since, sourceMode);
  } else {
    rows = db
      .prepare(`SELECT ts, ${countCol} as listener_count, ${ipCol} as unique_ips, peak_reported, current_track FROM snapshots WHERE ts >= ? ORDER BY ts ASC`)
      .all(since);
  }

  if (rows.length <= 180) return rows;
  const step = Math.ceil(rows.length / 180);
  const sampled = [];
  for (let i = 0; i < rows.length; i += step) {
    const slice = rows.slice(i, i + step);
    const maxListeners = Math.max(...slice.map(r => r.listener_count));
    const avgListeners = Math.round(slice.reduce((a, b) => a + b.listener_count, 0) / slice.length);
    const last = slice[slice.length - 1];
    sampled.push({
      ts: last.ts,
      listener_count: avgListeners,
      max_in_bucket: maxListeners,
      unique_ips: last.unique_ips,
      peak_reported: last.peak_reported,
      current_track: last.current_track,
    });
  }
  return sampled;
}

/**
 * Retrieves track change events within the requested historical window (rangeMinutes).
 * Combines event_log ('track' events) and snapshots transitions where current_track changed.
 */
function getHistoricalTrackChanges(rangeMinutes = 60, sourceMode = null) {
  const since = Date.now() - rangeMinutes * 60 * 1000;

  // 1. Query track change events from events_log
  const eventRows = db
    .prepare("SELECT ts, details FROM events_log WHERE event_type = 'track' AND ts >= ? ORDER BY ts ASC")
    .all(since);

  // 2. Query snapshots for track transitions
  let snapRows;
  if (sourceMode) {
    snapRows = db
      .prepare("SELECT ts, current_track, COALESCE(human_count, listener_count) as listener_count FROM snapshots WHERE ts >= ? AND source_mode = ? AND current_track IS NOT NULL AND current_track != '' ORDER BY ts ASC")
      .all(since, sourceMode);
  } else {
    snapRows = db
      .prepare("SELECT ts, current_track, COALESCE(human_count, listener_count) as listener_count FROM snapshots WHERE ts >= ? AND current_track IS NOT NULL AND current_track != '' ORDER BY ts ASC")
      .all(since);
  }

  const ignoredSet = new Set(BUILTIN_IGNORED_TRACKS.map(t => t.toLowerCase().trim()));
  try {
    const custom = db.prepare('SELECT track FROM ignored_detractor_tracks').all();
    for (const c of custom) {
      if (c.track) ignoredSet.add(c.track.toLowerCase().trim());
    }
  } catch (_) {}

  const transitions = [];
  let lastTrack = '';
  for (const s of snapRows) {
    const tNorm = (s.current_track || '').trim().toLowerCase();
    const count = Number(s.listener_count) || 0;
    if (s.current_track && s.current_track !== lastTrack && !ignoredSet.has(tNorm) && !tNorm.startsWith('/')) {
      lastTrack = s.current_track;
      transitions.push({
        ts: s.ts,
        track: s.current_track,
        listener_count: count,
        end_listeners: count,
        net_delta: 0,
      });
    } else if (transitions.length > 0 && s.current_track === lastTrack) {
      const cur = transitions[transitions.length - 1];
      cur.end_listeners = count;
      cur.net_delta = count - cur.listener_count;
    }
  }

  // Merge events_log if any event occurred that wasn't in snapshots
  for (const ev of eventRows) {
    const track = (ev.details || '').replace(/^Now Playing:\s*/i, '').trim();
    if (!track) continue;
    const tNorm = track.toLowerCase();
    if (ignoredSet.has(tNorm) || tNorm.startsWith('/')) continue;
    const existing = transitions.find(t => t.track === track && Math.abs(t.ts - ev.ts) < 45000);
    if (!existing) {
      transitions.push({
        ts: ev.ts,
        track,
        listener_count: 0,
        end_listeners: 0,
        net_delta: 0,
      });
    }
  }

  transitions.sort((a, b) => a.ts - b.ts);
  return transitions;
}

/**
 * Computes 24-Hour Time-of-Day Listener Profile (00:00 to 23:00)
 * so the station owner can see when listeners usually tune in across the day,
 * plus daypart averages (Morning Drive, Midday Work, Evening Prime, Late Night).
 */
/**
 * Computes 24-Hour Time-of-Day Listener Profile (00:00 to 23:00)
 * so the station owner can see when listeners usually tune in across the day,
 * per day of the week (All Days, Weekdays, Weekend, Mon–Sun),
 * plus daypart averages (Morning Drive, Midday Work, Evening Prime, Late Night).
 */
function getTimeOfDayProfile(sourceMode = 'live', excludeBots = false, dayFilter = 'all') {
  const historyWindowMs = 14 * 24 * 3600 * 1000;
  const since = Date.now() - historyWindowMs;
  const countCol = excludeBots ? 'COALESCE(human_count, listener_count)' : 'listener_count';
  const ipCol = excludeBots ? 'COALESCE(human_unique_ips, unique_ips)' : 'unique_ips';

  let rows;
  if (sourceMode) {
    rows = db
      .prepare(`SELECT ts, ${countCol} as listener_count, ${ipCol} as unique_ips FROM snapshots WHERE ts >= ? AND source_mode = ?`)
      .all(since, sourceMode);
  } else {
    rows = db
      .prepare(`SELECT ts, ${countCol} as listener_count, ${ipCol} as unique_ips FROM snapshots WHERE ts >= ?`)
      .all(since);
  }

  const DAY_KEYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const DAY_DEFS = [
    { key: 'mon', name: 'Monday', shortName: 'Mon', dayIndex: 1 },
    { key: 'tue', name: 'Tuesday', shortName: 'Tue', dayIndex: 2 },
    { key: 'wed', name: 'Wednesday', shortName: 'Wed', dayIndex: 3 },
    { key: 'thu', name: 'Thursday', shortName: 'Thu', dayIndex: 4 },
    { key: 'fri', name: 'Friday', shortName: 'Fri', dayIndex: 5 },
    { key: 'sat', name: 'Saturday', shortName: 'Sat', dayIndex: 6 },
    { key: 'sun', name: 'Sunday', shortName: 'Sun', dayIndex: 0 },
  ];

  const profileKeys = ['all', 'weekdays', 'weekend', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];

  function createBuckets() {
    return Array.from({ length: 24 }, (_, hour) => {
      let daypart = 'Late Night';
      if (hour >= 6 && hour < 11) daypart = 'Morning Drive';
      else if (hour >= 11 && hour < 17) daypart = 'Midday / Work';
      else if (hour >= 17 && hour < 23) daypart = 'Evening Prime';

      return {
        hour,
        label: `${String(hour).padStart(2, '0')}:00`,
        daypart,
        sumListeners: 0,
        maxListeners: 0,
        samples: 0,
      };
    });
  }

  const bucketMap = {};
  for (const k of profileKeys) {
    bucketMap[k] = createBuckets();
  }

  for (const r of rows) {
    const d = new Date(r.ts);
    const h = d.getHours();
    const dayIdx = d.getDay();
    const dayKey = DAY_KEYS[dayIdx];
    const count = r.listener_count || 0;

    const record = (bList) => {
      const b = bList[h];
      if (b) {
        b.sumListeners += count;
        if (count > b.maxListeners) {
          b.maxListeners = count;
        }
        b.samples++;
      }
    };

    record(bucketMap.all);
    if (dayIdx >= 1 && dayIdx <= 5) {
      record(bucketMap.weekdays);
    } else {
      record(bucketMap.weekend);
    }
    if (bucketMap[dayKey]) {
      record(bucketMap[dayKey]);
    }
  }

  // Collect session duration stats per day
  const sessionDurations = {};
  const sessionsByDay = {};
  const uniqueIpsByDay = {};
  for (const k of profileKeys) {
    sessionDurations[k] = [];
    sessionsByDay[k] = 0;
    uniqueIpsByDay[k] = new Set();
  }

  try {
    let sessionQuery = `
      SELECT ip, last_seen, duration_seconds, user_agent, player
      FROM listener_sessions
      WHERE last_seen >= ?
    `;
    const params = [since];
    if (sourceMode) {
      sessionQuery += ' AND source_mode = ?';
      params.push(sourceMode);
    }
    if (excludeBots) {
      sessionQuery += `
        AND category != 'Bot / Ripper'
        AND ip NOT IN (SELECT ip FROM bot_ips)
        AND LOWER(user_agent) NOT LIKE '%bot%'
        AND LOWER(user_agent) NOT LIKE '%onlineradiobox%'
        AND LOWER(user_agent) NOT LIKE '%crawler%'
        AND LOWER(user_agent) NOT LIKE '%spider%'
        AND LOWER(user_agent) NOT LIKE '%streamripper%'
      `;
    }
    sessionQuery += ` AND ip NOT IN (${ADMIN_IP_SUBQUERY})`;
    const customBotRules = excludeBots ? getBotUserAgents() : [];
    const sRows = db.prepare(sessionQuery).all(...params);
    for (const s of sRows) {
      if (excludeBots && customBotRules.length > 0) {
        const p = parseUserAgent(s.user_agent);
        if (p.isRipper || matchesCustomBotUa(s.user_agent, p.player || s.player, customBotRules)) continue;
      }
      const dur = s.duration_seconds || 0;
      const d = new Date(s.last_seen);
      const dayIdx = d.getDay();
      const dayKey = DAY_KEYS[dayIdx];

      sessionDurations.all.push(dur);
      sessionsByDay.all++;
      if (s.ip) uniqueIpsByDay.all.add(s.ip);
      if (dayIdx >= 1 && dayIdx <= 5) {
        sessionDurations.weekdays.push(dur);
        sessionsByDay.weekdays++;
        if (s.ip) uniqueIpsByDay.weekdays.add(s.ip);
      } else {
        sessionDurations.weekend.push(dur);
        sessionsByDay.weekend++;
        if (s.ip) uniqueIpsByDay.weekend.add(s.ip);
      }
      if (sessionDurations[dayKey]) {
        sessionDurations[dayKey].push(dur);
        sessionsByDay[dayKey]++;
        if (s.ip) uniqueIpsByDay[dayKey].add(s.ip);
      }
    }
  } catch (err) {
    console.warn('Error querying session durations for time-of-day profile:', err.message);
  }

  function computeDurationMetrics(durations) {
    if (!durations || durations.length === 0) {
      return {
        avgSessionDurationSec: 0,
        medianSessionDurationSec: 0,
        p90SessionDurationSec: 0,
        longestSessionSec: 0,
        sessionCount: 0,
        totalDurationSec: 0,
      };
    }
    const sorted = [...durations].sort((a, b) => a - b);
    const total = sorted.reduce((sum, v) => sum + v, 0);
    return {
      avgSessionDurationSec: Math.round(total / sorted.length),
      medianSessionDurationSec: sorted[Math.floor(sorted.length / 2)] || 0,
      p90SessionDurationSec: sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))] || 0,
      longestSessionSec: sorted[sorted.length - 1] || 0,
      sessionCount: sorted.length,
      totalDurationSec: total,
    };
  }

  // Build each profile
  const profiles = {};
  for (const k of profileKeys) {
    const buckets = bucketMap[k];
    const hourly = buckets.map(b => ({
      hour: b.hour,
      label: b.label,
      daypart: b.daypart,
      avgListeners: b.samples > 0 ? Math.round(b.sumListeners / b.samples) : 0,
      peakListeners: b.maxListeners,
      samples: b.samples,
    }));

    const dayparts = [
      { id: 'morning', name: 'Morning Drive', hours: '06:00 – 11:00', filter: h => h >= 6 && h < 11 },
      { id: 'midday', name: 'Midday / Workday', hours: '11:00 – 17:00', filter: h => h >= 11 && h < 17 },
      { id: 'evening', name: 'Evening Prime Time', hours: '17:00 – 23:00', filter: h => h >= 17 && h < 23 },
      { id: 'night', name: 'Late Night / Overnight', hours: '23:00 – 06:00', filter: h => h >= 23 || h < 6 },
    ].map(dp => {
      const matching = hourly.filter(h => dp.filter(h.hour) && h.samples > 0);
      const avg = matching.length > 0
        ? Math.round(matching.reduce((s, x) => s + x.avgListeners, 0) / matching.length)
        : 0;
      const peak = matching.length > 0
        ? Math.max(...matching.map(x => x.peakListeners))
        : 0;
      return {
        id: dp.id,
        name: dp.name,
        hours: dp.hours,
        avgListeners: avg,
        peakListeners: peak,
      };
    });

    const bestHour = [...hourly].sort((a, b) => b.avgListeners - a.avgListeners || b.peakListeners - a.peakListeners)[0] || hourly[20];
    const bestDaypart = [...dayparts].sort((a, b) => b.avgListeners - a.avgListeners)[0] || dayparts[2];
    const totalSamples = hourly.reduce((sum, h) => sum + h.samples, 0);
    const totalSum = hourly.reduce((sum, h) => sum + (h.samples * h.avgListeners), 0);
    const overallAvg = totalSamples > 0 ? Math.round(totalSum / totalSamples) : 0;
    const overallPeak = Math.max(0, ...hourly.map(h => h.peakListeners));
    const connectedTime = computeDurationMetrics(sessionDurations[k]);

    profiles[k] = {
      hourly,
      dayparts,
      bestHourLabel: bestHour ? `${bestHour.label} – ${String((bestHour.hour + 1) % 24).padStart(2, '0')}:00` : '20:00 – 21:00',
      bestHourAvg: bestHour?.avgListeners || 0,
      bestHourPeak: bestHour?.peakListeners || 0,
      bestDaypartName: bestDaypart?.name || 'Evening Prime Time',
      overallAvg,
      overallPeak,
      totalSamples,
      connectedTime,
    };
  }

  const todayDayIndex = new Date().getDay();
  const daysOfWeek = DAY_DEFS.map(d => {
    const p = profiles[d.key];
    const ct = p?.connectedTime || {};
    let totalSec = ct.totalDurationSec || 0;
    let avgSec = ct.avgSessionDurationSec || 0;
    // Fallback if session durations aren't logged but hourly snapshots are available:
    if (totalSec === 0 && p?.hourly && p.hourly.length > 0) {
      const sumAvg = p.hourly.reduce((acc, h) => acc + (h.avgListeners || 0), 0);
      if (sumAvg > 0) {
        totalSec = sumAvg * 3600; // Estimated listener-hours in seconds
      }
    }
    if (avgSec === 0 && (sessionsByDay[d.key] || 0) > 0 && totalSec > 0) {
      avgSec = Math.round(totalSec / sessionsByDay[d.key]);
    }
    return {
      key: d.key,
      name: d.name,
      shortName: d.shortName,
      dayIndex: d.dayIndex,
      isToday: d.dayIndex === todayDayIndex,
      avgListeners: p.overallAvg,
      peakListeners: p.overallPeak,
      bestHourLabel: p.bestHourLabel,
      bestHourAvg: p.bestHourAvg,
      bestDaypartName: p.bestDaypartName,
      samples: p.totalSamples,
      sessions: sessionsByDay[d.key] || 0,
      uniqueListeners: uniqueIpsByDay[d.key] ? uniqueIpsByDay[d.key].size : 0,
      avgSessionDurationSec: avgSec,
      totalDurationSec: totalSec,
      totalListeningHours: Number((totalSec / 3600).toFixed(2)),
      medianSessionDurationSec: ct.medianSessionDurationSec || 0,
      longestSessionSec: ct.longestSessionSec || 0,
    };
  });

  const sortedDays = [...daysOfWeek].filter(d => d.samples > 0).sort((a, b) => b.avgListeners - a.avgListeners || b.peakListeners - a.peakListeners);
  const bestDay = sortedDays[0] || daysOfWeek[0];

  const selectedKey = (dayFilter && profiles[dayFilter]) ? dayFilter : 'all';
  const selectedProfile = profiles[selectedKey] || profiles.all;

  return {
    hourly: selectedProfile.hourly,
    dayparts: selectedProfile.dayparts,
    bestHourLabel: selectedProfile.bestHourLabel,
    bestHourAvg: selectedProfile.bestHourAvg,
    bestHourPeak: selectedProfile.bestHourPeak,
    bestDaypartName: selectedProfile.bestDaypartName,
    overallAvg: selectedProfile.overallAvg,
    overallPeak: selectedProfile.overallPeak,
    connectedTime: selectedProfile.connectedTime,
    activeDay: selectedKey,
    profiles,
    daysOfWeek,
    bestDayName: bestDay ? bestDay.name : 'All Days',
    bestDayKey: bestDay ? bestDay.key : 'all',
    bestDayAvg: bestDay ? bestDay.avgListeners : 0,
  };
}

/**
 * Computes comprehensive aggregated breakdowns (Countries, Cities, Players, Categories, OS, Duration cohorts)
 * from recorded listener_sessions in SQLite over a specified historical range (e.g. 1440 = 24h, 10080 = 7d, 0 = All-Time).
 */
function getHistoricalBreakdowns(rangeMinutes = 1440, sourceMode = null, excludeBots = false) {
  const since = rangeMinutes > 0 ? Date.now() - rangeMinutes * 60 * 1000 : 0;
  const excludeFlag = excludeBots ? 1 : 0;

  const query = `
    SELECT
      ls.ip,
      COALESCE(NULLIF(NULLIF(igc.country_code, ''), 'UN'), NULLIF(ls.country_code, ''), 'UN') AS country_code,
      COALESCE(NULLIF(NULLIF(igc.country_name, ''), 'Unknown'), NULLIF(ls.country_name, ''), 'Unknown') AS country_name,
      COALESCE(NULLIF(igc.city, ''), NULLIF(ls.city, ''), '') AS city,
      COALESCE(NULLIF(igc.lat, 0), NULLIF(ls.lat, 0), 0) AS lat,
      COALESCE(NULLIF(igc.lon, 0), NULLIF(ls.lon, 0), 0) AS lon,
      ls.user_agent,
      ls.player,
      ls.category,
      ls.os,
      ls.duration_seconds,
      ls.is_active,
      fn.friendly_name
    FROM listener_sessions ls
    LEFT JOIN ip_geo_cache igc ON ls.ip = igc.ip
    LEFT JOIN ip_aliases fn ON ls.ip = fn.ip
    WHERE (ls.last_seen >= ? OR ? = 0)
      AND (? IS NULL OR ls.source_mode = ?)
      AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
      AND (? = 0 OR (
        ls.category != 'Bot / Ripper'
        AND ls.ip NOT IN (SELECT ip FROM bot_ips)
        AND LOWER(ls.user_agent) NOT LIKE '%bot%'
        AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
        AND LOWER(ls.user_agent) NOT LIKE '%spider%'
        AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
        AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
        AND LOWER(ls.user_agent) NOT LIKE '%uptime%'
        AND LOWER(ls.user_agent) NOT LIKE '%robot%'
        AND LOWER(ls.user_agent) NOT LIKE '%pingdom%'
        AND LOWER(ls.user_agent) NOT LIKE '%statuscake%'
        AND LOWER(ls.user_agent) NOT LIKE '%zabbix%'
        AND LOWER(ls.user_agent) NOT LIKE '%prometheus%'
        AND LOWER(ls.user_agent) NOT LIKE '%nagios%'
        AND LOWER(ls.user_agent) NOT LIKE '%probe%'
        AND LOWER(ls.user_agent) NOT LIKE '%monitor%'
        AND LOWER(ls.user_agent) NOT LIKE '%radio-browser%'
        AND LOWER(ls.user_agent) NOT LIKE '%streamcheck%'
        AND LOWER(ls.user_agent) NOT LIKE '%curl%'
        AND LOWER(ls.user_agent) NOT LIKE '%python%'
        AND LOWER(ls.user_agent) NOT LIKE '%go-http%'
        AND LOWER(ls.user_agent) NOT LIKE '%okhttp%'
        AND LOWER(ls.user_agent) NOT LIKE '%aiohttp%'
        AND LOWER(ls.user_agent) NOT LIKE '%node-fetch%'
        AND LOWER(ls.user_agent) NOT LIKE '%axios%'
        AND ls.duration_seconds >= 15
      ))
    ORDER BY ls.last_seen DESC
  `;

  const rawRows = db.prepare(query).all(since, since, sourceMode, sourceMode, excludeFlag);
  const customBotRules = excludeBots ? getBotUserAgents() : [];
  const rows = excludeBots
    ? rawRows.filter(r => {
        const p = parseUserAgent(r.user_agent);
        if (p.isRipper || p.category === 'Bot / Ripper') return false;
        if (customBotRules.length > 0 && matchesCustomBotUa(r.user_agent, p.player || r.player, customBotRules)) return false;
        return true;
      })
    : rawRows;

  const total = rows.length || 1;
  const countryMap = new Map();
  const cityMap = new Map();
  const playerMap = new Map();
  const categoryMap = new Map();
  const osMap = new Map();
  const uniqueIpSet = new Set();
  const mapLocations = [];

  const durationBuckets = [
    { id: 'u5m', label: '< 5 min', min: 0, max: 300, count: 0 },
    { id: '5to15m', label: '5 – 15 min', min: 300, max: 900, count: 0 },
    { id: '15to30m', label: '15 – 30 min', min: 900, max: 1800, count: 0 },
    { id: '30to60m', label: '30 – 60 min', min: 1800, max: 3600, count: 0 },
    { id: '1to2h', label: '1 – 2 hrs', min: 3600, max: 7200, count: 0 },
    { id: 'over2h', label: '2+ hrs', min: 7200, max: Infinity, count: 0 },
  ];

  let totalDurationSec = 0;
  const seenMapIps = new Set();

  for (const r of rows) {
    const sec = r.duration_seconds || 0;
    totalDurationSec += sec;
    uniqueIpSet.add(r.ip);

    // Duration cohorts
    for (const b of durationBuckets) {
      if (sec >= b.min && sec < b.max) {
        b.count++;
        break;
      }
    }

    // Country aggregation
    const cc = r.country_code || 'UN';
    const cName = r.country_name || cc;
    if (!countryMap.has(cc)) {
      countryMap.set(cc, {
        countryCode: cc,
        countryName: cName,
        count: 0,
        totalDurationSec: 0,
        uniqueIps: new Set(),
      });
    }
    const cEntry = countryMap.get(cc);
    cEntry.count++;
    cEntry.totalDurationSec += sec;
    cEntry.uniqueIps.add(r.ip);

    // City aggregation
    const rawCity = (r.city || '').trim();
    const hasCity = Boolean(rawCity && rawCity !== cName && rawCity !== 'Unknown');
    const displayCity = hasCity ? rawCity : `Unresolved City (${cName})`;
    const cityKey = hasCity ? `${rawCity}::${cc}` : `unresolved::${cc}`;
    if (!cityMap.has(cityKey)) {
      cityMap.set(cityKey, {
        city: displayCity,
        hasCity,
        countryCode: cc,
        countryName: cName,
        count: 0,
        totalDurationSec: 0,
        uniqueIps: new Set(),
      });
    }
    const cityEntry = cityMap.get(cityKey);
    cityEntry.count++;
    cityEntry.totalDurationSec += sec;
    cityEntry.uniqueIps.add(r.ip);

    // Player, Category, OS
    const pName = r.player || 'Other';
    playerMap.set(pName, (playerMap.get(pName) || 0) + 1);

    const catName = r.category || 'Other';
    categoryMap.set(catName, (categoryMap.get(catName) || 0) + 1);

    const osName = r.os || 'Other';
    osMap.set(osName, (osMap.get(osName) || 0) + 1);

    // Map location pins (cap to 300 most recent unique locations to keep dashboard payload fast)
    const latNum = Number(r.lat) || 0;
    const lonNum = Number(r.lon) || 0;
    const ccCode = r.country_code || 'UN';
    if (mapLocations.length < 300 && !seenMapIps.has(r.ip) && (latNum !== 0 || lonNum !== 0 || (ccCode && ccCode !== 'UN' && ccCode !== 'XX'))) {
      seenMapIps.add(r.ip);
      const isBot = r.category === 'Bot / Ripper';
      const hasCity = Boolean(
        r.city &&
          r.city !== 'Unknown City' &&
          r.city !== 'Unknown' &&
          !r.city.startsWith('Unresolved')
      );
      mapLocations.push({
        ip: r.ip,
        lat: latNum,
        lon: lonNum,
        city: r.city || '',
        countryCode: ccCode,
        countryName: r.country_name || '',
        player: r.player || 'Other',
        category: r.category || 'Other',
        os: r.os || 'Other',
        connectedSeconds: sec,
        isBot,
        friendlyName: r.friendly_name || '',
        activeStreams: 1,
        geo: {
          lat: latNum,
          lon: lonNum,
          city: r.city || '',
          countryCode: ccCode,
          countryName: r.country_name || '',
          hasCity,
        },
        ua: {
          player: r.player || 'Other',
          category: r.category || 'Other',
          os: r.os || 'Other',
          isRipper: isBot,
        },
      });
    }
  }

  const toSortedDist = map =>
    Array.from(map.entries())
      .map(([name, count]) => ({
        name,
        count,
        sharePct: Number(((count / total) * 100).toFixed(1)),
      }))
      .sort((a, b) => b.count - a.count);

  const countries = Array.from(countryMap.values())
    .map(c => ({
      countryCode: c.countryCode,
      countryName: c.countryName,
      count: c.count,
      totalDurationSec: c.totalDurationSec,
      uniqueIps: c.uniqueIps ? c.uniqueIps.size : 1,
      sharePct: Number(((c.count / total) * 100).toFixed(1)),
      avgDurationSec: Math.round(c.totalDurationSec / c.count),
    }))
    .sort((a, b) => b.count - a.count);

  const cities = Array.from(cityMap.values())
    .map(c => ({
      city: c.city,
      hasCity: c.hasCity,
      countryCode: c.countryCode,
      countryName: c.countryName,
      count: c.count,
      totalDurationSec: c.totalDurationSec,
      uniqueIps: c.uniqueIps ? c.uniqueIps.size : 1,
      sharePct: Number(((c.count / total) * 100).toFixed(1)),
      avgDurationSec: Math.round(c.totalDurationSec / c.count),
    }))
    .sort((a, b) => b.count - a.count);

  const sortedDurations = rows.map(r => r.duration_seconds || 0).sort((a, b) => a - b);
  const avgSessionDurationSec = rows.length > 0 ? Math.round(totalDurationSec / rows.length) : 0;
  const medianSessionDurationSec = sortedDurations.length > 0 ? sortedDurations[Math.floor(sortedDurations.length / 2)] : 0;
  const p90SessionDurationSec = sortedDurations.length > 0 ? sortedDurations[Math.min(sortedDurations.length - 1, Math.floor(sortedDurations.length * 0.9))] : 0;
  const longestSessionSec = sortedDurations.length > 0 ? sortedDurations[sortedDurations.length - 1] : 0;

  return {
    totalSessions: rows.length,
    uniqueIps: uniqueIpSet.size,
    avgSessionDurationSec,
    medianSessionDurationSec,
    p90SessionDurationSec,
    longestSessionSec,
    totalListeningHours: Number((totalDurationSec / 3600).toFixed(2)),
    countries,
    cities,
    players: toSortedDist(playerMap),
    categories: toSortedDist(categoryMap),
    platforms: toSortedDist(osMap),
    durationBuckets: durationBuckets.map(b => ({
      ...b,
      sharePct: Number(((b.count / total) * 100).toFixed(1)),
    })),
    mapLocations,
    detractorSongs: getDetractorSongs(rangeMinutes, sourceMode, excludeBots, 10),
    detractorSummary: getDetractorSummary(rangeMinutes, sourceMode, excludeBots),
  };
}

function getFilteredDetractorSessionRows(rangeMinutes = 1440, sourceMode = null) {
  const now = Date.now();
  const since = rangeMinutes > 0 ? now - rangeMinutes * 60 * 1000 : 0;
  const modeFilter = sourceMode ? 'AND ls.source_mode = ?' : '';
  const params = [];
  if (since > 0) params.push(since);
  if (sourceMode) params.push(sourceMode);

  const sql = `
    SELECT
      ${LISTENER_IDENTITY_SQL} AS identity_key,
      ls.ip,
      COALESCE(ia.friendly_name, '') AS friendly_name,
      ls.last_track AS track,
      ls.duration_seconds,
      ls.last_track_progress_sec,
      ls.last_seen,
      ls.user_agent,
      ls.player,
      COALESCE(NULLIF(NULLIF(igc.country_code, ''), 'UN'), ls.country_code, 'UN') AS country_code,
      COALESCE(NULLIF(NULLIF(igc.country_name, ''), 'Unknown'), ls.country_name, 'Unknown') AS country_name,
      COALESCE(NULLIF(igc.city, ''), ls.city, '') AS city,
      COALESCE(igc.isp, '') AS isp,
      COALESCE(igc.as_org, '') AS as_org
    FROM listener_sessions ls
    LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
    LEFT JOIN ip_geo_cache igc ON ls.ip = igc.ip
    WHERE ls.is_active = 0
      AND ls.last_track IS NOT NULL
      AND TRIM(ls.last_track) != ''
      AND ls.last_track != 'No track metadata recorded'
      AND LOWER(TRIM(ls.last_track)) NOT IN (
        SELECT LOWER(TRIM(track)) FROM ignored_detractor_tracks
      )
      AND LOWER(TRIM(ls.last_track)) NOT IN (
        'live broadcast stream',
        'live broadcast',
        'live stream',
        'live broadcast audio',
        'connecting to stream metadata...',
        'connecting to stream metadata',
        'no track metadata recorded',
        'no track metadata',
        'no metadata',
        'unknown track',
        'unknown',
        'stream offline',
        'station offline',
        'offline',
        'airtime - offline',
        'downtime stream',
        'downtime',
        'ozone.fm live stream',
        'ozone.fm',
        'ozone.fm live',
        'test track',
        'test stream',
        'stream test',
        'test',
        'testing'
      )
      AND ls.last_track NOT LIKE '/%'
      ${since > 0 ? 'AND ls.last_seen >= ?' : ''}
      ${modeFilter}
      AND ls.category != 'Bot / Ripper'
      AND ls.ip NOT IN (SELECT ip FROM bot_ips)
      AND LOWER(ls.user_agent) NOT LIKE '%bot%'
      AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
      AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
      AND LOWER(ls.user_agent) NOT LIKE '%spider%'
      AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
      AND LOWER(ls.user_agent) NOT LIKE '%uptime%'
      AND LOWER(ls.user_agent) NOT LIKE '%robot%'
      AND LOWER(ls.user_agent) NOT LIKE '%pingdom%'
      AND LOWER(ls.user_agent) NOT LIKE '%statuscake%'
      AND LOWER(ls.user_agent) NOT LIKE '%zabbix%'
      AND LOWER(ls.user_agent) NOT LIKE '%prometheus%'
      AND LOWER(ls.user_agent) NOT LIKE '%nagios%'
      AND LOWER(ls.user_agent) NOT LIKE '%probe%'
      AND LOWER(ls.user_agent) NOT LIKE '%monitor%'
      AND LOWER(ls.user_agent) NOT LIKE '%radio-browser%'
      AND LOWER(ls.user_agent) NOT LIKE '%streamcheck%'
      AND LOWER(ls.user_agent) NOT LIKE '%(+http%'
      AND LOWER(ls.user_agent) NOT LIKE '%curl%'
      AND LOWER(ls.user_agent) NOT LIKE '%python%'
      AND LOWER(ls.user_agent) NOT LIKE '%go-http%'
      AND LOWER(ls.user_agent) NOT LIKE '%okhttp%'
      AND LOWER(ls.user_agent) NOT LIKE '%aiohttp%'
      AND LOWER(ls.user_agent) NOT LIKE '%node-fetch%'
      AND LOWER(ls.user_agent) NOT LIKE '%axios%'
      AND ls.duration_seconds >= 15
      AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
    ORDER BY ls.last_seen DESC
  `;

  const rawRows = db.prepare(sql).all(...params);
  const customBotRules = getBotUserAgents();

  return rawRows.filter(r => {
    const parsed = parseUserAgent(r.user_agent || '');
    if (parsed.isRipper || parsed.category === 'Bot / Ripper') return false;
    if (customBotRules.length > 0 && matchesCustomBotUa(r.user_agent, parsed.player || r.player, customBotRules)) {
      return false;
    }
    return true;
  });
}

/**
 * Query Detractor Songs — songs with highest listener drop-offs.
 * Measures on UNIQUE listener identities (merging tagged IPs; each unique listener counts as 1 drop-off).
 * ALWAYS excludes:
 *   1. Bots, crawlers, rippers, bot_ips, and custom bot_user_agents rules.
 *   2. Station Admin IPs marked with "Me".
 */
function getDetractorSongs(rangeMinutes = 1440, sourceMode = null, excludeBots = true, limit = 10) {
  const rows = getFilteredDetractorSessionRows(rangeMinutes, sourceMode);
  const trackMap = new Map();

  for (const r of rows) {
    const track = String(r.track || '').trim();
    if (!track) continue;
    const identityKey = r.identity_key || r.ip;
    if (!trackMap.has(track)) {
      trackMap.set(track, new Map());
    }
    const listenersById = trackMap.get(track);
    const dur = Math.max(0, Number(r.duration_seconds) || 0);
    const prog = Math.max(0, Number(r.last_track_progress_sec) || 0);
    const seen = Number(r.last_seen) || 0;

    if (!listenersById.has(identityKey)) {
      const parsed = parseUserAgent(r.user_agent || '');
      listenersById.set(identityKey, {
        identityKey,
        ip: r.ip,
        friendlyName: r.friendly_name || '',
        countryCode: r.country_code || 'UN',
        countryName: r.country_name || 'Unknown',
        city: r.city || '',
        isp: r.isp || '',
        isCloud: isCloudIsp(r.isp, r.as_org),
        player: parsed.player || r.player || 'Audio Client',
        userAgent: r.user_agent || '',
        staySum: 0,
        stayCount: 0,
        totalLostSec: 0,
        progSum: 0,
        progCount: 0,
        lastSeen: seen,
        latestStaySec: dur,
        latestExitProgressSec: prog,
      });
    }
    const entry = listenersById.get(identityKey);
    entry.staySum += dur;
    entry.stayCount++;
    entry.totalLostSec += dur;
    if (prog > 0) {
      entry.progSum += prog;
      entry.progCount++;
    }
    if (seen > entry.lastSeen) {
      entry.lastSeen = seen;
      entry.ip = r.ip;
      entry.latestStaySec = dur;
      entry.latestExitProgressSec = prog;
    }
  }

  const results = [];
  for (const [track, listenersById] of trackMap.entries()) {
    const listeners = Array.from(listenersById.values());
    const totalU = listeners.length;
    if (totalU === 0) continue;

    let sumStay = 0;
    let minStay = Infinity;
    let maxStay = 0;
    let totalLost = 0;
    let sumPlay = 0;
    let playCount = 0;
    let minPlay = Infinity;
    let maxPlay = 0;
    let early = 0;
    let mid = 0;
    let late = 0;
    let lastDropTs = 0;

    const droppedListeners = [];

    for (const l of listeners) {
      const avgStay = l.stayCount > 0 ? Math.round(l.staySum / l.stayCount) : 0;
      const avgPlay = l.progCount > 0 ? Math.round(l.progSum / l.progCount) : 0;
      sumStay += avgStay;
      if (avgStay < minStay) minStay = avgStay;
      if (avgStay > maxStay) maxStay = avgStay;
      totalLost += l.totalLostSec;
      if (avgPlay > 0) {
        sumPlay += avgPlay;
        playCount++;
        if (avgPlay < minPlay) minPlay = avgPlay;
        if (avgPlay > maxPlay) maxPlay = avgPlay;
        if (avgPlay <= 30) early++;
        else if (avgPlay <= 120) mid++;
        else late++;
      }
      if (l.lastSeen > lastDropTs) lastDropTs = l.lastSeen;

      droppedListeners.push({
        ip: l.ip,
        friendlyName: l.friendlyName,
        countryCode: l.countryCode,
        countryName: l.countryName,
        city: l.city,
        isp: l.isp,
        isCloud: l.isCloud,
        player: l.player,
        userAgent: l.userAgent,
        staySec: l.latestStaySec || avgStay,
        exitProgressSec: l.latestExitProgressSec || avgPlay,
        leftAt: l.lastSeen,
      });
    }

    droppedListeners.sort((a, b) => (b.leftAt || 0) - (a.leftAt || 0));

    results.push({
      track,
      uniqueIps: totalU,
      leaveCount: totalU,
      avgStationStaySec: Math.round(sumStay / totalU),
      minStationStaySec: Number.isFinite(minStay) ? minStay : 0,
      maxStationStaySec: maxStay,
      totalLostListeningSec: totalLost,
      avgPlaytimeWhenLeftSec: playCount > 0 ? Math.round(sumPlay / playCount) : 0,
      minPlaytimeWhenLeftSec: Number.isFinite(minPlay) ? minPlay : 0,
      maxPlaytimeWhenLeftSec: maxPlay,
      earlyDropoffs30s: early,
      earlyDropoffPct: totalU > 0 ? Math.round((early / totalU) * 100) : 0,
      midDropoffs2m: mid,
      midDropoffPct: totalU > 0 ? Math.round((mid / totalU) * 100) : 0,
      lateDropoffs: late,
      lateDropoffPct: totalU > 0 ? Math.round((late / totalU) * 100) : 0,
      lastDropTs,
      droppedListeners: droppedListeners.slice(0, 12),
    });
  }

  results.sort((a, b) => b.uniqueIps - a.uniqueIps || b.totalLostListeningSec - a.totalLostListeningSec);
  return results.slice(0, Math.max(1, limit)).map((row, idx) => ({
    rank: idx + 1,
    ...row,
  }));
}

function getDetractorSummary(rangeMinutes = 1440, sourceMode = null, excludeBots = true) {
  const rows = getFilteredDetractorSessionRows(rangeMinutes, sourceMode);
  const pairMap = new Map();
  const songsSet = new Set();
  const listenersSet = new Set();

  for (const r of rows) {
    const track = String(r.track || '').trim();
    if (!track) continue;
    const identityKey = r.identity_key || r.ip;
    const pairKey = `${identityKey}::${track}`;
    songsSet.add(track);
    listenersSet.add(identityKey);

    if (!pairMap.has(pairKey)) {
      pairMap.set(pairKey, { staySum: 0, stayCount: 0, totalLost: 0, playSum: 0, playCount: 0 });
    }
    const p = pairMap.get(pairKey);
    const dur = Math.max(0, Number(r.duration_seconds) || 0);
    const prog = Math.max(0, Number(r.last_track_progress_sec) || 0);
    p.staySum += dur;
    p.stayCount++;
    p.totalLost += dur;
    if (prog > 0) {
      p.playSum += prog;
      p.playCount++;
    }
  }

  const pairs = Array.from(pairMap.values());
  const totalTuneOuts = pairs.length;
  let stayAvgSum = 0;
  let playAvgSum = 0;
  let playAvgCount = 0;
  let totalLostSec = 0;

  for (const p of pairs) {
    stayAvgSum += p.stayCount > 0 ? (p.staySum / p.stayCount) : 0;
    if (p.playCount > 0) {
      playAvgSum += p.playSum / p.playCount;
      playAvgCount++;
    }
    totalLostSec += p.totalLost;
  }

  return {
    totalTuneOuts,
    songsAffected: songsSet.size,
    uniqueDroppedListeners: listenersSet.size,
    avgStationStaySec: totalTuneOuts > 0 ? Math.round(stayAvgSum / totalTuneOuts) : 0,
    avgPlaytimeWhenLeftSec: playAvgCount > 0 ? Math.round(playAvgSum / playAvgCount) : 0,
    totalLostListeningSec: totalLostSec,
  };
}

function getIgnoredDetractorTracks() {
  try {
    return db.prepare('SELECT track, reason, created_at FROM ignored_detractor_tracks ORDER BY created_at DESC, track ASC').all();
  } catch (_) {
    return [];
  }
}

function ignoreDetractorTrack(track, reason = 'Downtime / Test stream placeholder') {
  if (!track || !track.trim()) return false;
  const t = track.trim();
  try {
    db.prepare(`
      INSERT INTO ignored_detractor_tracks (track, reason, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(track) DO UPDATE SET reason = excluded.reason
    `).run(t, reason || 'Downtime / Test stream placeholder', Date.now());
    return true;
  } catch (err) {
    console.error('Error ignoring detractor track:', err);
    return false;
  }
}

function unignoreDetractorTrack(track) {
  if (!track || !track.trim()) return false;
  try {
    db.prepare('DELETE FROM ignored_detractor_tracks WHERE LOWER(TRIM(track)) = LOWER(TRIM(?))').run(track.trim());
    return true;
  } catch (err) {
    console.error('Error unignoring detractor track:', err);
    return false;
  }
}

function getIpAliasesMap() {
  const rows = db
    .prepare('SELECT ip, friendly_name, notes, updated_at, auto_linked, auto_link_confidence, auto_link_reason FROM ip_aliases')
    .all();
  const map = {};
  for (const r of rows) {
    map[r.ip] = {
      ip: r.ip,
      friendlyName: r.friendly_name,
      notes: r.notes || '',
      updatedAt: r.updated_at,
      autoLinked: Number(r.auto_linked) === 1,
      autoLinkConfidence: Number(r.auto_link_confidence) || 0,
      autoLinkReason: r.auto_link_reason || '',
    };
  }
  return map;
}

function getIpAlias(ip) {
  const clean = String(ip || '').trim();
  if (!clean) return null;
  const r = db
    .prepare('SELECT ip, friendly_name, notes, updated_at, auto_linked, auto_link_confidence, auto_link_reason FROM ip_aliases WHERE ip = ?')
    .get(clean);
  if (!r) return null;
  return {
    ip: r.ip,
    friendlyName: r.friendly_name,
    notes: r.notes || '',
    updatedAt: r.updated_at,
    autoLinked: Number(r.auto_linked) === 1,
    autoLinkConfidence: Number(r.auto_link_confidence) || 0,
    autoLinkReason: r.auto_link_reason || '',
  };
}

function setIpAlias(ip, friendlyName, notes = '', options = {}) {
  const cleanIp = String(ip || '').trim();
  if (!cleanIp) throw new Error('IP address is required');
  const cleanName = String(friendlyName || '').trim();
  const cleanNotes = String(notes || '').trim();
  const now = Date.now();
  const autoLinked = options.autoLinked ? 1 : 0;
  const autoLinkConfidence = autoLinked ? Math.min(100, Math.max(0, Math.round(Number(options.confidence) || 0))) : 0;
  const autoLinkReason = autoLinked ? String(options.reason || '').trim() : '';

  if (!cleanName) {
    const existing = getIpAlias(cleanIp);
    if (existing && existing.autoLinked && existing.friendlyName) {
      const oldTagKey = `tag:${existing.friendlyName.trim().toLowerCase()}`;
      try {
        db.prepare(`
          INSERT INTO dismissed_ip_links (ip, tag_key, reason, created_at)
          VALUES (?, ?, 'Unlinked by admin', ?)
          ON CONFLICT(ip, tag_key) DO UPDATE SET created_at = excluded.created_at, reason = excluded.reason
        `).run(cleanIp, oldTagKey, now);
      } catch (_) {}
    }
    db.prepare('DELETE FROM ip_aliases WHERE ip = ?').run(cleanIp);
    return { ip: cleanIp, friendlyName: '', notes: '', updatedAt: now, autoLinked: false };
  }

  // If manually tagging an IP, clear any previous dismissal for this (ip, tag) pair
  if (!autoLinked) {
    try {
      db.prepare('DELETE FROM dismissed_ip_links WHERE ip = ? AND tag_key = ?')
        .run(cleanIp, `tag:${cleanName.toLowerCase()}`);
    } catch (_) {}
  }

  db.prepare(`
    INSERT INTO ip_aliases (ip, friendly_name, notes, updated_at, auto_linked, auto_link_confidence, auto_link_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ip) DO UPDATE SET
      friendly_name = excluded.friendly_name,
      notes = excluded.notes,
      updated_at = excluded.updated_at,
      auto_linked = excluded.auto_linked,
      auto_link_confidence = excluded.auto_link_confidence,
      auto_link_reason = excluded.auto_link_reason
  `).run(cleanIp, cleanName, cleanNotes, now, autoLinked, autoLinkConfidence, autoLinkReason);

  return {
    ip: cleanIp,
    friendlyName: cleanName,
    notes: cleanNotes,
    updatedAt: now,
    autoLinked: Boolean(autoLinked),
    autoLinkConfidence,
    autoLinkReason,
  };
}

function unlinkIpFromTag(ip) {
  const cleanIp = String(ip || '').trim();
  if (!cleanIp) throw new Error('IP address is required');
  const existing = getIpAlias(cleanIp);
  const now = Date.now();
  if (existing && existing.friendlyName) {
    const tagKey = `tag:${existing.friendlyName.trim().toLowerCase()}`;
    db.prepare(`
      INSERT INTO dismissed_ip_links (ip, tag_key, reason, created_at)
      VALUES (?, ?, 'Unlinked by admin', ?)
      ON CONFLICT(ip, tag_key) DO UPDATE SET created_at = excluded.created_at, reason = excluded.reason
    `).run(cleanIp, tagKey, now);
  }
  db.prepare('DELETE FROM ip_aliases WHERE ip = ?').run(cleanIp);
  return { ip: cleanIp, previousTag: existing?.friendlyName || '', unlinked: true };
}

function dismissTagSuggestion(ip, tagName, reason = 'Dismissed by admin') {
  const cleanIp = String(ip || '').trim();
  const cleanTag = String(tagName || '').trim();
  if (!cleanIp || !cleanTag) throw new Error('IP address and tag name are required');
  const tagKey = cleanTag.startsWith('tag:') ? cleanTag.toLowerCase() : `tag:${cleanTag.toLowerCase()}`;
  const now = Date.now();
  db.prepare(`
    INSERT INTO dismissed_ip_links (ip, tag_key, reason, created_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(ip, tag_key) DO UPDATE SET created_at = excluded.created_at, reason = excluded.reason
  `).run(cleanIp, tagKey, String(reason || 'Dismissed by admin'), now);
  return { ip: cleanIp, tagKey, dismissed: true };
}

// Unified listener identity: when multiple IPs share the same friendly_name tag (e.g., "Finu" across dynamic ISP IPs),
// group all their sessions & stats under that tag; untagged IPs remain keyed by IP.
const LISTENER_IDENTITY_SQL = `CASE WHEN TRIM(COALESCE(ia.friendly_name, '')) != '' THEN 'tag:' || LOWER(TRIM(ia.friendly_name)) ELSE 'ip:' || ls.ip END`;

function getTagGroupsMap() {
  const rows = db
    .prepare('SELECT ip, friendly_name, notes, updated_at, auto_linked, auto_link_confidence, auto_link_reason FROM ip_aliases ORDER BY auto_linked ASC, updated_at DESC')
    .all();
  const byTag = {};
  for (const r of rows) {
    const cleanName = String(r.friendly_name || '').trim();
    if (!cleanName) continue;
    const key = `tag:${cleanName.toLowerCase()}`;
    if (!byTag[key]) {
      byTag[key] = {
        identityKey: key,
        friendlyName: cleanName,
        notes: r.notes || '',
        ips: [],
        autoLinkedIps: [],
      };
    }
    if (!byTag[key].ips.includes(r.ip)) {
      byTag[key].ips.push(r.ip);
    }
    if (Number(r.auto_linked) === 1 && !byTag[key].autoLinkedIps.includes(r.ip)) {
      byTag[key].autoLinkedIps.push(r.ip);
    }
    if (!byTag[key].notes && r.notes) {
      byTag[key].notes = r.notes;
    }
  }
  return byTag;
}

function getIpsForIdentity(ip) {
  const cleanIp = String(ip || '').trim();
  const alias = getIpAlias(cleanIp);
  const cleanName = String(alias?.friendlyName || '').trim();
  if (!cleanName) {
    return {
      identityKey: `ip:${cleanIp}`,
      friendlyName: '',
      notes: alias?.notes || '',
      ips: cleanIp ? [cleanIp] : [],
    };
  }
  const normalized = cleanName.toLowerCase();
  const rows = db
    .prepare('SELECT ip, friendly_name, notes, updated_at, auto_linked FROM ip_aliases WHERE LOWER(TRIM(friendly_name)) = ? ORDER BY auto_linked ASC, updated_at DESC')
    .all(normalized);
  const ips = [];
  let canonicalName = cleanName;
  let combinedNotes = alias?.notes || '';
  for (const r of rows) {
    if (!ips.includes(r.ip)) ips.push(r.ip);
    if (!combinedNotes && r.notes) combinedNotes = r.notes;
  }
  if (rows.length > 0 && rows[0].friendly_name) {
    canonicalName = String(rows[0].friendly_name).trim();
  }
  if (cleanIp && !ips.includes(cleanIp)) {
    ips.unshift(cleanIp);
  }
  return {
    identityKey: `tag:${normalized}`,
    friendlyName: canonicalName,
    notes: combinedNotes,
    ips,
  };
}

function parseIpv4ToInt(ip) {
  const parts = String(ip || '').trim().split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d+$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    num = ((num << 8) | n) >>> 0;
  }
  return num;
}

function getIpv4SharedPrefixBits(ipA, ipB) {
  const a = parseIpv4ToInt(ipA);
  const b = parseIpv4ToInt(ipB);
  if (a === null || b === null) return 0;
  const xor = (a ^ b) >>> 0;
  if (xor === 0) return 32;
  return Math.clz32(xor);
}

function isAdminTagName(name) {
  const low = String(name || '').trim().toLowerCase();
  if (!low) return false;
  return (
    low === 'me' ||
    low.startsWith('me ') ||
    low.startsWith('me-') ||
    low.startsWith('me -') ||
    low.includes('(me)') ||
    low === 'admin' ||
    low === 'station admin'
  );
}

function isGenericMainstreamUa(userAgent, player, os) {
  const p = String(player || '').toLowerCase();
  const o = String(os || '').toLowerCase();
  const ua = String(userAgent || '').toLowerCase();
  // Distinct non-browser players, smart speakers, radio apps, or Linux desktop browsers are much rarer
  if (o.includes('linux') || o.includes('homepod') || o.includes('sonos') || o.includes('audioos')) {
    return false;
  }
  if (
    p.includes('vlc') ||
    p.includes('homepod') ||
    p.includes('sonos') ||
    p.includes('winamp') ||
    p.includes('foobar') ||
    p.includes('aimp') ||
    p.includes('musicbee') ||
    p.includes('mpv') ||
    p.includes('radio') ||
    p.includes('tunein') ||
    p.includes('avega') ||
    p.includes('dailytun') ||
    ua.includes('audioaccessory') ||
    ua.includes('exoplayer') ||
    ua.includes('radiogarden') ||
    ua.includes('radioexpert')
  ) {
    return false;
  }
  return (
    p.includes('chrome') ||
    p.includes('safari') ||
    p.includes('edge') ||
    p.includes('firefox') ||
    p.includes('web')
  );
}

function hasSessionOverlap(intervalsA, intervalsB, toleranceMs = 30000) {
  for (const a of intervalsA) {
    for (const b of intervalsB) {
      const start = Math.max(a.start, b.start);
      const end = Math.min(a.end, b.end);
      if (end - start > toleranceMs) {
        return true;
      }
    }
  }
  return false;
}

let lastAutoReconcileTs = 0;
let lastAutoReconcileMode = '';
let cachedTagSuggestions = [];

/**
 * Option 1: Tag Once -> Auto-Follow Future IP Changes.
 * Evaluates untagged human IPs against already-tagged listeners (e.g. "Finu"):
 * - Hard disqualifiers: dismissed pairs, different country, any concurrent streaming overlap (>30s),
 *   or unrelated network (no shared /16 subnet and no matching ISP).
 * - High-confidence matches auto-link into ip_aliases (marked auto_linked = 1 with confidence & reason).
 * - Medium-confidence matches (e.g. generic browsers without tight PPPoE handoff) are returned as
 *   1-click suggestions rather than silently merged.
 */
function reconcileAutoLinkedTags(sourceMode = 'live', options = {}) {
  const applyAutoLinks = options.applyAutoLinks !== false;
  const now = Date.now();
  const mode = sourceMode === 'imported' ? 'live' : (sourceMode || 'live');

  try {
    const tagGroups = getTagGroupsMap();
    const adminIps = getAdminIpsSet();
    const botIps = getBotIpsSet();

    // Build eligible anchor tag groups (exclude Station Admin tags and pure bot tags)
    const eligibleTags = Object.values(tagGroups).filter(g => {
      if (!g.friendlyName || isAdminTagName(g.friendlyName)) return false;
      if (g.ips.every(ip => adminIps.has(ip) || botIps.has(ip))) return false;
      return g.ips.length > 0;
    });

    if (eligibleTags.length === 0) {
      cachedTagSuggestions = [];
      lastAutoReconcileTs = now;
      lastAutoReconcileMode = mode;
      return { autoLinked: [], suggestions: [] };
    }

    const dismissedRows = db.prepare('SELECT ip, tag_key FROM dismissed_ip_links').all();
    const dismissedSet = new Set(dismissedRows.map(r => `${r.ip}::${r.tag_key}`));

    const geoRows = db.prepare('SELECT ip, isp, as_org, city, country_code, country_name FROM ip_geo_cache').all();
    const geoByIp = new Map(geoRows.map(r => [r.ip, r]));

    // Fetch all human sessions in this sourceMode (fast single scan)
    const allHumanSessions = db.prepare(`
      SELECT
        ip,
        user_agent,
        player,
        os,
        category,
        city,
        country_code,
        country_name,
        first_seen,
        last_seen,
        duration_seconds,
        is_active
      FROM listener_sessions
      WHERE source_mode = ?
        AND ip NOT IN (${ADMIN_IP_SUBQUERY})
        AND category != 'Bot / Ripper'
        AND ip NOT IN (SELECT ip FROM bot_ips)
        AND LOWER(user_agent) NOT LIKE '%bot%'
        AND LOWER(user_agent) NOT LIKE '%onlineradiobox%'
        AND LOWER(user_agent) NOT LIKE '%crawler%'
        AND LOWER(user_agent) NOT LIKE '%spider%'
        AND LOWER(user_agent) NOT LIKE '%streamripper%'
      ORDER BY first_seen ASC
    `).all(mode);

    if (!allHumanSessions || allHumanSessions.length === 0) {
      cachedTagSuggestions = [];
      lastAutoReconcileTs = now;
      lastAutoReconcileMode = mode;
      return { autoLinked: [], suggestions: [] };
    }

    // Group sessions by IP & build concise profiles
    const aliasesMap = getIpAliasesMap();
    const ipProfiles = new Map();
    for (const s of allHumanSessions) {
      if (!ipProfiles.has(s.ip)) {
        const g = geoByIp.get(s.ip);
        const cachedCity = String(g?.city || '').trim();
        const isGoodCachedCity = cachedCity && cachedCity !== 'Unknown' && cachedCity !== 'Unknown City' && !cachedCity.startsWith('Unresolved');
        const cachedCc = g?.country_code && g.country_code !== 'UN' ? g.country_code : '';
        const cachedCn = g?.country_name && g.country_name !== 'Unknown' ? g.country_name : '';
        ipProfiles.set(s.ip, {
          ip: s.ip,
          isTagged: Boolean(aliasesMap[s.ip]?.friendlyName),
          sessionsCount: 0,
          totalDurationSec: 0,
          firstSeen: Number(s.first_seen) || now,
          lastSeen: Number(s.last_seen) || now,
          isActive: false,
          userAgents: new Set(),
          playerOsPairs: new Set(),
          primaryPlayer: s.player || 'Audio Client',
          primaryOs: s.os || 'Unknown',
          primaryUa: s.user_agent || '',
          city: isGoodCachedCity ? cachedCity : '',
          hasAuthoritativeCity: Boolean(isGoodCachedCity),
          countryCode: cachedCc || s.country_code || 'UN',
          countryName: cachedCn || s.country_name || 'Unknown',
          isp: (g?.isp || g?.as_org || '').trim().toLowerCase(),
          intervals: [],
        });
      }
      const p = ipProfiles.get(s.ip);
      const durSec = Math.max(1, Number(s.duration_seconds) || 0);
      const sEnd = Number(s.last_seen) || now;
      const sStart = Number(s.first_seen) > 0 && Number(s.first_seen) <= sEnd
        ? Number(s.first_seen)
        : Math.max(0, sEnd - durSec * 1000);

      p.sessionsCount++;
      p.totalDurationSec += durSec;
      p.firstSeen = Math.min(p.firstSeen, sStart);
      p.lastSeen = Math.max(p.lastSeen, sEnd);
      if (Number(s.is_active) === 1) p.isActive = true;
      if (s.user_agent) p.userAgents.add(String(s.user_agent).trim());
      p.playerOsPairs.add(`${String(s.player || '').toLowerCase()}::${String(s.os || '').toLowerCase()}`);
      p.primaryPlayer = s.player || p.primaryPlayer;
      p.primaryOs = s.os || p.primaryOs;
      p.primaryUa = s.user_agent || p.primaryUa;

      if (!p.hasAuthoritativeCity) {
        const candCity = String(s.city || '').trim();
        const isGoodCity = candCity && candCity !== 'Unknown' && candCity !== 'Unknown City' && !candCity.startsWith('Unresolved');
        if (isGoodCity) p.city = candCity;
      }
      if ((!p.countryCode || p.countryCode === 'UN') && s.country_code && s.country_code !== 'UN') p.countryCode = s.country_code;
      if ((!p.countryName || p.countryName === 'Unknown') && s.country_name && s.country_name !== 'Unknown') p.countryName = s.country_name;

      p.intervals.push({ start: sStart, end: sEnd });
    }

    // Build combined anchor profiles for each eligible tag
    const tagAnchors = [];
    for (const g of eligibleTags) {
      const anchorIps = [];
      const userAgents = new Set();
      const playerOsPairs = new Set();
      const cities = new Set();
      const countries = new Set();
      const isps = new Set();
      const intervals = [];
      let latestSeen = 0;
      let earliestSeen = Infinity;
      let totalDurationSec = 0;

      for (const ip of g.ips) {
        const prof = ipProfiles.get(ip);
        if (!prof) continue;
        anchorIps.push(ip);
        totalDurationSec += prof.totalDurationSec;
        latestSeen = Math.max(latestSeen, prof.lastSeen);
        earliestSeen = Math.min(earliestSeen, prof.firstSeen);
        for (const ua of prof.userAgents) userAgents.add(ua);
        for (const po of prof.playerOsPairs) playerOsPairs.add(po);
        if (prof.city) cities.add(prof.city.toLowerCase());
        if (prof.countryCode && prof.countryCode !== 'UN') countries.add(prof.countryCode);
        if (prof.isp) isps.add(prof.isp);
        for (const iv of prof.intervals) intervals.push(iv);
      }

      if (anchorIps.length === 0) continue;
      tagAnchors.push({
        tagKey: g.identityKey,
        friendlyName: g.friendlyName,
        notes: g.notes || '',
        ips: anchorIps,
        userAgents,
        playerOsPairs,
        cities,
        countries,
        isps,
        intervals,
        latestSeen,
        earliestSeen,
        totalDurationSec,
      });
    }

    // Evaluate each untagged candidate IP (sorted chronologically so multi-hop rotations chain cleanly)
    const candidates = Array.from(ipProfiles.values())
      .filter(p => !p.isTagged && p.totalDurationSec >= 30)
      .sort((a, b) => a.firstSeen - b.firstSeen);

    const autoLinked = [];
    const suggestions = [];

    for (const cand of candidates) {
      const scoredMatches = [];

      for (const anchor of tagAnchors) {
        if (dismissedSet.has(`${cand.ip}::${anchor.tagKey}`)) continue;

        // Hard disqualifier 1: Country mismatch
        if (
          cand.countryCode &&
          cand.countryCode !== 'UN' &&
          anchor.countries.size > 0 &&
          !anchor.countries.has(cand.countryCode)
        ) {
          continue;
        }

        // Hard disqualifier 2: Concurrent listening overlap (> 30s) -> two different people
        if (hasSessionOverlap(cand.intervals, anchor.intervals, 30000)) {
          continue;
        }

        // Network proximity check (must share at least /16 subnet OR same ISP)
        let bestPrefixBits = 0;
        let closestAnchorIp = anchor.ips[0];
        for (const aIp of anchor.ips) {
          const bits = getIpv4SharedPrefixBits(cand.ip, aIp);
          if (bits > bestPrefixBits) {
            bestPrefixBits = bits;
            closestAnchorIp = aIp;
          }
        }
        const sameIsp = Boolean(cand.isp && anchor.isps.has(cand.isp));
        if (bestPrefixBits < 16 && !sameIsp) continue;

        // Client / User-Agent match check
        let exactUaMatch = false;
        let matchedUa = '';
        for (const ua of cand.userAgents) {
          if (ua && anchor.userAgents.has(ua)) {
            exactUaMatch = true;
            matchedUa = ua;
            break;
          }
        }
        let samePlayerOs = false;
        for (const po of cand.playerOsPairs) {
          if (anchor.playerOsPairs.has(po)) {
            samePlayerOs = true;
            break;
          }
        }
        if (!exactUaMatch && !samePlayerOs) continue;

        // Compute confidence score (0-100)
        let score = 0;
        const reasons = [];

        if (exactUaMatch) {
          score += 40;
          reasons.push(`exact ${cand.primaryPlayer} (${cand.primaryOs}) UA`);
        } else if (samePlayerOs) {
          score += 22;
          reasons.push(`same ${cand.primaryPlayer} (${cand.primaryOs})`);
        }

        let netPts = 0;
        if (bestPrefixBits >= 22) {
          netPts = 30;
          const parts = cand.ip.split('.');
          reasons.push(`same /${bestPrefixBits} subnet (${parts[0]}.${parts[1]}.*)`);
        } else if (bestPrefixBits >= 19) {
          netPts = 26;
          const parts = cand.ip.split('.');
          reasons.push(`same /${bestPrefixBits} subnet (${parts[0]}.${parts[1]}.*)`);
        } else if (bestPrefixBits >= 16) {
          netPts = 22;
          const parts = cand.ip.split('.');
          reasons.push(`same /16 subnet (${parts[0]}.${parts[1]}.*)`);
        } else if (sameIsp) {
          netPts = 14;
          reasons.push('same ISP');
        }
        if (sameIsp && bestPrefixBits >= 16) {
          netPts = Math.min(34, netPts + 6);
        }
        score += netPts;

        const sameCity = Boolean(cand.city && anchor.cities.has(cand.city.toLowerCase()));
        if (sameCity) {
          score += 12;
          reasons.push(cand.city);
        } else if (cand.countryCode && anchor.countries.has(cand.countryCode)) {
          score += 4;
        }

        // Chronological lease handoff analysis
        // Check if this is a clean forward rotation (old IP stopped before or right as new IP started)
        // OR clean backward match (user tagged the NEW IP first, e.g. 86.126.145.50, and old IP 86.126.146.29 ended before it!)
        let tightHandoff = false;
        let cleanTransition = false;
        if (cand.firstSeen >= anchor.latestSeen - 30000) {
          const gapMs = Math.max(0, cand.firstSeen - anchor.latestSeen);
          cleanTransition = true;
          if (gapMs <= 30 * 60 * 1000) {
            score += 20;
            tightHandoff = true;
            reasons.push(`PPPoE handoff (${Math.max(1, Math.round(gapMs / 60000))}m gap)`);
          } else if (gapMs <= 24 * 3600 * 1000) {
            score += 12;
            reasons.push('clean lease transition');
          } else {
            score += 8;
            reasons.push('no overlap');
          }
        } else if (cand.lastSeen <= anchor.earliestSeen + 30000) {
          const gapMs = Math.max(0, anchor.earliestSeen - cand.lastSeen);
          cleanTransition = true;
          if (gapMs <= 30 * 60 * 1000) {
            score += 18;
            tightHandoff = true;
            reasons.push(`prior lease (${Math.max(1, Math.round(gapMs / 60000))}m before)`);
          } else if (gapMs <= 24 * 3600 * 1000) {
            score += 11;
            reasons.push('prior IP lease');
          } else {
            score += 7;
            reasons.push('prior non-overlapping IP');
          }
        } else {
          // Interleaved across time without concurrent overlap -> could be two people taking turns
          score -= 15;
        }

        const clampedScore = Math.max(0, Math.min(100, Math.round(score)));
        if (clampedScore < 68) continue;

        const genericUa = isGenericMainstreamUa(matchedUa || cand.primaryUa, cand.primaryPlayer, cand.primaryOs);
        const canAutoLink =
          cleanTransition &&
          exactUaMatch &&
          bestPrefixBits >= 16 &&
          (genericUa ? (clampedScore >= 92 && tightHandoff) : clampedScore >= 85);

        scoredMatches.push({
          anchor,
          closestAnchorIp,
          confidence: clampedScore,
          canAutoLink,
          genericUa,
          tightHandoff,
          reasonText: reasons.join(' • '),
        });
      }

      if (scoredMatches.length === 0) continue;
      scoredMatches.sort((a, b) => b.confidence - a.confidence || b.anchor.totalDurationSec - a.anchor.totalDurationSec);

      const best = scoredMatches[0];
      const second = scoredMatches[1];
      const isAmbiguous = Boolean(second && (best.confidence - second.confidence) < 10);

      if (applyAutoLinks && best.canAutoLink && !isAmbiguous) {
        setIpAlias(cand.ip, best.anchor.friendlyName, best.anchor.notes || '', {
          autoLinked: true,
          confidence: best.confidence,
          reason: best.reasonText,
        });

        // Update anchor in memory so any subsequent rotation chains cleanly in the same pass
        best.anchor.ips.push(cand.ip);
        for (const iv of cand.intervals) best.anchor.intervals.push(iv);
        best.anchor.latestSeen = Math.max(best.anchor.latestSeen, cand.lastSeen);
        best.anchor.earliestSeen = Math.min(best.anchor.earliestSeen, cand.firstSeen);
        for (const ua of cand.userAgents) best.anchor.userAgents.add(ua);
        for (const po of cand.playerOsPairs) best.anchor.playerOsPairs.add(po);
        if (cand.city) best.anchor.cities.add(cand.city.toLowerCase());
        if (cand.isp) best.anchor.isps.add(cand.isp);

        try {
          insertEventStmt.run(
            now,
            'auto_link',
            cand.ip,
            cand.countryCode || 'UN',
            cand.city || '',
            cand.primaryPlayer || '',
            cand.totalDurationSec,
            `Auto-linked IP ${cand.ip} -> "${best.anchor.friendlyName}" (${best.confidence}% match: ${best.reasonText})`,
            '/listen'
          );
        } catch (_) {}

        autoLinked.push({
          ip: cand.ip,
          tag: best.anchor.friendlyName,
          tagKey: best.anchor.tagKey,
          confidence: best.confidence,
          reason: best.reasonText,
        });
      } else if (best.confidence >= 68) {
        suggestions.push({
          ip: cand.ip,
          suggestedTag: best.anchor.friendlyName,
          tagKey: best.anchor.tagKey,
          anchorIp: best.closestAnchorIp,
          confidence: best.confidence,
          reason: best.reasonText,
          player: cand.primaryPlayer,
          os: cand.primaryOs,
          city: cand.city || '',
          countryCode: cand.countryCode || 'UN',
          countryName: cand.countryName || 'Unknown',
          sessionCount: cand.sessionsCount,
          totalDurationSeconds: cand.totalDurationSec,
          lastSeen: cand.lastSeen,
          isActive: cand.isActive,
        });
      }
    }

    suggestions.sort((a, b) => b.confidence - a.confidence || b.totalDurationSeconds - a.totalDurationSeconds);
    cachedTagSuggestions = suggestions.slice(0, 8);
    lastAutoReconcileTs = now;
    lastAutoReconcileMode = mode;

    return {
      autoLinked,
      suggestions: cachedTagSuggestions,
    };
  } catch (err) {
    console.error('Error reconciling auto-linked tag rotations:', err);
    return { autoLinked: [], suggestions: cachedTagSuggestions };
  }
}

function getTagRotationSuggestions(sourceMode = 'live', forceReconcile = false) {
  const mode = sourceMode === 'imported' ? 'live' : (sourceMode || 'live');
  const now = Date.now();
  if (forceReconcile || mode !== lastAutoReconcileMode || now - lastAutoReconcileTs >= 30000) {
    const res = reconcileAutoLinkedTags(mode, { applyAutoLinks: true });
    return res.suggestions || [];
  }
  return cachedTagSuggestions;
}

/**
 * Returns the Top N Returning Listeners ranked by cumulative connected time (or session count).
 * Merges multiple IPs sharing the same friendly_name tag under one listener identity.
 * Excludes bots/crawlers (when returningExcludeBots is true) and listeners with average connection
 * time below returningMinAvgSec (default 60s = 1 minute).
 */
function getTopReturningListeners(limit = 5, sourceMode = 'live', sortBy = 'total_time') {
  const cfg = getConfig();
  const minAvgSec = Math.max(0, Number(cfg.returningMinAvgSec ?? 60));
  const excludeBots = cfg.returningExcludeBots !== false ? 1 : 0;
  const aliases = getIpAliasesMap();
  const tagGroups = getTagGroupsMap();
  const sortMode = sortBy === 'sessions' ? 'sessions' : (cfg.returningSortBy === 'sessions' ? 'sessions' : 'total_time');

  const rows = db
    .prepare(`
      SELECT
        ${LISTENER_IDENTITY_SQL} as identity_key,
        GROUP_CONCAT(DISTINCT ls.ip) as all_ips,
        COUNT(*) as session_count,
        SUM(ls.duration_seconds) as total_duration_seconds,
        ROUND(AVG(ls.duration_seconds)) as avg_duration_seconds,
        MAX(ls.duration_seconds) as longest_session_seconds,
        MIN(ls.first_seen) as first_seen,
        MAX(ls.last_seen) as last_seen,
        MAX(ls.is_active) as is_active
      FROM listener_sessions ls
      LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
      WHERE ls.source_mode = ?
        AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
        AND (? = 0 OR (
          ls.category != 'Bot / Ripper'
          AND ls.ip NOT IN (SELECT ip FROM bot_ips)
          AND LOWER(ls.user_agent) NOT LIKE '%bot%'
          AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
          AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
          AND LOWER(ls.user_agent) NOT LIKE '%spider%'
          AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
        ))
      GROUP BY ${LISTENER_IDENTITY_SQL}
      HAVING AVG(ls.duration_seconds) >= ?
      ORDER BY
        CASE WHEN ? = 'sessions' THEN session_count ELSE total_duration_seconds END DESC,
        CASE WHEN ? = 'sessions' THEN total_duration_seconds ELSE session_count END DESC
      LIMIT ?
    `)
    .all(sourceMode, excludeBots, minAvgSec, sortMode, sortMode, limit);

  const latestSessionStmt = db.prepare(`
    SELECT ip, player, category, os, city, country_code, country_name, is_active, last_seen
    FROM listener_sessions
    WHERE source_mode = ? AND ip = ?
    ORDER BY is_active DESC, last_seen DESC
    LIMIT 1
  `);

  return rows.map((r, idx) => {
    const isTagged = String(r.identity_key || '').startsWith('tag:');
    const tagInfo = isTagged ? tagGroups[r.identity_key] : null;
    const rawIps = String(r.all_ips || '').split(',').map(s => s.trim()).filter(Boolean);
    const mergedIps = Array.from(new Set([...rawIps, ...(tagInfo?.ips || [])]));

    // Pick the most recent / currently active IP & its latest client/geo metadata
    let latestMeta = null;
    const ipOrder = [];
    for (const candidateIp of mergedIps) {
      const m = latestSessionStmt.get(sourceMode, candidateIp);
      ipOrder.push({
        ip: candidateIp,
        isActive: m ? Number(m.is_active) : 0,
        lastSeen: m ? Number(m.last_seen) : 0,
        meta: m,
      });
    }
    ipOrder.sort((a, b) => (b.isActive - a.isActive) || (b.lastSeen - a.lastSeen));
    const orderedIps = ipOrder.map(x => x.ip);
    latestMeta = ipOrder.find(x => x.meta)?.meta || null;
    const primaryIp = orderedIps[0] || rawIps[0] || '';
    const friendlyName = tagInfo?.friendlyName || aliases[primaryIp]?.friendlyName || '';
    const notes = tagInfo?.notes || aliases[primaryIp]?.notes || '';

    return {
      rank: idx + 1,
      identityKey: r.identity_key,
      ip: primaryIp,
      ips: orderedIps,
      ipCount: orderedIps.length,
      friendlyName,
      notes,
      sessionCount: Number(r.session_count) || 1,
      totalDurationSeconds: Number(r.total_duration_seconds) || 0,
      avgDurationSeconds: Number(r.avg_duration_seconds) || 0,
      longestSessionSeconds: Number(r.longest_session_seconds) || 0,
      firstSeen: r.first_seen,
      lastSeen: r.last_seen,
      isActive: Number(r.is_active) === 1,
      player: latestMeta?.player || 'Audio Client',
      category: latestMeta?.category || 'Client',
      os: latestMeta?.os || 'Unknown',
      city: latestMeta?.city || 'Unknown',
      countryCode: latestMeta?.country_code || 'RO',
      countryName: latestMeta?.country_name || 'Romania',
    };
  });
}

/**
 * Returns a summary of historical session statistics and all-time station loyalty ranks
 * for all human listeners in the specified source mode (merging IPs that share the same tag).
 *
 * Visit counting:
 * - Excludes Station Admin ("Me"), flagged bot_ips, built-in bots, and custom bot_user_agents.
 * - Coalesces rapid reconnects within 15 minutes into a single listening visit.
 * - Ignores completed micro-drop visits (< 60s) when counting visits and active days.
 * - Requires at least 30 minutes (1800s) cumulative listening to receive an allTimeRank.
 */
function getListenersHistoricalSummary(sourceMode = 'live') {
  try {
    const tagGroups = getTagGroupsMap();
    const customBotRules = getBotUserAgents();
    const rows = db.prepare(`
      SELECT
        ${LISTENER_IDENTITY_SQL} as identity_key,
        ls.ip,
        ls.user_agent,
        ls.player,
        ls.first_seen,
        ls.last_seen,
        ls.duration_seconds,
        ls.is_active
      FROM listener_sessions ls
      LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
      WHERE ls.source_mode = ?
        AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
        AND ls.category != 'Bot / Ripper'
        AND ls.ip NOT IN (SELECT ip FROM bot_ips)
      ORDER BY ls.first_seen ASC
    `).all(sourceMode);

    const COALESCE_GAP_MS = 15 * 60 * 1000; // 15 min reconnect window
    const MIN_REAL_VISIT_SEC = 60;          // Ignore < 60s completed micro-drops
    const MIN_RANK_DURATION_SEC = 1800;     // 30m minimum for Top # all-time rank

    const byIdentity = new Map();
    for (const r of rows) {
      const p = parseUserAgent(r.user_agent);
      if (p.isRipper || p.category === 'Bot / Ripper') continue;
      if (matchesCustomBotUa(r.user_agent, p.player || r.player, customBotRules)) continue;

      const key = r.identity_key;
      let acc = byIdentity.get(key);
      if (!acc) {
        acc = {
          identityKey: key,
          ips: new Set(),
          sessions: [],
          totalDurationSeconds: 0,
          firstSeen: Number(r.first_seen) || 0,
          lastSeen: Number(r.last_seen) || 0,
        };
        byIdentity.set(key, acc);
      }
      acc.ips.add(r.ip);
      const dur = Math.max(0, Number(r.duration_seconds) || 0);
      const fs = Number(r.first_seen) || 0;
      const lsTs = Number(r.last_seen) || fs;
      acc.totalDurationSeconds += dur;
      if (fs > 0 && (acc.firstSeen === 0 || fs < acc.firstSeen)) acc.firstSeen = fs;
      if (lsTs > acc.lastSeen) acc.lastSeen = lsTs;
      acc.sessions.push({ firstSeen: fs, lastSeen: lsTs, dur, isActive: Number(r.is_active) === 1 });
    }

    const entries = [];
    for (const acc of byIdentity.values()) {
      // Coalesce sessions separated by <= 15m into unified listening visits
      const visits = [];
      for (const s of acc.sessions) {
        const lastVisit = visits[visits.length - 1];
        if (lastVisit && (s.firstSeen - lastVisit.endTs) <= COALESCE_GAP_MS) {
          lastVisit.endTs = Math.max(lastVisit.endTs, s.lastSeen);
          lastVisit.dur += s.dur;
          if (s.isActive) lastVisit.isActive = true;
        } else {
          visits.push({
            startTs: s.firstSeen,
            endTs: s.lastSeen,
            dur: s.dur,
            isActive: s.isActive,
          });
        }
      }

      const meaningfulVisits = visits.filter(v => v.isActive || v.dur >= MIN_REAL_VISIT_SEC);
      const visitCount = Math.max(1, meaningfulVisits.length);

      const dayKeys = new Set();
      for (const v of meaningfulVisits) {
        if (v.startTs > 0) {
          const d = new Date(v.startTs);
          const dayKey = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
          dayKeys.add(dayKey);
        }
      }
      const activeDays = Math.max(1, dayKeys.size);
      const longestSessionSeconds = visits.reduce((mx, v) => Math.max(mx, v.dur), 0);

      const isTagged = String(acc.identityKey || '').startsWith('tag:');
      const tagIps = isTagged ? (tagGroups[acc.identityKey]?.ips || []) : [];
      const allIps = Array.from(new Set([...acc.ips, ...tagIps]));

      entries.push({
        identityKey: acc.identityKey,
        ips: allIps,
        ipCount: allIps.length,
        sessionCount: visitCount,
        visitCount,
        rawSessionCount: acc.sessions.length,
        activeDays,
        totalDurationSeconds: acc.totalDurationSeconds,
        longestSessionSeconds,
        firstSeen: acc.firstSeen,
        lastSeen: acc.lastSeen,
        allTimeRank: null,
      });
    }

    // Rank listeners with >= 30m cumulative listening time
    const rankable = entries
      .filter(e => e.totalDurationSeconds >= MIN_RANK_DURATION_SEC)
      .sort((a, b) => (b.totalDurationSeconds - a.totalDurationSeconds) || (b.visitCount - a.visitCount));
    rankable.forEach((e, idx) => {
      e.allTimeRank = idx + 1;
    });

    const map = {};
    for (const summary of entries) {
      for (const ip of summary.ips) {
        map[ip] = summary;
      }
    }
    return map;
  } catch (err) {
    console.error('Error fetching listeners historical summary:', err);
    return {};
  }
}

function getAggregatedStats(sourceMode = 'live', excludeBots = false) {
  const now = Date.now();
  const dayAgo = now - 24 * 3600 * 1000;
  const cfg = getConfig();
  const minAvgSec = Math.max(0, Number(cfg.returningMinAvgSec ?? 60));
  const excludeFlag = excludeBots || cfg.returningExcludeBots !== false ? 1 : 0;
  const countCol = excludeBots ? 'COALESCE(human_count, listener_count)' : 'listener_count';

  const peak24hRow = db
    .prepare(`SELECT ${countCol} as listener_count, ts, peak_reported FROM snapshots WHERE ts >= ? AND source_mode = ? ORDER BY ${countCol} DESC, ts DESC LIMIT 1`)
    .get(dayAgo, sourceMode);

  const weekAgo = now - 7 * 24 * 3600 * 1000;
  const peak7dRow = db
    .prepare(`SELECT ${countCol} as listener_count, ts, peak_reported FROM snapshots WHERE ts >= ? AND source_mode = ? ORDER BY ${countCol} DESC, ts DESC LIMIT 1`)
    .get(weekAgo, sourceMode);

  const allTimePeakRow = db
    .prepare(`SELECT ${countCol} as listener_count, ts, peak_reported FROM snapshots WHERE source_mode = ? ORDER BY ${countCol} DESC, ts DESC LIMIT 1`)
    .get(sourceMode);

  const sessionStats24h = db
    .prepare(`
      SELECT
        COUNT(*) as total_sessions,
        COUNT(DISTINCT ${LISTENER_IDENTITY_SQL}) as unique_ips_24h,
        COUNT(DISTINCT ls.country_code) as unique_countries_24h,
        AVG(ls.duration_seconds) as avg_duration_sec,
        SUM(ls.duration_seconds) as total_listening_sec
      FROM listener_sessions ls
      LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
      WHERE ls.last_seen >= ? AND ls.source_mode = ?
        AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
        AND (? = 0 OR (
          ls.category != 'Bot / Ripper'
          AND ls.ip NOT IN (SELECT ip FROM bot_ips)
          AND LOWER(ls.user_agent) NOT LIKE '%bot%'
          AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
          AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
          AND LOWER(ls.user_agent) NOT LIKE '%spider%'
          AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
        ))
    `)
    .get(dayAgo, sourceMode, excludeBots ? 1 : 0);

  const returningCountRow = db
    .prepare(`
      SELECT COUNT(*) as returning_ips
      FROM (
        SELECT ${LISTENER_IDENTITY_SQL} as identity_key
        FROM listener_sessions ls
        LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
        WHERE ls.source_mode = ?
          AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
          AND (? = 0 OR (
            ls.category != 'Bot / Ripper'
            AND ls.ip NOT IN (SELECT ip FROM bot_ips)
            AND LOWER(ls.user_agent) NOT LIKE '%bot%'
            AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
            AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
            AND LOWER(ls.user_agent) NOT LIKE '%spider%'
            AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
          ))
        GROUP BY ${LISTENER_IDENTITY_SQL}
        HAVING COUNT(*) > 1 AND AVG(ls.duration_seconds) >= ?
      )
    `)
    .get(sourceMode, excludeFlag, minAvgSec);

  const recentEvents = db
    .prepare('SELECT * FROM events_log ORDER BY ts DESC LIMIT 60')
    .all();

  return {
    peak24h: peak24hRow ? Math.max(peak24hRow.listener_count, peak24hRow.peak_reported || 0) : 0,
    peak24hTs: peak24hRow ? peak24hRow.ts : now,
    peak7d: peak7dRow ? Math.max(peak7dRow.listener_count, peak7dRow.peak_reported || 0) : 0,
    peak7dTs: peak7dRow ? peak7dRow.ts : now,
    allTimePeak: allTimePeakRow ? Math.max(allTimePeakRow.listener_count, allTimePeakRow.peak_reported || 0) : 0,
    allTimePeakTs: allTimePeakRow ? allTimePeakRow.ts : now,
    totalSessions24h: sessionStats24h?.total_sessions || 0,
    uniqueIps24h: sessionStats24h?.unique_ips_24h || 0,
    uniqueCountries24h: sessionStats24h?.unique_countries_24h || 0,
    avgDuration24hSec: Math.round(sessionStats24h?.avg_duration_sec || 0),
    totalListeningHours24h: Number(((sessionStats24h?.total_listening_sec || 0) / 3600).toFixed(2)),
    returningListenerCount: returningCountRow?.returning_ips || 0,
    returningMinAvgSec: minAvgSec,
    returningExcludeBots: Boolean(excludeBots),
    returningSortBy: cfg.returningSortBy || 'total_time',
    recentEvents,
  };
}

function getBotIpsSet() {
  const rows = db.prepare('SELECT ip FROM bot_ips').all();
  return new Set(rows.map(r => r.ip));
}

function getBotIpAllowlistSet() {
  try {
    const rows = db.prepare('SELECT ip FROM bot_ip_allowlist').all();
    return new Set(rows.map(r => r.ip));
  } catch (_) {
    return new Set();
  }
}

function isBotAllowlisted(ip) {
  if (!ip) return false;
  try {
    return Boolean(db.prepare('SELECT 1 FROM bot_ip_allowlist WHERE ip = ?').get(String(ip).trim()));
  } catch (_) {
    return false;
  }
}

function getBotIpRecord(ip) {
  if (!ip) return null;
  try {
    return db.prepare('SELECT ip, reason, created_at FROM bot_ips WHERE ip = ?').get(String(ip).trim()) || null;
  } catch (_) {
    return null;
  }
}

function isBotIp(ip) {
  if (!ip) return false;
  return Boolean(db.prepare('SELECT 1 FROM bot_ips WHERE ip = ?').get(String(ip).trim()));
}

function setBotIp(ip, isBot, reason = '') {
  const cleanIp = String(ip || '').trim();
  if (!cleanIp) return false;
  const now = Date.now();

  if (isBot) {
    try {
      db.prepare('DELETE FROM bot_ip_allowlist WHERE ip = ?').run(cleanIp);
    } catch (_) {}

    db.prepare(`
      INSERT INTO bot_ips (ip, reason, created_at)
      VALUES (?, ?, ?)
      ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at
    `).run(cleanIp, String(reason || 'Manually marked as Bot / Ripper'), now);

    db.prepare(`
      UPDATE listener_sessions
      SET category = 'Bot / Ripper'
      WHERE ip = ?
    `).run(cleanIp);

    insertEventStmt.run(now, 'bot_flag', cleanIp, '', '', 'Bot / Ripper', 0, 'Flagged as Bot / Ripper', '/listen');
    return true;
  } else {
    db.prepare('DELETE FROM bot_ips WHERE ip = ?').run(cleanIp);
    try {
      db.prepare(`
        INSERT INTO bot_ip_allowlist (ip, reason, created_at)
        VALUES (?, ?, ?)
        ON CONFLICT(ip) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at
      `).run(cleanIp, 'Manually unmarked as Bot by admin', now);
    } catch (_) {}

    const sessions = db.prepare('SELECT session_key, user_agent FROM listener_sessions WHERE ip = ?').all(cleanIp);
    const updateStmt = db.prepare('UPDATE listener_sessions SET category = ?, player = ?, os = ? WHERE session_key = ?');
    for (const s of sessions) {
      const parsed = parseUserAgent(s.user_agent);
      const restoredCategory = parsed.category === 'Bot / Ripper' ? 'Other Audio Client' : parsed.category;
      updateStmt.run(restoredCategory, parsed.player, parsed.os, s.session_key);
    }

    insertEventStmt.run(now, 'bot_unflag', cleanIp, '', '', '', 0, 'Removed Bot / Ripper flag (Allowlisted)', '/listen');
    return false;
  }
}

let lastAutoBotReconcileTs = 0;
let lastAutoBotReconcileMode = '';

function isCloudIsp(ispRaw, asOrgRaw = '') {
  const text = `${ispRaw || ''} ${asOrgRaw || ''}`.toLowerCase();
  if (!text.trim()) return false;
  if (text.includes('google fiber')) return false;
  return /\b(amazon|aws|digitalocean|hetzner|ovh|ovhcloud|microsoft|azure|oracle|linode|akamai|vultr|choopa|alibaba|aliyun|tencent|m247|datacamp|leaseweb|contabo|scaleway|cloudflare|fastly|rackspace|softlayer|equinix|hosting|datacenter|data center|vps|cloud|server|colocation|colo|cdn77|gcore|kamatera|upcloud|ionos|1&1|strato|netcup|fly\.io|render|heroku)\b/i.test(text)
    || (text.includes('google') && (text.includes('cloud') || text.includes('llc')));
}

/**
 * Behavioral Bot Detector:
 * 1. Repeated Short-Session Probes: IPs that repeatedly connect for only a few seconds
 *    (>= minSessions completed sessions, low avg duration, low max duration, >= 85% short).
 * 2. Cloud / Datacenter Directory Probes: Radio directory verifiers (e.g. TuneIn Radio)
 *    connecting from rotating Cloud/Datacenter IPs (e.g. AWS us-west-2 in Boardman, US)
 *    for short health checks (<= 10 minutes max session duration).
 * Safety guards:
 * - Never flags tagged listener IPs (ip_aliases with non-empty friendly_name)
 * - Never flags Station Admin ("Me") IPs
 * - Never flags allowlisted IPs (bot_ip_allowlist, added automatically on manual unmark)
 * - Never flags any IP that has ever had a long listening session (> maxSessionSec / > 600s)
 */
function reconcileAutoDetectedBots(sourceMode = 'live', options = {}) {
  const mode = sourceMode === 'imported' ? 'live' : (sourceMode || 'live');
  const now = Date.now();
  const force = Boolean(options.force);
  const cfg = getConfig();

  const enabled = cfg.autoBotEnabled !== false;
  const cloudProbesEnabled = cfg.autoBotCloudProbes !== false;
  const minSessions = Math.max(3, Math.min(200, Number(cfg.autoBotMinSessions) || 8));
  const maxAvgSec = Math.max(3, Math.min(120, Number(cfg.autoBotMaxAvgSec) || 15));
  const maxSessionSec = Math.max(maxAvgSec * 2, Math.min(300, Number(cfg.autoBotMaxSessionSec) || 45));
  const shortCutoffSec = Math.max(20, Math.round(maxAvgSec * 1.5));
  const thresholds = { enabled, cloudProbesEnabled, minSessions, maxAvgSec, maxSessionSec };

  if (!enabled && !cloudProbesEnabled && !options.ignoreEnabled) {
    return { ok: true, enabled: false, cloudProbesEnabled: false, flaggedCount: 0, flaggedIps: [], thresholds };
  }

  if (!force && mode === lastAutoBotReconcileMode && now - lastAutoBotReconcileTs < 60000) {
    return { ok: true, enabled, cloudProbesEnabled, throttled: true, flaggedCount: 0, flaggedIps: [], thresholds };
  }

  try {
    const insertBotStmt = db.prepare(`
      INSERT OR IGNORE INTO bot_ips (ip, reason, created_at)
      VALUES (?, ?, ?)
    `);
    const updateSessionsStmt = db.prepare(`
      UPDATE listener_sessions
      SET category = 'Bot / Ripper'
      WHERE ip = ?
    `);

    const flaggedIps = [];
    const flaggedSet = new Set();

    // Rule 1: Repeated short-session probes (e.g. 1-15s crawlers/monitors)
    if (enabled || options.ignoreEnabled) {
      const candidates = db.prepare(`
        SELECT
          ls.ip,
          SUM(CASE WHEN ls.is_active = 0 THEN 1 ELSE 0 END) as completed_sessions,
          AVG(CASE WHEN ls.is_active = 0 THEN ls.duration_seconds END) as avg_completed_sec,
          MAX(ls.duration_seconds) as max_duration_sec,
          SUM(CASE WHEN ls.is_active = 0 AND ls.duration_seconds <= ? THEN 1 ELSE 0 END) as short_completed_sessions,
          MAX(ls.user_agent) as sample_ua,
          MAX(ls.player) as sample_player,
          MAX(ls.country_code) as sample_cc,
          MAX(ls.city) as sample_city
        FROM listener_sessions ls
        WHERE ls.source_mode = ?
          AND ls.ip NOT IN (SELECT ip FROM bot_ips)
          AND ls.ip NOT IN (SELECT ip FROM bot_ip_allowlist)
          AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
          AND ls.ip NOT IN (SELECT ip FROM ip_aliases WHERE TRIM(COALESCE(friendly_name, '')) != '')
        GROUP BY ls.ip
        HAVING completed_sessions >= ?
          AND avg_completed_sec <= ?
          AND max_duration_sec <= ?
          AND (CAST(short_completed_sessions AS REAL) / completed_sessions) >= 0.85
      `).all(shortCutoffSec, mode, minSessions, maxAvgSec, maxSessionSec);

      for (const row of candidates) {
        const completed = Number(row.completed_sessions) || 0;
        const avgSec = Math.round(Number(row.avg_completed_sec) || 0);
        const maxSec = Math.round(Number(row.max_duration_sec) || 0);
        const reason = `Auto-detected (Short Probes): ${completed} sessions, avg ${avgSec}s (max ${maxSec}s)`;

        const info = insertBotStmt.run(row.ip, reason, now);
        updateSessionsStmt.run(row.ip);

        if (info && info.changes > 0) {
          insertEventStmt.run(
            now,
            'bot_auto_flag',
            row.ip,
            row.sample_cc || '',
            row.sample_city || '',
            row.sample_player || 'Short-Session Probe',
            avgSec,
            `Auto-marked as Bot: ${completed} short sessions (avg ${avgSec}s, max ${maxSec}s)`,
            '/listen'
          );
        }

        flaggedSet.add(row.ip);
        flaggedIps.push({
          ip: row.ip,
          sessions: completed,
          avgDurationSec: avgSec,
          maxDurationSec: maxSec,
          userAgent: row.sample_ua || '',
          player: row.sample_player || '',
          reason,
        });
      }
    }

    // Rule 2: Cloud / Datacenter Directory Probes (e.g. TuneIn Radio health checks from AWS Boardman, US)
    if (cloudProbesEnabled) {
      const CLOUD_PROBE_MAX_SEC = 600; // 10 min safety cap so any long human VPN session is untouched
      const cloudCandidates = db.prepare(`
        SELECT
          ls.ip,
          SUM(CASE WHEN ls.is_active = 0 THEN 1 ELSE 0 END) as completed_sessions,
          AVG(CASE WHEN ls.is_active = 0 THEN ls.duration_seconds END) as avg_completed_sec,
          MAX(ls.duration_seconds) as max_duration_sec,
          MAX(ls.user_agent) as sample_ua,
          MAX(ls.player) as sample_player,
          COALESCE(MAX(g.country_code), MAX(ls.country_code), '') as sample_cc,
          COALESCE(MAX(g.city), MAX(ls.city), '') as sample_city,
          COALESCE(MAX(g.isp), '') as sample_isp,
          COALESCE(MAX(g.as_org), '') as sample_as_org
        FROM listener_sessions ls
        LEFT JOIN ip_geo_cache g ON ls.ip = g.ip
        WHERE ls.source_mode = ?
          AND ls.ip NOT IN (SELECT ip FROM bot_ips)
          AND ls.ip NOT IN (SELECT ip FROM bot_ip_allowlist)
          AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
          AND ls.ip NOT IN (SELECT ip FROM ip_aliases WHERE TRIM(COALESCE(friendly_name, '')) != '')
        GROUP BY ls.ip
        HAVING completed_sessions >= 1
          AND max_duration_sec <= ?
      `).all(mode, CLOUD_PROBE_MAX_SEC);

      for (const row of cloudCandidates) {
        if (flaggedSet.has(row.ip)) continue;
        const cc = String(row.sample_cc || '').trim().toUpperCase();
        const city = String(row.sample_city || '').trim();
        const isAwsBoardman = cc === 'US' && city.toLowerCase() === 'boardman';
        if (!isCloudIsp(row.sample_isp, row.sample_as_org) && !isAwsBoardman) continue;

        const parsed = parseUserAgent(row.sample_ua || '');
        const uaLow = String(row.sample_ua || '').toLowerCase();
        const plrLow = String(row.sample_player || '').toLowerCase();
        const isDirectoryClient = parsed.channel === 'Radio Directory / App'
          || uaLow.includes('tunein')
          || plrLow.includes('tunein');
        if (!isDirectoryClient) continue;

        const completed = Number(row.completed_sessions) || 0;
        const avgSec = Math.round(Number(row.avg_completed_sec) || 0);
        const maxSec = Math.round(Number(row.max_duration_sec) || 0);
        const ispLabel = row.sample_isp || (isAwsBoardman ? 'AWS us-west-2' : 'Cloud/DC');
        const locLabel = city ? `${city}, ${cc}` : (cc || 'Cloud');
        const playerLabel = parsed.player || row.sample_player || 'Directory App';
        const reason = `Auto-detected (Cloud Directory Probe): ${playerLabel} via ${ispLabel} (${locLabel}) — ${completed} session${completed === 1 ? '' : 's'}, max ${maxSec}s`;

        const info = insertBotStmt.run(row.ip, reason, now);
        updateSessionsStmt.run(row.ip);

        if (info && info.changes > 0) {
          insertEventStmt.run(
            now,
            'bot_auto_flag',
            row.ip,
            cc,
            city,
            playerLabel,
            avgSec,
            `Auto-marked as Bot (Cloud Directory Probe): ${playerLabel} from ${locLabel} (${ispLabel})`,
            '/listen'
          );
        }

        flaggedSet.add(row.ip);
        flaggedIps.push({
          ip: row.ip,
          sessions: completed,
          avgDurationSec: avgSec,
          maxDurationSec: maxSec,
          userAgent: row.sample_ua || '',
          player: playerLabel,
          reason,
        });
      }
    }

    lastAutoBotReconcileTs = now;
    lastAutoBotReconcileMode = mode;

    return {
      ok: true,
      enabled,
      cloudProbesEnabled,
      flaggedCount: flaggedIps.length,
      flaggedIps,
      thresholds,
    };
  } catch (err) {
    console.error('Error in reconcileAutoDetectedBots:', err);
    return { ok: false, enabled, cloudProbesEnabled, error: err.message, flaggedCount: 0, flaggedIps: [], thresholds };
  }
}

function getBotUserAgents() {
  try {
    const rows = db.prepare(`
      SELECT pattern, match_type, label, reason, created_at
      FROM bot_user_agents
      ORDER BY created_at DESC
    `).all();
    return rows.map(r => ({
      pattern: r.pattern,
      matchType: r.match_type || 'exact',
      label: r.label || r.pattern,
      reason: r.reason || '',
      createdAt: r.created_at || 0,
    }));
  } catch (_) {
    return [];
  }
}

function matchesCustomBotUa(rawUa, parsedPlayer = '', rules = null) {
  const list = Array.isArray(rules) ? rules : getBotUserAgents();
  if (!list || list.length === 0) return false;
  const uaLow = String(rawUa || '').replace(/\s+/g, ' ').trim().toLowerCase();
  const plrLow = String(parsedPlayer || '').trim().toLowerCase();
  for (const r of list) {
    const pat = String(r.pattern || '').trim().toLowerCase();
    if (!pat) continue;
    const mt = r.matchType || r.match_type || 'exact';
    if (mt === 'player') {
      if (plrLow && plrLow === pat) return true;
    } else if (mt === 'contains') {
      if (uaLow && uaLow.includes(pat)) return true;
    } else {
      if (uaLow && uaLow === pat) return true;
    }
  }
  return false;
}

function addBotUserAgent(pattern, matchType = 'exact', label = '', reason = '') {
  const cleanPat = String(pattern || '').replace(/\s+/g, ' ').trim();
  if (!cleanPat) return false;
  const safeType = ['exact', 'player', 'contains'].includes(matchType) ? matchType : 'exact';
  const cleanLabel = String(label || cleanPat).trim().slice(0, 120);
  const cleanReason = String(reason || 'Marked as Bot / Excluded from graphs').trim().slice(0, 200);
  const now = Date.now();
  db.prepare(`
    INSERT INTO bot_user_agents (pattern, match_type, label, reason, created_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(pattern) DO UPDATE SET
      match_type = excluded.match_type,
      label = excluded.label,
      reason = excluded.reason,
      created_at = excluded.created_at
  `).run(cleanPat, safeType, cleanLabel, cleanReason, now);
  return true;
}

function removeBotUserAgent(pattern) {
  const cleanPat = String(pattern || '').replace(/\s+/g, ' ').trim();
  if (!cleanPat) return false;
  db.prepare('DELETE FROM bot_user_agents WHERE pattern = ?').run(cleanPat);
  return true;
}

function findTrackStartTs(trackName, exitTs) {
  if (!trackName || !exitTs) return null;
  const event = db.prepare(`
    SELECT ts FROM events_log
    WHERE event_type = 'track'
      AND details = ?
      AND ts <= ?
      AND ts >= ? - (30 * 60 * 1000)
    ORDER BY ts DESC
    LIMIT 1
  `).get(`Now Playing: ${trackName}`, exitTs, exitTs);

  if (event && event.ts) return event.ts;

  const snaps = db.prepare(`
    SELECT ts, current_track
    FROM snapshots
    WHERE ts <= ? AND ts >= ? - (30 * 60 * 1000)
    ORDER BY ts DESC
    LIMIT 60
  `).all(exitTs, exitTs);

  let earliest = null;
  for (const snap of snaps) {
    if (snap.current_track === trackName) {
      earliest = snap.ts;
    } else {
      break;
    }
  }
  return earliest;
}

function getIpHistory(ip, sourceMode = 'live') {
  const identity = getIpsForIdentity(ip);
  const linkedIps = identity.ips.length > 0 ? identity.ips : [ip];
  const ipPlaceholders = linkedIps.map(() => '?').join(',');

  const sessions = db
    .prepare(`SELECT * FROM listener_sessions WHERE ip IN (${ipPlaceholders}) ORDER BY last_seen DESC LIMIT 50`)
    .all(...linkedIps);

  const findTrackStmt = db.prepare(`
    SELECT current_track
    FROM snapshots
    WHERE ts <= ? AND ts >= ? - (15 * 60 * 1000) AND LENGTH(current_track) > 0
    ORDER BY ts DESC
    LIMIT 1
  `);

  for (const s of sessions) {
    const durSec = Math.max(0, Number(s.duration_seconds) || 0);
    const lastTs = Number(s.last_seen) || 0;
    const firstTs = Number(s.first_seen) || 0;
    const inferredJoin = (lastTs > 0 && durSec > 0) ? (lastTs - durSec * 1000) : firstTs;
    const joinedAt = (firstTs > 0 && inferredJoin > 0)
      ? Math.min(firstTs, inferredJoin)
      : (inferredJoin || firstTs || lastTs);
    s.joined_at = joinedAt;
    s.left_at = Number(s.is_active) === 1 ? null : (lastTs || null);

    if (joinedAt > 0) {
      const joinSnap = findTrackStmt.get(joinedAt, joinedAt);
      if (joinSnap && joinSnap.current_track) {
        s.first_track = joinSnap.current_track;
      }
    }

    if (!s.last_track && lastTs > 0) {
      const snap = findTrackStmt.get(lastTs, lastTs);
      if (snap && snap.current_track) {
        s.last_track = snap.current_track;
      }
    }
    if ((!s.last_track_progress_sec || s.last_track_progress_sec === 0) && s.last_track) {
      const startTs = findTrackStartTs(s.last_track, s.last_seen);
      if (startTs) {
        s.last_track_progress_sec = Math.max(0, Math.floor((s.last_seen - startTs) / 1000));
      }
    }
  }

  const summary = db
    .prepare(`
      SELECT
        COUNT(*) as session_count,
        SUM(duration_seconds) as total_seconds,
        MAX(duration_seconds) as longest_session,
        MIN(first_seen) as first_ever_seen,
        MAX(last_seen) as last_ever_seen
      FROM listener_sessions
      WHERE ip IN (${ipPlaceholders})
    `)
    .get(...linkedIps);

  // Order linked IPs by most recent activity (active first, then latest last_seen)
  const ipActivityRows = db
    .prepare(`
      SELECT ip, MAX(is_active) as is_active, MAX(last_seen) as last_seen, COUNT(*) as sessions
      FROM listener_sessions
      WHERE ip IN (${ipPlaceholders})
      GROUP BY ip
    `)
    .all(...linkedIps);
  const activityByIp = new Map(ipActivityRows.map(r => [r.ip, r]));
  const orderedLinkedIps = [...linkedIps].sort((a, b) => {
    const ra = activityByIp.get(a);
    const rb = activityByIp.get(b);
    const actDiff = (Number(rb?.is_active) || 0) - (Number(ra?.is_active) || 0);
    if (actDiff !== 0) return actDiff;
    return (Number(rb?.last_seen) || 0) - (Number(ra?.last_seen) || 0);
  });

  let allTimeRank = null;
  try {
    const rankRow = db.prepare(`
      SELECT rank FROM (
        SELECT
          ${LISTENER_IDENTITY_SQL} as identity_key,
          ROW_NUMBER() OVER (
            ORDER BY SUM(ls.duration_seconds) DESC, COUNT(*) DESC
          ) as rank
        FROM listener_sessions ls
        LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
        WHERE ls.source_mode = ?
          AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
          AND (
            ls.category != 'Bot / Ripper'
            AND ls.ip NOT IN (SELECT ip FROM bot_ips)
            AND LOWER(ls.user_agent) NOT LIKE '%bot%'
            AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
            AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
            AND LOWER(ls.user_agent) NOT LIKE '%spider%'
            AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
          )
        GROUP BY ${LISTENER_IDENTITY_SQL}
      ) WHERE identity_key = ?
    `).get(sourceMode, identity.identityKey);
    if (rankRow && rankRow.rank) {
      allTimeRank = Number(rankRow.rank);
    }
  } catch (_) {}

  const enhancedSummary = {
    ...(summary || {}),
    all_time_rank: allTimeRank,
    linked_ip_count: orderedLinkedIps.length,
  };

  const botRec = getBotIpRecord(ip);
  const isBot = Boolean(botRec);
  const botReason = botRec?.reason || '';
  const botAllowlisted = isBotAllowlisted(ip);
  const mostRecent = sessions[0];
  const lastExitTrack = mostRecent?.last_track || '';
  const lastExitTrackProgressSec = mostRecent?.last_track_progress_sec || 0;
  const aliasesMap = getIpAliasesMap();
  const linkedIpDetails = orderedLinkedIps.map(lip => {
    const a = aliasesMap[lip];
    const act = activityByIp.get(lip);
    return {
      ip: lip,
      autoLinked: Boolean(a?.autoLinked),
      autoLinkConfidence: Number(a?.autoLinkConfidence) || 0,
      autoLinkReason: a?.autoLinkReason || '',
      isActive: Number(act?.is_active) === 1,
      lastSeen: Number(act?.last_seen) || 0,
      sessions: Number(act?.sessions) || 0,
    };
  });

  return {
    ip,
    identityKey: identity.identityKey,
    linkedIps: orderedLinkedIps,
    linkedIpDetails,
    friendlyName: identity.friendlyName || '',
    notes: identity.notes || '',
    isBot,
    botReason,
    isBotAllowlisted: botAllowlisted,
    summary: enhancedSummary,
    lastExitTrack,
    lastExitTrackProgressSec,
    sessions,
  };
}

function getCachedGeoIp(ip) {
  try {
    const row = db.prepare('SELECT * FROM ip_geo_cache WHERE ip = ?').get(ip);
    if (!row) return null;
    return {
      ip: row.ip,
      countryCode: row.country_code,
      countryName: row.country_name,
      region: row.region,
      city: row.city,
      hasCity: Boolean(row.has_city),
      lat: row.lat,
      lon: row.lon,
      timezone: row.timezone,
      isp: row.isp,
      asOrg: row.as_org,
      source: row.source,
      isLocal: false,
    };
  } catch (_) {
    return null;
  }
}

function setCachedGeoIp(data) {
  try {
    const stmt = db.prepare(`
      INSERT INTO ip_geo_cache (
        ip, country_code, country_name, region, city, has_city, lat, lon, timezone, isp, as_org, source, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(ip) DO UPDATE SET
        country_code = excluded.country_code,
        country_name = excluded.country_name,
        region = excluded.region,
        city = excluded.city,
        has_city = excluded.has_city,
        lat = excluded.lat,
        lon = excluded.lon,
        timezone = excluded.timezone,
        isp = excluded.isp,
        as_org = excluded.as_org,
        source = excluded.source,
        updated_at = excluded.updated_at
    `);
    stmt.run(
      data.ip,
      data.countryCode || 'UN',
      data.countryName || 'Unknown',
      data.region || '',
      data.city || '',
      data.hasCity ? 1 : 0,
      Number(data.lat) || 0,
      Number(data.lon) || 0,
      data.timezone || 'UTC',
      data.isp || '',
      data.asOrg || data.as || '',
      data.source || 'ip-api',
      Date.now()
    );

    // Always backfill existing sessions for this IP with authoritative high-accuracy city/country/coords
    // (overrides approximate offline geoip-lite cities like "Targu Lapus" with ip-api.com's "Râmnicu Vâlcea")
    if (data.city && data.countryCode && data.countryCode !== 'UN') {
      try {
        db.prepare(`
          UPDATE listener_sessions
          SET city = ?, country_code = ?, country_name = ?, lat = ?, lon = ?
          WHERE ip = ?
        `).run(data.city, data.countryCode, data.countryName, data.lat, data.lon, data.ip);
      } catch (_) {}
    }
  } catch (err) {
    console.error(`Error saving cached GeoIP for ${data.ip}:`, err.message);
  }
}

function logCustomEvent(type, details, ip = '', mount = '/listen') {
  insertEventStmt.run(Date.now(), type, ip, '', '', '', 0, details, mount);
}

const BOT_CATEGORY_DEFS = [
  {
    id: 'short_probes',
    name: 'Auto-Flagged Short-Session Probes',
    icon: '🔁',
    description: 'IPs automatically marked as bots for repeated short-lived connections (many sessions lasting only a few seconds)',
  },
  {
    id: 'rippers',
    name: 'Audio Stream Rippers & CLI Downloaders',
    icon: '⚡',
    description: 'Streamripper, curl, wget, python, headless HTTP downloaders, and stream recorders',
  },
  {
    id: 'aggregators',
    name: 'Radio Directory Scrapers & Indexers',
    icon: '📻',
    description: 'OnlineRadioBox (HISBot), Radio-Browser, vTuner, IcecastCheck, and directory monitors',
  },
  {
    id: 'monitors',
    name: 'Uptime & Infrastructure Health Probes',
    icon: '🩺',
    description: 'UptimeRobot, Pingdom, StatusCake, Nagios, Zabbix, Prometheus, and periodic stream checkers',
  },
  {
    id: 'crawlers',
    name: 'Search Engine & AI Web Spiders',
    icon: '🕷️',
    description: 'Googlebot, ClaudeBot, GPTBot, Bingbot, Yandex, Ahrefs, Semrush, and web crawlers',
  },
  {
    id: 'manual',
    name: 'Manually Flagged Bot IPs',
    icon: '📌',
    description: 'IP addresses manually classified as bots by the station administrator',
  },
  {
    id: 'other',
    name: 'Other Automated Probes & Scanners',
    icon: '🤖',
    description: 'Unidentified background network probes and automated requests',
  },
];

function classifyBotCategory(bot) {
  const byId = id => BOT_CATEGORY_DEFS.find(c => c.id === id) || BOT_CATEGORY_DEFS[BOT_CATEGORY_DEFS.length - 1];
  const reason = (bot.reason || '').toLowerCase();
  const ua = (bot.userAgent || '').toLowerCase();
  const player = (bot.player || '').toLowerCase();

  if (reason.includes('cloud directory probe')) {
    return byId('aggregators');
  }
  if (reason.includes('short probe') || reason.includes('auto-detected')) {
    return byId('short_probes');
  }
  if (
    ua.includes('streamripper') ||
    ua.includes('asr-multilingual-downloader') ||
    ua.includes('-downloader') ||
    ua.includes('downloader/') ||
    ua.includes('yt-dlp') ||
    ua.includes('youtube-dl') ||
    ua.includes('stream-recorder') ||
    ua.includes('audio-scraper') ||
    ua.includes('curl') ||
    ua.includes('wget') ||
    ua.includes('python') ||
    ua.includes('go-http') ||
    ua.includes('okhttp') ||
    ua.includes('aiohttp') ||
    ua.includes('node-fetch') ||
    ua.includes('axios') ||
    ua.includes('libwww') ||
    ua.includes('httpclient') ||
    player.includes('streamripper') ||
    player.includes('audio scraper') ||
    player.includes('downloader') ||
    player.includes('cli')
  ) {
    return byId('rippers');
  }
  if (
    ua.includes('tunein-dirmon') ||
    ua.includes('tunein-monitor') ||
    ua.includes('dirmon') ||
    ua.includes('onlineradiobox') ||
    ua.includes('hisbot') ||
    ua.includes('radio-browser') ||
    ua.includes('streamcheck') ||
    ua.includes('icecastcheck') ||
    ua.includes('vtuner') ||
    ua.includes('(+http') ||
    player.includes('onlineradiobox') ||
    player.includes('dirmon') ||
    player.includes('directory')
  ) {
    return byId('aggregators');
  }
  if (
    ua.includes('uptime') ||
    ua.includes('pingdom') ||
    ua.includes('statuscake') ||
    ua.includes('zabbix') ||
    ua.includes('prometheus') ||
    ua.includes('nagios') ||
    ua.includes('datadog') ||
    ua.includes('freshping') ||
    ua.includes('hetrixtools') ||
    ua.includes('probe') ||
    ua.includes('monitor') ||
    ua.includes('health') ||
    player.includes('monitor') ||
    player.includes('probe')
  ) {
    return byId('monitors');
  }
  if (
    ua.includes('claudebot') ||
    ua.includes('gptbot') ||
    ua.includes('oai-searchbot') ||
    ua.includes('chatgpt-user') ||
    ua.includes('anthropic-ai') ||
    ua.includes('perplexitybot') ||
    ua.includes('cohere-ai') ||
    ua.includes('meta-externalagent') ||
    ua.includes('ccbot') ||
    ua.includes('amazonbot') ||
    ua.includes('googlebot') ||
    ua.includes('bingbot') ||
    ua.includes('yandex') ||
    ua.includes('baidu') ||
    ua.includes('crawler') ||
    ua.includes('spider') ||
    ua.includes('scraper') ||
    player.includes('crawler') ||
    player.includes('spider')
  ) {
    return byId('crawlers');
  }
  if (bot.isExplicitBot) {
    return byId('manual');
  }
  return byId('other');
}

/**
 * Retrieves detected bot activity, automated scrapers, and monitoring probes.
 * Includes explicit bot IPs and user agents classified as bots, crawlers, or rippers.
 */
function getBotActivity(rangeMinutes = 1440, sourceMode = null) {
  const since = rangeMinutes > 0 ? Date.now() - rangeMinutes * 60 * 1000 : 0;
  let sql = `
    SELECT
      s.ip,
      MAX(s.last_seen) as last_seen,
      MIN(s.first_seen) as first_seen,
      COUNT(*) as session_count,
      SUM(s.duration_seconds) as total_duration_seconds,
      MAX(s.is_active) as is_active,
      COALESCE(MAX(a.friendly_name), '') as friendly_name,
      COALESCE(MAX(g.country_code), MAX(s.country_code), 'UN') as country_code,
      COALESCE(MAX(g.country_name), MAX(s.country_name), 'Unknown') as country_name,
      COALESCE(MAX(g.city), MAX(s.city), '') as city,
      COALESCE(MAX(g.isp), '') as isp,
      MAX(s.user_agent) as user_agent,
      MAX(s.player) as player,
      COALESCE(MAX(b.reason), MAX(s.player), 'Automated Probe') as reason,
      CASE WHEN MAX(b.ip) IS NOT NULL THEN 1 ELSE 0 END as is_explicit_bot
    FROM listener_sessions s
    LEFT JOIN bot_ips b ON s.ip = b.ip
    LEFT JOIN ip_geo_cache g ON s.ip = g.ip
    LEFT JOIN ip_aliases a ON s.ip = a.ip
    WHERE s.ip NOT IN (SELECT ip FROM bot_ip_allowlist)
      AND (
      s.category = 'Bot / Ripper'
      OR b.ip IS NOT NULL
      OR LOWER(s.user_agent) LIKE '%bot%'
      OR LOWER(s.user_agent) LIKE '%crawler%'
      OR LOWER(s.user_agent) LIKE '%spider%'
      OR LOWER(s.user_agent) LIKE '%scraper%'
      OR LOWER(s.user_agent) LIKE '%streamripper%'
      OR LOWER(s.user_agent) LIKE '%asr-multilingual-downloader%'
      OR LOWER(s.user_agent) LIKE '%-downloader%'
      OR LOWER(s.user_agent) LIKE '%downloader/%'
      OR LOWER(s.user_agent) LIKE '%yt-dlp%'
      OR LOWER(s.user_agent) LIKE '%youtube-dl%'
      OR LOWER(s.user_agent) LIKE '%stream-recorder%'
      OR LOWER(s.user_agent) LIKE '%chatgpt-user%'
      OR LOWER(s.user_agent) LIKE '%anthropic-ai%'
      OR LOWER(s.user_agent) LIKE '%cohere-ai%'
      OR LOWER(s.user_agent) LIKE '%meta-externalagent%'
      OR LOWER(s.user_agent) LIKE '%tunein-dirmon%'
      OR LOWER(s.user_agent) LIKE '%tunein-monitor%'
      OR LOWER(s.user_agent) LIKE '%dirmon%'
      OR LOWER(s.user_agent) LIKE '%onlineradiobox%'
      OR LOWER(s.user_agent) LIKE '%hisbot%'
      OR LOWER(s.user_agent) LIKE '%uptime%'
      OR LOWER(s.user_agent) LIKE '%robot%'
      OR LOWER(s.user_agent) LIKE '%pingdom%'
      OR LOWER(s.user_agent) LIKE '%statuscake%'
      OR LOWER(s.user_agent) LIKE '%zabbix%'
      OR LOWER(s.user_agent) LIKE '%prometheus%'
      OR LOWER(s.user_agent) LIKE '%nagios%'
      OR LOWER(s.user_agent) LIKE '%datadog%'
      OR LOWER(s.user_agent) LIKE '%freshping%'
      OR LOWER(s.user_agent) LIKE '%hetrixtools%'
      OR LOWER(s.user_agent) LIKE '%probe%'
      OR LOWER(s.user_agent) LIKE '%monitor%'
      OR LOWER(s.user_agent) LIKE '%radio-browser%'
      OR LOWER(s.user_agent) LIKE '%streamcheck%'
      OR LOWER(s.user_agent) LIKE '%icecastcheck%'
      OR LOWER(s.user_agent) LIKE '%vtuner%'
      OR LOWER(s.user_agent) LIKE '%(+http%'
      OR LOWER(s.user_agent) LIKE '%curl%'
      OR LOWER(s.user_agent) LIKE '%wget%'
      OR LOWER(s.user_agent) LIKE '%python%'
      OR LOWER(s.user_agent) LIKE '%go-http%'
      OR LOWER(s.user_agent) LIKE '%okhttp%'
      OR LOWER(s.user_agent) LIKE '%aiohttp%'
      OR LOWER(s.user_agent) LIKE '%node-fetch%'
      OR LOWER(s.user_agent) LIKE '%axios%'
      OR LOWER(s.user_agent) LIKE '%libwww%'
      OR LOWER(s.user_agent) LIKE '%httpclient%'
    )
  `;
  const params = [];
  if (since > 0) {
    sql += ' AND s.last_seen >= ?';
    params.push(since);
  }
  if (sourceMode) {
    sql += ' AND s.source_mode = ?';
    params.push(sourceMode);
  }
  sql += `
    GROUP BY s.ip
    ORDER BY is_active DESC, last_seen DESC
    LIMIT 150
  `;

  let rows = [];
  try {
    rows = db.prepare(sql).all(...params);
  } catch (err) {
    console.warn('Error in getBotActivity query:', err.message);
  }

  try {
    const explicitBots = db.prepare(`
      SELECT b.ip, b.reason, b.created_at,
        COALESCE(a.friendly_name, '') as friendly_name,
        COALESCE(g.country_code, 'UN') as country_code,
        COALESCE(g.country_name, 'Unknown') as country_name,
        COALESCE(g.city, '') as city,
        COALESCE(g.isp, '') as isp,
        COALESCE(ls_agg.session_count, 0) as session_count,
        COALESCE(ls_agg.total_duration_seconds, 0) as total_duration_seconds,
        COALESCE(ls_agg.is_active, 0) as is_active,
        COALESCE(ls_agg.last_seen, b.created_at) as last_seen,
        COALESCE(ls_agg.first_seen, b.created_at) as first_seen,
        COALESCE(ls_agg.user_agent, 'Manually Flagged Bot') as user_agent,
        COALESCE(ls_agg.player, 'Bot / Scanner') as player
      FROM bot_ips b
      LEFT JOIN ip_geo_cache g ON b.ip = g.ip
      LEFT JOIN ip_aliases a ON b.ip = a.ip
      LEFT JOIN (
        SELECT ip,
          COUNT(*) as session_count,
          COALESCE(SUM(duration_seconds), 0) as total_duration_seconds,
          MAX(is_active) as is_active,
          MAX(last_seen) as last_seen,
          MIN(first_seen) as first_seen,
          MAX(user_agent) as user_agent,
          MAX(player) as player
        FROM listener_sessions
        GROUP BY ip
      ) ls_agg ON b.ip = ls_agg.ip
      WHERE b.ip NOT IN (SELECT ip FROM bot_ip_allowlist)
    `).all();

    const existingIps = new Set(rows.map(r => r.ip));
    for (const eb of explicitBots) {
      if (!existingIps.has(eb.ip)) {
        rows.push({
          ip: eb.ip,
          last_seen: eb.last_seen,
          first_seen: eb.first_seen,
          session_count: eb.session_count,
          total_duration_seconds: eb.total_duration_seconds,
          is_active: eb.is_active,
          friendly_name: eb.friendly_name,
          country_code: eb.country_code,
          country_name: eb.country_name,
          city: eb.city,
          isp: eb.isp,
          user_agent: eb.user_agent,
          player: eb.player,
          reason: eb.reason || 'Manually flagged as bot',
          is_explicit_bot: 1,
        });
      }
    }
  } catch (err) {
    console.warn('Error adding explicit bot IPs:', err.message);
  }

  const bots = rows.map(r => {
    const item = {
      ip: r.ip,
      friendlyName: r.friendly_name || '',
      countryCode: r.country_code || 'UN',
      countryName: r.country_name || 'Unknown',
      city: r.city || '',
      isp: r.isp || '',
      userAgent: r.user_agent || '',
      player: r.player || 'Bot / Ripper',
      reason: r.reason || 'Automated Probe',
      isExplicitBot: Boolean(r.is_explicit_bot),
      isActive: Boolean(r.is_active),
      sessionCount: Number(r.session_count) || 0,
      totalDurationSeconds: Number(r.total_duration_seconds) || 0,
      firstSeen: r.first_seen,
      lastSeen: r.last_seen,
    };
    const cat = classifyBotCategory(item);
    item.categoryGroup = { id: cat.id, name: cat.name, icon: cat.icon };
    return item;
  });

  const categoryMap = new Map();
  for (const def of BOT_CATEGORY_DEFS) {
    categoryMap.set(def.id, {
      ...def,
      activeCount: 0,
      totalCount: 0,
      bots: [],
    });
  }

  for (const b of bots) {
    const group = categoryMap.get(b.categoryGroup.id) || categoryMap.get('other');
    group.totalCount++;
    if (b.isActive) group.activeCount++;
    group.bots.push(b);
  }

  const categories = Array.from(categoryMap.values()).filter(c => c.totalCount > 0);

  const activeCount = bots.filter(b => b.isActive).length;
  const total24hCount = bots.length;

  return {
    activeCount,
    total24hCount,
    categories,
    bots,
  };
}

/**
 * Computes audience retention and new listener lifecycle statistics:
 * - Exploring (1 session, < 5 min duration)
 * - Attracted (1 session, >= 5 min duration)
 * - Returning (>= 2 sessions - attracted back!)
 * - One-Off (completed single session that has not returned)
 */
function getNewListenerRetentionSummary(rangeMinutes = 1440, sourceMode = null) {
  const now = Date.now();
  const since = rangeMinutes > 0 ? now - rangeMinutes * 60 * 1000 : 0;
  const aliases = getIpAliasesMap();
  const tagGroups = getTagGroupsMap();

  try {
    const rows = db.prepare(`
      SELECT
        ${LISTENER_IDENTITY_SQL} as identity_key,
        GROUP_CONCAT(DISTINCT ls.ip) as all_ips,
        COUNT(*) as session_count,
        SUM(ls.duration_seconds) as total_duration_seconds,
        MAX(ls.duration_seconds) as longest_session_seconds,
        MIN(ls.first_seen) as first_seen,
        MAX(ls.last_seen) as last_seen,
        MAX(ls.is_active) as is_active,
        MAX(ls.city) as city,
        MAX(ls.country_code) as country_code,
        MAX(ls.country_name) as country_name,
        MAX(ls.player) as player,
        MAX(ls.os) as os,
        MAX(ls.category) as category
      FROM listener_sessions ls
      LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
      WHERE (ls.last_seen >= ? OR ? = 0)
        AND (? IS NULL OR ls.source_mode = ?)
        AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
        AND ls.category != 'Bot / Ripper'
        AND ls.ip NOT IN (SELECT ip FROM bot_ips)
        AND LOWER(ls.user_agent) NOT LIKE '%bot%'
        AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
        AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
        AND LOWER(ls.user_agent) NOT LIKE '%spider%'
        AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
      GROUP BY ${LISTENER_IDENTITY_SQL}
      ORDER BY last_seen DESC
    `).all(since, since, sourceMode, sourceMode);

    const latestIpStmt = db.prepare(`
      SELECT ip, city, country_code, country_name, player, os, category, is_active, last_seen
      FROM listener_sessions
      WHERE ip = ? AND (? IS NULL OR source_mode = ?)
      ORDER BY is_active DESC, last_seen DESC
      LIMIT 1
    `);

    let exploringCount = 0;
    let attractedCount = 0;
    let returningCount = 0;
    let oneOffCount = 0;
    let risingSuperfanCount = 0;
    let activeCount = 0;

    const listeners = rows.map(r => {
      const isTagged = String(r.identity_key || '').startsWith('tag:');
      const tagInfo = isTagged ? tagGroups[r.identity_key] : null;
      const rowIps = String(r.all_ips || '').split(',').map(s => s.trim()).filter(Boolean);
      const mergedIps = Array.from(new Set([...rowIps, ...(tagInfo?.ips || [])]));

      let primaryIp = rowIps[0] || mergedIps[0] || '';
      let latestMeta = null;
      if (mergedIps.length > 1) {
        const ipOrder = mergedIps.map(candIp => {
          const m = latestIpStmt.get(candIp, sourceMode, sourceMode);
          return {
            ip: candIp,
            isActive: m ? Number(m.is_active) : 0,
            lastSeen: m ? Number(m.last_seen) : 0,
            meta: m,
          };
        }).sort((a, b) => (b.isActive - a.isActive) || (b.lastSeen - a.lastSeen));
        primaryIp = ipOrder[0]?.ip || primaryIp;
        latestMeta = ipOrder.find(x => x.meta)?.meta || null;
      }

      const sessionCount = Number(r.session_count) || 1;
      const totalDurationSec = Number(r.total_duration_seconds) || 0;
      const longestSessionSec = Number(r.longest_session_seconds) || 0;
      const firstSeenTs = Number(r.first_seen) || 0;
      const isActive = Number(r.is_active) === 1;
      if (isActive) activeCount++;

      const daysSinceFirstSeen = firstSeenTs > 0 ? Math.max(0.25, (now - firstSeenTs) / (24 * 3600 * 1000)) : 999;
      const avgDailyListeningSec = totalDurationSec / daysSinceFirstSeen;
      const isRecentlyDiscovered = firstSeenTs > 0 && (now - firstSeenTs) <= 7 * 24 * 3600 * 1000;
      const isRisingSuperfan = isRecentlyDiscovered && (
        totalDurationSec >= 3 * 3600 ||
        (totalDurationSec >= 2 * 3600 && avgDailyListeningSec >= 5400) ||
        (sessionCount >= 2 && (totalDurationSec / sessionCount) >= 3600 && totalDurationSec >= 7200)
      );
      if (isRisingSuperfan) risingSuperfanCount++;
      const daysLabel = daysSinceFirstSeen < 1 ? 'today' : `${Math.max(1, Math.round(daysSinceFirstSeen))}d ago`;
      const risingTooltip = isRisingSuperfan
        ? `Just discovered the station (${daysLabel}) & listening heavily (${Math.round(totalDurationSec / 60)}m across ${sessionCount} ${sessionCount === 1 ? 'visit' : 'visits'})`
        : '';

      let status = 'exploring';
      let statusLabel = '🔍 Exploring';
      let statusClass = 'badge-exploring';
      let statusTooltip = 'New listener sampling the station (< 5m connected)';

      if (sessionCount >= 2) {
        status = 'returning';
        statusLabel = `🔁 Returning (${sessionCount}x)`;
        statusClass = 'badge-returning';
        statusTooltip = `Attracted back to station • Tuned in for ${sessionCount} distinct sessions`;
        returningCount++;
      } else {
        // 1 session
        if (totalDurationSec >= 300 || longestSessionSec >= 300) {
          status = 'attracted';
          statusLabel = '🎯 Attracted';
          statusClass = 'badge-attracted';
          statusTooltip = 'New listener attracted to station • Extended listening on first visit (≥ 5m)';
          attractedCount++;
        } else {
          status = 'exploring';
          statusLabel = '🔍 Exploring';
          statusClass = 'badge-exploring';
          statusTooltip = 'New listener exploring / sampling the stream (< 5m duration)';
          exploringCount++;
        }
        if (!isActive) {
          oneOffCount++;
        }
      }

      return {
        identityKey: r.identity_key,
        ip: primaryIp,
        ips: mergedIps,
        ipCount: mergedIps.length,
        friendlyName: tagInfo?.friendlyName || aliases[primaryIp]?.friendlyName || '',
        notes: tagInfo?.notes || aliases[primaryIp]?.notes || '',
        status,
        statusLabel,
        statusClass,
        statusTooltip,
        isRisingSuperfan,
        risingTooltip,
        sessionCount,
        totalDurationSeconds: totalDurationSec,
        longestSessionSeconds: longestSessionSec,
        firstSeen: firstSeenTs,
        lastSeen: Number(r.last_seen) || 0,
        isActive,
        city: latestMeta?.city || r.city || '',
        countryCode: latestMeta?.country_code || r.country_code || 'UN',
        countryName: latestMeta?.country_name || r.country_name || 'Unknown',
        player: latestMeta?.player || r.player || 'Audio Client',
        os: latestMeta?.os || r.os || 'Unknown',
        category: latestMeta?.category || r.category || 'Client',
      };
    });

    const totalUnique = listeners.length;
    const newTotal = exploringCount + attractedCount;
    const attractionRate = newTotal > 0 ? Math.round((attractedCount / newTotal) * 100) : 0;
    const returnRate = totalUnique > 0 ? Math.round((returningCount / totalUnique) * 100) : 0;

    return {
      totalUnique,
      exploringCount,
      attractedCount,
      returningCount,
      oneOffCount,
      risingSuperfanCount,
      activeCount,
      attractionRate,
      returnRate,
      recentListeners: listeners.slice(0, 20),
    };
  } catch (err) {
    console.error('Error computing new listener retention summary:', err);
    return {
      totalUnique: 0,
      exploringCount: 0,
      attractedCount: 0,
      returningCount: 0,
      oneOffCount: 0,
      activeCount: 0,
      attractionRate: 0,
      returnRate: 0,
      recentListeners: [],
    };
  }
}

/**
 * Computes a rich Listener Habit Summary strictly for the Top N (default & max 10)
 * human listeners (excluding Station Admin and bots).
 * Analyzes time-of-day windows, daypart preferences, Mon-Sun day-of-week rhythm,
 * weekday vs. weekend split, session depth, cadence/consistency, and device loyalty.
 */
function getTopListenerHabitSummary(limit = 10, sourceMode = 'live', options = {}) {
  const safeLimit = Math.min(10, Math.max(1, Number(limit) || 10));
  const sortBy = options.sortBy === 'sessions' ? 'sessions' : 'total_time';
  const rangeMinutes = Math.max(0, Number(options.rangeMinutes) || 0);
  const now = Date.now();
  const since = rangeMinutes > 0 ? now - rangeMinutes * 60 * 1000 : 0;
  const sevenDaysAgo = now - 7 * 24 * 3600 * 1000;

  const DAY_NAMES_MON = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
  const DAY_SHORT_MON = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  const DAYPART_DEFS = [
    { key: 'morning', label: 'Morning Drive', shortLabel: 'Morning', emoji: '🌅', hoursLabel: '06:00–11:00' },
    { key: 'midday', label: 'Midday / Work', shortLabel: 'Midday', emoji: '☀️', hoursLabel: '11:00–17:00' },
    { key: 'evening', label: 'Evening Prime', shortLabel: 'Evening', emoji: '🌆', hoursLabel: '17:00–23:00' },
    { key: 'lateNight', label: 'Late Night', shortLabel: 'Late Night', emoji: '🌙', hoursLabel: '23:00–06:00' },
  ];

  const getDaypartKey = (hour) => {
    if (hour >= 6 && hour < 11) return 'morning';
    if (hour >= 11 && hour < 17) return 'midday';
    if (hour >= 17 && hour < 23) return 'evening';
    return 'lateNight';
  };

  const formatHour = (h) => `${String(((h % 24) + 24) % 24).padStart(2, '0')}:00`;

  const formatLocalDateKey = (ts) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };

  const formatDurBrief = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return `${s}s`;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
    return `${m}m`;
  };

  const computePreferredWindow = (hourlyArr) => {
    let bestStart = 0;
    let bestSum = -1;
    for (let h = 0; h < 24; h++) {
      const sum3 = hourlyArr[h] + hourlyArr[(h + 1) % 24] + hourlyArr[(h + 2) % 24];
      if (sum3 > bestSum) {
        bestSum = sum3;
        bestStart = h;
      }
    }
    let peakHour = 0;
    let peakVal = -1;
    for (let h = 0; h < 24; h++) {
      if (hourlyArr[h] > peakVal) {
        peakVal = hourlyArr[h];
        peakHour = h;
      }
    }
    return {
      peakHour,
      peakHourLabel: formatHour(peakHour),
      windowStartHour: bestStart,
      windowEndHour: (bestStart + 3) % 24,
      preferredWindow: `${formatHour(bestStart)}–${formatHour(bestStart + 3)}`,
    };
  };

  const emptyResult = {
    limit: safeLimit,
    sortBy,
    rangeMinutes,
    cohort: {
      count: 0,
      totalHumanListeners: 0,
      totalDurationSeconds: 0,
      totalStationDurationSeconds: 0,
      stationSharePct: 0,
      avgDurationSeconds: 0,
      avgSessionsPerListener: 0,
      avgActiveDays: 0,
      activeNowCount: 0,
      dominantDaypart: DAYPART_DEFS[1],
      dominantDaypartPct: 0,
      peakHour: 0,
      peakHourLabel: '--:--',
      preferredWindow: '--:--',
      weekdayPct: 0,
      weekendPct: 0,
      topDay: '—',
      topDayShort: '—',
      hourlyMinutes: new Array(24).fill(0),
      dowMinutes: new Array(7).fill(0),
      daypartShares: { morning: 0, midday: 0, evening: 0, lateNight: 0 },
      topDevices: [],
      headlineInsight: 'Not enough human listening history recorded yet to profile Top 10 habits.',
    },
    listeners: [],
  };

  try {
    const humanFilterSql = `
      ls.source_mode = ?
      AND (? = 0 OR ls.last_seen >= ?)
      AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
      AND (
        ls.category != 'Bot / Ripper'
        AND ls.ip NOT IN (SELECT ip FROM bot_ips)
        AND LOWER(ls.user_agent) NOT LIKE '%bot%'
        AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
        AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
        AND LOWER(ls.user_agent) NOT LIKE '%spider%'
        AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
      )
    `;

    const stationTotalsRow = db.prepare(`
      SELECT
        COUNT(DISTINCT ${LISTENER_IDENTITY_SQL}) as total_human_listeners,
        COALESCE(SUM(ls.duration_seconds), 0) as total_station_seconds
      FROM listener_sessions ls
      LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
      WHERE ${humanFilterSql}
        AND ls.duration_seconds > 0
    `).get(sourceMode, since, since);

    const totalHumanListeners = Number(stationTotalsRow?.total_human_listeners) || 0;
    const totalStationDurationSeconds = Number(stationTotalsRow?.total_station_seconds) || 0;

    const topRows = db.prepare(`
      SELECT
        ${LISTENER_IDENTITY_SQL} as identity_key,
        GROUP_CONCAT(DISTINCT ls.ip) as all_ips,
        COUNT(*) as session_count,
        SUM(ls.duration_seconds) as total_duration_seconds,
        ROUND(AVG(ls.duration_seconds)) as avg_duration_seconds,
        MAX(ls.duration_seconds) as longest_session_seconds,
        MIN(ls.duration_seconds) as shortest_session_seconds,
        MIN(ls.first_seen) as first_seen,
        MAX(ls.last_seen) as last_seen,
        MAX(ls.is_active) as is_active
      FROM listener_sessions ls
      LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
      WHERE ${humanFilterSql}
      GROUP BY ${LISTENER_IDENTITY_SQL}
      HAVING SUM(ls.duration_seconds) > 0
      ORDER BY
        CASE WHEN ? = 'sessions' THEN session_count ELSE total_duration_seconds END DESC,
        CASE WHEN ? = 'sessions' THEN total_duration_seconds ELSE session_count END DESC
      LIMIT ?
    `).all(sourceMode, since, since, sortBy, sortBy, safeLimit);

    if (!topRows || topRows.length === 0) {
      return emptyResult;
    }

    const aliases = getIpAliasesMap();
    const tagGroups = getTagGroupsMap();

    // Collect every IP belonging to the Top 10 identities (including all IPs sharing a tag)
    const allTopIpsSet = new Set();
    const rowIpsMap = new Map();
    for (const r of topRows) {
      const isTagged = String(r.identity_key || '').startsWith('tag:');
      const tagIps = isTagged ? (tagGroups[r.identity_key]?.ips || []) : [];
      const rawIps = String(r.all_ips || '').split(',').map(s => s.trim()).filter(Boolean);
      const merged = Array.from(new Set([...rawIps, ...tagIps]));
      rowIpsMap.set(r.identity_key, merged);
      for (const ip of merged) allTopIpsSet.add(ip);
    }

    const allTopIps = Array.from(allTopIpsSet);
    const placeholders = allTopIps.map(() => '?').join(',');

    const allSessions = db.prepare(`
      SELECT
        ${LISTENER_IDENTITY_SQL} as identity_key,
        ls.ip,
        ls.first_seen,
        ls.last_seen,
        ls.duration_seconds,
        ls.is_active,
        ls.player,
        ls.category,
        ls.os,
        COALESCE(NULLIF(igc.city, ''), ls.city) AS city,
        COALESCE(NULLIF(NULLIF(igc.country_code, ''), 'UN'), ls.country_code) AS country_code,
        COALESCE(NULLIF(NULLIF(igc.country_name, ''), 'Unknown'), ls.country_name) AS country_name
      FROM listener_sessions ls
      LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
      LEFT JOIN ip_geo_cache igc ON ls.ip = igc.ip
      WHERE ${humanFilterSql}
        AND ls.ip IN (${placeholders})
      ORDER BY ls.first_seen ASC
    `).all(sourceMode, since, since, ...allTopIps);

    const sessionsByIdentity = new Map();
    for (const s of allSessions) {
      if (!sessionsByIdentity.has(s.identity_key)) sessionsByIdentity.set(s.identity_key, []);
      sessionsByIdentity.get(s.identity_key).push(s);
    }

    const cohortHourlyMinutes = new Array(24).fill(0);
    const cohortDowMinutes = new Array(7).fill(0);
    const cohortDaypartMinutes = { morning: 0, midday: 0, evening: 0, lateNight: 0 };
    const cohortDeviceMap = new Map();
    let cohortTotalDurationSec = 0;
    let cohortTotalSessions = 0;
    let cohortTotalActiveDays = 0;
    let cohortActiveNowCount = 0;

    const listeners = topRows.map((row, idx) => {
      const identityKey = row.identity_key;
      const isTagged = String(identityKey || '').startsWith('tag:');
      const tagInfo = isTagged ? tagGroups[identityKey] : null;
      const ipSessions = sessionsByIdentity.get(identityKey) || [];

      // Rank linked IPs by currently active first, then latest last_seen so `ip` is always the listener's current IP
      const ipLatestMap = new Map();
      for (const candidateIp of (rowIpsMap.get(identityKey) || [])) {
        ipLatestMap.set(candidateIp, { isActive: 0, lastSeen: 0 });
      }
      for (const s of ipSessions) {
        const cur = ipLatestMap.get(s.ip) || { isActive: 0, lastSeen: 0 };
        cur.isActive = Math.max(cur.isActive, Number(s.is_active) || 0);
        cur.lastSeen = Math.max(cur.lastSeen, Number(s.last_seen) || 0);
        ipLatestMap.set(s.ip, cur);
      }
      const orderedIps = Array.from(ipLatestMap.entries())
        .sort((a, b) => (b[1].isActive - a[1].isActive) || (b[1].lastSeen - a[1].lastSeen))
        .map(entry => entry[0]);
      const ip = orderedIps[0] || '';
      const friendlyName = tagInfo?.friendlyName || aliases[ip]?.friendlyName || '';
      const notes = tagInfo?.notes || aliases[ip]?.notes || '';

      const sessionCount = Number(row.session_count) || ipSessions.length || 1;
      const totalDurationSeconds = Number(row.total_duration_seconds) || 0;
      const avgDurationSeconds = Number(row.avg_duration_seconds) || Math.round(totalDurationSeconds / Math.max(1, sessionCount));
      const longestSessionSeconds = Number(row.longest_session_seconds) || 0;
      const shortestSessionSeconds = Number(row.shortest_session_seconds) || 0;
      const firstSeen = Number(row.first_seen) || 0;
      const lastSeen = Number(row.last_seen) || 0;
      const isActive = Number(row.is_active) === 1;

      const hourlyMinutes = new Array(24).fill(0);
      const dowMinutes = new Array(7).fill(0);
      const dowSessions = new Array(7).fill(0);
      const daypartMinutes = { morning: 0, midday: 0, evening: 0, lateNight: 0 };
      const activeDateSet = new Set();
      const activeDateLast7Set = new Set();
      const deviceStats = new Map();
      const durations = [];

      let latestCity = '';
      let latestCountryCode = 'UN';
      let latestCountryName = 'Unknown';
      let latestGeoTs = -1;

      for (const s of ipSessions) {
        const durSec = Math.max(1, Number(s.duration_seconds) || 0);
        durations.push(durSec);

        const sLast = Number(s.last_seen) || now;
        const sFirstRaw = Number(s.first_seen) || (sLast - durSec * 1000);
        const sStart = sFirstRaw > 0 && sFirstRaw <= sLast ? sFirstRaw : Math.max(0, sLast - durSec * 1000);
        const sEnd = Math.max(sStart + 1000, sLast);

        // Track active calendar dates and session start day-of-week
        const startDateKey = formatLocalDateKey(sStart);
        activeDateSet.add(startDateKey);
        if (sEnd >= sevenDaysAgo) activeDateLast7Set.add(formatLocalDateKey(sEnd));

        const startDate = new Date(sStart);
        const startDowMon = (startDate.getDay() + 6) % 7;
        dowSessions[startDowMon]++;

        // Distribute actual listening minutes proportionally across clock hours spanned
        const spanMs = Math.max(1000, sEnd - sStart);
        const maxWalkMs = 48 * 3600 * 1000;
        const effectiveSpanMs = Math.min(spanMs, maxWalkMs);
        const effectiveStart = sEnd - effectiveSpanMs;
        const scale = (durSec / 60) / (effectiveSpanMs / 60000);

        let cursor = effectiveStart;
        let guard = 0;
        while (cursor < sEnd && guard < 60) {
          guard++;
          const d = new Date(cursor);
          const nextHourBoundary = new Date(
            d.getFullYear(),
            d.getMonth(),
            d.getDate(),
            d.getHours() + 1,
            0,
            0,
            0
          ).getTime();
          const sliceEnd = Math.min(sEnd, Math.max(cursor + 1000, nextHourBoundary));
          const sliceMins = ((sliceEnd - cursor) / 60000) * scale;
          const h = d.getHours();
          const dowMon = (d.getDay() + 6) % 7;
          const dpKey = getDaypartKey(h);

          hourlyMinutes[h] += sliceMins;
          dowMinutes[dowMon] += sliceMins;
          daypartMinutes[dpKey] += sliceMins;

          cohortHourlyMinutes[h] += sliceMins;
          cohortDowMinutes[dowMon] += sliceMins;
          cohortDaypartMinutes[dpKey] += sliceMins;

          cursor = sliceEnd;
        }

        // Device / player loyalty tracking
        const player = (s.player || 'Audio Client').trim() || 'Audio Client';
        const os = (s.os || 'Unknown').trim() || 'Unknown';
        const category = (s.category || 'Client').trim() || 'Client';
        if (!deviceStats.has(player)) {
          deviceStats.set(player, { player, os, category, sessions: 0, durationSeconds: 0 });
        }
        const dev = deviceStats.get(player);
        dev.sessions++;
        dev.durationSeconds += durSec;

        if (!cohortDeviceMap.has(player)) {
          cohortDeviceMap.set(player, { player, category, listeners: new Set(), durationSeconds: 0 });
        }
        const cDev = cohortDeviceMap.get(player);
        cDev.listeners.add(identityKey);
        cDev.durationSeconds += durSec;

        // Pick best/latest geolocation
        const candCity = (s.city || '').trim();
        const isGoodCity = candCity && candCity !== 'Unknown' && candCity !== 'Unknown City' && !candCity.startsWith('Unresolved');
        const prevIsGoodCity = latestCity && latestCity !== 'Unknown' && latestCity !== 'Unknown City' && !latestCity.startsWith('Unresolved');
        if (sLast >= latestGeoTs && (isGoodCity || !prevIsGoodCity)) {
          latestGeoTs = sLast;
          latestCity = candCity || latestCity;
          latestCountryCode = s.country_code || latestCountryCode || 'UN';
          latestCountryName = s.country_name || latestCountryName || 'Unknown';
        }
      }

      // Median duration
      durations.sort((a, b) => a - b);
      const mid = Math.floor(durations.length / 2);
      const medianDurationSeconds = durations.length === 0
        ? avgDurationSeconds
        : (durations.length % 2 === 1 ? durations[mid] : Math.round((durations[mid - 1] + durations[mid]) / 2));

      // Inter-session gap (median hours between visits)
      const gapHoursList = [];
      for (let i = 1; i < ipSessions.length; i++) {
        const prevStart = Number(ipSessions[i - 1].first_seen) || 0;
        const currStart = Number(ipSessions[i].first_seen) || 0;
        if (currStart > prevStart) {
          gapHoursList.push((currStart - prevStart) / 3600000);
        }
      }
      gapHoursList.sort((a, b) => a - b);
      const medianGapHours = gapHoursList.length > 0
        ? Number(gapHoursList[Math.floor(gapHoursList.length / 2)].toFixed(1))
        : null;

      // Time-of-day & daypart shares
      const totalAttributedMins = hourlyMinutes.reduce((acc, v) => acc + v, 0) || 1;
      const daypartShares = {
        morning: Math.round((daypartMinutes.morning / totalAttributedMins) * 100),
        midday: Math.round((daypartMinutes.midday / totalAttributedMins) * 100),
        evening: Math.round((daypartMinutes.evening / totalAttributedMins) * 100),
        lateNight: Math.round((daypartMinutes.lateNight / totalAttributedMins) * 100),
      };
      const primaryDaypartDef = DAYPART_DEFS.reduce(
        (best, def) => (daypartMinutes[def.key] > daypartMinutes[best.key] ? def : best),
        DAYPART_DEFS[0]
      );
      const primaryDaypartPct = daypartShares[primaryDaypartDef.key] || 0;
      const win = computePreferredWindow(hourlyMinutes);

      // Day-of-week & weekday vs weekend split
      const weekdayMins = dowMinutes[0] + dowMinutes[1] + dowMinutes[2] + dowMinutes[3] + dowMinutes[4];
      const weekendMins = dowMinutes[5] + dowMinutes[6];
      const totalDowMins = weekdayMins + weekendMins || 1;
      const weekdayPct = Math.round((weekdayMins / totalDowMins) * 100);
      const weekendPct = Math.max(0, 100 - weekdayPct);

      let favDayIdx = 0;
      for (let i = 1; i < 7; i++) {
        if (dowMinutes[i] > dowMinutes[favDayIdx]) favDayIdx = i;
      }
      const favoriteDay = DAY_NAMES_MON[favDayIdx];
      const favoriteDayShort = DAY_SHORT_MON[favDayIdx];

      let scheduleRhythm = 'All-Week Regular';
      if (weekdayPct >= 75) scheduleRhythm = 'Weekday Routine';
      else if (weekendPct >= 55) scheduleRhythm = 'Weekend Listener';

      // Consistency & cadence
      const activeDays = Math.max(1, activeDateSet.size);
      const activeDaysLast7 = activeDateLast7Set.size;
      const spanDays = Math.max(1, Math.ceil((Math.max(lastSeen, firstSeen) - firstSeen) / (24 * 3600 * 1000)) + 1);
      const activeDayRatio = Math.min(1, activeDays / Math.min(spanDays, 30));
      const avgSessionsPerActiveDay = Number((sessionCount / activeDays).toFixed(1));

      let cadenceLabel = 'Steady Regular';
      if (sessionCount === 1) {
        cadenceLabel = avgDurationSeconds >= 3600 ? 'Single Marathon' : 'Single Visit';
      } else if (activeDaysLast7 >= 5 || (activeDays >= 4 && activeDayRatio >= 0.72)) {
        cadenceLabel = 'Daily Habit';
      } else if (activeDaysLast7 >= 3 || (activeDays >= 3 && activeDayRatio >= 0.4)) {
        cadenceLabel = 'Several× / Week';
      } else if (medianGapHours !== null && medianGapHours <= 18) {
        cadenceLabel = 'Multi-Daily';
      } else if (activeDays >= 2) {
        cadenceLabel = 'Weekly Ritual';
      } else {
        cadenceLabel = 'Multi-Session Day';
      }

      // Session style
      let sessionStyle = 'Steady Regular';
      if (avgDurationSeconds >= 5400) sessionStyle = 'Marathon Streamer';
      else if (avgDurationSeconds >= 1800) sessionStyle = 'Long-Form Listener';
      else if (avgDurationSeconds >= 600) sessionStyle = 'Mid-Length Sessions';
      else sessionStyle = 'Quick Drop-In';

      // Device loyalty
      const sortedDevices = Array.from(deviceStats.values()).sort((a, b) => b.durationSeconds - a.durationSeconds || b.sessions - a.sessions);
      const topDevice = sortedDevices[0] || { player: 'Audio Client', os: 'Unknown', category: 'Client', sessions: sessionCount, durationSeconds: totalDurationSeconds };
      const deviceLoyaltyPct = Math.round((topDevice.sessions / Math.max(1, sessionCount)) * 100);
      const devices = sortedDevices.slice(0, 3).map(d => ({
        player: d.player,
        os: d.os,
        category: d.category,
        sessions: d.sessions,
        sharePct: Math.round((d.sessions / Math.max(1, sessionCount)) * 100),
      }));

      // Habit Archetype persona tag
      let archetype;
      if (weekendPct >= 60 && sessionCount >= 2) {
        archetype = { emoji: '📅', label: 'Weekend Ritualist', tone: 'purple' };
      } else if (avgDurationSeconds >= 5400 && activeDays >= 3) {
        archetype = { emoji: '🎧', label: 'Marathon Devotee', tone: 'amber' };
      } else if (primaryDaypartDef.key === 'morning') {
        archetype = {
          emoji: '🌅',
          label: weekdayPct >= 70 ? 'Morning Workday Regular' : 'Morning Listener',
          tone: 'amber',
        };
      } else if (primaryDaypartDef.key === 'midday') {
        archetype = {
          emoji: '☀️',
          label: weekdayPct >= 70 ? 'Midday Work Companion' : 'Midday Streamer',
          tone: 'cyan',
        };
      } else if (primaryDaypartDef.key === 'evening') {
        archetype = { emoji: '🌆', label: 'Evening Prime Regular', tone: 'emerald' };
      } else {
        archetype = { emoji: '🌙', label: 'Late-Night Owl', tone: 'indigo' };
      }

      const stationSharePct = totalStationDurationSeconds > 0
        ? Number(((totalDurationSeconds / totalStationDurationSeconds) * 100).toFixed(1))
        : 0;

      // Natural-language habit summary sentence
      const rhythmPhrase = weekdayPct >= 75
        ? `mostly on weekdays (${weekdayPct}% Mon–Fri)`
        : (weekendPct >= 55 ? `mainly on weekends (${weekendPct}% Sat–Sun)` : `across both weekdays & weekends`);
      const peakDayPhrase = activeDays >= 2 ? `, peaking on ${favoriteDay}s` : ` (${favoriteDay})`;
      const loyaltyPhrase = deviceStats.size === 1
        ? `exclusively on ${topDevice.player}`
        : `primarily on ${topDevice.player} (${deviceLoyaltyPct}% of visits across ${deviceStats.size} devices)`;
      const habitSummary = `Tunes in during ${primaryDaypartDef.label} (${win.preferredWindow}) ${rhythmPhrase}${peakDayPhrase}. Averages ${formatDurBrief(avgDurationSeconds)}/visit across ${sessionCount} session${sessionCount === 1 ? '' : 's'} (${activeDays} active day${activeDays === 1 ? '' : 's'}), listening ${loyaltyPhrase}.`;

      cohortTotalDurationSec += totalDurationSeconds;
      cohortTotalSessions += sessionCount;
      cohortTotalActiveDays += activeDays;
      if (isActive) cohortActiveNowCount++;

      return {
        rank: idx + 1,
        identityKey,
        ip,
        ips: orderedIps,
        ipCount: orderedIps.length,
        friendlyName,
        notes,
        city: latestCity || 'Unknown',
        countryCode: latestCountryCode,
        countryName: latestCountryName,
        isActive,
        firstSeen,
        lastSeen,
        sessionCount,
        totalDurationSeconds,
        avgDurationSeconds,
        medianDurationSeconds,
        longestSessionSeconds,
        shortestSessionSeconds,
        stationSharePct,
        activeDays,
        activeDaysLast7,
        avgSessionsPerActiveDay,
        medianGapHours,
        cadenceLabel,
        sessionStyle,
        primaryDaypart: primaryDaypartDef.label,
        primaryDaypartKey: primaryDaypartDef.key,
        primaryDaypartEmoji: primaryDaypartDef.emoji,
        primaryDaypartPct,
        daypartShares,
        peakHour: win.peakHour,
        peakHourLabel: win.peakHourLabel,
        preferredWindow: win.preferredWindow,
        hourlyMinutes: hourlyMinutes.map(m => Number(m.toFixed(1))),
        dowMinutes: dowMinutes.map(m => Number(m.toFixed(1))),
        dowSessions,
        favoriteDay,
        favoriteDayShort,
        weekdayPct,
        weekendPct,
        scheduleRhythm,
        primaryPlayer: topDevice.player,
        primaryOs: topDevice.os,
        primaryCategory: topDevice.category,
        deviceLoyaltyPct,
        deviceCount: deviceStats.size,
        devices,
        archetype,
        habitSummary,
      };
    });

    // Cohort-level Top 10 summary
    const cohortCount = listeners.length;
    const cohortStationSharePct = totalStationDurationSeconds > 0
      ? Number(((cohortTotalDurationSec / totalStationDurationSeconds) * 100).toFixed(1))
      : 0;
    const cohortAvgDurationSeconds = cohortTotalSessions > 0
      ? Math.round(cohortTotalDurationSec / cohortTotalSessions)
      : 0;
    const cohortAvgSessions = Number((cohortTotalSessions / Math.max(1, cohortCount)).toFixed(1));
    const cohortAvgActiveDays = Number((cohortTotalActiveDays / Math.max(1, cohortCount)).toFixed(1));

    const cohortTotalMins = cohortHourlyMinutes.reduce((a, b) => a + b, 0) || 1;
    const cohortDaypartShares = {
      morning: Math.round((cohortDaypartMinutes.morning / cohortTotalMins) * 100),
      midday: Math.round((cohortDaypartMinutes.midday / cohortTotalMins) * 100),
      evening: Math.round((cohortDaypartMinutes.evening / cohortTotalMins) * 100),
      lateNight: Math.round((cohortDaypartMinutes.lateNight / cohortTotalMins) * 100),
    };
    const dominantDaypart = DAYPART_DEFS.reduce(
      (best, def) => (cohortDaypartMinutes[def.key] > cohortDaypartMinutes[best.key] ? def : best),
      DAYPART_DEFS[0]
    );
    const dominantDaypartPct = cohortDaypartShares[dominantDaypart.key] || 0;
    const cohortWin = computePreferredWindow(cohortHourlyMinutes);

    const cohortWeekdayMins = cohortDowMinutes.slice(0, 5).reduce((a, b) => a + b, 0);
    const cohortWeekendMins = cohortDowMinutes[5] + cohortDowMinutes[6];
    const cohortDowTotal = cohortWeekdayMins + cohortWeekendMins || 1;
    const cohortWeekdayPct = Math.round((cohortWeekdayMins / cohortDowTotal) * 100);
    const cohortWeekendPct = Math.max(0, 100 - cohortWeekdayPct);

    let cohortTopDayIdx = 0;
    for (let i = 1; i < 7; i++) {
      if (cohortDowMinutes[i] > cohortDowMinutes[cohortTopDayIdx]) cohortTopDayIdx = i;
    }

    const topDevices = Array.from(cohortDeviceMap.values())
      .map(d => ({
        player: d.player,
        category: d.category,
        listenerCount: d.listeners.size,
        durationSeconds: Math.round(d.durationSeconds),
        sharePct: cohortTotalDurationSec > 0 ? Math.round((d.durationSeconds / cohortTotalDurationSec) * 100) : 0,
      }))
      .sort((a, b) => b.durationSeconds - a.durationSeconds)
      .slice(0, 4);

    const topDeviceLead = topDevices[0]?.player || 'Audio Client';
    const cohortRhythmDesc = cohortWeekdayPct >= 70
      ? `skewing strongly toward weekdays (${cohortWeekdayPct}% Mon–Fri)`
      : (cohortWeekendPct >= 50 ? `leaning heavily into weekends (${cohortWeekendPct}% Sat–Sun)` : `spread steadily across weekdays (${cohortWeekdayPct}%) and weekends (${cohortWeekendPct}%)`);

    const headlineInsight = `Your Top ${cohortCount} listeners generate ${cohortStationSharePct}% of all station listening hours (${formatDurBrief(cohortTotalDurationSec)}), tuning in most heavily during ${dominantDaypart.label} (${cohortWin.preferredWindow}) and ${cohortRhythmDesc}. Top platform: ${topDeviceLead}.`;

    return {
      limit: safeLimit,
      sortBy,
      rangeMinutes,
      cohort: {
        count: cohortCount,
        totalHumanListeners,
        totalDurationSeconds: cohortTotalDurationSec,
        totalStationDurationSeconds,
        stationSharePct: cohortStationSharePct,
        avgDurationSeconds: cohortAvgDurationSeconds,
        avgSessionsPerListener: cohortAvgSessions,
        avgActiveDays: cohortAvgActiveDays,
        activeNowCount: cohortActiveNowCount,
        dominantDaypart,
        dominantDaypartPct,
        peakHour: cohortWin.peakHour,
        peakHourLabel: cohortWin.peakHourLabel,
        preferredWindow: cohortWin.preferredWindow,
        weekdayPct: cohortWeekdayPct,
        weekendPct: cohortWeekendPct,
        topDay: DAY_NAMES_MON[cohortTopDayIdx],
        topDayShort: DAY_SHORT_MON[cohortTopDayIdx],
        hourlyMinutes: cohortHourlyMinutes.map(m => Number(m.toFixed(1))),
        dowMinutes: cohortDowMinutes.map(m => Number(m.toFixed(1))),
        daypartShares: cohortDaypartShares,
        topDevices,
        headlineInsight,
      },
      listeners,
    };
  } catch (err) {
    console.error('Error computing Top 10 listener habit summary:', err);
    return emptyResult;
  }
}

/**
 * Computes Program Director Rotation & Growth Intelligence for the Overview Command Center:
 * - Reconstructs every track spin from SQLite snapshots (start->end human listener delta, hold rate, separation)
 * - Combines unique human drop-offs (Station Admin & bots excluded) + session bounce/stay stats
 * - Produces 4 Decision KPIs, Actionable Rotation Brief, Songs & Artists Promote/Cut Scorecards,
 *   4-Daypart Clock Health, and Recent Spins Impact Ledger.
 */
function getOverviewRotationIntelligence(rangeMinutes = 1440, sourceMode = 'live', excludeBots = true) {
  const safeRange = rangeMinutes === 10080 ? 10080 : (rangeMinutes === 0 ? 0 : 1440);
  const mode = sourceMode === 'imported' ? 'live' : (sourceMode || 'live');
  const excludeFlag = excludeBots ? 1 : 0;
  const now = Date.now();
  const since = safeRange > 0 ? now - safeRange * 60 * 1000 : 0;

  const DAYPART_DEFS = [
    { key: 'morning', label: 'Morning Drive', shortLabel: 'Morning', emoji: '🌅', hoursLabel: '06:00–11:00' },
    { key: 'midday', label: 'Midday / Work', shortLabel: 'Midday', emoji: '☀️', hoursLabel: '11:00–17:00' },
    { key: 'evening', label: 'Evening Prime', shortLabel: 'Evening', emoji: '🌆', hoursLabel: '17:00–23:00' },
    { key: 'lateNight', label: 'Late Night', shortLabel: 'Late Night', emoji: '🌙', hoursLabel: '23:00–06:00' },
  ];

  const getDaypartKey = (ts) => {
    const h = new Date(ts).getHours();
    if (h >= 6 && h < 11) return 'morning';
    if (h >= 11 && h < 17) return 'midday';
    if (h >= 17 && h < 23) return 'evening';
    return 'lateNight';
  };

  const decodeTrackTitle = (raw) => {
    if (!raw) return '';
    return String(raw)
      .replace(/&amp;/gi, '&')
      .replace(/&#0*39;|&apos;/gi, "'")
      .replace(/&quot;/gi, '"')
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .trim();
  };

  const parseArtistFromTrack = (track) => {
    const clean = decodeTrackTitle(track);
    const sepMatch = clean.match(/^(.+?)\s+[-–—]\s+(.+)$/);
    if (sepMatch && sepMatch[1]) {
      const a = sepMatch[1].trim();
      if (a.length >= 2 && a.length <= 64) return a;
    }
    return '';
  };

  const formatStayBrief = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return `${s}s`;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
    return `${m}m`;
  };

  const formatExitClock = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${m}:${String(r).padStart(2, '0')}`;
  };

  const emptyDayparts = DAYPART_DEFS.map(d => ({
    ...d,
    avgListeners: 0,
    peakListeners: 0,
    sessions: 0,
    uniqueListeners: 0,
    bounceRatePct: 0,
    avgStaySec: 0,
    medianStaySec: 0,
    spins: 0,
    healthStatus: 'quiet',
    topTrack: null,
    worstTrack: null,
  }));

  const emptyPulse = {
    uniqueListeners: 0,
    newListeners: 0,
    returningListeners: 0,
    peakConcurrent: 0,
    peakConcurrentTs: 0,
    avgConcurrent: 0,
    activeSessionsNow: 0,
    totalConnections: 0,
    totalTlhHours: 0,
    connectionsPerListener: 0,
    dropIns: 0,
    firstTimeDropIns: 0,
    returningDropIns: 0,
    peakDropInLabel: '--',
    peakDropInCount: 0,
    dropOuts: 0,
    earlyDropOuts: 0,
    naturalExits: 0,
    earlyDropOutRatePct: 0,
    netFlow: 0,
    topExitTrack: '',
    deltas: {
      listenersPct: null,
      connectionsPct: null,
      tlhPct: null,
      dropInsPct: null,
      dropOutsPct: null,
    },
    bucketUnit: safeRange === 10080 ? 'day' : 'hour',
    flowSeries: [],
  };

  const emptyResult = {
    rangeMinutes: safeRange,
    sourceMode: mode,
    excludeBots: Boolean(excludeBots),
    pulse: emptyPulse,
    kpis: {
      hookRatePct: 0,
      newHookRatePct: 0,
      hookedSessions: 0,
      bouncedSessions: 0,
      totalSessions: 0,
      medianStaySec: 0,
      avgStaySec: 0,
      returnRatePct: 0,
      uniqueListeners: 0,
      rotationHealthScore: 0,
      totalSpins: 0,
      crowdBuilderSpins: 0,
      heldSpins: 0,
      tuneOutSpins: 0,
      avgNetDeltaPerSpin: 0,
      biggestGrowthLever: null,
      deltas: {
        hookRateDeltaPct: null,
        prevHookRatePct: null,
        medianStayDeltaPct: null,
        prevMedianStaySec: null,
        avgStayDeltaPct: null,
        prevAvgStaySec: null,
        rotationHealthDeltaPct: null,
        prevRotationHealthScore: null,
        growthLeverBounceDeltaPct: null,
        prevGrowthLeverBouncePct: null,
      },
    },
    recommendations: [],
    scorecard: {
      promoteSongs: [],
      cutSongs: [],
      promoteArtists: [],
      cutArtists: [],
      burnoutAlerts: [],
    },
    dayparts: emptyDayparts,
    recentSpins: [],
  };

  try {
    // 1. Build ignored/placeholder track set
    const ignoredSet = new Set(BUILTIN_IGNORED_TRACKS.map(t => t.toLowerCase().trim()));
    try {
      const customIgnored = db.prepare('SELECT track FROM ignored_detractor_tracks').all();
      for (const r of customIgnored) {
        if (r.track) ignoredSet.add(decodeTrackTitle(r.track).toLowerCase());
      }
    } catch (_) {}

    const isValidSongTrack = (raw) => {
      const clean = decodeTrackTitle(raw);
      if (!clean || clean.length < 3) return false;
      const low = clean.toLowerCase();
      if (low.startsWith('/')) return false;
      if (ignoredSet.has(low)) return false;
      return true;
    };

    // 2. Fetch snapshots to reconstruct track spins & daypart concurrency
    const snapCountCol = excludeBots ? 'COALESCE(human_count, listener_count)' : 'listener_count';
    const snapRows = db.prepare(`
      SELECT
        ts,
        ${snapCountCol} as listeners,
        current_track
      FROM snapshots
      WHERE source_mode = ?
        AND (? = 0 OR ts >= ?)
      ORDER BY ts ASC
    `).all(mode, since, since);

    const daypartSnapStats = {};
    for (const d of DAYPART_DEFS) {
      daypartSnapStats[d.key] = { sumListeners: 0, samples: 0, peakListeners: 0 };
    }

    const spins = [];
    let currentSpin = null;
    const MAX_GAP_MS = 10 * 60 * 1000;

    for (const s of snapRows) {
      const ts = Number(s.ts) || 0;
      const listeners = Math.max(0, Number(s.listeners) || 0);
      const dpKey = getDaypartKey(ts);
      const dpStat = daypartSnapStats[dpKey];
      dpStat.sumListeners += listeners;
      dpStat.samples++;
      if (listeners > dpStat.peakListeners) dpStat.peakListeners = listeners;

      const cleanTrack = decodeTrackTitle(s.current_track);
      const valid = isValidSongTrack(cleanTrack);
      const normTrack = cleanTrack.toLowerCase();

      if (!valid) {
        if (currentSpin) {
          spins.push(currentSpin);
          currentSpin = null;
        }
        continue;
      }

      if (
        currentSpin &&
        currentSpin.normTrack === normTrack &&
        ts - currentSpin.endTs <= MAX_GAP_MS
      ) {
        currentSpin.endTs = ts;
        currentSpin.endListeners = listeners;
        currentSpin.peakListeners = Math.max(currentSpin.peakListeners, listeners);
        currentSpin.minListeners = Math.min(currentSpin.minListeners, listeners);
        currentSpin.samples++;
      } else {
        if (currentSpin) spins.push(currentSpin);
        currentSpin = {
          track: cleanTrack,
          normTrack,
          artist: parseArtistFromTrack(cleanTrack),
          startTs: ts,
          endTs: ts,
          startListeners: listeners,
          endListeners: listeners,
          peakListeners: listeners,
          minListeners: listeners,
          samples: 1,
          daypartKey: dpKey,
          joins: 0,
          drops: 0,
          isLive: false,
        };
      }
    }
    if (currentSpin) {
      currentSpin.isLive = now - currentSpin.endTs <= 90 * 1000;
      spins.push(currentSpin);
    }

    // Filter out tiny 1-sample glitches unless it's currently live or has meaningful spacing
    const validSpins = spins
      .map((sp, idx) => {
        const nextSpin = spins[idx + 1];
        const inferredDurationSec = sp.endTs > sp.startTs
          ? Math.round((sp.endTs - sp.startTs) / 1000)
          : (nextSpin && nextSpin.startTs - sp.startTs <= 8 * 60 * 1000
              ? Math.round((nextSpin.startTs - sp.startTs) / 1000)
              : 180);
        const netDelta = sp.endListeners - sp.startListeners;
        return {
          ...sp,
          durationSec: Math.max(10, inferredDurationSec),
          netDelta,
        };
      })
      .filter(sp => sp.samples >= 2 || sp.isLive || sp.durationSec >= 30);

    // 3. Query listener sessions in the same window (merged by tag identity)
    const customBotRules = excludeBots ? getBotUserAgents() : [];
    const filterSessionsByBots = (rows) => {
      if (!excludeBots) return rows;
      return rows.filter(s => {
        const p = parseUserAgent(s.user_agent);
        if (p.isRipper || p.category === 'Bot / Ripper') return false;
        if (customBotRules.length > 0 && matchesCustomBotUa(s.user_agent, p.player || s.player, customBotRules)) return false;
        return true;
      });
    };

    const rawSessionRows = db.prepare(`
      SELECT
        ${LISTENER_IDENTITY_SQL} as identity_key,
        ls.ip,
        ls.user_agent,
        ls.player,
        ls.first_seen,
        ls.last_seen,
        ls.duration_seconds,
        ls.is_active,
        ls.last_track,
        ls.last_track_progress_sec
      FROM listener_sessions ls
      LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
      WHERE ls.source_mode = ?
        AND (? = 0 OR ls.last_seen >= ?)
        AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
        AND (? = 0 OR (
          ls.category != 'Bot / Ripper'
          AND ls.ip NOT IN (SELECT ip FROM bot_ips)
          AND LOWER(ls.user_agent) NOT LIKE '%bot%'
          AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
          AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
          AND LOWER(ls.user_agent) NOT LIKE '%spider%'
          AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
        ))
        AND ls.duration_seconds >= 15
    `).all(mode, since, since, excludeFlag);
    const sessionRows = filterSessionsByBots(rawSessionRows);

    // 3b. Audience Volume & Flow Pulse (current window + previous window deltas + 24h/7d flow buckets)
    const firstEverMap = new Map();
    try {
      const firstRows = db.prepare(`
        SELECT ${LISTENER_IDENTITY_SQL} as identity_key, MIN(ls.first_seen) as first_ever
        FROM listener_sessions ls
        LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
        WHERE ls.source_mode = ?
          AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
        GROUP BY identity_key
      `).all(mode);
      for (const r of firstRows) {
        if (r.identity_key) firstEverMap.set(r.identity_key, Number(r.first_ever) || 0);
      }
    } catch (_) {}

    const prevSince = safeRange > 0 ? since - safeRange * 60 * 1000 : 0;
    let prevSessionRows = [];
    if (safeRange > 0) {
      const rawPrevRows = db.prepare(`
        SELECT
          ${LISTENER_IDENTITY_SQL} as identity_key,
          ls.ip,
          ls.user_agent,
          ls.player,
          ls.first_seen,
          ls.last_seen,
          ls.duration_seconds,
          ls.is_active
        FROM listener_sessions ls
        LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
        WHERE ls.source_mode = ?
          AND ls.last_seen >= ?
          AND ls.last_seen < ?
          AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
          AND (? = 0 OR (
            ls.category != 'Bot / Ripper'
            AND ls.ip NOT IN (SELECT ip FROM bot_ips)
            AND LOWER(ls.user_agent) NOT LIKE '%bot%'
            AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
            AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
            AND LOWER(ls.user_agent) NOT LIKE '%spider%'
            AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
          ))
          AND ls.duration_seconds >= 15
      `).all(mode, prevSince, since, excludeFlag);
      prevSessionRows = filterSessionsByBots(rawPrevRows);
    }

    // Build chronological flow buckets (24 hourly buckets for 24h, 7 daily buckets for 7d)
    const is7dMode = safeRange === 10080;
    const flowBuckets = [];
    if (is7dMode) {
      const dayNames = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
      const todayStart = new Date(now);
      todayStart.setHours(0, 0, 0, 0);
      for (let i = 6; i >= 0; i--) {
        const d = new Date(todayStart.getTime() - i * 24 * 3600 * 1000);
        const startTs = d.getTime();
        const endTs = startTs + 24 * 3600 * 1000;
        const dd = String(d.getDate()).padStart(2, '0');
        flowBuckets.push({
          label: `${dayNames[d.getDay()]} ${dd}`,
          shortLabel: dayNames[d.getDay()],
          startTs,
          endTs,
          dropIns: 0,
          earlyDropOuts: 0,
          naturalExits: 0,
          totalDropOuts: 0,
          peakListeners: 0,
          netFlow: 0,
        });
      }
    } else {
      const curHourStart = new Date(now);
      curHourStart.setMinutes(0, 0, 0);
      for (let i = 23; i >= 0; i--) {
        const startTs = curHourStart.getTime() - i * 3600 * 1000;
        const endTs = startTs + 3600 * 1000;
        const h = new Date(startTs).getHours();
        const hh = String(h).padStart(2, '0');
        flowBuckets.push({
          label: `${hh}:00`,
          shortLabel: `${hh}h`,
          startTs,
          endTs,
          dropIns: 0,
          earlyDropOuts: 0,
          naturalExits: 0,
          totalDropOuts: 0,
          peakListeners: 0,
          netFlow: 0,
        });
      }
    }

    const findFlowBucket = (ts) => {
      for (let i = flowBuckets.length - 1; i >= 0; i--) {
        if (ts >= flowBuckets[i].startTs && ts < flowBuckets[i].endTs) return flowBuckets[i];
      }
      return null;
    };

    let peakConcurrent = 0;
    let peakConcurrentTs = 0;
    let sumSnapListeners = 0;
    for (const sr of snapRows) {
      const ts = Number(sr.ts) || 0;
      const cnt = Math.max(0, Number(sr.listeners) || 0);
      sumSnapListeners += cnt;
      if (cnt > peakConcurrent) {
        peakConcurrent = cnt;
        peakConcurrentTs = ts;
      }
      const fb = findFlowBucket(ts);
      if (fb && cnt > fb.peakListeners) fb.peakListeners = cnt;
    }
    const avgConcurrent = snapRows.length > 0 ? Number((sumSnapListeners / snapRows.length).toFixed(1)) : 0;

    const currentIdentities = new Set();
    const newIdentitySet = new Set();
    const returningIdentitySet = new Set();
    let totalPulseSec = 0;
    let activeSessionsNow = 0;
    let dropIns = 0;
    let firstTimeDropIns = 0;
    let returningDropIns = 0;
    let dropOuts = 0;
    let earlyDropOuts = 0;
    let naturalExits = 0;
    const pulseExitTrackMap = new Map();

    for (const s of sessionRows) {
      const dur = Math.max(15, Number(s.duration_seconds) || 0);
      const startTs = Number(s.first_seen) || (Number(s.last_seen) - dur * 1000);
      const endTs = Number(s.last_seen) || now;
      totalPulseSec += dur;
      currentIdentities.add(s.identity_key);
      const firstEver = firstEverMap.get(s.identity_key) || startTs;
      const isNewListener = safeRange > 0 ? firstEver >= since : false;
      if (isNewListener) newIdentitySet.add(s.identity_key);
      else returningIdentitySet.add(s.identity_key);

      if (Number(s.is_active) === 1) activeSessionsNow++;

      // Count as Drop-In if session started inside the window (or all sessions if All-Time)
      if (safeRange === 0 || startTs >= since) {
        dropIns++;
        if (isNewListener) firstTimeDropIns++;
        else returningDropIns++;
        const inBucket = findFlowBucket(startTs);
        if (inBucket) inBucket.dropIns++;
      }

      // Count as Drop-Out if session ended inside the window
      if (Number(s.is_active) === 0 && (safeRange === 0 || endTs >= since)) {
        dropOuts++;
        const isEarly = dur < 300;
        if (isEarly) earlyDropOuts++;
        else naturalExits++;
        const outBucket = findFlowBucket(endTs);
        if (outBucket) {
          if (isEarly) outBucket.earlyDropOuts++;
          else outBucket.naturalExits++;
          outBucket.totalDropOuts++;
        }
        const cleanExit = decodeTrackTitle(s.last_track);
        if (isValidSongTrack(cleanExit)) {
          const norm = cleanExit.toLowerCase();
          if (!pulseExitTrackMap.has(norm)) {
            pulseExitTrackMap.set(norm, { track: cleanExit, count: 0, earlyCount: 0 });
          }
          const e = pulseExitTrackMap.get(norm);
          e.count++;
          if (isEarly) e.earlyCount++;
        }
      }
    }

    let peakDropInLabel = '--';
    let peakDropInCount = 0;
    for (const b of flowBuckets) {
      b.netFlow = b.dropIns - b.totalDropOuts;
      if (b.dropIns > peakDropInCount) {
        peakDropInCount = b.dropIns;
        peakDropInLabel = b.label;
      }
    }

    // Previous period totals for deltas
    const prevIdentities = new Set();
    let prevTotalSec = 0;
    let prevDropIns = 0;
    let prevDropOuts = 0;
    for (const ps of prevSessionRows) {
      const dur = Math.max(15, Number(ps.duration_seconds) || 0);
      const startTs = Number(ps.first_seen) || (Number(ps.last_seen) - dur * 1000);
      const endTs = Number(ps.last_seen) || prevSince;
      prevIdentities.add(ps.identity_key);
      prevTotalSec += dur;
      if (startTs >= prevSince && startTs < since) prevDropIns++;
      if (Number(ps.is_active) === 0 && endTs >= prevSince && endTs < since) prevDropOuts++;
    }

    const calcDeltaPct = (curr, prev) => {
      if (!prev || prev <= 0) return null;
      return Math.round(((curr - prev) / prev) * 100);
    };

    const topPulseExit = Array.from(pulseExitTrackMap.values())
      .sort((a, b) => b.earlyCount - a.earlyCount || b.count - a.count)[0];

    const totalTlhHours = Number((totalPulseSec / 3600).toFixed(1));
    const pulseUniqueListeners = currentIdentities.size;
    const totalConnections = sessionRows.length;
    const pulse = {
      uniqueListeners: pulseUniqueListeners,
      newListeners: newIdentitySet.size,
      returningListeners: returningIdentitySet.size,
      peakConcurrent: Math.max(peakConcurrent, activeSessionsNow),
      peakConcurrentTs,
      avgConcurrent,
      activeSessionsNow,
      totalConnections,
      totalTlhHours,
      connectionsPerListener: pulseUniqueListeners > 0 ? Number((totalConnections / pulseUniqueListeners).toFixed(1)) : 0,
      dropIns,
      firstTimeDropIns,
      returningDropIns,
      peakDropInLabel,
      peakDropInCount,
      dropOuts,
      earlyDropOuts,
      naturalExits,
      earlyDropOutRatePct: dropOuts > 0 ? Math.round((earlyDropOuts / dropOuts) * 100) : 0,
      netFlow: dropIns - dropOuts,
      topExitTrack: topPulseExit ? topPulseExit.track : '',
      deltas: {
        listenersPct: calcDeltaPct(pulseUniqueListeners, prevIdentities.size),
        connectionsPct: calcDeltaPct(totalConnections, prevSessionRows.length),
        tlhPct: calcDeltaPct(totalPulseSec, prevTotalSec),
        dropInsPct: calcDeltaPct(dropIns, prevDropIns),
        dropOutsPct: calcDeltaPct(dropOuts, prevDropOuts),
      },
      bucketUnit: is7dMode ? 'day' : 'hour',
      flowSeries: flowBuckets,
    };

    const daypartSessions = {};
    for (const d of DAYPART_DEFS) {
      daypartSessions[d.key] = {
        sessions: 0,
        bounces: 0,
        durations: [],
        identities: new Set(),
        dropsByTrack: new Map(),
      };
    }

    const allDurations = [];
    const identitySessionCounts = new Map();
    let hookedSessions = 0;
    let bouncedSessions = 0;

    for (const s of sessionRows) {
      const dur = Math.max(15, Number(s.duration_seconds) || 0);
      const startTs = Number(s.first_seen) || (Number(s.last_seen) - dur * 1000);
      const endTs = Number(s.last_seen) || now;
      const dpKey = getDaypartKey(startTs);
      const dp = daypartSessions[dpKey];

      allDurations.push(dur);
      if (dur >= 300) hookedSessions++;
      else bouncedSessions++;

      identitySessionCounts.set(s.identity_key, (identitySessionCounts.get(s.identity_key) || 0) + 1);

      dp.sessions++;
      dp.durations.push(dur);
      dp.identities.add(s.identity_key);
      if (dur < 300) dp.bounces++;

      // Attribute session join / drop into matching spin window
      for (let i = validSpins.length - 1; i >= 0; i--) {
        const sp = validSpins[i];
        const spEnd = sp.endTs + 20000;
        if (startTs >= sp.startTs - 15000 && startTs <= spEnd) {
          sp.joins++;
          break;
        }
        if (sp.startTs < startTs - 10 * 60 * 1000) break;
      }

      if (Number(s.is_active) === 0) {
        const dropTrackClean = decodeTrackTitle(s.last_track);
        if (isValidSongTrack(dropTrackClean)) {
          const dropDpKey = getDaypartKey(endTs);
          const dropMap = daypartSessions[dropDpKey].dropsByTrack;
          const normT = dropTrackClean.toLowerCase();
          if (!dropMap.has(normT)) {
            dropMap.set(normT, { track: dropTrackClean, identities: new Set(), exitSecs: [] });
          }
          const dEntry = dropMap.get(normT);
          dEntry.identities.add(s.identity_key);
          if (Number(s.last_track_progress_sec) > 0) {
            dEntry.exitSecs.push(Number(s.last_track_progress_sec));
          }

          for (let i = validSpins.length - 1; i >= 0; i--) {
            const sp = validSpins[i];
            if (endTs >= sp.startTs - 15000 && endTs <= sp.endTs + 30000) {
              sp.drops++;
              break;
            }
            if (sp.startTs < endTs - 10 * 60 * 1000) break;
          }
        }
      }
    }

    const totalSessions = sessionRows.length;
    const hookRatePct = totalSessions > 0 ? Math.round((hookedSessions / totalSessions) * 100) : 0;

    allDurations.sort((a, b) => a - b);
    const medianStaySec = allDurations.length > 0
      ? allDurations[Math.floor(allDurations.length / 2)]
      : 0;
    const avgStaySec = allDurations.length > 0
      ? Math.round(allDurations.reduce((a, b) => a + b, 0) / allDurations.length)
      : 0;

    const retentionSummary = getNewListenerRetentionSummary(safeRange, mode);
    const uniqueListeners = Math.max(identitySessionCounts.size, retentionSummary.totalUnique || 0);
    const returnRatePct = retentionSummary.returnRate || 0;
    const newHookRatePct = retentionSummary.attractionRate || hookRatePct;

    // 4. Get Detractor Songs (unique human listener drop-offs)
    const detractorSongs = getDetractorSongs(safeRange, mode, true, 40);
    const detractorByNorm = new Map();
    for (const ds of detractorSongs) {
      const clean = decodeTrackTitle(ds.track);
      detractorByNorm.set(clean.toLowerCase(), { ...ds, track: clean });
    }

    // 5. Aggregate per-song, per-artist, and per-daypart spin performance
    const songStatsMap = new Map();
    const artistStatsMap = new Map();
    const daypartTrackMap = {};
    for (const d of DAYPART_DEFS) daypartTrackMap[d.key] = new Map();

    let crowdBuilderSpins = 0;
    let heldSpins = 0;
    let tuneOutSpins = 0;
    let sumNetDelta = 0;

    for (const sp of validSpins) {
      sumNetDelta += sp.netDelta;
      if (sp.netDelta > 0) crowdBuilderSpins++;
      else if (sp.netDelta === 0) heldSpins++;
      else tuneOutSpins++;

      // Song stats
      if (!songStatsMap.has(sp.normTrack)) {
        songStatsMap.set(sp.normTrack, {
          track: sp.track,
          normTrack: sp.normTrack,
          artist: sp.artist,
          spins: 0,
          totalNetDelta: 0,
          heldCount: 0,
          gainedCount: 0,
          lostCount: 0,
          sumStartListeners: 0,
          sumEndListeners: 0,
          spinTimestamps: [],
          lastPlayedTs: 0,
          totalJoins: 0,
          totalDropsInSpin: 0,
        });
      }
      const st = songStatsMap.get(sp.normTrack);
      st.spins++;
      st.totalNetDelta += sp.netDelta;
      if (sp.netDelta >= 0) st.heldCount++;
      if (sp.netDelta > 0) st.gainedCount++;
      if (sp.netDelta < 0) st.lostCount++;
      st.sumStartListeners += sp.startListeners;
      st.sumEndListeners += sp.endListeners;
      st.spinTimestamps.push(sp.startTs);
      st.lastPlayedTs = Math.max(st.lastPlayedTs, sp.endTs);
      st.totalJoins += sp.joins;
      st.totalDropsInSpin += sp.drops;

      // Daypart track map
      const dpTMap = daypartTrackMap[sp.daypartKey];
      if (!dpTMap.has(sp.normTrack)) {
        dpTMap.set(sp.normTrack, { track: sp.track, spins: 0, totalNetDelta: 0, heldCount: 0, sumStart: 0 });
      }
      const dpT = dpTMap.get(sp.normTrack);
      dpT.spins++;
      dpT.totalNetDelta += sp.netDelta;
      if (sp.netDelta >= 0) dpT.heldCount++;
      dpT.sumStart += sp.startListeners;

      // Artist stats
      if (sp.artist) {
        const aNorm = sp.artist.toLowerCase();
        if (!artistStatsMap.has(aNorm)) {
          artistStatsMap.set(aNorm, {
            artist: sp.artist,
            normArtist: aNorm,
            tracks: new Set(),
            spins: 0,
            totalNetDelta: 0,
            heldCount: 0,
            lostCount: 0,
            sumStartListeners: 0,
            uniqueDrops: 0,
            earlyDrops30s: 0,
            spinTimestamps: [],
            lastPlayedTs: 0,
          });
        }
        const ast = artistStatsMap.get(aNorm);
        ast.tracks.add(sp.track);
        ast.spins++;
        ast.totalNetDelta += sp.netDelta;
        if (sp.netDelta >= 0) ast.heldCount++;
        if (sp.netDelta < 0) ast.lostCount++;
        ast.sumStartListeners += sp.startListeners;
        ast.spinTimestamps.push(sp.startTs);
        ast.lastPlayedTs = Math.max(ast.lastPlayedTs, sp.endTs);
      }
    }

    // Merge detractor drop-off data into songStatsMap & artistStatsMap (even for tracks with drops whose spins aged out)
    for (const [normT, ds] of detractorByNorm.entries()) {
      if (!songStatsMap.has(normT)) {
        songStatsMap.set(normT, {
          track: ds.track,
          normTrack: normT,
          artist: parseArtistFromTrack(ds.track),
          spins: 1,
          totalNetDelta: -Number(ds.uniqueIps || 0),
          heldCount: 0,
          gainedCount: 0,
          lostCount: 1,
          sumStartListeners: Number(ds.uniqueIps || 1),
          sumEndListeners: 0,
          spinTimestamps: [Number(ds.lastDropTs) || now],
          lastPlayedTs: Number(ds.lastDropTs) || now,
          totalJoins: 0,
          totalDropsInSpin: Number(ds.uniqueIps || 0),
        });
      }
      const st = songStatsMap.get(normT);
      st.uniqueDrops = Number(ds.uniqueIps || 0);
      st.earlyDrops30s = Number(ds.earlyDropoffs30s || 0);
      st.midDrops2m = Number(ds.midDropoffs2m || 0);
      st.avgExitSec = Number(ds.avgPlaytimeWhenLeftSec || 0);
      st.avgStayBeforeLeaveSec = Number(ds.avgStationStaySec || 0);
      st.droppedListeners = Array.isArray(ds.droppedListeners) ? ds.droppedListeners : [];

      if (st.artist) {
        const aNorm = st.artist.toLowerCase();
        if (!artistStatsMap.has(aNorm)) {
          artistStatsMap.set(aNorm, {
            artist: st.artist,
            normArtist: aNorm,
            tracks: new Set([st.track]),
            spins: 1,
            totalNetDelta: -Number(ds.uniqueIps || 0),
            heldCount: 0,
            lostCount: 1,
            sumStartListeners: Number(ds.uniqueIps || 1),
            uniqueDrops: 0,
            earlyDrops30s: 0,
            spinTimestamps: [Number(ds.lastDropTs) || now],
            lastPlayedTs: Number(ds.lastDropTs) || now,
          });
        }
        const ast = artistStatsMap.get(aNorm);
        ast.uniqueDrops += Number(ds.uniqueIps || 0);
        ast.earlyDrops30s += Number(ds.earlyDropoffs30s || 0);
      }
    }

    const computeMinGapMinutes = (timestamps) => {
      if (!timestamps || timestamps.length < 2) return null;
      const sorted = [...timestamps].sort((a, b) => a - b);
      let minGap = Infinity;
      for (let i = 1; i < sorted.length; i++) {
        const gapMin = Math.round((sorted[i] - sorted[i - 1]) / 60000);
        if (gapMin >= 5 && gapMin < minGap) minGap = gapMin;
      }
      return Number.isFinite(minGap) ? minGap : null;
    };

    const songEntries = Array.from(songStatsMap.values()).map(st => {
      const uniqueDrops = Number(st.uniqueDrops || 0);
      const holdRatePct = st.spins > 0 ? Math.round((st.heldCount / st.spins) * 100) : 0;
      const avgStartListeners = st.spins > 0 ? Number((st.sumStartListeners / st.spins).toFixed(1)) : 0;
      const avgEndListeners = st.spins > 0 ? Number((st.sumEndListeners / st.spins).toFixed(1)) : 0;
      const minGapMinutes = computeMinGapMinutes(st.spinTimestamps);
      const spinsPerDay = safeRange > 0 ? Number((st.spins / Math.max(1, safeRange / 1440)).toFixed(1)) : st.spins;
      const burnout = Boolean(
        (st.spins >= 3 && minGapMinutes !== null && minGapMinutes <= 180) ||
        (spinsPerDay >= 3 && (uniqueDrops >= 1 || st.totalNetDelta < 0))
      );

      return {
        track: st.track,
        artist: st.artist,
        spins: st.spins,
        totalNetDelta: st.totalNetDelta,
        avgNetDelta: Number((st.totalNetDelta / Math.max(1, st.spins)).toFixed(2)),
        holdRatePct,
        uniqueDrops,
        earlyDrops30s: Number(st.earlyDrops30s || 0),
        avgExitSec: Number(st.avgExitSec || 0),
        avgStartListeners,
        avgEndListeners,
        minGapMinutes,
        spinsPerDay,
        burnout,
        lastPlayedTs: st.lastPlayedTs,
        droppedListeners: st.droppedListeners || [],
      };
    });

    // Cut / Demote Songs: actual tune-out killers (net negative listeners, 2+ unique exits, or early <30s exits / non-growing drop)
    const cutSongs = songEntries
      .filter(s =>
        s.totalNetDelta < 0 ||
        s.uniqueDrops >= 2 ||
        (s.uniqueDrops >= 1 && (s.totalNetDelta <= 0 || s.earlyDrops30s >= 1))
      )
      .sort((a, b) => {
        const killA = a.uniqueDrops * 4 + a.earlyDrops30s * 2 + Math.max(0, -a.totalNetDelta) * 2.5;
        const killB = b.uniqueDrops * 4 + b.earlyDrops30s * 2 + Math.max(0, -b.totalNetDelta) * 2.5;
        return killB - killA || b.uniqueDrops - a.uniqueDrops;
      })
      .slice(0, 6);

    const cutSongSet = new Set(cutSongs.map(s => s.track.toLowerCase()));

    // Promote Songs: positive net delta OR high hold rate with zero drops & active listeners (never overlapping with Cut)
    const promoteSongs = songEntries
      .filter(s =>
        !cutSongSet.has(s.track.toLowerCase()) &&
        (s.totalNetDelta > 0 || (s.holdRatePct >= 80 && s.uniqueDrops === 0 && s.avgStartListeners > 0))
      )
      .sort((a, b) => {
        const scoreA = a.totalNetDelta * 3 + (a.holdRatePct / 20) + Math.min(a.spins, 5) * 0.8 - a.uniqueDrops * 4;
        const scoreB = b.totalNetDelta * 3 + (b.holdRatePct / 20) + Math.min(b.spins, 5) * 0.8 - b.uniqueDrops * 4;
        return scoreB - scoreA || b.spins - a.spins;
      })
      .slice(0, 6);

    // Artist Scorecard
    const artistEntries = Array.from(artistStatsMap.values()).map(ast => {
      const holdRatePct = ast.spins > 0 ? Math.round((ast.heldCount / ast.spins) * 100) : 0;
      const minGapMinutes = computeMinGapMinutes(ast.spinTimestamps);
      const spinsPerDay = safeRange > 0 ? Number((ast.spins / Math.max(1, safeRange / 1440)).toFixed(1)) : ast.spins;
      const burnout = Boolean(
        (ast.spins >= 4 && minGapMinutes !== null && minGapMinutes <= 90) ||
        (spinsPerDay >= 4 && (ast.uniqueDrops >= 2 || ast.totalNetDelta < 0))
      );
      return {
        artist: ast.artist,
        trackCount: ast.tracks.size,
        spins: ast.spins,
        totalNetDelta: ast.totalNetDelta,
        holdRatePct,
        uniqueDrops: ast.uniqueDrops,
        earlyDrops30s: ast.earlyDrops30s,
        avgStartListeners: ast.spins > 0 ? Number((ast.sumStartListeners / ast.spins).toFixed(1)) : 0,
        minGapMinutes,
        spinsPerDay,
        burnout,
        lastPlayedTs: ast.lastPlayedTs,
      };
    });

    const cutArtists = artistEntries
      .filter(a =>
        a.totalNetDelta < 0 ||
        a.uniqueDrops >= 2 ||
        (a.uniqueDrops >= 1 && (a.totalNetDelta <= 0 || a.earlyDrops30s >= 1))
      )
      .sort((a, b) => {
        const kA = a.uniqueDrops * 4 + a.earlyDrops30s * 2 + Math.max(0, -a.totalNetDelta) * 2.5;
        const kB = b.uniqueDrops * 4 + b.earlyDrops30s * 2 + Math.max(0, -b.totalNetDelta) * 2.5;
        return kB - kA || b.uniqueDrops - a.uniqueDrops;
      })
      .slice(0, 6);

    const cutArtistSet = new Set(cutArtists.map(a => a.artist.toLowerCase()));

    const promoteArtists = artistEntries
      .filter(a =>
        !cutArtistSet.has(a.artist.toLowerCase()) &&
        (a.totalNetDelta > 0 || (a.holdRatePct >= 80 && a.uniqueDrops === 0 && a.avgStartListeners > 0))
      )
      .sort((a, b) => {
        const sA = a.totalNetDelta * 3 + (a.holdRatePct / 20) + Math.min(a.spins, 6) * 0.6 - a.uniqueDrops * 3;
        const sB = b.totalNetDelta * 3 + (b.holdRatePct / 20) + Math.min(b.spins, 6) * 0.6 - b.uniqueDrops * 3;
        return sB - sA || b.spins - a.spins;
      })
      .slice(0, 6);

    const burnoutAlerts = [
      ...songEntries.filter(s => s.burnout).map(s => ({
        type: 'song',
        name: s.track,
        spins: s.spins,
        minGapMinutes: s.minGapMinutes,
        uniqueDrops: s.uniqueDrops,
        totalNetDelta: s.totalNetDelta,
      })),
      ...artistEntries.filter(a => a.burnout).map(a => ({
        type: 'artist',
        name: a.artist,
        spins: a.spins,
        minGapMinutes: a.minGapMinutes,
        uniqueDrops: a.uniqueDrops,
        totalNetDelta: a.totalNetDelta,
      })),
    ].sort((a, b) => b.spins - a.spins).slice(0, 5);

    // 6. Daypart Clock Health
    const dayparts = DAYPART_DEFS.map(def => {
      const sn = daypartSnapStats[def.key];
      const ss = daypartSessions[def.key];
      const avgListeners = sn.samples > 0 ? Number((sn.sumListeners / sn.samples).toFixed(1)) : 0;
      const bounceRatePct = ss.sessions > 0 ? Math.round((ss.bounces / ss.sessions) * 100) : 0;
      const sortedDur = [...ss.durations].sort((a, b) => a - b);
      const dpAvgStay = sortedDur.length > 0 ? Math.round(sortedDur.reduce((a, b) => a + b, 0) / sortedDur.length) : 0;
      const dpMedStay = sortedDur.length > 0 ? sortedDur[Math.floor(sortedDur.length / 2)] : 0;

      const dpTracks = Array.from(daypartTrackMap[def.key].values());
      const topTrackObj = dpTracks
        .filter(t => t.totalNetDelta > 0 || (t.heldCount === t.spins && t.sumStart > 0))
        .sort((a, b) => b.totalNetDelta - a.totalNetDelta || b.spins - a.spins)[0] || null;

      const dpDrops = Array.from(ss.dropsByTrack.values())
        .map(d => ({
          track: d.track,
          uniqueDrops: d.identities.size,
          avgExitSec: d.exitSecs.length > 0 ? Math.round(d.exitSecs.reduce((a, b) => a + b, 0) / d.exitSecs.length) : 0,
        }))
        .sort((a, b) => b.uniqueDrops - a.uniqueDrops);

      let worstTrackObj = dpDrops[0] || null;
      if (!worstTrackObj) {
        const negTrack = dpTracks.filter(t => t.totalNetDelta < 0).sort((a, b) => a.totalNetDelta - b.totalNetDelta)[0];
        if (negTrack) {
          worstTrackObj = { track: negTrack.track, uniqueDrops: Math.abs(negTrack.totalNetDelta), avgExitSec: 0 };
        }
      }

      let healthStatus = 'quiet';
      if (ss.sessions >= 2 || sn.samples > 0) {
        if (bounceRatePct >= 45) healthStatus = 'leak';
        else if (bounceRatePct >= 28 || (dpAvgStay > 0 && dpAvgStay < 600)) healthStatus = 'watch';
        else healthStatus = 'strong';
      }

      return {
        ...def,
        avgListeners,
        peakListeners: sn.peakListeners,
        sessions: ss.sessions,
        uniqueListeners: ss.identities.size,
        bounceRatePct,
        avgStaySec: dpAvgStay,
        medianStaySec: dpMedStay,
        spins: dpTracks.reduce((acc, t) => acc + t.spins, 0),
        healthStatus,
        topTrack: topTrackObj
          ? {
              track: topTrackObj.track,
              netDelta: topTrackObj.totalNetDelta,
              spins: topTrackObj.spins,
              holdRatePct: Math.round((topTrackObj.heldCount / Math.max(1, topTrackObj.spins)) * 100),
            }
          : null,
        worstTrack: worstTrackObj,
      };
    });

    // 7. Rotation Health Score & Biggest Growth Lever
    const totalSpins = validSpins.length;
    const rotationHealthScore = totalSpins > 0
      ? Math.round(((crowdBuilderSpins + heldSpins) / totalSpins) * 100)
      : hookRatePct;
    const avgNetDeltaPerSpin = totalSpins > 0 ? Number((sumNetDelta / totalSpins).toFixed(2)) : 0;

    const activeDayparts = dayparts.filter(d => d.sessions >= 1);
    let biggestGrowthLever = null;
    if (activeDayparts.length > 0) {
      const worstDp = [...activeDayparts].sort((a, b) => b.bounceRatePct - a.bounceRatePct || a.avgStaySec - b.avgStaySec)[0];
      const bestDp = [...activeDayparts].sort((a, b) => a.bounceRatePct - b.bounceRatePct || b.avgStaySec - a.avgStaySec)[0];
      const deltaVsBestPct = Math.max(0, worstDp.bounceRatePct - bestDp.bounceRatePct);
      biggestGrowthLever = {
        daypartKey: worstDp.key,
        label: worstDp.label,
        emoji: worstDp.emoji,
        hoursLabel: worstDp.hoursLabel,
        bounceRatePct: worstDp.bounceRatePct,
        avgStaySec: worstDp.avgStaySec,
        avgListeners: worstDp.avgListeners,
        bestDaypartLabel: bestDp.label,
        bestBounceRatePct: bestDp.bounceRatePct,
        deltaVsBestPct,
        reason: worstDp.bounceRatePct >= 30
          ? `${worstDp.bounceRatePct}% bounce (<5m) vs ${bestDp.bounceRatePct}% in ${bestDp.shortLabel}`
          : `Avg stay ${formatStayBrief(worstDp.avgStaySec)} • ${worstDp.sessions} tune-ins`,
      };
    }

    // 8. Actionable Program Director Recommendations ("What to Change Next")
    const recommendations = [];

    if (cutSongs.length > 0) {
      const topCut = cutSongs[0];
      const top3Names = cutSongs.slice(0, 3).map(s => `"${s.track}"`).join(', ');
      const totalCutDrops = cutSongs.slice(0, 3).reduce((acc, s) => acc + (s.uniqueDrops || Math.max(0, -s.totalNetDelta)), 0);
      const exitNote = topCut.avgExitSec > 0
        ? ` Top killer "${topCut.track}" loses listeners around ${formatExitClock(topCut.avgExitSec)} into the song.`
        : '';
      recommendations.push({
        severity: 'cut',
        badge: '🔴 CUT / DEMOTE',
        title: `Demote or replace ${cutSongs.slice(0, 3).length} high-churn track${cutSongs.slice(0, 3).length === 1 ? '' : 's'}`,
        detail: `${top3Names} accounted for ${totalCutDrops} listener drop-off${totalCutDrops === 1 ? '' : 's'}.${exitNote} Move out of peak clocks or cut from active rotation.`,
        targetNav: 'detractors',
        ctaLabel: 'Review Top & Flop',
      });
    }

    if (promoteSongs.length > 0) {
      const topWinners = promoteSongs.slice(0, 3);
      const names = topWinners.map(s => `"${s.track}"`).join(', ');
      const totalGain = topWinners.reduce((acc, s) => acc + Math.max(0, s.totalNetDelta), 0);
      recommendations.push({
        severity: 'promote',
        badge: '🟢 PROMOTE TO POWER',
        title: `Increase rotation weight on ${topWinners.length} crowd-building track${topWinners.length === 1 ? '' : 's'}`,
        detail: `${names} ${totalGain > 0 ? `gained +${totalGain} net listeners` : 'held 100% of listeners'} across ${topWinners.reduce((a, s) => a + s.spins, 0)} spins with minimal tune-outs. Great anchors for top-of-hour hooks.`,
        targetNav: 'schedule',
        ctaLabel: 'Check Peak Hours',
      });
    }

    if (burnoutAlerts.length > 0) {
      const b = burnoutAlerts[0];
      const gapText = b.minGapMinutes ? ` (min separation: ${b.minGapMinutes}m)` : '';
      recommendations.push({
        severity: 'burnout',
        badge: '⚠️ BURNOUT RISK',
        title: `Widen rotation separation for "${b.name}"`,
        detail: `Spun ${b.spins}× in this window${gapText}${b.uniqueDrops > 0 ? ` with ${b.uniqueDrops} drop-off${b.uniqueDrops === 1 ? '' : 's'}` : ''}. Increase artist/song separation rules to prevent listener fatigue.`,
        targetNav: 'detractors',
        ctaLabel: 'Inspect Rotation',
      });
    }

    if (biggestGrowthLever && (biggestGrowthLever.bounceRatePct >= 30 || biggestGrowthLever.deltaVsBestPct >= 15)) {
      recommendations.push({
        severity: 'clock',
        badge: '🎯 CLOCK OPPORTUNITY',
        title: `Tighten music hooks in ${biggestGrowthLever.label} (${biggestGrowthLever.hoursLabel})`,
        detail: `${biggestGrowthLever.bounceRatePct}% of tune-ins bounce under 5 min (vs ${biggestGrowthLever.bestBounceRatePct}% in ${biggestGrowthLever.bestDaypartLabel}). Place your highest-hold songs at :00, :20, and :40 in this clock.`,
        targetNav: 'schedule',
        ctaLabel: 'Open Time Slots',
      });
    }

    if (totalSessions >= 3) {
      if (hookRatePct < 60) {
        recommendations.push({
          severity: 'hook',
          badge: '📈 FIRST-IMPRESSION LEAK',
          title: `${100 - hookRatePct}% of sessions leave within 5 minutes`,
          detail: `Only ${hookRatePct}% of tune-ins pass the 5-minute mark (median stay: ${formatStayBrief(medianStaySec)}). Reduce long intros, obscure deep cuts, and dead air between transitions to convert new visitors.`,
          targetNav: 'listeners',
          ctaLabel: 'View Retention',
        });
      } else if (recommendations.length < 3) {
        recommendations.push({
          severity: 'promote',
          badge: '✅ STRONG HOOK RATE',
          title: `${hookRatePct}% of listeners stay past the first 5 minutes`,
          detail: `Median stay is ${formatStayBrief(medianStaySec)} with a ${returnRatePct}% return rate across ${uniqueListeners} human listeners. Keep current core sound and focus on promoting peak slots.`,
          targetNav: 'listeners',
          ctaLabel: 'Top 10 Habits',
        });
      }
    }

    if (recommendations.length === 0) {
      recommendations.push({
        severity: 'clock',
        badge: '📡 COLLECTING TELEMETRY',
        title: 'Gathering track spin & listener retention baselines',
        detail: 'Keep the stream polling — as songs rotate and listeners tune in, this brief will highlight exact tracks to promote, cut, or re-space.',
        targetNav: 'listeners',
        ctaLabel: 'View Listeners',
      });
    }

    // 9. Recent Spins Impact Ledger (newest first, up to 20)
    const recentSpins = [...validSpins]
      .reverse()
      .slice(0, 20)
      .map(sp => ({
        track: sp.track,
        artist: sp.artist,
        startTs: sp.startTs,
        endTs: sp.endTs,
        durationSec: sp.durationSec,
        daypartKey: sp.daypartKey,
        startListeners: sp.startListeners,
        endListeners: sp.endListeners,
        peakListeners: sp.peakListeners,
        netDelta: sp.netDelta,
        joins: sp.joins,
        drops: sp.drops,
        isLive: sp.isLive,
      }));

    // 7b. Previous-period KPI baselines & evolution deltas (vs prior 24h or prior 7d)
    let prevHookRatePct = null;
    let prevMedianStaySec = null;
    let prevAvgStaySec = null;
    let prevRotationHealthScore = null;
    let prevGrowthLeverBouncePct = null;

    if (prevSessionRows.length > 0) {
      let prevHooked = 0;
      const prevDurations = [];
      const prevDaypartCounts = {};
      for (const d of DAYPART_DEFS) {
        prevDaypartCounts[d.key] = { sessions: 0, bounces: 0 };
      }

      for (const ps of prevSessionRows) {
        const dur = Math.max(15, Number(ps.duration_seconds) || 0);
        const startTs = Number(ps.first_seen) || (Number(ps.last_seen) - dur * 1000);
        prevDurations.push(dur);
        if (dur >= 300) prevHooked++;
        const dpKey = getDaypartKey(startTs);
        if (prevDaypartCounts[dpKey]) {
          prevDaypartCounts[dpKey].sessions++;
          if (dur < 300) prevDaypartCounts[dpKey].bounces++;
        }
      }

      prevHookRatePct = Math.round((prevHooked / prevSessionRows.length) * 100);
      prevDurations.sort((a, b) => a - b);
      prevMedianStaySec = prevDurations[Math.floor(prevDurations.length / 2)];
      prevAvgStaySec = Math.round(prevDurations.reduce((a, b) => a + b, 0) / prevDurations.length);

      if (biggestGrowthLever && prevDaypartCounts[biggestGrowthLever.daypartKey]?.sessions > 0) {
        const pdp = prevDaypartCounts[biggestGrowthLever.daypartKey];
        prevGrowthLeverBouncePct = Math.round((pdp.bounces / pdp.sessions) * 100);
      }
    }

    if (safeRange > 0 && prevSince > 0) {
      try {
        const prevSnapRows = db.prepare(`
          SELECT ts, ${snapCountCol} as listeners, current_track
          FROM snapshots
          WHERE source_mode = ?
            AND ts >= ?
            AND ts < ?
          ORDER BY ts ASC
        `).all(mode, prevSince, since);

        const prevSpins = [];
        let prevCurSpin = null;
        for (const s of prevSnapRows) {
          const ts = Number(s.ts) || 0;
          const listeners = Math.max(0, Number(s.listeners) || 0);
          const cleanTrack = decodeTrackTitle(s.current_track);
          const valid = isValidSongTrack(cleanTrack);
          const normTrack = cleanTrack.toLowerCase();

          if (!valid) {
            if (prevCurSpin) {
              prevSpins.push(prevCurSpin);
              prevCurSpin = null;
            }
            continue;
          }

          if (prevCurSpin && prevCurSpin.normTrack === normTrack && ts - prevCurSpin.endTs <= MAX_GAP_MS) {
            prevCurSpin.endTs = ts;
            prevCurSpin.endListeners = listeners;
            prevCurSpin.samples++;
          } else {
            if (prevCurSpin) prevSpins.push(prevCurSpin);
            prevCurSpin = {
              normTrack,
              startTs: ts,
              endTs: ts,
              startListeners: listeners,
              endListeners: listeners,
              samples: 1,
            };
          }
        }
        if (prevCurSpin) prevSpins.push(prevCurSpin);

        const prevValidSpins = prevSpins
          .map((sp, idx) => {
            const nextSpin = prevSpins[idx + 1];
            const inferredDur = sp.endTs > sp.startTs
              ? Math.round((sp.endTs - sp.startTs) / 1000)
              : (nextSpin && nextSpin.startTs - sp.startTs <= 8 * 60 * 1000
                  ? Math.round((nextSpin.startTs - sp.startTs) / 1000)
                  : 180);
            return {
              samples: sp.samples,
              durationSec: Math.max(10, inferredDur),
              netDelta: sp.endListeners - sp.startListeners,
            };
          })
          .filter(sp => sp.samples >= 2 || sp.durationSec >= 30);

        if (prevValidSpins.length > 0) {
          const prevHealthy = prevValidSpins.filter(sp => sp.netDelta >= 0).length;
          prevRotationHealthScore = Math.round((prevHealthy / prevValidSpins.length) * 100);
        } else if (prevHookRatePct !== null) {
          prevRotationHealthScore = prevHookRatePct;
        }
      } catch (_) {}
    }

    const kpiDeltas = {
      hookRateDeltaPct: (totalSessions > 0 && prevHookRatePct !== null) ? (hookRatePct - prevHookRatePct) : null,
      prevHookRatePct,
      medianStayDeltaPct: (totalSessions > 0 && prevMedianStaySec !== null) ? calcDeltaPct(medianStaySec, prevMedianStaySec) : null,
      prevMedianStaySec,
      avgStayDeltaPct: (totalSessions > 0 && prevAvgStaySec !== null) ? calcDeltaPct(avgStaySec, prevAvgStaySec) : null,
      prevAvgStaySec,
      rotationHealthDeltaPct: ((totalSpins > 0 || totalSessions > 0) && prevRotationHealthScore !== null)
        ? (rotationHealthScore - prevRotationHealthScore)
        : null,
      prevRotationHealthScore,
      growthLeverBounceDeltaPct: (biggestGrowthLever && prevGrowthLeverBouncePct !== null)
        ? (biggestGrowthLever.bounceRatePct - prevGrowthLeverBouncePct)
        : null,
      prevGrowthLeverBouncePct,
    };

    return {
      rangeMinutes: safeRange,
      sourceMode: mode,
      excludeBots: Boolean(excludeBots),
      pulse,
      kpis: {
        hookRatePct,
        newHookRatePct,
        hookedSessions,
        bouncedSessions,
        totalSessions,
        medianStaySec,
        avgStaySec,
        returnRatePct,
        uniqueListeners,
        rotationHealthScore,
        totalSpins,
        crowdBuilderSpins,
        heldSpins,
        tuneOutSpins,
        avgNetDeltaPerSpin,
        biggestGrowthLever,
        deltas: kpiDeltas,
      },
      recommendations: recommendations.slice(0, 5),
      scorecard: {
        promoteSongs,
        cutSongs,
        promoteArtists,
        cutArtists,
        burnoutAlerts,
      },
      dayparts,
      recentSpins,
    };
  } catch (err) {
    console.error('Error computing overview rotation intelligence:', err);
    return emptyResult;
  }
}

/**
 * Computes Geo-Targeted Rotation & Market Intelligence for the Origin page:
 * - Home vs. International TLH, hook rate & bounce comparison
 * - Which geographic markets dominate each station broadcast clock (Morning, Midday, Evening, Late Night)
 * - Per-country and per-city engagement scorecards (TLH, hook rate, bounce %, avg stay, returning %,
 *   24h station-clock activity profile, preferred 3h window, top device category, and top drop-off track)
 * - Dynamic actionable Geo-Rotation recommendations for tuning station clocks & language/energy mix
 */
function getOriginRotationIntelligence(rangeMinutes = 10080, sourceMode = 'live', excludeBots = true) {
  const safeRange = rangeMinutes === 1440 ? 1440 : (rangeMinutes === 0 ? 0 : 10080);
  const mode = sourceMode === 'imported' ? 'live' : (sourceMode || 'live');
  const excludeFlag = excludeBots ? 1 : 0;
  const now = Date.now();
  const since = safeRange > 0 ? now - safeRange * 60 * 1000 : 0;

  const DAYPART_DEFS = [
    { key: 'morning', label: 'Morning Drive', shortLabel: 'Morning', emoji: '🌅', hoursLabel: '06:00–11:00' },
    { key: 'midday', label: 'Midday / Work', shortLabel: 'Midday', emoji: '☀️', hoursLabel: '11:00–17:00' },
    { key: 'evening', label: 'Evening Prime', shortLabel: 'Evening', emoji: '🌆', hoursLabel: '17:00–23:00' },
    { key: 'lateNight', label: 'Late Night', shortLabel: 'Late Night', emoji: '🌙', hoursLabel: '23:00–06:00' },
  ];

  const getDaypartKey = (hour) => {
    if (hour >= 6 && hour < 11) return 'morning';
    if (hour >= 11 && hour < 17) return 'midday';
    if (hour >= 17 && hour < 23) return 'evening';
    return 'lateNight';
  };

  const formatHour = (h) => `${String(((h % 24) + 24) % 24).padStart(2, '0')}:00`;

  const formatStayBrief = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return `${s}s`;
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
    return `${m}m`;
  };

  const decodeTrack = (raw) => {
    if (!raw) return '';
    return String(raw)
      .replace(/&amp;/gi, '&')
      .replace(/&#0*39;|&apos;/gi, "'")
      .replace(/&quot;/gi, '"')
      .trim();
  };

  const computePreferredWindow = (hourlyArr) => {
    let bestStart = 0;
    let bestSum = -1;
    for (let h = 0; h < 24; h++) {
      const sum3 = hourlyArr[h] + hourlyArr[(h + 1) % 24] + hourlyArr[(h + 2) % 24];
      if (sum3 > bestSum) {
        bestSum = sum3;
        bestStart = h;
      }
    }
    let peakHour = 0;
    let peakVal = -1;
    for (let h = 0; h < 24; h++) {
      if (hourlyArr[h] > peakVal) {
        peakVal = hourlyArr[h];
        peakHour = h;
      }
    }
    return {
      peakHour,
      peakHourLabel: formatHour(peakHour),
      preferredWindow: `${formatHour(bestStart)}–${formatHour(bestStart + 3)}`,
    };
  };

  const emptyResult = {
    rangeMinutes: safeRange,
    sourceMode: mode,
    kpis: {
      homeCountryCode: 'RO',
      homeCountryName: 'Romania',
      homeTlhHours: 0,
      homeSharePct: 0,
      homeBouncePct: 0,
      homeAvgStaySec: 0,
      intlTlhHours: 0,
      intlSharePct: 0,
      intlCountryCount: 0,
      intlBouncePct: 0,
      intlAvgStaySec: 0,
      totalTlhHours: 0,
      totalCountries: 0,
      totalCities: 0,
      totalHumanListeners: 0,
      stickiestMarket: null,
      highestBounceMarket: null,
      offPeakAnchor: null,
    },
    recommendations: [],
    clockByRegion: DAYPART_DEFS.map(d => ({
      ...d,
      totalHours: 0,
      homeSharePct: 0,
      intlSharePct: 0,
      topMarkets: [],
    })),
    markets: [],
    cities: [],
  };

  try {
    const ignoredSet = new Set(BUILTIN_IGNORED_TRACKS.map(t => t.toLowerCase().trim()));
    try {
      const customIgnored = db.prepare('SELECT track FROM ignored_detractor_tracks').all();
      for (const r of customIgnored) {
        if (r.track) ignoredSet.add(decodeTrack(r.track).toLowerCase());
      }
    } catch (_) {}

    const isValidTrack = (raw) => {
      const clean = decodeTrack(raw);
      if (!clean || clean.length < 3) return false;
      const low = clean.toLowerCase();
      return !low.startsWith('/') && !ignoredSet.has(low);
    };

    const customBotRules = excludeBots ? getBotUserAgents() : [];
    const rawSessions = db.prepare(`
      SELECT
        ${LISTENER_IDENTITY_SQL} as identity_key,
        ls.ip,
        ls.user_agent,
        COALESCE(NULLIF(NULLIF(igc.country_code, ''), 'UN'), ls.country_code) AS country_code,
        COALESCE(NULLIF(NULLIF(igc.country_name, ''), 'Unknown'), ls.country_name) AS country_name,
        COALESCE(NULLIF(igc.city, ''), ls.city) AS city,
        ls.category,
        ls.player,
        ls.first_seen,
        ls.last_seen,
        ls.duration_seconds,
        ls.is_active,
        ls.last_track
      FROM listener_sessions ls
      LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
      LEFT JOIN ip_geo_cache igc ON ls.ip = igc.ip
      WHERE ls.source_mode = ?
        AND (? = 0 OR ls.last_seen >= ?)
        AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
        AND (? = 0 OR (
          ls.category != 'Bot / Ripper'
          AND ls.ip NOT IN (SELECT ip FROM bot_ips)
          AND LOWER(ls.user_agent) NOT LIKE '%bot%'
          AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
          AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
          AND LOWER(ls.user_agent) NOT LIKE '%spider%'
          AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
        ))
        AND ls.duration_seconds >= 15
    `).all(mode, since, since, excludeFlag);

    const sessions = excludeBots
      ? rawSessions.filter(s => {
          const p = parseUserAgent(s.user_agent);
          if (p.isRipper || p.category === 'Bot / Ripper') return false;
          if (customBotRules.length > 0 && matchesCustomBotUa(s.user_agent, p.player || s.player, customBotRules)) return false;
          return true;
        })
      : rawSessions;

    if (!sessions || sessions.length === 0) {
      return emptyResult;
    }

    const createGeoBucket = (base) => ({
      ...base,
      identities: new Map(), // identity_key -> session count
      sessions: 0,
      hookedSessions: 0,
      bouncedSessions: 0,
      totalSec: 0,
      durations: [],
      hourlyMinutes: new Array(24).fill(0),
      daypartMinutes: { morning: 0, midday: 0, evening: 0, lateNight: 0 },
      categories: new Map(),
      dropTracks: new Map(), // normTrack -> { track, identities: Set }
    });

    const countryMap = new Map();
    const cityMap = new Map();
    const allIdentities = new Set();
    let totalStationSec = 0;

    // Daypart -> countryCode -> minutes
    const daypartCountryMinutes = {
      morning: new Map(),
      midday: new Map(),
      evening: new Map(),
      lateNight: new Map(),
    };

    for (const s of sessions) {
      const cc = (s.country_code || 'UN').trim().toUpperCase() || 'UN';
      const cn = (s.country_name || cc).trim() || cc;
      const rawCity = (s.city || '').trim();
      const hasGoodCity = Boolean(
        rawCity &&
        rawCity !== cn &&
        rawCity !== 'Unknown' &&
        rawCity !== 'Unknown City' &&
        !rawCity.startsWith('Unresolved')
      );
      const durSec = Math.max(15, Number(s.duration_seconds) || 0);
      totalStationSec += durSec;
      allIdentities.add(s.identity_key);

      if (!countryMap.has(cc)) {
        countryMap.set(cc, createGeoBucket({ countryCode: cc, countryName: cn }));
      }
      const cBucket = countryMap.get(cc);

      const cityKey = hasGoodCity ? `${rawCity.toLowerCase()}::${cc}` : null;
      let cityBucket = null;
      if (cityKey) {
        if (!cityMap.has(cityKey)) {
          cityMap.set(cityKey, createGeoBucket({ city: rawCity, countryCode: cc, countryName: cn }));
        }
        cityBucket = cityMap.get(cityKey);
      }

      const targets = cityBucket ? [cBucket, cityBucket] : [cBucket];
      const sEnd = Number(s.last_seen) || now;
      const sFirstRaw = Number(s.first_seen) || (sEnd - durSec * 1000);
      const sStart = sFirstRaw > 0 && sFirstRaw <= sEnd ? sFirstRaw : Math.max(0, sEnd - durSec * 1000);
      const effectiveEnd = Math.max(sStart + 1000, sEnd);
      const spanMs = Math.max(1000, effectiveEnd - sStart);
      const effectiveSpanMs = Math.min(spanMs, 48 * 3600 * 1000);
      const effectiveStart = effectiveEnd - effectiveSpanMs;
      const scale = (durSec / 60) / (effectiveSpanMs / 60000);

      const cat = (s.category || 'Client').trim() || 'Client';
      const dropClean = Number(s.is_active) === 0 && isValidTrack(s.last_track) ? decodeTrack(s.last_track) : '';

      for (const b of targets) {
        b.sessions++;
        b.totalSec += durSec;
        b.durations.push(durSec);
        if (durSec >= 300) b.hookedSessions++;
        else b.bouncedSessions++;
        b.identities.set(s.identity_key, (b.identities.get(s.identity_key) || 0) + 1);
        b.categories.set(cat, (b.categories.get(cat) || 0) + 1);
        if (dropClean) {
          const normT = dropClean.toLowerCase();
          if (!b.dropTracks.has(normT)) {
            b.dropTracks.set(normT, { track: dropClean, identities: new Set() });
          }
          b.dropTracks.get(normT).identities.add(s.identity_key);
        }
      }

      // Walk station clock hours to distribute listening minutes accurately
      let cursor = effectiveStart;
      let guard = 0;
      while (cursor < effectiveEnd && guard < 60) {
        guard++;
        const d = new Date(cursor);
        const nextHourBoundary = new Date(
          d.getFullYear(),
          d.getMonth(),
          d.getDate(),
          d.getHours() + 1,
          0,
          0,
          0
        ).getTime();
        const sliceEnd = Math.min(effectiveEnd, Math.max(cursor + 1000, nextHourBoundary));
        const sliceMins = ((sliceEnd - cursor) / 60000) * scale;
        const h = d.getHours();
        const dpKey = getDaypartKey(h);

        cBucket.hourlyMinutes[h] += sliceMins;
        cBucket.daypartMinutes[dpKey] += sliceMins;
        if (cityBucket) {
          cityBucket.hourlyMinutes[h] += sliceMins;
          cityBucket.daypartMinutes[dpKey] += sliceMins;
        }

        const dpCMap = daypartCountryMinutes[dpKey];
        dpCMap.set(cc, (dpCMap.get(cc) || 0) + sliceMins);

        cursor = sliceEnd;
      }
    }

    // Determine Home Market (prefer RO when present, otherwise #1 country by TLH)
    const sortedCountryBuckets = Array.from(countryMap.values()).sort((a, b) => b.totalSec - a.totalSec || b.sessions - a.sessions);
    const homeBucket = countryMap.has('RO') ? countryMap.get('RO') : sortedCountryBuckets[0];
    const homeCC = homeBucket?.countryCode || 'RO';
    const homeCN = homeBucket?.countryName || 'Romania';

    const finalizeGeoEntry = (b, isCity = false) => {
      const uniqueListeners = b.identities.size;
      let returningCount = 0;
      for (const cnt of b.identities.values()) {
        if (cnt >= 2) returningCount++;
      }
      const returnRatePct = uniqueListeners > 0 ? Math.round((returningCount / uniqueListeners) * 100) : 0;
      const hookRatePct = b.sessions > 0 ? Math.round((b.hookedSessions / b.sessions) * 100) : 0;
      const bounceRatePct = b.sessions > 0 ? Math.round((b.bouncedSessions / b.sessions) * 100) : 0;
      const avgStaySec = b.sessions > 0 ? Math.round(b.totalSec / b.sessions) : 0;
      const sortedDur = [...b.durations].sort((a, b2) => a - b2);
      const medianStaySec = sortedDur.length > 0 ? sortedDur[Math.floor(sortedDur.length / 2)] : 0;
      const tlhHours = Number((b.totalSec / 3600).toFixed(1));
      const tlhSharePct = totalStationSec > 0 ? Number(((b.totalSec / totalStationSec) * 100).toFixed(1)) : 0;

      const win = computePreferredWindow(b.hourlyMinutes);
      const primaryDp = DAYPART_DEFS.reduce(
        (best, d) => (b.daypartMinutes[d.key] > b.daypartMinutes[best.key] ? d : best),
        DAYPART_DEFS[0]
      );
      const totalMins = b.hourlyMinutes.reduce((x, y) => x + y, 0) || 1;
      const lateNightPct = Math.round((b.daypartMinutes.lateNight / totalMins) * 100);

      let topDeviceCategory = 'Web Browser';
      let topCatCount = -1;
      for (const [cat, cnt] of b.categories.entries()) {
        if (cnt > topCatCount) {
          topCatCount = cnt;
          topDeviceCategory = cat;
        }
      }

      const sortedDrops = Array.from(b.dropTracks.values())
        .map(d => ({ track: d.track, drops: d.identities.size }))
        .sort((a, b2) => b2.drops - a.drops);
      const topDropTrack = sortedDrops[0] || null;

      // Classify market health & programming role
      let marketTag = { label: '📻 Steady Market', tone: 'cyan' };
      if (bounceRatePct >= 45 && b.sessions >= 3) {
        marketTag = { label: '⚠️ High Bounce', tone: 'crimson' };
      } else if (tlhSharePct >= 15 && hookRatePct >= 60) {
        marketTag = { label: '🔥 Power Market', tone: 'amber' };
      } else if (lateNightPct >= 38 && b.totalSec >= 1800) {
        marketTag = { label: '🌙 Late-Night Anchor', tone: 'indigo' };
      } else if (hookRatePct >= 70 && avgStaySec >= 1200) {
        marketTag = { label: '🌱 High-Hook Gem', tone: 'emerald' };
      }

      return {
        ...(isCity ? { city: b.city } : {}),
        countryCode: b.countryCode,
        countryName: b.countryName,
        isHome: b.countryCode === homeCC,
        uniqueListeners,
        sessions: b.sessions,
        tlhHours,
        tlhSharePct,
        hookRatePct,
        bounceRatePct,
        avgStaySec,
        medianStaySec,
        returnRatePct,
        hourlyMinutes: b.hourlyMinutes.map(m => Number(m.toFixed(1))),
        preferredWindow: win.preferredWindow,
        peakHourLabel: win.peakHourLabel,
        primaryDaypart: primaryDp.label,
        primaryDaypartEmoji: primaryDp.emoji,
        lateNightPct,
        lateNightHours: Number((b.daypartMinutes.lateNight / 60).toFixed(1)),
        topDeviceCategory,
        topDropTrack,
        marketTag,
      };
    };

    const markets = sortedCountryBuckets.map(b => finalizeGeoEntry(b, false));
    const cities = Array.from(cityMap.values())
      .sort((a, b) => b.totalSec - a.totalSec || b.sessions - a.sessions)
      .slice(0, 12)
      .map(b => finalizeGeoEntry(b, true));

    // Home vs International aggregate KPIs
    let homeSec = 0;
    let homeSessions = 0;
    let homeBounces = 0;
    let intlSec = 0;
    let intlSessions = 0;
    let intlBounces = 0;
    let intlCountryCount = 0;

    for (const b of sortedCountryBuckets) {
      if (b.countryCode === homeCC) {
        homeSec += b.totalSec;
        homeSessions += b.sessions;
        homeBounces += b.bouncedSessions;
      } else {
        intlSec += b.totalSec;
        intlSessions += b.sessions;
        intlBounces += b.bouncedSessions;
        intlCountryCount++;
      }
    }

    const totalTlhHours = Number((totalStationSec / 3600).toFixed(1));
    const homeTlhHours = Number((homeSec / 3600).toFixed(1));
    const intlTlhHours = Number((intlSec / 3600).toFixed(1));
    const homeSharePct = totalStationSec > 0 ? Math.round((homeSec / totalStationSec) * 100) : 0;
    const intlSharePct = Math.max(0, 100 - homeSharePct);
    const homeBouncePct = homeSessions > 0 ? Math.round((homeBounces / homeSessions) * 100) : 0;
    const intlBouncePct = intlSessions > 0 ? Math.round((intlBounces / intlSessions) * 100) : 0;
    const homeAvgStaySec = homeSessions > 0 ? Math.round(homeSec / homeSessions) : 0;
    const intlAvgStaySec = intlSessions > 0 ? Math.round(intlSec / intlSessions) : 0;

    // Stickiest Market (prefer >= 2 sessions so 1 fluke doesn't dominate when bigger markets exist)
    const qualifiedMarkets = markets.filter(m => m.sessions >= 2);
    const poolForHighlights = qualifiedMarkets.length > 0 ? qualifiedMarkets : markets;
    const stickiestMarket = [...poolForHighlights]
      .sort((a, b) => (b.hookRatePct * 0.4 + Math.min(b.avgStaySec / 60, 180) * 0.6) - (a.hookRatePct * 0.4 + Math.min(a.avgStaySec / 60, 180) * 0.6))[0] || null;

    const highestBounceMarket = [...poolForHighlights]
      .filter(m => m.bounceRatePct > 0)
      .sort((a, b) => b.bounceRatePct - a.bounceRatePct || b.sessions - a.sessions)[0] || null;

    // Off-Peak / Late-Night Anchor (23:00-06:00 station clock)
    const lateNightMap = daypartCountryMinutes.lateNight;
    let totalLateNightMins = 0;
    for (const mins of lateNightMap.values()) totalLateNightMins += mins;
    let offPeakAnchor = null;
    if (totalLateNightMins > 0) {
      const sortedLN = Array.from(lateNightMap.entries()).sort((a, b) => b[1] - a[1]);
      // Prefer top international anchor if intl drives >= 25% of late night, else overall #1
      const topIntlLN = sortedLN.find(([cc]) => cc !== homeCC);
      const chosen = (topIntlLN && (topIntlLN[1] / totalLateNightMins) >= 0.25) ? topIntlLN : sortedLN[0];
      if (chosen) {
        const mInfo = markets.find(m => m.countryCode === chosen[0]);
        offPeakAnchor = {
          countryCode: chosen[0],
          countryName: mInfo?.countryName || chosen[0],
          isHome: chosen[0] === homeCC,
          lateNightSharePct: Math.round((chosen[1] / totalLateNightMins) * 100),
          lateNightHours: Number((chosen[1] / 60).toFixed(1)),
          preferredWindow: mInfo?.preferredWindow || '23:00–02:00',
        };
      }
    }

    // Broadcast Clock Composition by Region (Morning, Midday, Evening, Late Night)
    const clockByRegion = DAYPART_DEFS.map(def => {
      const dpMap = daypartCountryMinutes[def.key];
      let dpTotalMins = 0;
      let dpHomeMins = 0;
      for (const [cc, mins] of dpMap.entries()) {
        dpTotalMins += mins;
        if (cc === homeCC) dpHomeMins += mins;
      }
      const dpHomePct = dpTotalMins > 0 ? Math.round((dpHomeMins / dpTotalMins) * 100) : 0;
      const dpIntlPct = dpTotalMins > 0 ? Math.max(0, 100 - dpHomePct) : 0;
      const topMarkets = Array.from(dpMap.entries())
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([cc, mins]) => {
          const m = markets.find(x => x.countryCode === cc);
          return {
            countryCode: cc,
            countryName: m?.countryName || cc,
            sharePct: dpTotalMins > 0 ? Math.round((mins / dpTotalMins) * 100) : 0,
            hours: Number((mins / 60).toFixed(1)),
          };
        });
      return {
        ...def,
        totalHours: Number((dpTotalMins / 60).toFixed(1)),
        homeSharePct: dpHomePct,
        intlSharePct: dpIntlPct,
        topMarkets,
      };
    });

    // Dynamic Actionable Geo-Rotation Recommendations
    const recommendations = [];

    // 1. Home vs International retention gap / balance
    if (intlSessions >= 2 && homeSessions >= 2) {
      if (intlBouncePct - homeBouncePct >= 15 && intlBouncePct >= 35) {
        recommendations.push({
          severity: 'leak',
          badge: '🌍 INTL RETENTION GAP',
          title: `International bounce is ${intlBouncePct}% vs ${homeBouncePct}% in ${homeCN}`,
          detail: `Abroad listeners (${intlCountryCount} countries, ${intlSharePct}% of TLH) leave significantly faster (<5m). Keep English/universal hooks high and limit local-language talk during international peak hours.`,
          targetNav: 'overview',
          ctaLabel: 'Check Rotation Scorecard',
        });
      } else if (intlSharePct >= 30) {
        const topIntlNames = markets.filter(m => !m.isHome).slice(0, 2).map(m => m.countryName).join(' & ');
        recommendations.push({
          severity: 'promote',
          badge: '🌍 STRONG INTL REACH',
          title: `International markets drive ${intlSharePct}% of total listening hours`,
          detail: `Led by ${topIntlNames} (${intlTlhHours}h TLH, avg stay ${formatStayBrief(intlAvgStaySec)}). Maintain globally recognizable tracks and international sweeps across prime clocks.`,
          targetNav: 'schedule',
          ctaLabel: 'Inspect Time Slots',
        });
      }
    }

    // 2. Late-Night / Off-Peak Timezone Anchor
    const lateClock = clockByRegion.find(c => c.key === 'lateNight');
    if (lateClock && lateClock.totalHours >= 0.5 && lateClock.intlSharePct >= 35 && offPeakAnchor) {
      recommendations.push({
        severity: 'clock',
        badge: '🌙 TIMEZONE SHIFT OPPORTUNITY',
        title: `Abroad listeners drive ${lateClock.intlSharePct}% of your Late Night clock (23:00–06:00)`,
        detail: `${offPeakAnchor.countryName} leads overnight listening (${offPeakAnchor.lateNightSharePct}% share, ${offPeakAnchor.lateNightHours}h) because it's still prime evening/afternoon locally. Keep energetic A-list hits running past midnight instead of sleepy filler.`,
        targetNav: 'schedule',
        ctaLabel: 'Open Time Slots',
      });
    }

    // 3. High-Bounce Market Alert
    if (highestBounceMarket && highestBounceMarket.bounceRatePct >= 40 && highestBounceMarket.sessions >= 3) {
      const dropHint = highestBounceMarket.topDropTrack
        ? ` Most common exit track there: "${highestBounceMarket.topDropTrack.track}".`
        : '';
      recommendations.push({
        severity: 'leak',
        badge: '⚠️ MARKET LEAK',
        title: `${highestBounceMarket.countryName} has a ${highestBounceMarket.bounceRatePct}% bounce rate (<5m)`,
        detail: `Peak tune-in window for ${highestBounceMarket.countryName} is ${highestBounceMarket.preferredWindow} station time (${highestBounceMarket.sessions} sessions).${dropHint} Test stronger hooks during ${highestBounceMarket.preferredWindow}.`,
        targetNav: 'detractors',
        ctaLabel: 'Review Top & Flop',
      });
    }

    // 4. High-Hook Growth Gem (secondary market with strong engagement)
    const growthGem = markets.find(m => !m.isHome && m.hookRatePct >= 65 && m.avgStaySec >= 1200)
      || markets.find(m => m.hookRatePct >= 70 && m.tlhSharePct < 40);
    if (growthGem) {
      recommendations.push({
        severity: 'growth',
        badge: '🌱 HIGH-HOOK MARKET',
        title: `${growthGem.countryName} loves your rotation (${growthGem.hookRatePct}% hooked, avg ${formatStayBrief(growthGem.avgStaySec)})`,
        detail: `Listeners in ${growthGem.countryName} peak at ${growthGem.preferredWindow} station time on ${growthGem.topDeviceCategory} (${growthGem.returnRatePct}% returning). High-ROI market for directory listings or targeted promo.`,
        targetNav: 'listeners',
        ctaLabel: 'View Top 10 Habits',
      });
    }

    if (recommendations.length === 0) {
      recommendations.push({
        severity: 'clock',
        badge: '📡 BUILDING GEO BASELINE',
        title: `Tracking ${markets.length} countr${markets.length === 1 ? 'y' : 'ies'} across ${cities.length} cit${cities.length === 1 ? 'y' : 'ies'}`,
        detail: `Switch to Past 7d or All-Time to uncover timezone shift patterns, home vs. international retention gaps, and high-hook growth markets.`,
        targetNav: 'overview',
        ctaLabel: 'Back to Overview',
      });
    }

    return {
      rangeMinutes: safeRange,
      sourceMode: mode,
      kpis: {
        homeCountryCode: homeCC,
        homeCountryName: homeCN,
        homeTlhHours,
        homeSharePct,
        homeBouncePct,
        homeAvgStaySec,
        intlTlhHours,
        intlSharePct,
        intlCountryCount,
        intlBouncePct,
        intlAvgStaySec,
        totalTlhHours,
        totalCountries: markets.length,
        totalCities: cityMap.size,
        totalHumanListeners: allIdentities.size,
        stickiestMarket,
        highestBounceMarket,
        offPeakAnchor,
      },
      recommendations: recommendations.slice(0, 4),
      clockByRegion,
      markets: markets.slice(0, 12),
      cities,
    };
  } catch (err) {
    console.error('Error computing origin rotation intelligence:', err);
    return emptyResult;
  }
}

/**
 * Granular Player, Listening Context & User-Agent Intelligence for the Players page.
 * Re-parses raw User-Agent headers via parseUserAgent() so historical SQLite sessions
 * immediately benefit from granular device models, OS versions, radio directories,
 * smart speakers, social in-app browsers, and listening contexts.
 */
function getPlayerGranularIntelligence(rangeMinutes = 10080, sourceMode = 'live', excludeBots = true) {
  const mode = sourceMode === 'imported' ? 'live' : (sourceMode || 'live');
  const parsedRange = Number(rangeMinutes);
  const safeRange = [0, 1440, 10080].includes(parsedRange) ? parsedRange : 10080;
  const excludeFlag = excludeBots ? 1 : 0;
  const now = Date.now();
  const since = safeRange > 0 ? now - safeRange * 60 * 1000 : 0;

  const CONTEXT_META = {
    mobile_app: {
      key: 'mobile_app',
      emoji: '📱',
      label: 'Mobile Apps & Native Audio',
      description: 'Radio directory apps & lock-screen native audio (commute, errands, walking)',
    },
    mobile_web: {
      key: 'mobile_web',
      emoji: '📲',
      label: 'Mobile Web Browsers',
      description: 'Playing directly in phone browser tabs (prone to screen-lock drops)',
    },
    desktop_web: {
      key: 'desktop_web',
      emoji: '💻',
      label: 'Desk / Work Web Browsers',
      description: 'Browser listening on Windows/Mac/Linux (office, study, workday)',
    },
    desktop_player: {
      key: 'desktop_player',
      emoji: '🎧',
      label: 'Dedicated Desktop Players',
      description: 'VLC, Winamp, foobar2000, AIMP, iTunes (power listeners & audiophiles)',
    },
    smart_speaker: {
      key: 'smart_speaker',
      emoji: '🔊',
      label: 'Smart Speakers & Home Hi-Fi',
      description: 'HomePod, Sonos, Alexa, Cast, WiiM, HEOS (living room & background)',
    },
    car: {
      key: 'car',
      emoji: '🚗',
      label: 'In-Vehicle / Automotive',
      description: 'CarPlay, Android Auto, Tesla & in-dash audio systems',
    },
    social_inapp: {
      key: 'social_inapp',
      emoji: '💬',
      label: 'Social In-App Browsers',
      description: 'Clicked from Facebook, Instagram, WhatsApp or TikTok (short visits)',
    },
    bot: {
      key: 'bot',
      emoji: '🤖',
      label: 'Bots, Crawlers & Probes',
      description: 'Automated directory indexers, rippers & uptime monitors (included only when Hide Bots is OFF)',
    },
    other: {
      key: 'other',
      emoji: '🧩',
      label: 'Custom / Other Audio Clients',
      description: 'Specialized stream players & custom hardware clients',
    },
  };

  const DAYPART_DEFS = [
    { key: 'morning', label: 'Morning Drive', emoji: '🌅' },
    { key: 'midday', label: 'Midday / Work', emoji: '☀️' },
    { key: 'evening', label: 'Evening Prime', emoji: '🌆' },
    { key: 'lateNight', label: 'Late Night', emoji: '🌙' },
  ];

  const getDaypartKey = (hour) => {
    if (hour >= 6 && hour < 11) return 'morning';
    if (hour >= 11 && hour < 17) return 'midday';
    if (hour >= 17 && hour < 23) return 'evening';
    return 'lateNight';
  };

  const formatHour = (h) => `${String(((h % 24) + 24) % 24).padStart(2, '0')}:00`;

  const formatStayBrief = (sec) => {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(s / 3600);
    const m = Math.floor((s % 3600) / 60);
    if (h > 0) return m > 0 ? `${h}h ${m}m` : `${h}h`;
    return `${m}m`;
  };

  const decodeTrack = (raw) => {
    if (!raw) return '';
    return String(raw)
      .replace(/&amp;/gi, '&')
      .replace(/&#0*39;|&apos;/gi, "'")
      .replace(/&quot;/gi, '"')
      .trim();
  };

  const computePreferredWindow = (hourlyArr) => {
    let bestStart = 0;
    let bestSum = -1;
    for (let h = 0; h < 24; h++) {
      const sum3 = hourlyArr[h] + hourlyArr[(h + 1) % 24] + hourlyArr[(h + 2) % 24];
      if (sum3 > bestSum) {
        bestSum = sum3;
        bestStart = h;
      }
    }
    return `${formatHour(bestStart)}–${formatHour(bestStart + 3)}`;
  };

  const computeMedian = (arr) => {
    if (!arr || arr.length === 0) return 0;
    const sorted = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 === 1
      ? Math.round(sorted[mid])
      : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  };

  const emptyResult = {
    rangeMinutes: safeRange,
    sourceMode: mode,
    kpis: {
      totalTlhHours: 0,
      totalSessions: 0,
      totalHumanListeners: 0,
      uniquePlayers: 0,
      uniqueSignatures: 0,
      mobileSharePct: 0,
      desktopSharePct: 0,
      speakerSharePct: 0,
      otherSharePct: 0,
      mobileTlhHours: 0,
      desktopTlhHours: 0,
      speakerTlhHours: 0,
      directorySharePct: 0,
      directoryTlhHours: 0,
      directWebSharePct: 0,
      directWebTlhHours: 0,
      nativeOsSharePct: 0,
      desktopPlayerSharePct: 0,
      socialSharePct: 0,
      stickiestPlayer: null,
      highestBouncePlayer: null,
      topDirectoryApp: null,
    },
    recommendations: [],
    contexts: [],
    channels: [],
    players: [],
    devices: [],
    signatures: [],
  };

  try {
    const ignoredSet = new Set(BUILTIN_IGNORED_TRACKS.map(t => t.toLowerCase().trim()));
    try {
      const customIgnored = db.prepare('SELECT track FROM ignored_detractor_tracks').all();
      for (const r of customIgnored) {
        if (r.track) ignoredSet.add(decodeTrack(r.track).toLowerCase());
      }
    } catch (_) {}

    const isValidTrack = (raw) => {
      const clean = decodeTrack(raw);
      if (!clean || clean.length < 3) return false;
      const low = clean.toLowerCase();
      return !low.startsWith('/') && !ignoredSet.has(low);
    };

    const customBotRules = getBotUserAgents();
    const botIpsSet = getBotIpsSet();
    const sessions = db.prepare(`
      SELECT
        ${LISTENER_IDENTITY_SQL} as identity_key,
        ls.ip,
        COALESCE(ia.friendly_name, '') AS friendly_name,
        COALESCE(igc.isp, '') AS isp,
        COALESCE(igc.as_org, '') AS as_org,
        ls.user_agent,
        ls.category,
        COALESCE(NULLIF(NULLIF(igc.country_code, ''), 'UN'), ls.country_code) AS country_code,
        COALESCE(NULLIF(NULLIF(igc.country_name, ''), 'Unknown'), ls.country_name) AS country_name,
        COALESCE(NULLIF(igc.city, ''), ls.city) AS city,
        ls.first_seen,
        ls.last_seen,
        ls.duration_seconds,
        ls.is_active,
        ls.last_track
      FROM listener_sessions ls
      LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
      LEFT JOIN ip_geo_cache igc ON ls.ip = igc.ip
      WHERE ls.source_mode = ?
        AND (? = 0 OR ls.last_seen >= ?)
        AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
        AND (? = 0 OR (
          ls.category != 'Bot / Ripper'
          AND ls.ip NOT IN (SELECT ip FROM bot_ips)
          AND LOWER(ls.user_agent) NOT LIKE '%bot%'
          AND LOWER(ls.user_agent) NOT LIKE '%onlineradiobox%'
          AND LOWER(ls.user_agent) NOT LIKE '%crawler%'
          AND LOWER(ls.user_agent) NOT LIKE '%spider%'
          AND LOWER(ls.user_agent) NOT LIKE '%streamripper%'
        ))
        AND ls.duration_seconds >= 15
    `).all(mode, since, since, excludeFlag);

    if (!sessions || sessions.length === 0) {
      return emptyResult;
    }

    const createBucket = (base) => ({
      ...base,
      identities: new Map(), // identity_key -> session count
      sessions: 0,
      hookedSessions: 0,
      bouncedSessions: 0,
      totalSec: 0,
      cloudSec: 0,
      durations: [],
      hourlyMinutes: new Array(24).fill(0),
      daypartMinutes: { morning: 0, midday: 0, evening: 0, lateNight: 0 },
      countries: new Map(), // cc -> { countryCode, countryName, sec }
      cities: new Map(), // key -> { city, countryCode, sec }
      ipStats: new Map(), // ip -> { ip, friendlyName, isp, isCloud, countryCode, countryName, city, sessions, totalSec, lastSeen, isBotIp }
      players: new Map(), // player -> sec
      channels: new Map(), // channel -> sec
      versions: new Map(), // ver -> count
      deviceModels: new Map(), // model -> sec
      osDetails: new Map(), // osDetail -> sec
      dropTracks: new Map(), // normTrack -> { track, identities: Set }
      lastSeen: 0,
    });

    const contextMap = new Map();
    const channelMap = new Map();
    const playerMap = new Map();
    const deviceMap = new Map();
    const sigMap = new Map();

    const allIdentities = new Set();
    let totalStationSec = 0;
    let totalHumanSessions = 0;

    let mobileSec = 0;
    let desktopSec = 0;
    let speakerSec = 0;
    let otherFormSec = 0;

    let directorySec = 0;
    let directWebSec = 0;
    let nativeOsSec = 0;
    let desktopPlayerSec = 0;
    let socialSec = 0;

    const distributeSessionHours = (bucket, startTs, durSec) => {
      const clampedSec = Math.min(durSec, 12 * 3600);
      const startDate = new Date(startTs);
      let remainingMin = clampedSec / 60;
      let curHour = startDate.getHours();
      let minsLeftInHour = 60 - startDate.getMinutes();
      let safety = 0;
      while (remainingMin > 0 && safety < 24) {
        const slice = Math.min(remainingMin, minsLeftInHour);
        bucket.hourlyMinutes[curHour] += slice;
        const dpKey = getDaypartKey(curHour);
        bucket.daypartMinutes[dpKey] += slice;
        remainingMin -= slice;
        curHour = (curHour + 1) % 24;
        minsLeftInHour = 60;
        safety++;
      }
    };

    const addToBucket = (bucket, s, parsed, durSec, startTs, cc, cn, cleanCity, cleanTrack) => {
      bucket.sessions++;
      bucket.totalSec += durSec;
      bucket.durations.push(durSec);
      bucket.identities.set(s.identity_key, (bucket.identities.get(s.identity_key) || 0) + 1);
      if (durSec >= 300) bucket.hookedSessions++;
      else bucket.bouncedSessions++;
      if ((Number(s.last_seen) || 0) > bucket.lastSeen) {
        bucket.lastSeen = Number(s.last_seen) || 0;
      }

      const ispLabel = (s.isp || s.as_org || '').trim();
      const cloudFlag = isCloudIsp(s.isp, s.as_org);
      if (cloudFlag) bucket.cloudSec += durSec;

      if (s.ip) {
        if (!bucket.ipStats.has(s.ip)) {
          bucket.ipStats.set(s.ip, {
            ip: s.ip,
            friendlyName: (s.friendly_name || '').trim(),
            isp: ispLabel,
            isCloud: cloudFlag,
            countryCode: cc,
            countryName: cn,
            city: cleanCity,
            sessions: 0,
            totalSec: 0,
            lastSeen: 0,
            isBotIp: botIpsSet.has(s.ip),
          });
        }
        const ipEntry = bucket.ipStats.get(s.ip);
        ipEntry.sessions++;
        ipEntry.totalSec += durSec;
        if ((Number(s.last_seen) || 0) > ipEntry.lastSeen) ipEntry.lastSeen = Number(s.last_seen) || 0;
        if (!ipEntry.isp && ispLabel) {
          ipEntry.isp = ispLabel;
          ipEntry.isCloud = cloudFlag;
        }
        if (!ipEntry.city && cleanCity) ipEntry.city = cleanCity;
      }

      distributeSessionHours(bucket, startTs, durSec);

      if (cc && cc !== 'UN') {
        if (!bucket.countries.has(cc)) {
          bucket.countries.set(cc, { countryCode: cc, countryName: cn, sec: 0 });
        }
        bucket.countries.get(cc).sec += durSec;
      }
      if (cleanCity) {
        const cKey = `${cleanCity}::${cc}`;
        if (!bucket.cities.has(cKey)) {
          bucket.cities.set(cKey, { city: cleanCity, countryCode: cc, sec: 0 });
        }
        bucket.cities.get(cKey).sec += durSec;
      }
      bucket.players.set(parsed.player, (bucket.players.get(parsed.player) || 0) + durSec);
      bucket.channels.set(parsed.channel, (bucket.channels.get(parsed.channel) || 0) + durSec);
      if (parsed.playerVersion) {
        bucket.versions.set(parsed.playerVersion, (bucket.versions.get(parsed.playerVersion) || 0) + 1);
      }
      if (parsed.deviceModel) {
        bucket.deviceModels.set(parsed.deviceModel, (bucket.deviceModels.get(parsed.deviceModel) || 0) + durSec);
      }
      if (parsed.osDetail) {
        bucket.osDetails.set(parsed.osDetail, (bucket.osDetails.get(parsed.osDetail) || 0) + durSec);
      }

      if (!s.is_active && cleanTrack && isValidTrack(cleanTrack)) {
        const norm = cleanTrack.toLowerCase();
        if (!bucket.dropTracks.has(norm)) {
          bucket.dropTracks.set(norm, { track: cleanTrack, identities: new Set() });
        }
        bucket.dropTracks.get(norm).identities.add(s.identity_key);
      }
    };

    for (const s of sessions) {
      const parsed = parseUserAgent(s.user_agent);
      const isCustomBot = matchesCustomBotUa(s.user_agent, parsed.player, customBotRules);
      const isSessionBot = Boolean(
        parsed.isRipper ||
        parsed.category === 'Bot / Ripper' ||
        s.category === 'Bot / Ripper' ||
        botIpsSet.has(s.ip) ||
        isCustomBot
      );
      if (excludeBots && isSessionBot) continue;

      const durSec = Math.max(15, Number(s.duration_seconds) || 0);
      const startTs = Number(s.first_seen) || (Number(s.last_seen) - durSec * 1000);
      const cc = (s.country_code || 'UN').trim().toUpperCase() || 'UN';
      const cn = (s.country_name || cc).trim() || cc;
      const rawCity = (s.city || '').trim();
      const cleanCity = (
        rawCity &&
        rawCity !== cn &&
        rawCity !== 'Unknown' &&
        rawCity !== 'Unknown City' &&
        !rawCity.startsWith('Unresolved')
      ) ? rawCity : '';
      const cleanTrack = decodeTrack(s.last_track);

      totalStationSec += durSec;
      totalHumanSessions++;
      allIdentities.add(s.identity_key);

      // Form factor totals
      if (parsed.formFactor === 'Mobile') mobileSec += durSec;
      else if (parsed.formFactor === 'Desktop') desktopSec += durSec;
      else if (parsed.formFactor === 'Smart Speaker / TV') speakerSec += durSec;
      else otherFormSec += durSec;

      // Channel totals
      const effChannel = isSessionBot ? 'Bot / Monitor' : (parsed.channel || 'Custom Client');
      if (effChannel === 'Radio Directory / App') directorySec += durSec;
      else if (effChannel === 'Direct Web') directWebSec += durSec;
      else if (effChannel === 'Native OS Stream') nativeOsSec += durSec;
      else if (effChannel === 'Desktop Player') desktopPlayerSec += durSec;
      else if (effChannel === 'Social In-App') socialSec += durSec;

      // 1. Context bucket
      const ctxKey = isSessionBot ? 'bot' : (CONTEXT_META[parsed.context] ? parsed.context : 'other');
      if (!contextMap.has(ctxKey)) {
        contextMap.set(ctxKey, createBucket({ ...CONTEXT_META[ctxKey] }));
      }
      addToBucket(contextMap.get(ctxKey), s, parsed, durSec, startTs, cc, cn, cleanCity, cleanTrack);

      // 2. Channel bucket
      const chKey = effChannel;
      if (!channelMap.has(chKey)) {
        channelMap.set(chKey, createBucket({ channel: chKey }));
      }
      addToBucket(channelMap.get(chKey), s, parsed, durSec, startTs, cc, cn, cleanCity, cleanTrack);

      // 3. Player bucket
      const pKey = parsed.player || 'Unknown Client';
      if (!playerMap.has(pKey)) {
        playerMap.set(pKey, createBucket({
          player: pKey,
          category: isSessionBot ? 'Bot / Ripper' : parsed.category,
          channel: effChannel,
          context: ctxKey,
          contextLabel: isSessionBot ? '🤖 Bot / Probe' : parsed.contextLabel,
          formFactor: isSessionBot ? 'Bot' : parsed.formFactor,
          isBot: isSessionBot,
        }));
      }
      addToBucket(playerMap.get(pKey), s, parsed, durSec, startTs, cc, cn, cleanCity, cleanTrack);

      // 4. Granular Device + OS bucket
      const devModel = parsed.deviceModel || parsed.os || 'Unknown Device';
      const osDet = parsed.osDetail || parsed.os || 'Unknown OS';
      const devKey = `${devModel}::${osDet}`;
      if (!deviceMap.has(devKey)) {
        deviceMap.set(devKey, createBucket({
          deviceKey: devKey,
          deviceModel: devModel,
          osDetail: osDet,
          os: parsed.os,
          formFactor: isSessionBot ? 'Bot' : parsed.formFactor,
        }));
      }
      addToBucket(deviceMap.get(devKey), s, parsed, durSec, startTs, cc, cn, cleanCity, cleanTrack);

      // 5. Exact Raw User-Agent Signature bucket
      const rawUa = parsed.raw || 'Unknown Client';
      if (!sigMap.has(rawUa)) {
        sigMap.set(rawUa, createBucket({
          rawUa,
          player: parsed.player,
          playerVersion: parsed.playerVersion || '',
          channel: effChannel,
          contextLabel: isSessionBot ? '🤖 Bot / Probe' : parsed.contextLabel,
          deviceModel: devModel,
          osDetail: osDet,
          formFactor: isSessionBot ? 'Bot' : parsed.formFactor,
          isBot: isSessionBot,
        }));
      }
      addToBucket(sigMap.get(rawUa), s, parsed, durSec, startTs, cc, cn, cleanCity, cleanTrack);
    }

    if (totalHumanSessions === 0 || totalStationSec <= 0) {
      return emptyResult;
    }

    const summarizeGeoAndTiming = (b) => {
      const uniqueListeners = b.identities.size;
      const returningIdentities = Array.from(b.identities.values()).filter(c => c >= 2).length;
      const returnRatePct = uniqueListeners > 0 ? Math.round((returningIdentities / uniqueListeners) * 100) : 0;
      const hookRatePct = b.sessions > 0 ? Math.round((b.hookedSessions / b.sessions) * 100) : 0;
      const bounceRatePct = b.sessions > 0 ? Math.round((b.bouncedSessions / b.sessions) * 100) : 0;
      const avgStaySec = b.sessions > 0 ? Math.round(b.totalSec / b.sessions) : 0;
      const medianStaySec = computeMedian(b.durations);
      const tlhHours = Number((b.totalSec / 3600).toFixed(1));
      const tlhSharePct = totalStationSec > 0 ? Math.round((b.totalSec / totalStationSec) * 100) : 0;
      const sessionsPerListener = uniqueListeners > 0 ? Number((b.sessions / uniqueListeners).toFixed(1)) : 0;

      const preferredWindow = computePreferredWindow(b.hourlyMinutes);
      let primaryDp = DAYPART_DEFS[0];
      let primaryDpVal = -1;
      for (const def of DAYPART_DEFS) {
        if ((b.daypartMinutes[def.key] || 0) > primaryDpVal) {
          primaryDpVal = b.daypartMinutes[def.key] || 0;
          primaryDp = def;
        }
      }

      const topCountries = Array.from(b.countries.values())
        .sort((a, c) => c.sec - a.sec)
        .slice(0, 3)
        .map(c => ({
          countryCode: c.countryCode,
          countryName: c.countryName,
          sharePct: b.totalSec > 0 ? Math.round((c.sec / b.totalSec) * 100) : 0,
        }));

      const topCities = Array.from(b.cities.values())
        .sort((a, c) => c.sec - a.sec)
        .slice(0, 2)
        .map(c => ({ city: c.city, countryCode: c.countryCode }));

      const topPlayers = Array.from(b.players.entries())
        .sort((a, c) => c[1] - a[1])
        .slice(0, 3)
        .map(([p, sec]) => ({
          player: p,
          sharePct: b.totalSec > 0 ? Math.round((sec / b.totalSec) * 100) : 0,
        }));

      const topDropTrack = Array.from(b.dropTracks.values())
        .map(d => ({ track: d.track, drops: d.identities.size }))
        .sort((a, c) => c.drops - a.drops)[0] || null;

      const topIps = Array.from(b.ipStats.values())
        .sort((a, c) => c.totalSec - a.totalSec || c.sessions - a.sessions)
        .slice(0, 6)
        .map(entry => ({
          ip: entry.ip,
          friendlyName: entry.friendlyName,
          isp: entry.isp,
          isCloud: entry.isCloud,
          countryCode: entry.countryCode,
          countryName: entry.countryName,
          city: entry.city,
          sessions: entry.sessions,
          totalSec: entry.totalSec,
          avgStaySec: entry.sessions > 0 ? Math.round(entry.totalSec / entry.sessions) : 0,
          tlhHours: Number((entry.totalSec / 3600).toFixed(1)),
          lastSeen: entry.lastSeen,
          isBotIp: entry.isBotIp,
        }));
      const cloudSharePct = b.totalSec > 0 ? Math.round((b.cloudSec / b.totalSec) * 100) : 0;

      return {
        uniqueListeners,
        sessions: b.sessions,
        sessionsPerListener,
        tlhHours,
        tlhSharePct,
        hookRatePct,
        bounceRatePct,
        avgStaySec,
        medianStaySec,
        returnRatePct,
        hourlyMinutes: b.hourlyMinutes.map(m => Number(m.toFixed(1))),
        preferredWindow,
        primaryDaypart: primaryDp.label,
        primaryDaypartEmoji: primaryDp.emoji,
        topCountries,
        topCities,
        topPlayers,
        topDropTrack,
        topIps,
        uniqueIpCount: b.ipStats.size,
        cloudSharePct,
      };
    };

    // Finalize Contexts
    const contexts = Array.from(contextMap.values())
      .sort((a, b) => b.totalSec - a.totalSec || b.sessions - a.sessions)
      .map(b => {
        const s = summarizeGeoAndTiming(b);
        return {
          key: b.key,
          emoji: b.emoji,
          label: b.label,
          description: b.description,
          ...s,
        };
      });

    // Finalize Channels
    const channels = Array.from(channelMap.values())
      .sort((a, b) => b.totalSec - a.totalSec || b.sessions - a.sessions)
      .map(b => {
        const s = summarizeGeoAndTiming(b);
        return {
          channel: b.channel,
          tlhHours: s.tlhHours,
          tlhSharePct: s.tlhSharePct,
          uniqueListeners: s.uniqueListeners,
          sessions: s.sessions,
          hookRatePct: s.hookRatePct,
          bounceRatePct: s.bounceRatePct,
          avgStaySec: s.avgStaySec,
        };
      });

    // Finalize Players
    const allPlayers = Array.from(playerMap.values())
      .sort((a, b) => b.totalSec - a.totalSec || b.sessions - a.sessions)
      .map(b => {
        const s = summarizeGeoAndTiming(b);
        const versions = Array.from(b.versions.entries())
          .sort((a, c) => c[1] - a[1])
          .slice(0, 3)
          .map(([v]) => v);
        const topDeviceModel = Array.from(b.deviceModels.entries()).sort((a, c) => c[1] - a[1])[0]?.[0] || '';
        const topOsDetail = Array.from(b.osDetails.entries()).sort((a, c) => c[1] - a[1])[0]?.[0] || '';

        let healthTag = { label: '📻 Steady Client', tone: 'cyan' };
        if (b.isBot) {
          healthTag = { label: '🤖 Bot / Probe', tone: 'crimson' };
        } else if (s.bounceRatePct >= 45 && s.sessions >= 3) {
          healthTag = { label: '⚠️ High Bounce', tone: 'crimson' };
        } else if (s.sessionsPerListener >= 2.5 && s.medianStaySec < 900 && s.sessions >= 4) {
          healthTag = { label: '🔄 Frequent Reconnects', tone: 'amber' };
        } else if (s.avgStaySec >= 3600 && s.hookRatePct >= 70) {
          healthTag = { label: '🔥 Marathon Client', tone: 'amber' };
        } else if (s.hookRatePct >= 70 && s.avgStaySec >= 1200) {
          healthTag = { label: '💎 Sticky Player', tone: 'emerald' };
        } else if (b.channel === 'Radio Directory / App') {
          healthTag = { label: '📡 Directory App', tone: 'indigo' };
        }

        return {
          player: b.player,
          category: b.category,
          channel: b.channel,
          context: b.context,
          contextLabel: b.contextLabel,
          formFactor: b.formFactor,
          isBot: Boolean(b.isBot),
          versions,
          topDeviceModel,
          topOsDetail,
          healthTag,
          ...s,
        };
      });

    // Finalize Granular Devices / OS
    const devices = Array.from(deviceMap.values())
      .sort((a, b) => b.totalSec - a.totalSec || b.sessions - a.sessions)
      .slice(0, 16)
      .map(b => {
        const s = summarizeGeoAndTiming(b);
        const topPlayer = s.topPlayers[0]?.player || 'Unknown';
        const topChannel = Array.from(b.channels.entries()).sort((a, c) => c[1] - a[1])[0]?.[0] || 'Custom Client';
        return {
          deviceKey: b.deviceKey,
          deviceModel: b.deviceModel,
          osDetail: b.osDetail,
          os: b.os,
          formFactor: b.formFactor,
          topPlayer,
          topChannel,
          ...s,
        };
      });

    // Finalize Raw User-Agent Signatures
    const signatures = Array.from(sigMap.values())
      .sort((a, b) => b.totalSec - a.totalSec || b.sessions - a.sessions)
      .slice(0, 30)
      .map(b => {
        const s = summarizeGeoAndTiming(b);
        return {
          rawUa: b.rawUa,
          player: b.player,
          playerVersion: b.playerVersion,
          channel: b.channel,
          contextLabel: b.contextLabel,
          deviceModel: b.deviceModel,
          osDetail: b.osDetail,
          formFactor: b.formFactor,
          isBot: Boolean(b.isBot),
          uniqueListeners: s.uniqueListeners,
          sessions: s.sessions,
          tlhHours: s.tlhHours,
          tlhSharePct: s.tlhSharePct,
          hookRatePct: s.hookRatePct,
          bounceRatePct: s.bounceRatePct,
          avgStaySec: s.avgStaySec,
          preferredWindow: s.preferredWindow,
          topCountry: s.topCountries[0] || null,
          topCity: s.topCities[0] || null,
          topIps: s.topIps,
          uniqueIpCount: s.uniqueIpCount,
          cloudSharePct: s.cloudSharePct,
          lastSeen: b.lastSeen,
        };
      });

    // Compute Decision KPIs
    const totalTlhHours = Number((totalStationSec / 3600).toFixed(1));
    const mobileSharePct = Math.round((mobileSec / totalStationSec) * 100);
    const desktopSharePct = Math.round((desktopSec / totalStationSec) * 100);
    const speakerSharePct = Math.round((speakerSec / totalStationSec) * 100);
    const otherSharePct = Math.max(0, 100 - mobileSharePct - desktopSharePct - speakerSharePct);

    const directorySharePct = Math.round((directorySec / totalStationSec) * 100);
    const directWebSharePct = Math.round((directWebSec / totalStationSec) * 100);
    const nativeOsSharePct = Math.round((nativeOsSec / totalStationSec) * 100);
    const desktopPlayerSharePct = Math.round((desktopPlayerSec / totalStationSec) * 100);
    const socialSharePct = Math.round((socialSec / totalStationSec) * 100);

    const qualifiedPlayers = allPlayers.filter(p => p.sessions >= 2);
    const playerPool = qualifiedPlayers.length > 0 ? qualifiedPlayers : allPlayers;

    const stickiestPlayerRaw = [...playerPool]
      .sort((a, b) => (b.hookRatePct * 0.4 + Math.min(b.avgStaySec / 60, 180) * 0.6) - (a.hookRatePct * 0.4 + Math.min(a.avgStaySec / 60, 180) * 0.6))[0] || null;

    const highestBouncePlayerRaw = [...playerPool]
      .filter(p => p.bounceRatePct > 0)
      .sort((a, b) => b.bounceRatePct - a.bounceRatePct || b.sessions - a.sessions)[0] || null;

    const topDirectoryRaw = allPlayers.find(p => p.channel === 'Radio Directory / App') || null;

    // Dynamic Actionable Recommendations
    const recommendations = [];
    const mobWebCtx = contexts.find(c => c.key === 'mobile_web');
    const mobAppCtx = contexts.find(c => c.key === 'mobile_app');
    const deskWebCtx = contexts.find(c => c.key === 'desktop_web');
    const speakerCtx = contexts.find(c => c.key === 'smart_speaker');
    const deskPlayerCtx = contexts.find(c => c.key === 'desktop_player');
    const socialCtx = contexts.find(c => c.key === 'social_inapp');

    // 1. Mobile Web vs Native App Drop Alert
    if (mobWebCtx && mobWebCtx.sessions >= 2) {
      const appBounce = mobAppCtx ? mobAppCtx.bounceRatePct : null;
      if ((appBounce !== null && mobWebCtx.bounceRatePct - appBounce >= 15 && mobWebCtx.bounceRatePct >= 35) || mobWebCtx.bounceRatePct >= 45) {
        const cmpText = appBounce !== null
          ? ` vs ${appBounce}% on mobile radio apps/native audio`
          : '';
        recommendations.push({
          severity: 'leak',
          badge: '📱 MOBILE WEB DROP-OFF',
          title: `Mobile browser listeners bounce at ${mobWebCtx.bounceRatePct}%${cmpText}`,
          detail: `Phone browsers (${mobWebCtx.topPlayers.map(p => p.player).join(', ')}) often pause audio when screens lock or tabs background. Promote TuneIn / Simple Radio links or a direct stream URL on your mobile site.`,
          targetNav: 'listeners',
          ctaLabel: 'Check Retention',
        });
      }
    }

    // 2. Reconnect / Stream Stability Alert
    const flakyPlayer = allPlayers.find(p => p.sessions >= 4 && p.sessionsPerListener >= 2.5 && p.medianStaySec < 900);
    if (flakyPlayer) {
      recommendations.push({
        severity: 'burnout',
        badge: '🔄 RECONNECT LOOP DETECTED',
        title: `${flakyPlayer.player} averages ${flakyPlayer.sessionsPerListener} sessions/listener with ${formatStayBrief(flakyPlayer.medianStaySec)} median stay`,
        detail: `High session frequency + short median duration on ${flakyPlayer.player} (${flakyPlayer.topOsDetail || flakyPlayer.formFactor}) signals mobile handoffs, buffering drops, or keep-alive timeouts. Consider offering a lower-bitrate AAC+ fallback mount.`,
          targetNav: 'players',
          ctaLabel: 'Inspect Signatures',
      });
    }

    // 3. Smart Speaker / Dedicated Desktop Hi-Fi Power Segment
    const hifiCtx = (speakerCtx && speakerCtx.tlhHours >= 0.5) ? speakerCtx : ((deskPlayerCtx && deskPlayerCtx.tlhHours >= 0.5) ? deskPlayerCtx : null);
    const webRefAvg = deskWebCtx?.avgStaySec || mobWebCtx?.avgStaySec || 0;
    if (hifiCtx && hifiCtx.avgStaySec >= 1800 && (webRefAvg === 0 || hifiCtx.avgStaySec >= webRefAvg * 1.4)) {
      const topPlaces = hifiCtx.topCountries.slice(0, 2).map(c => c.countryName).join(' & ');
      recommendations.push({
        severity: 'promote',
        badge: hifiCtx.key === 'smart_speaker' ? '🔊 SMART SPEAKER MARATHON' : '🎧 HI-FI POWER LISTENERS',
        title: `${hifiCtx.label} stay ${formatStayBrief(hifiCtx.avgStaySec)} on average (${hifiCtx.hookRatePct}% hooked)`,
        detail: `Led by ${hifiCtx.topPlayers.slice(0, 2).map(p => p.player).join(' & ')}${topPlaces ? ` in ${topPlaces}` : ''}, peaking ${hifiCtx.preferredWindow}. These background listeners tolerate zero jarring genre jumps — keep seamless flow and clean ICY metadata.`,
        targetNav: 'overview',
        ctaLabel: 'Rotation Scorecard',
      });
    }

    // 4. Social In-App OR Directory Distribution Insight
    if (socialCtx && socialCtx.sessions >= 2) {
      recommendations.push({
        severity: 'hook',
        badge: '💬 SOCIAL IN-APP TRAFFIC',
        title: `${socialCtx.uniqueListeners} listener${socialCtx.uniqueListeners === 1 ? '' : 's'} arrived via ${socialCtx.topPlayers.map(p => p.player).join(' / ')}`,
        detail: `In-app social browsers cut audio immediately when users swipe back (avg stay ${formatStayBrief(socialCtx.avgStaySec)}). Add an "Open in Browser / Radio App" prompt on your landing page for social shares.`,
        targetNav: 'origin',
        ctaLabel: 'View Origin',
      });
    } else if (topDirectoryRaw && directorySharePct >= 10) {
      recommendations.push({
        severity: 'growth',
        badge: '📡 DIRECTORY DISTRIBUTION',
        title: `Radio directory apps drive ${directorySharePct}% of total listening hours (${Number((directorySec / 3600).toFixed(1))}h)`,
        detail: `${topDirectoryRaw.player} leads with ${topDirectoryRaw.tlhHours}h TLH and ${topDirectoryRaw.hookRatePct}% hook rate. Keep your station logo, genre tags, and stream URL fresh across TuneIn, Simple Radio & Radio Garden.`,
        targetNav: 'origin',
        ctaLabel: 'Geo Markets',
      });
    } else if (directorySharePct === 0 && totalHumanSessions >= 5) {
      recommendations.push({
        severity: 'clock',
        badge: '📡 UNTAPPED DIRECTORIES',
        title: `0% of listening hours came from radio directory apps in this window`,
        detail: `Almost all listeners connect via direct browsers or players (${directWebSharePct}% Direct Web). Submitting OZONE.FM to Radio Garden, Simple Radio, TuneIn & RadioBrowser unlocks free mobile & smart-speaker discovery.`,
        targetNav: 'origin',
        ctaLabel: 'Check Geo Reach',
      });
    }

    if (recommendations.length === 0) {
      recommendations.push({
        severity: 'clock',
        badge: '🎚️ PLAYER TELEMETRY ACTIVE',
        title: `Decoded ${allPlayers.length} distinct client${allPlayers.length === 1 ? '' : 's'} across ${sigMap.size} User-Agent signature${sigMap.size === 1 ? '' : 's'}`,
        detail: `Switch to Past 7d or All-Time to uncover mobile vs. desktop retention gaps, reconnect loops, and directory app performance.`,
        targetNav: 'overview',
        ctaLabel: 'Back to Overview',
      });
    }

    return {
      rangeMinutes: safeRange,
      sourceMode: mode,
      kpis: {
        totalTlhHours,
        totalSessions: totalHumanSessions,
        totalHumanListeners: allIdentities.size,
        uniquePlayers: allPlayers.length,
        uniqueSignatures: sigMap.size,
        mobileSharePct,
        desktopSharePct,
        speakerSharePct,
        otherSharePct,
        mobileTlhHours: Number((mobileSec / 3600).toFixed(1)),
        desktopTlhHours: Number((desktopSec / 3600).toFixed(1)),
        speakerTlhHours: Number((speakerSec / 3600).toFixed(1)),
        directorySharePct,
        directoryTlhHours: Number((directorySec / 3600).toFixed(1)),
        directWebSharePct,
        directWebTlhHours: Number((directWebSec / 3600).toFixed(1)),
        nativeOsSharePct,
        desktopPlayerSharePct,
        socialSharePct,
        stickiestPlayer: stickiestPlayerRaw ? {
          player: stickiestPlayerRaw.player,
          channel: stickiestPlayerRaw.channel,
          contextLabel: stickiestPlayerRaw.contextLabel,
          hookRatePct: stickiestPlayerRaw.hookRatePct,
          avgStaySec: stickiestPlayerRaw.avgStaySec,
          tlhHours: stickiestPlayerRaw.tlhHours,
          topCountry: stickiestPlayerRaw.topCountries[0] || null,
        } : null,
        highestBouncePlayer: highestBouncePlayerRaw ? {
          player: highestBouncePlayerRaw.player,
          channel: highestBouncePlayerRaw.channel,
          contextLabel: highestBouncePlayerRaw.contextLabel,
          bounceRatePct: highestBouncePlayerRaw.bounceRatePct,
          sessions: highestBouncePlayerRaw.sessions,
          avgStaySec: highestBouncePlayerRaw.avgStaySec,
          topDropTrack: highestBouncePlayerRaw.topDropTrack,
          topCountry: highestBouncePlayerRaw.topCountries[0] || null,
        } : null,
        topDirectoryApp: topDirectoryRaw ? {
          player: topDirectoryRaw.player,
          tlhHours: topDirectoryRaw.tlhHours,
          tlhSharePct: topDirectoryRaw.tlhSharePct,
          uniqueListeners: topDirectoryRaw.uniqueListeners,
          hookRatePct: topDirectoryRaw.hookRatePct,
        } : null,
      },
      recommendations: recommendations.slice(0, 4),
      excludeBots: Boolean(excludeBots),
      customBotRules,
      contexts,
      channels,
      players: allPlayers.slice(0, 16),
      devices,
      signatures,
    };
  } catch (err) {
    console.error('Error computing granular player intelligence:', err);
    return emptyResult;
  }
}

/**
 * Persists a radio directory status snapshot to SQLite (skips redundant identical snapshots within 25 minutes).
 */
function saveDirectorySnapshot(dir) {
  if (!dir || !dir.id || dir.status === 'disabled') return false;
  try {
    const now = Number(dir.fetchedAt) || Date.now();
    const m = dir.metrics || {};
    const prev = db.prepare(`
      SELECT id, fetched_at, status, listeners_live, listeners_7d, likes, rating, reviews_count, clicks_30d, reliability
      FROM directory_snapshots
      WHERE directory_id = ?
      ORDER BY fetched_at DESC
      LIMIT 1
    `).get(dir.id);

    const unchanged = prev &&
      (now - prev.fetched_at) < 25 * 60 * 1000 &&
      prev.status === (dir.status || 'unknown') &&
      prev.listeners_live === (m.listenersLive ?? null) &&
      prev.listeners_7d === (m.listeners7d ?? null) &&
      prev.likes === (m.likes ?? null) &&
      prev.rating === (m.rating ?? null) &&
      prev.reviews_count === (m.reviewsCount ?? null) &&
      prev.clicks_30d === (m.clicks30d ?? null) &&
      prev.reliability === (m.reliability ?? null);

    const payloadJson = JSON.stringify(dir);
    if (unchanged) {
      db.prepare('UPDATE directory_snapshots SET fetched_at = ?, payload_json = ? WHERE id = ?')
        .run(now, payloadJson, prev.id);
      return true;
    }

    db.prepare(`
      INSERT INTO directory_snapshots (
        directory_id, fetched_at, status,
        listeners_live, listeners_7d, likes, rating, reviews_count, clicks_30d, reliability,
        payload_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      dir.id,
      now,
      dir.status || 'unknown',
      m.listenersLive ?? null,
      m.listeners7d ?? null,
      m.likes ?? null,
      m.rating ?? null,
      m.reviewsCount ?? null,
      m.clicks30d ?? null,
      m.reliability ?? null,
      payloadJson
    );

    // Prune snapshots older than 90 days
    const cutoff = now - 90 * 24 * 60 * 60 * 1000;
    db.prepare('DELETE FROM directory_snapshots WHERE fetched_at < ?').run(cutoff);
    return true;
  } catch (err) {
    console.error('Error saving directory snapshot:', err);
    return false;
  }
}

/**
 * Returns latest persisted snapshot + prior baseline (~24h or earliest available) per directory for delta badges.
 */
function getDirectorySnapshotsSummary() {
  const result = {};
  try {
    const dirIds = db.prepare('SELECT DISTINCT directory_id FROM directory_snapshots').all().map(r => r.directory_id);
    const now = Date.now();
    const target24h = now - 24 * 60 * 60 * 1000;

    const latestStmt = db.prepare(`
      SELECT * FROM directory_snapshots
      WHERE directory_id = ?
      ORDER BY fetched_at DESC
      LIMIT 1
    `);
    const baseline24hStmt = db.prepare(`
      SELECT * FROM directory_snapshots
      WHERE directory_id = ? AND fetched_at <= ?
      ORDER BY fetched_at DESC
      LIMIT 1
    `);
    const earliestStmt = db.prepare(`
      SELECT * FROM directory_snapshots
      WHERE directory_id = ?
      ORDER BY fetched_at ASC
      LIMIT 1
    `);
    const historyStmt = db.prepare(`
      SELECT fetched_at, status, listeners_live, listeners_7d, likes, rating, reviews_count, clicks_30d, reliability
      FROM directory_snapshots
      WHERE directory_id = ?
      ORDER BY fetched_at DESC
      LIMIT 24
    `);

    for (const id of dirIds) {
      const latest = latestStmt.get(id);
      if (!latest) continue;
      let baseline = baseline24hStmt.get(id, target24h);
      if (!baseline) {
        const earliest = earliestStmt.get(id);
        if (earliest && earliest.id !== latest.id) baseline = earliest;
      }
      let parsedPayload = null;
      try {
        parsedPayload = JSON.parse(latest.payload_json || '{}');
      } catch (_) {}

      const diffNum = (cur, prev) => (cur !== null && cur !== undefined && prev !== null && prev !== undefined ? cur - prev : null);
      const deltas = baseline ? {
        baselineAt: baseline.fetched_at,
        likes: diffNum(latest.likes, baseline.likes),
        listeners7d: diffNum(latest.listeners_7d, baseline.listeners_7d),
        listenersLive: diffNum(latest.listeners_live, baseline.listeners_live),
        reviewsCount: diffNum(latest.reviews_count, baseline.reviews_count),
        clicks30d: diffNum(latest.clicks_30d, baseline.clicks_30d),
      } : null;

      result[id] = {
        latest: parsedPayload,
        fetchedAt: latest.fetched_at,
        deltas,
        history: historyStmt.all(id).reverse(),
      };
    }
  } catch (err) {
    console.error('Error reading directory snapshots:', err);
  }
  return result;
}

/**
 * Computes real human listener attribution from Icecast logs for each radio directory (bots excluded).
 */
function getDirectoryIcecastAttribution(sourceMode = 'live') {
  const mode = sourceMode === 'imported' ? 'live' : (sourceMode || 'live');
  const now = Date.now();
  const since24h = now - 24 * 60 * 60 * 1000;
  const since7d = now - 7 * 24 * 60 * 60 * 1000;

  const emptyBucket = () => ({
    live: 0,
    sessions24h: 0,
    uniqueListeners24h: 0,
    sessions7d: 0,
    uniqueListeners7d: 0,
    totalSeconds7d: 0,
  });

  const buckets = {
    onlineradiobox: emptyBucket(),
    tunein: emptyBucket(),
    radioexpert: emptyBucket(),
    mytuner: emptyBucket(),
    radioromania: emptyBucket(),
    liveonlineradio: emptyBucket(),
    fmbox: emptyBucket(),
    radiofm: emptyBucket(),
    radioorgro: emptyBucket(),
    radiobrowser: emptyBucket(),
    streema: emptyBucket(),
    otherDirectories: emptyBucket(),
  };

  try {
    const customBotRules = getBotUserAgents();
    const rows = db.prepare(`
      SELECT
        ${LISTENER_IDENTITY_SQL} as identity_key,
        ls.user_agent,
        ls.player,
        ls.category,
        ls.duration_seconds,
        ls.is_active,
        ls.last_seen
      FROM listener_sessions ls
      LEFT JOIN ip_aliases ia ON ls.ip = ia.ip
      WHERE ls.source_mode = ?
        AND ls.last_seen >= ?
        AND ls.category != 'Bot / Ripper'
        AND ls.ip NOT IN (SELECT ip FROM bot_ips)
        AND ls.ip NOT IN (${ADMIN_IP_SUBQUERY})
    `).all(mode, since7d);

    const unique24 = {};
    const unique7 = {};
    for (const k of Object.keys(buckets)) {
      unique24[k] = new Set();
      unique7[k] = new Set();
    }

    for (const r of rows) {
      const p = parseUserAgent(r.user_agent);
      if (p.isRipper || p.category === 'Bot / Ripper') continue;
      if (matchesCustomBotUa(r.user_agent, p.player || r.player, customBotRules)) continue;

      const ua = String(r.user_agent || '').toLowerCase();
      const pl = String(p.player || r.player || '').toLowerCase();

      let targetKey = null;
      if (ua.includes('tunein') || pl.includes('tunein')) {
        targetKey = 'tunein';
      } else if (ua.includes('simpleradio') || ua.includes('streema') || pl.includes('simple radio')) {
        targetKey = 'streema';
      } else if (ua.includes('mytuner') || ua.includes('my tuner') || pl.includes('mytuner')) {
        targetKey = 'mytuner';
      } else if (ua.includes('radiofm') || ua.includes('appradiofm') || pl.includes('radiofm')) {
        targetKey = 'radiofm';
      } else if (ua.includes('fmbox') || pl.includes('fmbox')) {
        targetKey = 'fmbox';
      } else if (ua.includes('radio.org.ro') || pl.includes('radio.org.ro')) {
        targetKey = 'radioorgro';
      } else if (ua.includes('liveonlineradio') || pl.includes('liveonlineradio')) {
        targetKey = 'liveonlineradio';
      } else if (ua.includes('radio-romania') || pl.includes('radio-romania')) {
        targetKey = 'radioromania';
      } else if (ua.includes('onlineradiobox') || pl.includes('onlineradiobox')) {
        targetKey = 'onlineradiobox';
      } else if (ua.includes('radioexpert') || pl.includes('radioexpert')) {
        targetKey = 'radioexpert';
      } else if (ua.includes('radio-browser') || pl.includes('radio-browser')) {
        targetKey = 'radiobrowser';
      } else if (p.channel === 'Radio Directory / App') {
        targetKey = 'otherDirectories';
      }

      if (!targetKey) continue;
      const b = buckets[targetKey];
      const dur = Math.max(0, Number(r.duration_seconds) || 0);
      if (r.is_active) b.live += 1;
      b.sessions7d += 1;
      b.totalSeconds7d += dur;
      unique7[targetKey].add(r.identity_key);
      if (r.last_seen >= since24h) {
        b.sessions24h += 1;
        unique24[targetKey].add(r.identity_key);
      }
    }

    for (const k of Object.keys(buckets)) {
      buckets[k].uniqueListeners24h = unique24[k].size;
      buckets[k].uniqueListeners7d = unique7[k].size;
    }
  } catch (err) {
    console.error('Error computing directory Icecast attribution:', err);
  }

  return buckets;
}

module.exports = {
  db,
  getConfig,
  updateConfig,
  ensureApiKey,
  regenerateApiKey,
  recordPollResult,
  getHistoricalSeries,
  getHistoricalTrackChanges,
  getHistoricalBreakdowns,
  getTimeOfDayProfile,
  getTopReturningListeners,
  getTopListenerHabitSummary,
  getOverviewRotationIntelligence,
  getOriginRotationIntelligence,
  getPlayerGranularIntelligence,
  getNewListenerRetentionSummary,
  getListenersHistoricalSummary,
  getAggregatedStats,
  getIpHistory,
  getIpAliasesMap,
  getIpAlias,
  setIpAlias,
  unlinkIpFromTag,
  dismissTagSuggestion,
  reconcileAutoLinkedTags,
  getTagRotationSuggestions,
  getAdminIpsSet,
  getBotIpsSet,
  getBotIpAllowlistSet,
  isBotAllowlisted,
  getBotIpRecord,
  isBotIp,
  setBotIp,
  isCloudIsp,
  reconcileAutoDetectedBots,
  getBotUserAgents,
  matchesCustomBotUa,
  addBotUserAgent,
  removeBotUserAgent,
  getBotActivity,
  BOT_CATEGORY_DEFS,
  classifyBotCategory,
  logCustomEvent,
  getCachedGeoIp,
  setCachedGeoIp,
  getDetractorSongs,
  getDetractorSummary,
  getIgnoredDetractorTracks,
  ignoreDetractorTrack,
  unignoreDetractorTrack,
  saveDirectorySnapshot,
  getDirectorySnapshotsSummary,
  getDirectoryIcecastAttribution,
};
