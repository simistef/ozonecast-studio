const fs = require('node:fs');
const path = require('node:path');
const https = require('node:https');
const crypto = require('node:crypto');
const zlib = require('node:zlib');
const { execFileSync } = require('node:child_process');
const express = require('express');
const {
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
  setIpAlias,
  unlinkIpFromTag,
  dismissTagSuggestion,
  reconcileAutoLinkedTags,
  getTagRotationSuggestions,
  getAdminIpsSet,
  getBotIpsSet,
  getBotIpAllowlistSet,
  isBotIp,
  setBotIp,
  reconcileAutoDetectedBots,
  getBotUserAgents,
  matchesCustomBotUa,
  addBotUserAgent,
  removeBotUserAgent,
  getBotActivity,
  BOT_CATEGORY_DEFS,
  classifyBotCategory,
  logCustomEvent,
  getDetractorSongs,
  getDetractorSummary,
  getIgnoredDetractorTracks,
  ignoreDetractorTrack,
  unignoreDetractorTrack,
  saveDirectorySnapshot,
  getDirectorySnapshotsSummary,
  getDirectoryIcecastAttribution,
} = require('./src/db');
const { parseUserAgent, parseIcecastClientsPayload, deduplicateListenersByDevice } = require('./src/parser');
const { lookupIp, resolveIpHighAccuracy } = require('./src/geoip');
const { stepSimulation, kickSimulatedClient } = require('./src/simulator');
const { fetchLiveIcecastTelemetry, kickLiveIcecastClient } = require('./src/icecastClient');
const { fetchAllDirectories, sanitizeDirectoryUrls } = require('./src/directories');

const app = express();
const PORT = process.env.PORT || 3000;
const HTTPS_PORT = parseInt(process.env.HTTPS_PORT || '3443', 10) || 3443;

function safeStringEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Ensure a persistent read-only External Insights API key exists on startup
ensureApiKey();

// Automatically classify historical repeated short-session probes (e.g. 1-15s crawlers/checkers) on boot
const initialAutoBots = reconcileAutoDetectedBots('live', { force: true });
if (initialAutoBots.flaggedCount > 0) {
  console.log(`Auto-bot startup scan flagged ${initialAutoBots.flaggedCount} short-session probe IP(s).`);
}

function extractApiKey(req) {
  const headerKey = req.headers['x-api-key'];
  if (typeof headerKey === 'string' && headerKey.trim()) return headerKey.trim();

  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  const queryKey = req.query?.apiKey || req.query?.api_key;
  if (typeof queryKey === 'string' && queryKey.trim()) return queryKey.trim();

  return '';
}

function isExternalV1Path(reqPath) {
  return reqPath === '/api/v1' || reqPath.startsWith('/api/v1/');
}

// Docker healthcheck endpoint (unauthenticated)
app.get(['/api/health', '/api/healthz'], (_req, res) => {
  res.json({ ok: true, status: 'healthy' });
});

// Protect dashboard & API:
// - Dashboard & mutating admin routes use Icecast Admin HTTP Basic Auth
// - Read-only External Insights API (/api/v1/*) accepts X-API-Key, Authorization: Bearer, ?apiKey=, or Basic Auth + CORS
app.use((req, res, next) => {
  const cfg = getConfig();
  const isV1 = isExternalV1Path(req.path);

  if (isV1) {
    const corsOrigin = (typeof cfg.apiCorsOrigin === 'string' && cfg.apiCorsOrigin.trim()) ? cfg.apiCorsOrigin.trim() : '*';
    res.setHeader('Access-Control-Allow-Origin', corsOrigin);
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, X-API-Key, Content-Type');
    res.setHeader('X-API-Version', '1');
    if (req.method === 'OPTIONS') {
      return res.status(204).end();
    }
    if (cfg.apiEnabled === false) {
      return res.status(403).json({
        ok: false,
        error: 'External Insights API is disabled in OzoneCast Studio settings.',
      });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return res.status(405).json({
        ok: false,
        error: 'External Insights API (/api/v1) is read-only. Use GET requests.',
      });
    }
  }

  if (cfg.requireDashboardAuth === false) return next();

  const expectedUser = cfg.username || 'admin';
  const expectedPass = cfg.password || 'Wo10vn57zomq?';

  const authHeader = req.headers.authorization || '';
  if (authHeader.startsWith('Basic ')) {
    const decoded = Buffer.from(authHeader.slice(6), 'base64').toString('utf8');
    const sepIdx = decoded.indexOf(':');
    if (sepIdx !== -1) {
      const user = decoded.slice(0, sepIdx);
      const pass = decoded.slice(sepIdx + 1);
      if (safeStringEqual(user, expectedUser) && safeStringEqual(pass, expectedPass)) {
        req.authMode = 'admin';
        return next();
      }
    }
  }

  // Read-only API Key auth strictly scoped to GET /api/v1/* (never exposes /api/config or mutating actions)
  if (isV1 && (req.method === 'GET' || req.method === 'HEAD')) {
    const providedKey = extractApiKey(req);
    const expectedKey = ensureApiKey();
    if (providedKey && expectedKey && safeStringEqual(providedKey, expectedKey)) {
      req.authMode = 'api_key';
      return next();
    }
    return res.status(401).json({
      ok: false,
      error: 'Unauthorized',
      hint: 'Provide X-API-Key header, Authorization: Bearer <apiKey>, ?apiKey=<apiKey>, or HTTP Basic Auth.',
    });
  }

  res.setHeader('WWW-Authenticate', 'Basic realm="OzoneCast Studio - OZONE.FM Admin"');
  return res.status(401).send('Authentication required: Enter your Icecast Admin username and password.');
});

app.use(express.json({ limit: '5mb' }));

// Built-in gzip compression for JSON API responses >= 1 KB (zero extra npm deps)
app.use((req, res, next) => {
  const acceptEnc = String(req.headers['accept-encoding'] || '');
  if (!acceptEnc.includes('gzip')) return next();

  const origJson = res.json.bind(res);
  res.json = function compressedJson(body) {
    if (res.headersSent) return origJson(body);
    try {
      const jsonStr = JSON.stringify(body);
      if (jsonStr.length < 1024) {
        return origJson(body);
      }
      const gz = zlib.gzipSync(Buffer.from(jsonStr, 'utf8'), { level: 4 });
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Length', String(gz.length));
      return res.end(gz);
    } catch (_) {
      return origJson(body);
    }
  };
  next();
});

// In-memory Stale-While-Revalidate (SWR) cache for heavy SQLite analytical rollups
// Keeps live telemetry 100% real-time while preventing 10-30s cold-cache stalls on page open
const analyticsCache = new Map();
const analyticsRevalidating = new Set();
const ANALYTICS_MAX_STALE_MS = 15 * 60 * 1000; // Serve stale immediately up to 15 min & refresh in background

function getCachedAnalytics(key, ttlMs, computeFn) {
  const now = Date.now();
  const entry = analyticsCache.get(key);
  if (entry) {
    const age = now - entry.ts;
    if (age < ttlMs) {
      return entry.value;
    }
    if (age < ANALYTICS_MAX_STALE_MS) {
      if (!analyticsRevalidating.has(key)) {
        analyticsRevalidating.add(key);
        setImmediate(() => {
          try {
            const fresh = computeFn();
            analyticsCache.set(key, { ts: Date.now(), value: fresh });
          } catch (_) {
          } finally {
            analyticsRevalidating.delete(key);
          }
        });
      }
      return entry.value;
    }
  }
  const value = computeFn();
  analyticsCache.set(key, { ts: now, value });
  if (analyticsCache.size > 120) {
    const oldestKey = analyticsCache.keys().next().value;
    if (oldestKey !== undefined) analyticsCache.delete(oldestKey);
  }
  return value;
}

function invalidateAnalyticsCache() {
  analyticsCache.clear();
  analyticsRevalidating.clear();
}

// Automatically clear analytics cache after any successful mutating API call
app.use((req, res, next) => {
  if (req.method === 'POST' || req.method === 'PUT' || req.method === 'PATCH' || req.method === 'DELETE') {
    res.on('finish', () => {
      if (res.statusCode < 400 && req.path !== '/api/test-connection' && req.path !== '/api/poll') {
        invalidateAnalyticsCache();
      }
    });
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  lastModified: true,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('.html')) {
      res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
    } else if (filePath.endsWith('.js') || filePath.endsWith('.css') || filePath.endsWith('.png') || filePath.endsWith('.svg')) {
      // Versioned via ?v=N query params in index.html — safe to cache in browser
      res.setHeader('Cache-Control', 'public, max-age=86400');
    }
  },
}));

// Runtime telemetry state
let latestState = {
  lastUpdatedTs: 0,
  activeSourceMode: 'simulation', // 'live' | 'simulation' | 'imported'
  configuredMode: 'auto',
  connectionStatus: 'initializing', // 'connected' | 'proxy_blocked' | 'unreachable' | 'simulated' | 'imported'
  lastConnectionError: null,
  lastProbeLatencyMs: null,
  endpointUrl: 'https://live.ozone.fm:8443/admin/listclients.xsl?mount=/listen',
  mount: '/listen',
  listeners: [],
  reportedCount: 0,
  sourceMeta: {
    serverName: 'OZONE.FM — Live Broadcast',
    serverDescription: 'Ozone.FM 8443 Stream',
    contentType: 'audio/aacp',
    bitrate: 320,
    samplerate: 48000,
    channels: 2,
    title: 'Loading stream telemetry...',
    genre: 'Electronic / Radio',
    listenerPeak: 0,
    maxListeners: 500,
    listenUrl: 'https://live.ozone.fm:8443/listen',
    serverId: 'Icecast 2.4.4',
  },
};

let lastTrackSeen = '';
let trackStartTs = Date.now();
let pollTimer = null;
let isPolling = false;

/**
 * Enriches raw listener entries with User-Agent classification, GeoIP lookup,
 * and per-IP connection counts.
 */
function enrichListeners(rawListeners, mount = '/listen') {
  const ipCounts = new Map();
  for (const item of rawListeners) {
    ipCounts.set(item.ip, (ipCounts.get(item.ip) || 0) + 1);
  }
  const botIps = getBotIpsSet();
  const botAllowlist = getBotIpAllowlistSet();
  const botUaRules = getBotUserAgents();
  const adminIps = getAdminIpsSet();

  return rawListeners
    .map((item, idx) => {
      let ua = parseUserAgent(item.userAgent);
      const allowlisted = botAllowlist.has(item.ip);
      const isManualBot = !allowlisted && (botIps.has(item.ip) || matchesCustomBotUa(item.userAgent, ua.player, botUaRules));
      const isBot = !allowlisted && (isManualBot || ua.isRipper || ua.category === 'Bot / Ripper');
      if (allowlisted && ua.category === 'Bot / Ripper') {
        ua = {
          ...ua,
          category: 'Other Audio Client',
          isRipper: false,
        };
      } else if (isManualBot) {
        ua = {
          ...ua,
          category: 'Bot / Ripper',
          isRipper: true,
          isManualBot: true,
        };
      }
      const geo = lookupIp(item.ip);
      const isAdmin = adminIps.has(geo.ip) || adminIps.has(item.ip);
      return {
        clientId: String(item.clientId || `${item.ip}-${idx}`),
        ip: geo.ip,
        connectedSeconds: Number(item.connectedSeconds) || 0,
        userAgent: item.userAgent,
        mount: item.mount || mount,
        lag: item.lag || 0,
        connectionsFromIp: ipCounts.get(item.ip) || 1,
        isBot,
        isManualBot,
        isAdmin,
        ua,
        geo,
      };
    })
    .sort((a, b) => b.connectedSeconds - a.connectedSeconds);
}

/**
 * Computes comprehensive breakdowns (Countries, Cities, Players, Categories, OS, Duration buckets)
 */
function computeBreakdowns(listeners) {
  const total = listeners.length || 1;

  // 1. Countries & Cities
  const countryMap = new Map();
  const cityMap = new Map();
  // 2. Players, Categories, OS
  const playerMap = new Map();
  const categoryMap = new Map();
  const osMap = new Map();

  // 3. Duration buckets
  const durationBuckets = [
    { id: 'u5m', label: '< 5 min', min: 0, max: 300, count: 0 },
    { id: '5to15m', label: '5 – 15 min', min: 300, max: 900, count: 0 },
    { id: '15to30m', label: '15 – 30 min', min: 900, max: 1800, count: 0 },
    { id: '30to60m', label: '30 – 60 min', min: 1800, max: 3600, count: 0 },
    { id: '1to2h', label: '1 – 2 hrs', min: 3600, max: 7200, count: 0 },
    { id: 'over2h', label: '2+ hrs', min: 7200, max: Infinity, count: 0 },
  ];

  let totalDurationSec = 0;

  for (const l of listeners) {
    const sec = l.connectedSeconds || 0;
    totalDurationSec += sec;

    for (const b of durationBuckets) {
      if (sec >= b.min && sec < b.max) {
        b.count++;
        break;
      }
    }

    // Country aggregation
    const cc = l.geo.countryCode || 'UN';
    if (!countryMap.has(cc)) {
      countryMap.set(cc, {
        countryCode: cc,
        countryName: l.geo.countryName || cc,
        count: 0,
        totalDurationSec: 0,
        lat: l.geo.lat,
        lon: l.geo.lon,
        uniqueIps: new Set(),
      });
    }
    const cEntry = countryMap.get(cc);
    cEntry.count++;
    cEntry.totalDurationSec += sec;
    cEntry.uniqueIps.add(l.ip);

    // City aggregation
    const cName = l.geo.countryName || cc;
    const rawCity = (l.geo.city || '').trim();
    const hasCity = Boolean(l.geo.hasCity && rawCity && rawCity !== cName);
    const displayCity = hasCity ? rawCity : `Unresolved City (${cName})`;
    const cityKey = hasCity ? `${rawCity}::${cc}` : `unresolved::${cc}`;
    if (!cityMap.has(cityKey)) {
      cityMap.set(cityKey, {
        city: displayCity,
        hasCity,
        countryCode: cc,
        countryName: cName,
        lat: l.geo.lat,
        lon: l.geo.lon,
        count: 0,
        totalDurationSec: 0,
        uniqueIps: new Set(),
      });
    }
    const cityEntry = cityMap.get(cityKey);
    cityEntry.count++;
    cityEntry.totalDurationSec += sec;
    cityEntry.uniqueIps.add(l.ip);

    // Player aggregation
    const pName = l.ua.player;
    playerMap.set(pName, (playerMap.get(pName) || 0) + 1);

    // Category aggregation
    const catName = l.ua.category;
    categoryMap.set(catName, (categoryMap.get(catName) || 0) + 1);

    // OS aggregation
    const osName = l.ua.os;
    osMap.set(osName, (osMap.get(osName) || 0) + 1);
  }

  const countries = Array.from(countryMap.values())
    .map(c => ({
      countryCode: c.countryCode,
      countryName: c.countryName,
      count: c.count,
      totalDurationSec: c.totalDurationSec,
      lat: c.lat,
      lon: c.lon,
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
      lat: c.lat,
      lon: c.lon,
      count: c.count,
      totalDurationSec: c.totalDurationSec,
      uniqueIps: c.uniqueIps ? c.uniqueIps.size : 1,
      sharePct: Number(((c.count / total) * 100).toFixed(1)),
      avgDurationSec: Math.round(c.totalDurationSec / c.count),
    }))
    .sort((a, b) => {
      if (b.count !== a.count) return b.count - a.count;
      if (a.hasCity !== b.hasCity) return a.hasCity ? -1 : 1;
      return a.city.localeCompare(b.city);
    });

  const toSortedDist = mapObj =>
    Array.from(mapObj.entries())
      .map(([name, count]) => ({
        name,
        count,
        sharePct: Number(((count / total) * 100).toFixed(1)),
      }))
      .sort((a, b) => b.count - a.count);

  const uniqueIps = new Set(listeners.map(l => l.ip)).size;
  const sortedDurations = listeners.map(l => l.connectedSeconds || 0).sort((a, b) => a - b);
  const avgSessionDurationSec = listeners.length > 0 ? Math.round(totalDurationSec / listeners.length) : 0;
  const medianSessionDurationSec =
    sortedDurations.length > 0 ? sortedDurations[Math.floor(sortedDurations.length / 2)] : 0;
  const p90SessionDurationSec =
    sortedDurations.length > 0 ? sortedDurations[Math.min(sortedDurations.length - 1, Math.floor(sortedDurations.length * 0.9))] : 0;
  const longestSessionSec = sortedDurations.length > 0 ? sortedDurations[sortedDurations.length - 1] : 0;
  const shortestSessionSec = sortedDurations.length > 0 ? sortedDurations[0] : 0;

  return {
    uniqueIps,
    duplicateConnections: Math.max(0, listeners.length - uniqueIps),
    avgSessionDurationSec,
    medianSessionDurationSec,
    p90SessionDurationSec,
    longestSessionSec,
    shortestSessionSec,
    totalActiveListeningHours: Number((totalDurationSec / 3600).toFixed(2)),
    countries,
    cities,
    players: toSortedDist(playerMap),
    categories: toSortedDist(categoryMap),
    platforms: toSortedDist(osMap),
    durationBuckets: durationBuckets.map(b => ({
      ...b,
      max: b.max === Infinity ? null : b.max,
      sharePct: listeners.length > 0 ? Number(((b.count / total) * 100).toFixed(1)) : 0,
    })),
  };
}

/**
 * Executes a single poll cycle according to current config.
 */
async function executePollCycle(forceLiveAttempt = false) {
  if (isPolling) return latestState;
  isPolling = true;

  try {
    const config = getConfig();
    const baseUrl = String(config.baseUrl || 'https://live.ozone.fm:8443').replace(/\/+$/, '');
    const mount = config.mount?.startsWith('/') ? config.mount : `/${config.mount || 'listen'}`;
    const endpointUrl = `${baseUrl}/admin/listclients.xsl?mount=${encodeURIComponent(mount)}`;

    let rawResult = null;
    let activeMode = 'live';
    let connectionStatus = 'connected';
    let lastError = null;
    let probeLatencyMs = null;

    if (config.sourceMode === 'simulation' && !forceLiveAttempt) {
      rawResult = stepSimulation(mount);
      activeMode = 'simulation';
      connectionStatus = 'simulated';
    } else {
      // Try live Icecast server first ('live' or 'auto' mode)
      const t0 = Date.now();
      try {
        rawResult = await fetchLiveIcecastTelemetry(config);
        probeLatencyMs = Date.now() - t0;
        activeMode = 'live';
        connectionStatus = 'connected';
        lastError = null;
      } catch (err) {
        probeLatencyMs = Date.now() - t0;
        lastError = err.message || 'Connection failed';
        const isProxyBlock = lastError.includes('403') || lastError.includes('Proxy');

        if (config.sourceMode === 'auto') {
          rawResult = stepSimulation(mount);
          activeMode = 'simulation';
          connectionStatus = isProxyBlock ? 'proxy_blocked' : 'unreachable';
        } else {
          // Strict 'live' mode: keep previous listeners or empty, surface error
          activeMode = 'live';
          connectionStatus = isProxyBlock ? 'proxy_blocked' : 'unreachable';
          rawResult = {
            listeners: latestState.activeSourceMode === 'live' ? latestState.listeners : [],
            reportedCount: 0,
            sourceMeta: latestState.sourceMeta,
          };
        }
      }
    }

    const enriched = enrichListeners(rawResult.listeners || [], mount);
    const currentTrack = rawResult.sourceMeta?.title || '';

    if (currentTrack && currentTrack !== lastTrackSeen) {
      trackStartTs = Date.now();
    }
    const trackProgressSec = currentTrack ? Math.max(0, Math.floor((Date.now() - trackStartTs) / 1000)) : 0;

    recordPollResult({
      mount,
      enrichedListeners: enriched,
      reportedPeak: rawResult.sourceMeta?.listenerPeak || enriched.length,
      currentTrack,
      trackProgressSec,
      bitrate: rawResult.sourceMeta?.bitrate || 320,
      sourceMode: activeMode,
      lastTrack: lastTrackSeen,
    });

    const autoBotRes = reconcileAutoDetectedBots(activeMode, { force: false });
    if (autoBotRes.flaggedIps && autoBotRes.flaggedIps.length > 0) {
      const autoFlaggedSet = new Set(autoBotRes.flaggedIps.map(f => f.ip));
      for (const l of enriched) {
        if (autoFlaggedSet.has(l.ip)) {
          l.isBot = true;
          l.isManualBot = true;
          l.ua = { ...(l.ua || {}), category: 'Bot / Ripper', isRipper: true };
        }
      }
    }

    if (currentTrack) {
      lastTrackSeen = currentTrack;
    }

    latestState = {
      lastUpdatedTs: Date.now(),
      activeSourceMode: activeMode,
      configuredMode: config.sourceMode,
      connectionStatus,
      lastConnectionError: lastError,
      lastProbeLatencyMs: probeLatencyMs,
      endpointUrl,
      baseUrl,
      mount,
      listeners: enriched,
      reportedCount: rawResult.reportedCount ?? enriched.length,
      sourceMeta: {
        ...latestState.sourceMeta,
        ...(rawResult.sourceMeta || {}),
      },
    };
  } finally {
    isPolling = false;
  }

  return latestState;
}

function schedulePoller() {
  if (pollTimer) clearInterval(pollTimer);
  const cfg = getConfig();
  const intervalMs = Math.max(3, Number(cfg.pollIntervalSec) || 10) * 1000;
  pollTimer = setInterval(() => {
    executePollCycle().catch(err => console.error('Poll error:', err.message));
  }, intervalMs);
}

// API: Full Dashboard Telemetry Payload
// Ultra-fast RAM-only live endpoint (< 5ms) so first page load paints live listeners & track immediately
app.get('/api/live-quick', (req, res) => {
  try {
    const excludeBots = req.query.excludeBots !== '0' && req.query.excludeBots !== 'false';
    const config = getConfig();
    const ipAliases = getIpAliasesMap();
    const adminIps = getAdminIpsSet();
    const botUserAgents = getBotUserAgents();
    const botIpsSet = getBotIpsSet();
    const botAllowlistSet = getBotIpAllowlistSet();

    const allListeners = (latestState.listeners || []).map(l => {
      if (botAllowlistSet.has(l.ip)) {
        return {
          ...l,
          isBot: false,
          isManualBot: false,
          ua: l.ua?.category === 'Bot / Ripper' ? { ...l.ua, category: 'Other Audio Client', isRipper: false } : l.ua,
        };
      }
      const isCustomBot = botIpsSet.has(l.ip) || matchesCustomBotUa(l.userAgent, l.ua?.player, botUserAgents);
      if (isCustomBot && !l.isBot) {
        return {
          ...l,
          isBot: true,
          isManualBot: true,
          ua: { ...(l.ua || {}), category: 'Bot / Ripper', isRipper: true, isManualBot: true },
        };
      }
      return l;
    });
    const nonAdminListeners = allListeners.filter(l => !l.isAdmin && !adminIps.has(l.ip));
    const humanListeners = nonAdminListeners.filter(l => !l.isBot);
    const botListeners = allListeners.filter(l => l.isBot);
    const deduplicatedHuman = deduplicateListenersByDevice(humanListeners);
    const liveChartPool = excludeBots ? deduplicatedHuman : deduplicateListenersByDevice(nonAdminListeners);
    const breakdownsLive = computeBreakdowns(liveChartPool);

    const listenersWithAliases = allListeners.map(l => ({
      ...l,
      friendlyName: ipAliases[l.ip]?.friendlyName || '',
      notes: ipAliases[l.ip]?.notes || '',
      sessionCount: l.sessionCount || 1,
      visitCount: l.visitCount || 1,
      activeDays: l.activeDays || 1,
      totalDurationSeconds: l.connectedSeconds || 0,
      longestSessionSeconds: l.connectedSeconds || 0,
    }));

    res.json({
      ok: true,
      quick: true,
      timestamp: latestState.lastUpdatedTs,
      excludeBots,
      connection: {
        activeSourceMode: latestState.activeSourceMode,
        configuredMode: latestState.configuredMode,
        status: latestState.connectionStatus,
        error: latestState.lastConnectionError,
        latencyMs: latestState.lastProbeLatencyMs,
        endpointUrl: latestState.endpointUrl,
        baseUrl: latestState.baseUrl,
        mount: latestState.mount,
        pollIntervalSec: config.pollIntervalSec,
      },
      stream: latestState.sourceMeta,
      kpis: {
        currentListeners: liveChartPool.length,
        totalListenersRaw: allListeners.length,
        humanListenersCount: deduplicatedHuman.length,
        humanStreamsCount: humanListeners.length,
        totalStreams: excludeBots ? humanListeners.length : nonAdminListeners.length,
        botListenersCount: botListeners.length,
        excludeBots,
        reportedListeners: liveChartPool.length,
        uniqueIps: breakdownsLive.uniqueIps,
        duplicateConnections: Math.max(0, (excludeBots ? humanListeners.length : nonAdminListeners.length) - liveChartPool.length),
        avgSessionDurationSec: breakdownsLive.avgSessionDurationSec,
        medianSessionDurationSec: breakdownsLive.medianSessionDurationSec,
        p90SessionDurationSec: breakdownsLive.p90SessionDurationSec,
        longestSessionSec: breakdownsLive.longestSessionSec,
        shortestSessionSec: breakdownsLive.shortestSessionSec,
        totalActiveListeningHours: breakdownsLive.totalActiveListeningHours,
        maxCapacity: latestState.sourceMeta.maxListeners || config.maxListenersCapacity || 500,
      },
      listeners: listenersWithAliases,
      ipAliases,
      breakdowns: {
        countries: breakdownsLive.countries,
        cities: breakdownsLive.cities,
        players: breakdownsLive.players,
        categories: breakdownsLive.categories,
        platforms: breakdownsLive.platforms,
        durationBuckets: breakdownsLive.durationBuckets,
      },
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/dashboard', async (req, res) => {
  try {
    if (latestState.lastUpdatedTs === 0) {
      await executePollCycle();
    }
    const rangeMinutes = Math.min(10080, Math.max(5, parseInt(req.query.rangeMinutes || '60', 10) || 60));
    const excludeBots = req.query.excludeBots !== '0' && req.query.excludeBots !== 'false';
    const modeForHistory = latestState.activeSourceMode === 'imported' ? 'live' : latestState.activeSourceMode;
    const config = getConfig();
    const tagRotationSuggestions = getCachedAnalytics(
      `tagSugg:${modeForHistory}`,
      60000,
      () => getTagRotationSuggestions(modeForHistory, false)
    );
    const ipAliases = getIpAliasesMap();
    const adminIps = getAdminIpsSet();
    const botUserAgents = getBotUserAgents();
    const botIpsSet = getBotIpsSet();
    const botAllowlistSet = getBotIpAllowlistSet();

    const allListeners = (latestState.listeners || []).map(l => {
      if (botAllowlistSet.has(l.ip)) {
        return {
          ...l,
          isBot: false,
          isManualBot: false,
          ua: l.ua?.category === 'Bot / Ripper' ? { ...l.ua, category: 'Other Audio Client', isRipper: false } : l.ua,
        };
      }
      const isCustomBot = botIpsSet.has(l.ip) || matchesCustomBotUa(l.userAgent, l.ua?.player, botUserAgents);
      if (isCustomBot && !l.isBot) {
        return {
          ...l,
          isBot: true,
          isManualBot: true,
          ua: { ...(l.ua || {}), category: 'Bot / Ripper', isRipper: true, isManualBot: true },
        };
      }
      return l;
    });
    const nonAdminListeners = allListeners.filter(l => !l.isAdmin && !adminIps.has(l.ip));
    const humanListeners = nonAdminListeners.filter(l => !l.isBot);
    const botListeners = allListeners.filter(l => l.isBot);

    // Deduplicate listeners by device/player:
    // Same IP and player/user-agent count as 1 listener,
    // unless under the same IP there are two separate players or agents.
    const deduplicatedHuman = deduplicateListenersByDevice(humanListeners);
    const liveChartPool = excludeBots ? deduplicatedHuman : deduplicateListenersByDevice(nonAdminListeners);

    // Dashboard charts, distributions, map pins, and time-of-day profiles honor the global excludeBots toggle (default ON)
    const breakdownsLive = computeBreakdowns(liveChartPool);
    const breakdowns24h = getCachedAnalytics(
      `bd:1440:${modeForHistory}:${excludeBots}`,
      45000,
      () => getHistoricalBreakdowns(1440, modeForHistory, excludeBots)
    );
    const breakdowns7d = getCachedAnalytics(
      `bd:10080:${modeForHistory}:${excludeBots}`,
      60000,
      () => getHistoricalBreakdowns(10080, modeForHistory, excludeBots)
    );
    const breakdownsAll = getCachedAnalytics(
      `bd:0:${modeForHistory}:${excludeBots}`,
      120000,
      () => getHistoricalBreakdowns(0, modeForHistory, excludeBots)
    );
    const stats24h = getCachedAnalytics(
      `stats24h:${modeForHistory}:${excludeBots}`,
      30000,
      () => getAggregatedStats(modeForHistory, excludeBots)
    );

    breakdowns24h.peak = stats24h.peak24h;
    breakdowns24h.peakTs = stats24h.peak24hTs;
    breakdowns7d.peak = stats24h.peak7d;
    breakdowns7d.peakTs = stats24h.peak7dTs;
    breakdownsAll.peak = stats24h.allTimePeak;
    breakdownsAll.peakTs = stats24h.allTimePeakTs;

    const breakdownsByPeriod = {
      live: {
        ...breakdownsLive,
        peak: stats24h.peak24h,
        peakTs: stats24h.peak24hTs,
        mapLocations: liveChartPool.map(l => ({
          ip: l.ip,
          lat: l.geo?.lat ?? l.lat,
          lon: l.geo?.lon ?? l.lon,
          city: l.geo?.city || l.city || '',
          countryCode: l.geo?.countryCode || l.countryCode || 'UN',
          countryName: l.geo?.countryName || l.countryName || '',
          player: l.ua?.player || l.player || 'Other',
          category: l.ua?.category || l.category || 'Other',
          os: l.ua?.os || l.os || 'Other',
          connectedSeconds: l.connectedSeconds,
          isBot: Boolean(l.isBot),
          activeStreams: l.streamCount || 1,
          friendlyName: ipAliases[l.ip]?.friendlyName || '',
          geo: l.geo || {
            lat: l.lat,
            lon: l.lon,
            city: l.city,
            countryCode: l.countryCode,
            countryName: l.countryName,
            hasCity: Boolean(l.city),
          },
          ua: l.ua || {
            player: l.player,
            category: l.category,
            os: l.os,
            isRipper: Boolean(l.isBot),
          },
        })),
        detractorSongs: breakdowns24h.detractorSongs,
        detractorSummary: breakdowns24h.detractorSummary,
      },
      '24h': breakdowns24h,
      '7d': breakdowns7d,
      all: breakdownsAll,
    };

    const history = getCachedAnalytics(
      `hist:${rangeMinutes}:${modeForHistory}:${excludeBots}`,
      20000,
      () => getHistoricalSeries(rangeMinutes, modeForHistory, excludeBots)
    );
    const trackChanges = getCachedAnalytics(
      `tracks:${rangeMinutes}:${modeForHistory}`,
      20000,
      () => getHistoricalTrackChanges(rangeMinutes, modeForHistory)
    );
    const timeOfDay = getCachedAnalytics(
      `tod:${modeForHistory}:${excludeBots}`,
      60000,
      () => getTimeOfDayProfile(modeForHistory, excludeBots)
    );
    const returningSortBy = req.query.returningSortBy || config.returningSortBy || 'total_time';
    const topReturningListeners = getCachedAnalytics(
      `topRet:${modeForHistory}:${returningSortBy}`,
      60000,
      () => getTopReturningListeners(5, modeForHistory, returningSortBy)
    );
    const habitRangeMinutes = Math.max(0, parseInt(req.query.habitRangeMinutes, 10) || 0);
    const habitSortBy = req.query.habitSortBy === 'sessions' ? 'sessions' : 'total_time';
    const topListenerHabits = getCachedAnalytics(
      `habits:${modeForHistory}:${habitSortBy}:${habitRangeMinutes}`,
      60000,
      () => getTopListenerHabitSummary(10, modeForHistory, {
        sortBy: habitSortBy,
        rangeMinutes: habitRangeMinutes,
      })
    );
    const overviewRangeMinutes = parseInt(req.query.overviewRangeMinutes, 10) === 10080 ? 10080 : 1440;
    const overviewRotation = getCachedAnalytics(
      `ovRot:${overviewRangeMinutes}:${modeForHistory}:${excludeBots}`,
      45000,
      () => getOverviewRotationIntelligence(overviewRangeMinutes, modeForHistory, excludeBots)
    );
    const rawOriginRange = req.query.originRangeMinutes !== undefined ? parseInt(req.query.originRangeMinutes, 10) : 10080;
    const originRangeMinutes = [0, 1440, 10080].includes(rawOriginRange) ? rawOriginRange : 10080;
    const originRotation = getCachedAnalytics(
      `orgRot:${originRangeMinutes}:${modeForHistory}:${excludeBots}`,
      60000,
      () => getOriginRotationIntelligence(originRangeMinutes, modeForHistory, excludeBots)
    );
    const rawPlayersRange = req.query.playersRangeMinutes !== undefined ? parseInt(req.query.playersRangeMinutes, 10) : 10080;
    const playersRangeMinutes = [0, 1440, 10080].includes(rawPlayersRange) ? rawPlayersRange : 10080;
    const playerIntelligence = getCachedAnalytics(
      `plrInt:${playersRangeMinutes}:${modeForHistory}:${excludeBots}`,
      60000,
      () => getPlayerGranularIntelligence(playersRangeMinutes, modeForHistory, excludeBots)
    );

    // Collect bot activity for dedicated bottom bot card (clone cached list before merging live bots)
    const cachedBotActivity = getCachedAnalytics(
      `botAct:1440:${modeForHistory}`,
      30000,
      () => getBotActivity(1440, modeForHistory)
    );
    const botActivity = {
      ...cachedBotActivity,
      bots: (cachedBotActivity.bots || []).map(b => ({ ...b })),
    };
    const activeBotIps = new Set(botListeners.map(b => b.ip));
    botActivity.activeCount = Math.max(botActivity.activeCount, botListeners.length);
    for (const b of botActivity.bots) {
      if (activeBotIps.has(b.ip)) {
        b.isActive = true;
      }
    }
    for (const bl of botListeners) {
      if (!botActivity.bots.some(b => b.ip === bl.ip)) {
        const newBot = {
          ip: bl.ip,
          friendlyName: ipAliases[bl.ip]?.friendlyName || '',
          countryCode: bl.geo?.countryCode || 'UN',
          countryName: bl.geo?.countryName || 'Unknown',
          city: bl.geo?.city || '',
          isp: bl.geo?.isp || '',
          userAgent: bl.userAgent || bl.ua?.raw || '',
          player: bl.ua?.player || 'Bot / Ripper',
          reason: 'Active Live Stream Connection',
          isExplicitBot: Boolean(bl.isManualBot),
          isActive: true,
          sessionCount: 1,
          totalDurationSeconds: bl.connectedSeconds || 0,
          firstSeen: Date.now() - (bl.connectedSeconds * 1000),
          lastSeen: Date.now(),
        };
        const cat = classifyBotCategory(newBot);
        newBot.categoryGroup = { id: cat.id, name: cat.name, icon: cat.icon };
        botActivity.bots.unshift(newBot);
      }
    }
    botActivity.total24hCount = botActivity.bots.length;

    // Recompute grouped categories reflecting live bot listeners
    const catMap = new Map();
    for (const def of BOT_CATEGORY_DEFS) {
      catMap.set(def.id, {
        ...def,
        activeCount: 0,
        totalCount: 0,
        bots: [],
      });
    }
    for (const b of botActivity.bots) {
      const cat = classifyBotCategory(b);
      b.categoryGroup = { id: cat.id, name: cat.name, icon: cat.icon };
      const group = catMap.get(cat.id) || catMap.get('other');
      group.totalCount++;
      if (b.isActive) group.activeCount++;
      group.bots.push(b);
    }
    botActivity.categories = Array.from(catMap.values()).filter(c => c.totalCount > 0);
    botActivity.autoDetectConfig = {
      enabled: config.autoBotEnabled !== false,
      cloudProbesEnabled: config.autoBotCloudProbes !== false,
      minSessions: Number(config.autoBotMinSessions) || 8,
      maxAvgSec: Number(config.autoBotMaxAvgSec) || 15,
      maxSessionSec: Number(config.autoBotMaxSessionSec) || 45,
    };

    const listenersSummaryAll = getCachedAnalytics(
      `listSum:${modeForHistory}`,
      60000,
      () => getListenersHistoricalSummary(modeForHistory)
    );
    const activeListenersSummary = {};
    const listenersWithAliases = allListeners.map(l => {
      const h = listenersSummaryAll[l.ip] || null;
      if (h) activeListenersSummary[l.ip] = h;
      return {
        ...l,
        friendlyName: ipAliases[l.ip]?.friendlyName || '',
        notes: ipAliases[l.ip]?.notes || '',
        historySummary: h,
        sessionCount: h?.visitCount || h?.sessionCount || 1,
        visitCount: h?.visitCount || h?.sessionCount || 1,
        activeDays: h?.activeDays || 1,
        allTimeRank: h?.allTimeRank || null,
        totalDurationSeconds: h?.totalDurationSeconds || l.connectedSeconds || 0,
        longestSessionSeconds: h?.longestSessionSeconds || l.connectedSeconds || 0,
        firstSeen: h?.firstSeen || 0,
      };
    });

    const listenerRetention = getCachedAnalytics(
      `retention:1440:${modeForHistory}`,
      45000,
      () => getNewListenerRetentionSummary(1440, modeForHistory)
    );

    res.json({
      ok: true,
      timestamp: latestState.lastUpdatedTs,
      excludeBots,
      connection: {
        activeSourceMode: latestState.activeSourceMode,
        configuredMode: latestState.configuredMode,
        status: latestState.connectionStatus,
        error: latestState.lastConnectionError,
        latencyMs: latestState.lastProbeLatencyMs,
        endpointUrl: latestState.endpointUrl,
        baseUrl: latestState.baseUrl,
        mount: latestState.mount,
        pollIntervalSec: config.pollIntervalSec,
      },
      stream: latestState.sourceMeta,
      kpis: {
        currentListeners: liveChartPool.length,
        totalListenersRaw: allListeners.length,
        humanListenersCount: deduplicatedHuman.length,
        humanStreamsCount: humanListeners.length,
        totalStreams: excludeBots ? humanListeners.length : nonAdminListeners.length,
        botListenersCount: botListeners.length,
        excludeBots,
        reportedListeners: liveChartPool.length,
        uniqueIps: breakdownsLive.uniqueIps,
        duplicateConnections: Math.max(0, (excludeBots ? humanListeners.length : nonAdminListeners.length) - liveChartPool.length),
        avgSessionDurationSec: breakdownsLive.avgSessionDurationSec,
        medianSessionDurationSec: breakdownsLive.medianSessionDurationSec,
        p90SessionDurationSec: breakdownsLive.p90SessionDurationSec,
        longestSessionSec: breakdownsLive.longestSessionSec,
        shortestSessionSec: breakdownsLive.shortestSessionSec,
        totalActiveListeningHours: breakdownsLive.totalActiveListeningHours,
        peak24h: Math.max(stats24h.peak24h, liveChartPool.length),
        peak24hTs: stats24h.peak24hTs,
        peak7d: Math.max(stats24h.peak7d || stats24h.peak24h, liveChartPool.length),
        peak7dTs: stats24h.peak7dTs || stats24h.peak24hTs,
        allTimePeak: Math.max(stats24h.allTimePeak, liveChartPool.length),
        allTimePeakTs: stats24h.allTimePeakTs || stats24h.peak24hTs,
        totalSessions24h: stats24h.totalSessions24h,
        uniqueIps24h: Math.max(stats24h.uniqueIps24h, breakdownsLive.uniqueIps),
        uniqueCountries24h: Math.max(stats24h.uniqueCountries24h, breakdownsLive.countries.length),
        totalListeningHours24h: Math.max(stats24h.totalListeningHours24h, breakdownsLive.totalActiveListeningHours),
        returningListenerCount: stats24h.returningListenerCount,
        returningMinAvgSec: config.returningMinAvgSec ?? 60,
        returningSortBy: config.returningSortBy || returningSortBy || 'total_time',
        returningExcludeBots: excludeBots,
        maxCapacity: latestState.sourceMeta.maxListeners || config.maxListenersCapacity || 500,
      },
      listeners: listenersWithAliases,
      listenersSummary: activeListenersSummary,
      ipAliases,
      botActivity,
      botUserAgents,
      breakdowns: {
        countries: breakdownsLive.countries,
        cities: breakdownsLive.cities,
        players: breakdownsLive.players,
        categories: breakdownsLive.categories,
        platforms: breakdownsLive.platforms,
        durationBuckets: breakdownsLive.durationBuckets,
      },
      breakdownsByPeriod,
      detractorSongs: breakdowns24h.detractorSongs || getDetractorSongs(1440, modeForHistory, excludeBots, 10),
      detractorSummary: breakdowns24h.detractorSummary || getDetractorSummary(1440, modeForHistory, excludeBots),
      timeOfDay,
      topReturningListeners,
      topListenerHabits,
      overviewRotation,
      originRotation,
      playerIntelligence,
      tagRotationSuggestions,
      listenerRetention,
      history,
      trackChanges,
      recentEvents: stats24h.recentEvents,
    });
  } catch (err) {
    console.error('Error in /api/dashboard handler:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API: Detractor Songs (Tune-Outs & Drop-offs)
app.get('/api/detractor-songs', (req, res) => {
  const rangeMinutes = req.query.rangeMinutes !== undefined ? parseInt(req.query.rangeMinutes, 10) : 1440;
  const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '10', 10)));
  const mode = latestState.activeSourceMode === 'imported' ? 'live' : latestState.activeSourceMode;
  const songs = getDetractorSongs(rangeMinutes, mode, true, limit);
  const summary = getDetractorSummary(rangeMinutes, mode, true);
  res.json({ ok: true, rangeMinutes, excludeBots: true, songs, summary });
});

// API: Get ignored/downtime stream placeholders
app.get('/api/detractor-songs/ignored', (_req, res) => {
  res.json({ ok: true, ignoredTracks: getIgnoredDetractorTracks() });
});

// API: Add track to ignored detractor list
app.post('/api/detractor-songs/ignore', (req, res) => {
  const track = (req.body?.track || '').trim();
  const reason = (req.body?.reason || 'Downtime / Test stream placeholder').trim();
  if (!track) {
    return res.status(400).json({ ok: false, error: 'Track title is required' });
  }
  const ok = ignoreDetractorTrack(track, reason);
  res.json({ ok, track, message: `Excluded "${track}" from detractor rankings.` });
});

// API: Remove track from ignored detractor list
app.post('/api/detractor-songs/unignore', (req, res) => {
  const track = (req.body?.track || '').trim();
  if (!track) {
    return res.status(400).json({ ok: false, error: 'Track title is required' });
  }
  const ok = unignoreDetractorTrack(track);
  res.json({ ok, track, message: `Restored "${track}" to detractor rankings.` });
});

// API: Time-of-Day Audience Profile & Day-of-Week Breakdown
app.get('/api/time-of-day', (req, res) => {
  const day = req.query.day || 'all';
  const excludeBots = req.query.excludeBots !== '0' && req.query.excludeBots !== 'false';
  const mode = latestState.activeSourceMode === 'imported' ? 'live' : latestState.activeSourceMode;
  const profile = getTimeOfDayProfile(mode, excludeBots, day);
  res.json({ ok: true, excludeBots, activeDay: day, profile });
});

// API: New Listener Retention & Conversion Breakdown
app.get('/api/listeners/retention', (req, res) => {
  try {
    const range = Math.max(0, parseInt(req.query.range, 10) || 1440);
    const mode = req.query.mode || latestState.activeSourceMode || 'live';
    const retention = getNewListenerRetentionSummary(range, mode);
    res.json({ ok: true, rangeMinutes: range, retention });
  } catch (err) {
    console.error('Error fetching listener retention:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API: Top 10 Listener Habit Summary (strictly Top 10 only)
app.get('/api/listeners/habits', (req, res) => {
  try {
    const rangeMinutes = Math.max(0, parseInt(req.query.range, 10) || 0);
    const sortBy = req.query.sortBy === 'sessions' ? 'sessions' : 'total_time';
    const rawMode = req.query.mode || latestState.activeSourceMode || 'live';
    const mode = rawMode === 'imported' ? 'live' : rawMode;
    const habits = getTopListenerHabitSummary(10, mode, { sortBy, rangeMinutes });
    res.json({ ok: true, limit: 10, rangeMinutes, sortBy, habits });
  } catch (err) {
    console.error('Error fetching Top 10 listener habits:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API: Overview Program Director Rotation & Growth Intelligence
app.get('/api/overview/rotation', (req, res) => {
  try {
    const rangeMinutes = parseInt(req.query.range, 10) === 10080 ? 10080 : 1440;
    const excludeBots = req.query.excludeBots !== '0' && req.query.excludeBots !== 'false';
    const rawMode = req.query.mode || latestState.activeSourceMode || 'live';
    const mode = rawMode === 'imported' ? 'live' : rawMode;
    const overviewRotation = getOverviewRotationIntelligence(rangeMinutes, mode, excludeBots);
    res.json({ ok: true, rangeMinutes, excludeBots, overviewRotation });
  } catch (err) {
    console.error('Error fetching overview rotation intelligence:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API: Origin Geo-Targeted Rotation & Market Intelligence
app.get('/api/origin/rotation', (req, res) => {
  try {
    const rawRange = req.query.range !== undefined ? parseInt(req.query.range, 10) : 10080;
    const rangeMinutes = [0, 1440, 10080].includes(rawRange) ? rawRange : 10080;
    const excludeBots = req.query.excludeBots !== '0' && req.query.excludeBots !== 'false';
    const rawMode = req.query.mode || latestState.activeSourceMode || 'live';
    const mode = rawMode === 'imported' ? 'live' : rawMode;
    const originRotation = getOriginRotationIntelligence(rangeMinutes, mode, excludeBots);
    res.json({ ok: true, rangeMinutes, excludeBots, originRotation });
  } catch (err) {
    console.error('Error fetching origin rotation intelligence:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API: Granular Players, Listening Contexts, Devices & Raw User-Agent Intelligence
app.get('/api/players/intelligence', (req, res) => {
  try {
    const rawRange = req.query.range !== undefined ? parseInt(req.query.range, 10) : 10080;
    const rangeMinutes = [0, 1440, 10080].includes(rawRange) ? rawRange : 10080;
    const excludeBots = req.query.excludeBots !== '0' && req.query.excludeBots !== 'false';
    const rawMode = req.query.mode || latestState.activeSourceMode || 'live';
    const mode = rawMode === 'imported' ? 'live' : rawMode;
    const playerIntelligence = getPlayerGranularIntelligence(rangeMinutes, mode, excludeBots);
    res.json({ ok: true, rangeMinutes, excludeBots, playerIntelligence });
  } catch (err) {
    console.error('Error fetching granular player intelligence:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API: Custom Bot User-Agent / Player Exclusions (global across all graphs)
app.get('/api/bots/user-agents', (_req, res) => {
  res.json({ ok: true, rules: getBotUserAgents() });
});

app.post('/api/bots/user-agents', (req, res) => {
  try {
    const pattern = String(req.body?.pattern || '').trim();
    const matchType = ['exact', 'player', 'contains'].includes(req.body?.matchType) ? req.body.matchType : 'exact';
    const label = String(req.body?.label || pattern).trim();
    const reason = String(req.body?.reason || 'Excluded as Bot from graphs').trim();
    if (!pattern) {
      return res.status(400).json({ ok: false, error: 'Pattern is required' });
    }
    addBotUserAgent(pattern, matchType, label, reason);
    res.json({ ok: true, pattern, matchType, rules: getBotUserAgents() });
  } catch (err) {
    console.error('Error adding bot user-agent rule:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.delete('/api/bots/user-agents', (req, res) => {
  try {
    const pattern = String(req.body?.pattern || req.query?.pattern || '').trim();
    if (!pattern) {
      return res.status(400).json({ ok: false, error: 'Pattern is required' });
    }
    removeBotUserAgent(pattern);
    res.json({ ok: true, pattern, rules: getBotUserAgents() });
  } catch (err) {
    console.error('Error removing bot user-agent rule:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API: Configure behavioral short-session bot detector and run an immediate scan
app.post('/api/bots/auto-detect', (req, res) => {
  try {
    const body = req.body || {};
    const partial = {};
    if (typeof body.enabled === 'boolean') {
      partial.autoBotEnabled = body.enabled;
    }
    if (typeof body.cloudProbesEnabled === 'boolean') {
      partial.autoBotCloudProbes = body.cloudProbesEnabled;
    }
    if (body.minSessions !== undefined) {
      partial.autoBotMinSessions = Math.max(3, Math.min(200, parseInt(body.minSessions, 10) || 8));
    }
    if (body.maxAvgSec !== undefined) {
      partial.autoBotMaxAvgSec = Math.max(3, Math.min(120, parseInt(body.maxAvgSec, 10) || 15));
    }
    if (body.maxSessionSec !== undefined) {
      partial.autoBotMaxSessionSec = Math.max(10, Math.min(300, parseInt(body.maxSessionSec, 10) || 45));
    }
    const updatedCfg = Object.keys(partial).length > 0 ? updateConfig(partial) : getConfig();
    const mode = latestState.activeSourceMode === 'imported' ? 'live' : (latestState.activeSourceMode || 'live');
    const result = reconcileAutoDetectedBots(mode, { force: true });

    if (result.flaggedIps && result.flaggedIps.length > 0) {
      const newlyFlaggedSet = new Set(result.flaggedIps.map(f => f.ip));
      for (const l of latestState.listeners || []) {
        if (newlyFlaggedSet.has(l.ip)) {
          l.isBot = true;
          l.isManualBot = true;
          l.ua = { ...(l.ua || {}), category: 'Bot / Ripper', isRipper: true };
        }
      }
    }

    res.json({
      ok: true,
      ...result,
      autoDetectConfig: {
        enabled: updatedCfg.autoBotEnabled !== false,
        cloudProbesEnabled: updatedCfg.autoBotCloudProbes !== false,
        minSessions: Number(updatedCfg.autoBotMinSessions) || 8,
        maxAvgSec: Number(updatedCfg.autoBotMaxAvgSec) || 15,
        maxSessionSec: Number(updatedCfg.autoBotMaxSessionSec) || 45,
      },
    });
  } catch (err) {
    console.error('Error in POST /api/bots/auto-detect:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// API: Force immediate poll
app.post('/api/poll', async (req, res) => {
  await executePollCycle(Boolean(req.body?.forceLive));
  res.json({ ok: true, status: latestState.connectionStatus, count: latestState.listeners.length });
});

// API: IP session history & geolocation lookup
app.get('/api/ip/:ip', async (req, res) => {
  try {
    const rawIp = req.params.ip;
    const geo = await resolveIpHighAccuracy(rawIp, 1500);
    const modeForHistory = latestState.activeSourceMode === 'imported' ? 'live' : (latestState.activeSourceMode || 'live');
    const history = getIpHistory(geo.ip, modeForHistory);
    const linkedIps = Array.isArray(history?.linkedIps) && history.linkedIps.length > 0 ? history.linkedIps : [geo.ip];
    const linkedIpSet = new Set(linkedIps);
    const activeMatches = (latestState.listeners || []).filter(l => linkedIpSet.has(l.ip));
    const currentTrackProgressSec = latestState.sourceMeta?.title
      ? Math.max(0, Math.floor((Date.now() - trackStartTs) / 1000))
      : 0;

    res.json({
      ok: true,
      ip: geo.ip,
      linkedIps,
      linkedIpDetails: history?.linkedIpDetails || [],
      friendlyName: history?.friendlyName || '',
      notes: history?.notes || '',
      geo,
      activeConnections: activeMatches,
      currentTrack: latestState.sourceMeta?.title || '',
      currentTrackProgressSec,
      history: history || { summary: {}, sessions: [] },
    });
  } catch (err) {
    console.error('Error in /api/ip/:ip handler:', err.message);
    const fallbackGeo = lookupIp(req.params.ip);
    res.json({
      ok: true,
      ip: fallbackGeo.ip,
      linkedIps: [fallbackGeo.ip],
      linkedIpDetails: [],
      friendlyName: '',
      notes: '',
      geo: fallbackGeo,
      activeConnections: [],
      currentTrack: latestState.sourceMeta?.title || '',
      currentTrackProgressSec: 0,
      history: { summary: {}, sessions: [] },
    });
  }
});

// API: Save or clear friendly name / alias for an IP address
app.post('/api/ip/:ip/alias', (req, res) => {
  try {
    const geo = lookupIp(req.params.ip);
    const { friendlyName, notes } = req.body || {};
    const saved = setIpAlias(geo.ip, friendlyName, notes);
    const modeForHistory = latestState.activeSourceMode === 'imported' ? 'live' : (latestState.activeSourceMode || 'live');
    const reconciled = reconcileAutoLinkedTags(modeForHistory, { applyAutoLinks: true });
    res.json({
      ok: true,
      alias: saved,
      autoLinked: reconciled.autoLinked || [],
      suggestions: reconciled.suggestions || [],
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// API: Unlink an IP from its tag (and remember dismissal so it is never re-linked automatically)
app.post('/api/ip/:ip/unlink-tag', (req, res) => {
  try {
    const geo = lookupIp(req.params.ip);
    const result = unlinkIpFromTag(geo.ip);
    const modeForHistory = latestState.activeSourceMode === 'imported' ? 'live' : (latestState.activeSourceMode || 'live');
    const suggestions = getTagRotationSuggestions(modeForHistory, true);
    res.json({ ok: true, ...result, suggestions });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// API: Accept a medium-confidence IP rotation suggestion (merge IP into suggested tag)
app.post('/api/listeners/tag-suggestions/accept', (req, res) => {
  try {
    const { ip, tag } = req.body || {};
    if (!ip || !tag) {
      return res.status(400).json({ ok: false, error: 'ip and tag are required' });
    }
    const geo = lookupIp(ip);
    const saved = setIpAlias(geo.ip, tag, '');
    const modeForHistory = latestState.activeSourceMode === 'imported' ? 'live' : (latestState.activeSourceMode || 'live');
    const reconciled = reconcileAutoLinkedTags(modeForHistory, { applyAutoLinks: true });
    res.json({
      ok: true,
      alias: saved,
      autoLinked: reconciled.autoLinked || [],
      suggestions: reconciled.suggestions || [],
    });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// API: Dismiss a medium-confidence IP rotation suggestion so it won't reappear
app.post('/api/listeners/tag-suggestions/dismiss', (req, res) => {
  try {
    const { ip, tag } = req.body || {};
    if (!ip || !tag) {
      return res.status(400).json({ ok: false, error: 'ip and tag are required' });
    }
    const geo = lookupIp(ip);
    const result = dismissTagSuggestion(geo.ip, tag);
    const modeForHistory = latestState.activeSourceMode === 'imported' ? 'live' : (latestState.activeSourceMode || 'live');
    const suggestions = getTagRotationSuggestions(modeForHistory, true);
    res.json({ ok: true, ...result, suggestions });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// API: Flag or unflag an IP as Bot / Ripper
app.post('/api/ip/:ip/bot', (req, res) => {
  try {
    const geo = lookupIp(req.params.ip);
    const { isBot, reason } = req.body || {};
    const updatedStatus = setBotIp(geo.ip, Boolean(isBot), reason || '');

    // Instantly update active listeners in latestState
    const botIps = getBotIpsSet();
    for (const l of latestState.listeners) {
      if (l.ip === geo.ip) {
        l.isBot = updatedStatus;
        l.isManualBot = updatedStatus;
        if (updatedStatus) {
          l.ua.category = 'Bot / Ripper';
          l.ua.isRipper = true;
        } else {
          const parsed = parseUserAgent(l.userAgent);
          l.ua.category = parsed.category === 'Bot / Ripper' ? 'Other Audio Client' : parsed.category;
          l.ua.isRipper = false;
        }
      }
    }

    res.json({ ok: true, ip: geo.ip, isBot: updatedStatus });
  } catch (err) {
    res.status(400).json({ ok: false, error: err.message });
  }
});

// API: Kick client(s)
app.post('/api/kick', async (req, res) => {
  const { clientId, clientIds, ip, mount } = req.body || {};
  const idsToKick = Array.isArray(clientIds) && clientIds.length > 0
    ? clientIds.map(String)
    : (clientId ? [String(clientId)] : []);

  if (idsToKick.length === 0 && !ip) {
    return res.status(400).json({ ok: false, error: 'clientId, clientIds, or ip is required' });
  }

  const config = getConfig();
  try {
    if (latestState.activeSourceMode === 'live') {
      let targetIds = [...idsToKick];
      if (targetIds.length === 0 && ip) {
        targetIds = (latestState.listeners || []).filter(l => l.ip === ip).map(l => String(l.clientId));
      }

      const kicked = [];
      for (const cid of targetIds) {
        try {
          await kickLiveIcecastClient(config, cid, mount || config.mount);
          kicked.push(cid);
        } catch (e) {
          console.warn(`Kick attempt failed for client #${cid}:`, e.message);
        }
      }
      logCustomEvent('kick', `Kicked listener ${ip || ''} (${kicked.length} stream(s): #${kicked.join(', #')}) from live server`, ip, mount || config.mount);
      await executePollCycle(true);
      return res.json({ ok: true, mode: 'live', message: `Disconnected ${kicked.length || 1} connection(s)` });
    } else {
      let targetIds = [...idsToKick];
      if (targetIds.length === 0 && ip) {
        targetIds = (latestState.listeners || []).filter(l => l.ip === ip).map(l => String(l.clientId));
      }
      for (const cid of targetIds) {
        kickSimulatedClient(cid);
      }
      latestState.listeners = latestState.listeners.filter(l => !targetIds.includes(String(l.clientId)));
      logCustomEvent('kick', `Kicked listener ${ip || ''} (${targetIds.length} stream(s))`, ip, mount || config.mount);
      return res.json({ ok: true, mode: latestState.activeSourceMode, message: `Disconnected ${targetIds.length} connection(s)` });
    }
  } catch (err) {
    return res.status(500).json({ ok: false, error: err.message });
  }
});

// API: Import raw listclients.xsl HTML or XML payload
app.post('/api/import-snapshot', (req, res) => {
  const { payload, mount } = req.body || {};
  if (!payload || typeof payload !== 'string') {
    return res.status(400).json({ ok: false, error: 'Paste the HTML or XML content from listclients.xsl' });
  }

  const targetMount = mount || latestState.mount || '/listen';
  const parsed = parseIcecastClientsPayload(payload, targetMount);
  if (parsed.listeners.length === 0) {
    return res.status(400).json({
      ok: false,
      error: 'No valid listener rows (IP, Connected Seconds, User-Agent) found in the provided XSL/XML payload.',
    });
  }

  const enriched = enrichListeners(parsed.listeners, targetMount);
  recordPollResult({
    mount: targetMount,
    enrichedListeners: enriched,
    reportedPeak: Math.max(parsed.reportedCount, enriched.length),
    currentTrack: parsed.sourceMeta?.title || latestState.sourceMeta.title,
    bitrate: parsed.sourceMeta?.bitrate || latestState.sourceMeta.bitrate,
    sourceMode: 'live',
    lastTrack: lastTrackSeen,
  });

  latestState = {
    ...latestState,
    lastUpdatedTs: Date.now(),
    activeSourceMode: 'imported',
    connectionStatus: 'imported',
    lastConnectionError: null,
    listeners: enriched,
    reportedCount: parsed.reportedCount,
  };

  logCustomEvent('import', `Imported ${enriched.length} listeners from raw ${parsed.format.toUpperCase()} snapshot`, '', targetMount);

  res.json({
    ok: true,
    importedCount: enriched.length,
    format: parsed.format,
  });
});

// API: Get & Update Server Connection Config
app.get('/api/config', (req, res) => {
  const cfg = getConfig();
  const apiKey = ensureApiKey();
  res.json({
    ok: true,
    config: { ...cfg, apiKey },
    apiKeyManagedByEnv: Boolean(process.env.API_KEY && process.env.API_KEY.trim()),
  });
});

app.post('/api/config', async (req, res) => {
  const body = req.body || {};
  const allowed = {};
  if (typeof body.baseUrl === 'string' && body.baseUrl.trim()) {
    allowed.baseUrl = body.baseUrl.trim().replace(/\/+$/, '');
  }
  if (typeof body.mount === 'string' && body.mount.trim()) {
    allowed.mount = body.mount.trim().startsWith('/') ? body.mount.trim() : `/${body.mount.trim()}`;
  }
  if (typeof body.username === 'string') {
    allowed.username = body.username.trim();
  }
  if (typeof body.password === 'string' && body.password.length > 0) {
    allowed.password = body.password;
  }
  if (body.pollIntervalSec !== undefined) {
    allowed.pollIntervalSec = Math.max(3, Math.min(300, parseInt(body.pollIntervalSec, 10) || 10));
  }
  if (typeof body.ignoreTlsErrors === 'boolean') {
    allowed.ignoreTlsErrors = body.ignoreTlsErrors;
  }
  if (['auto', 'live', 'simulation'].includes(body.sourceMode)) {
    allowed.sourceMode = body.sourceMode;
  }
  if (typeof body.stationName === 'string' && body.stationName.trim()) {
    allowed.stationName = body.stationName.trim();
  }
  if (body.maxListenersCapacity !== undefined) {
    allowed.maxListenersCapacity = Math.max(10, parseInt(body.maxListenersCapacity, 10) || 500);
  }
  if (body.returningMinAvgSec !== undefined) {
    allowed.returningMinAvgSec = Math.max(0, parseInt(body.returningMinAvgSec, 10) || 0);
  }
  if (body.returningSortBy !== undefined) {
    allowed.returningSortBy = body.returningSortBy === 'sessions' ? 'sessions' : 'total_time';
  }
  if (typeof body.returningExcludeBots === 'boolean') {
    allowed.returningExcludeBots = body.returningExcludeBots;
  }
  if (typeof body.requireDashboardAuth === 'boolean') {
    allowed.requireDashboardAuth = body.requireDashboardAuth;
  }
  if (typeof body.apiEnabled === 'boolean') {
    allowed.apiEnabled = body.apiEnabled;
  }
  if (typeof body.apiCorsOrigin === 'string' && body.apiCorsOrigin.trim()) {
    allowed.apiCorsOrigin = body.apiCorsOrigin.trim();
  }
  if (typeof body.autoBotEnabled === 'boolean') {
    allowed.autoBotEnabled = body.autoBotEnabled;
  }
  if (typeof body.autoBotCloudProbes === 'boolean') {
    allowed.autoBotCloudProbes = body.autoBotCloudProbes;
  }
  if (body.autoBotMinSessions !== undefined) {
    allowed.autoBotMinSessions = Math.max(3, Math.min(200, parseInt(body.autoBotMinSessions, 10) || 8));
  }
  if (body.autoBotMaxAvgSec !== undefined) {
    allowed.autoBotMaxAvgSec = Math.max(3, Math.min(120, parseInt(body.autoBotMaxAvgSec, 10) || 15));
  }
  if (body.autoBotMaxSessionSec !== undefined) {
    allowed.autoBotMaxSessionSec = Math.max(10, Math.min(300, parseInt(body.autoBotMaxSessionSec, 10) || 45));
  }

  const updated = updateConfig(allowed);
  const apiKey = ensureApiKey();
  schedulePoller();
  await executePollCycle(allowed.sourceMode === 'live');
  if (updated.autoBotEnabled !== false || updated.autoBotCloudProbes !== false) {
    const mode = latestState.activeSourceMode === 'imported' ? 'live' : (latestState.activeSourceMode || 'live');
    reconcileAutoDetectedBots(mode, { force: true });
  }

  res.json({
    ok: true,
    config: { ...updated, apiKey },
    apiKeyManagedByEnv: Boolean(process.env.API_KEY && process.env.API_KEY.trim()),
    connectionStatus: latestState.connectionStatus,
    activeSourceMode: latestState.activeSourceMode,
    error: latestState.lastConnectionError,
  });
});

// API: Regenerate persistent read-only External Insights API key (Admin Basic Auth only)
app.post('/api/config/regenerate-api-key', (_req, res) => {
  if (process.env.API_KEY && process.env.API_KEY.trim()) {
    return res.status(400).json({
      ok: false,
      error: 'API_KEY is pinned via environment variable. Update API_KEY in docker-compose.yml to change it.',
    });
  }
  const apiKey = regenerateApiKey();
  res.json({ ok: true, apiKey });
});

// API: Test direct connection to Icecast endpoint
app.post('/api/test-connection', async (req, res) => {
  const current = getConfig();
  const testCfg = {
    ...current,
    ...(req.body || {}),
  };
  const t0 = Date.now();
  try {
    const result = await fetchLiveIcecastTelemetry(testCfg);
    res.json({
      ok: true,
      latencyMs: Date.now() - t0,
      listenerCount: result.listeners.length,
      format: result.format,
      endpointUsed: result.endpointUsed,
      sourceMeta: result.sourceMeta,
    });
  } catch (err) {
    res.json({
      ok: false,
      latencyMs: Date.now() - t0,
      error: err.message,
    });
  }
});

// =========================================================================
// External Insights REST API (/api/v1/*) — Read-Only, Tool-Friendly JSON
// =========================================================================
const V1_RANGE_SHORTHANDS = {
  '1h': 60,
  '6h': 360,
  '12h': 720,
  '24h': 1440,
  '1d': 1440,
  '7d': 10080,
  '1w': 10080,
  '30d': 43200,
  'all': 0,
};

function parseV1Range(raw, defaultMinutes = 1440, allowedMinutes = null) {
  if (raw === undefined || raw === null || raw === '') return defaultMinutes;
  const normalized = String(raw).trim().toLowerCase();
  let minutes = null;
  if (Object.prototype.hasOwnProperty.call(V1_RANGE_SHORTHANDS, normalized)) {
    minutes = V1_RANGE_SHORTHANDS[normalized];
  } else {
    const num = parseInt(normalized, 10);
    if (Number.isFinite(num) && num >= 0) minutes = num;
  }
  if (minutes === null) return defaultMinutes;
  if (Array.isArray(allowedMinutes) && allowedMinutes.length > 0 && !allowedMinutes.includes(minutes)) {
    return defaultMinutes;
  }
  return minutes;
}

function formatV1RangeLabel(rangeMinutes) {
  if (rangeMinutes === 0) return 'all';
  if (rangeMinutes === 60) return '1h';
  if (rangeMinutes === 360) return '6h';
  if (rangeMinutes === 720) return '12h';
  if (rangeMinutes === 1440) return '24h';
  if (rangeMinutes === 10080) return '7d';
  if (rangeMinutes === 43200) return '30d';
  return `${rangeMinutes}m`;
}

function parseV1ExcludeBots(raw) {
  if (raw === undefined || raw === null || raw === '') return true;
  const s = String(raw).trim().toLowerCase();
  return s !== '0' && s !== 'false' && s !== 'no';
}

function getV1SourceMode(req) {
  const rawMode = req.query?.mode || latestState.activeSourceMode || 'live';
  return rawMode === 'imported' ? 'live' : rawMode;
}

function getV1Envelope(cfg) {
  return {
    ok: true,
    apiVersion: '1',
    generatedAt: new Date().toISOString(),
    station: cfg.stationName || latestState.sourceMeta?.serverName || 'OZONE.FM',
    mount: latestState.mount || cfg.mount || '/listen',
    sourceMode: latestState.activeSourceMode || 'live',
  };
}

function buildLiveSnapshotData(excludeBots) {
  const ipAliases = getIpAliasesMap();
  const adminIps = getAdminIpsSet();
  const allListeners = latestState.listeners || [];
  const nonAdminListeners = allListeners.filter(l => !adminIps.has(l.ip));
  const humanListeners = nonAdminListeners.filter(l => !l.isBot);
  const botListeners = nonAdminListeners.filter(l => l.isBot);
  const deduplicatedHuman = deduplicateListenersByDevice(humanListeners);
  const deduplicatedAll = deduplicateListenersByDevice(nonAdminListeners);
  const activePool = excludeBots ? deduplicatedHuman : deduplicatedAll;

  const nowMs = Date.now();
  const listeners = activePool.map(l => {
    const parsed = l.ua || parseUserAgent(l.userAgent || '');
    const connectedSec = Number(l.connectedSeconds) || 0;
    return {
      ip: l.ip,
      tag: ipAliases[l.ip]?.friendlyName || null,
      isBot: Boolean(l.isBot),
      connectedSeconds: connectedSec,
      joinedAt: new Date(nowMs - connectedSec * 1000).toISOString(),
      activeStreams: l.streamCount || 1,
      geo: {
        countryCode: l.geo?.countryCode || 'UN',
        countryName: l.geo?.countryName || 'Unknown',
        city: l.geo?.city || null,
        isp: l.geo?.isp || null,
      },
      player: {
        name: parsed.player || 'Other',
        version: parsed.playerVersion || null,
        channel: parsed.channel || parsed.category || 'Other',
        category: parsed.category || 'Other',
        device: parsed.deviceModel || parsed.formFactor || 'Unknown',
        os: parsed.os || 'Unknown',
        context: parsed.context || null,
        rawUserAgent: l.userAgent || parsed.raw || '',
      },
    };
  });

  return {
    humanListenersCount: deduplicatedHuman.length,
    humanStreamsCount: humanListeners.length,
    botListenersCount: botListeners.length,
    activeListenersCount: activePool.length,
    activeStreamsCount: excludeBots ? humanListeners.length : nonAdminListeners.length,
    listeners,
  };
}

// 1. Self-documenting API index
app.get('/api/v1', (req, res) => {
  const cfg = getConfig();
  const proto = req.headers['x-forwarded-proto'] || req.protocol || 'http';
  const host = req.get('host') || `localhost:${PORT}`;
  const baseUrl = `${proto}://${host}/api/v1`;

  res.json({
    ...getV1Envelope(cfg),
    description: 'Read-only External Insights REST API for OzoneCast Studio (Home Assistant, n8n, Grafana, Stream Deck, scripts & AI tools).',
    readmeUrl: `${baseUrl}/readme`,
    authentication: {
      methods: [
        'Header: X-API-Key: <apiKey>',
        'Header: Authorization: Bearer <apiKey>',
        'Query: ?apiKey=<apiKey>',
        'HTTP Basic Auth (Icecast Admin credentials)',
      ],
      readOnly: true,
    },
    endpoints: [
      {
        path: '/api/v1/summary',
        url: `${baseUrl}/summary?range=24h`,
        description: 'Compact all-in-one digest: live count, current track, 24h/7d volume & flow pulse, rotation health, top recommendations, top songs, top countries, and top players.',
        params: { range: '24h | 7d (default 24h)', excludeBots: '1 | 0 (default 1)' },
      },
      {
        path: '/api/v1/live',
        url: `${baseUrl}/live`,
        description: 'Real-time stream metadata, human/bot listener counts, and deduplicated active listeners with tags, geo, and granular player info.',
        params: { excludeBots: '1 | 0 (default 1)' },
      },
      {
        path: '/api/v1/overview',
        url: `${baseUrl}/overview?range=24h`,
        description: 'Audience Volume & Flow pulse (listeners, connections, drop-ins, drop-outs, period deltas, flowSeries) plus rotation KPIs, recommendations, Promote vs. Cut songs/artists, dayparts, and recent spins.',
        params: { range: '24h | 7d (default 24h)', excludeBots: '1 | 0 (default 1)' },
      },
      {
        path: '/api/v1/origin',
        url: `${baseUrl}/origin?range=7d`,
        description: 'Geo-rotation intelligence: Home vs. International TLH, stickiest & highest-bounce markets, off-peak anchor, broadcast clocks by region, top countries, and cities.',
        params: { range: '24h | 7d | all (default 7d)', excludeBots: '1 | 0 (default 1)' },
      },
      {
        path: '/api/v1/players',
        url: `${baseUrl}/players?range=7d`,
        description: 'Granular player, listening context, access channel, device model, and raw User-Agent intelligence (including top IPs & Cloud/DC share).',
        params: { range: '24h | 7d | all (default 7d)', excludeBots: '1 | 0 (default 1)' },
      },
      {
        path: '/api/v1/detractors',
        url: `${baseUrl}/detractors?range=24h&limit=20`,
        description: 'Detractor songs tune-out leaderboard, summary metrics, and ignored placeholder titles.',
        params: { range: '24h | 7d | all (default 24h)', limit: '1..50 (default 20)', excludeBots: '1 | 0 (default 1)' },
      },
      {
        path: '/api/v1/schedule',
        url: `${baseUrl}/schedule?day=all`,
        description: 'Time-of-day 24-hour audience profile and daypart breakdown.',
        params: { day: 'all | weekdays | weekend | mon..sun (default all)', excludeBots: '1 | 0 (default 1)' },
      },
      {
        path: '/api/v1/history',
        url: `${baseUrl}/history?range=24h`,
        description: 'Historical listener time-series snapshots and track change markers (ideal for Grafana / charting).',
        params: { range: '1h | 6h | 24h | 7d | all (default 24h)', excludeBots: '1 | 0 (default 1)' },
      },
      {
        path: '/api/v1/listeners/top',
        url: `${baseUrl}/listeners/top?range=7d`,
        description: 'Top listener habits, Top 5 returning listeners, and 24h new listener retention breakdown.',
        params: { range: '24h | 7d | 30d | all (default 7d)', sortBy: 'total_time | sessions', limit: '1..25 (default 10)' },
      },
      {
        path: '/api/v1/listeners/:ip',
        url: `${baseUrl}/listeners/<ip>`,
        description: 'Listener Dossier: merged tag IPs, geolocation & ISP, live connection state, cumulative stats, and session timeline with joined_at / left_at timestamps.',
        params: {},
      },
      {
        path: '/api/v1/bots',
        url: `${baseUrl}/bots?range=24h`,
        description: 'Detected bots, probes & rippers grouped by category plus custom bot User-Agent exclusion rules.',
        params: { range: '24h | 7d (default 24h)' },
      },
      {
        path: '/api/v1/directories',
        url: `${baseUrl}/directories`,
        description: 'Radio directory listings status (OnlineRadioBox, TuneIn, RadioExpert, Radio-Browser, Streema) with live/7d listeners, likes/favorites, deltas & Icecast attribution.',
        params: { refresh: '1 to bypass 15m cache' },
      },
    ],
  });
});

// 1b. Markdown API README served directly from the container
app.get('/api/v1/readme', (_req, res) => {
  const readmePath = path.join(__dirname, 'API.md');
  if (!fs.existsSync(readmePath)) {
    return res.status(404).json({ ok: false, error: 'API.md not found' });
  }
  res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
  return res.send(fs.readFileSync(readmePath, 'utf8'));
});

// 2. Compact all-in-one executive summary
app.get('/api/v1/summary', (req, res) => {
  try {
    const cfg = getConfig();
    const excludeBots = parseV1ExcludeBots(req.query.excludeBots);
    const rangeMinutes = parseV1Range(req.query.range, 1440, [1440, 10080]);
    const mode = getV1SourceMode(req);

    const live = buildLiveSnapshotData(excludeBots);
    const stats = getAggregatedStats(mode, excludeBots);
    const overview = getOverviewRotationIntelligence(rangeMinutes, mode, excludeBots);
    const origin = getOriginRotationIntelligence(rangeMinutes, mode, excludeBots);
    const players = getPlayerGranularIntelligence(rangeMinutes, mode, excludeBots);

    const pulse = overview.pulse || {};
    const kpis = overview.kpis || {};
    const scorecard = overview.scorecard || {};

    res.json({
      ...getV1Envelope(cfg),
      range: formatV1RangeLabel(rangeMinutes),
      rangeMinutes,
      excludeBots,
      live: {
        listeners: live.activeListenersCount,
        humanListeners: live.humanListenersCount,
        activeStreams: live.activeStreamsCount,
        bots: live.botListenersCount,
        currentTrack: latestState.sourceMeta?.title || '',
        bitrate: latestState.sourceMeta?.bitrate || 0,
        contentType: latestState.sourceMeta?.contentType || '',
        streamStatus: latestState.connectionStatus,
        peak24h: Math.max(stats.peak24h || 0, live.activeListenersCount),
        peak7d: Math.max(stats.peak7d || stats.peak24h || 0, live.activeListenersCount),
        allTimePeak: Math.max(stats.allTimePeak || 0, live.activeListenersCount),
      },
      volume: {
        uniqueListeners: pulse.uniqueListeners ?? 0,
        newListeners: pulse.newListeners ?? 0,
        returningListeners: pulse.returningListeners ?? 0,
        connections: pulse.connections ?? 0,
        tlhHours: pulse.tlhHours ?? 0,
        avgConnectionsPerListener: pulse.avgConnectionsPerListener ?? 0,
        dropIns: pulse.dropIns ?? 0,
        dropOuts: pulse.dropOuts ?? 0,
        earlyDropOuts: pulse.earlyDropOuts ?? 0,
        naturalDropOuts: pulse.naturalDropOuts ?? 0,
        stillListening: pulse.stillListening ?? 0,
        netFlow: pulse.netFlow ?? 0,
        deltas: pulse.deltas || null,
      },
      rotation: {
        healthScore: kpis.rotationHealthScore ?? 0,
        hookRatePct: kpis.hookRatePct ?? 0,
        newHookRatePct: kpis.newHookRatePct ?? 0,
        medianStaySec: kpis.medianStaySec ?? 0,
        avgStaySec: kpis.avgStaySec ?? 0,
        returnRatePct: kpis.returnRatePct ?? 0,
        totalSpins: kpis.totalSpins ?? 0,
        crowdBuilderSpins: kpis.crowdBuilderSpins ?? 0,
        heldSpins: kpis.heldSpins ?? 0,
        tuneOutSpins: kpis.tuneOutSpins ?? 0,
        biggestGrowthLever: kpis.biggestGrowthLever || null,
        deltas: kpis.deltas || null,
      },
      topRecommendations: (overview.recommendations || []).slice(0, 3).map(r => ({
        severity: r.severity,
        badge: r.badge,
        title: r.title,
        detail: r.detail,
      })),
      topSongs: {
        promote: (scorecard.promoteSongs || []).slice(0, 3),
        cut: (scorecard.cutSongs || []).slice(0, 3),
      },
      topCountries: (origin.markets || []).slice(0, 5).map(m => ({
        countryCode: m.countryCode,
        countryName: m.countryName,
        tlhHours: m.tlhHours,
        tlhSharePct: m.tlhSharePct,
        uniqueListeners: m.uniqueListeners,
        hookRatePct: m.hookRatePct,
        avgStaySec: m.avgStaySec,
      })),
      topPlayers: (players.players || []).slice(0, 5).map(p => ({
        player: p.player,
        channel: p.channel,
        tlhHours: p.tlhHours,
        tlhSharePct: p.tlhSharePct,
        uniqueListeners: p.uniqueListeners,
        hookRatePct: p.hookRatePct,
        avgStaySec: p.avgStaySec,
      })),
    });
  } catch (err) {
    console.error('Error in /api/v1/summary:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 3. Real-time live snapshot
app.get('/api/v1/live', (req, res) => {
  try {
    const cfg = getConfig();
    const excludeBots = parseV1ExcludeBots(req.query.excludeBots);
    const live = buildLiveSnapshotData(excludeBots);

    res.json({
      ...getV1Envelope(cfg),
      excludeBots,
      lastPollAt: latestState.lastUpdatedTs ? new Date(latestState.lastUpdatedTs).toISOString() : null,
      connectionStatus: latestState.connectionStatus,
      stream: {
        title: latestState.sourceMeta?.title || '',
        serverName: latestState.sourceMeta?.serverName || '',
        bitrate: latestState.sourceMeta?.bitrate || 0,
        samplerate: latestState.sourceMeta?.samplerate || 0,
        channels: latestState.sourceMeta?.channels || 2,
        contentType: latestState.sourceMeta?.contentType || '',
        genre: latestState.sourceMeta?.genre || '',
        listenUrl: latestState.sourceMeta?.listenUrl || '',
        maxListeners: latestState.sourceMeta?.maxListeners || cfg.maxListenersCapacity || 500,
      },
      counts: {
        activeListeners: live.activeListenersCount,
        humanListeners: live.humanListenersCount,
        humanStreams: live.humanStreamsCount,
        botListeners: live.botListenersCount,
        activeStreams: live.activeStreamsCount,
      },
      listeners: live.listeners,
    });
  } catch (err) {
    console.error('Error in /api/v1/live:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 4. Overview Audience Volume, Flow & Rotation Intelligence
app.get('/api/v1/overview', (req, res) => {
  try {
    const cfg = getConfig();
    const excludeBots = parseV1ExcludeBots(req.query.excludeBots);
    const rangeMinutes = parseV1Range(req.query.range, 1440, [1440, 10080]);
    const mode = getV1SourceMode(req);
    const overview = getOverviewRotationIntelligence(rangeMinutes, mode, excludeBots);

    res.json({
      ...getV1Envelope(cfg),
      range: formatV1RangeLabel(rangeMinutes),
      rangeMinutes,
      excludeBots,
      ...overview,
    });
  } catch (err) {
    console.error('Error in /api/v1/overview:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 5. Origin Geo-Rotation Intelligence
app.get('/api/v1/origin', (req, res) => {
  try {
    const cfg = getConfig();
    const excludeBots = parseV1ExcludeBots(req.query.excludeBots);
    const rangeMinutes = parseV1Range(req.query.range, 10080, [0, 1440, 10080]);
    const mode = getV1SourceMode(req);
    const origin = getOriginRotationIntelligence(rangeMinutes, mode, excludeBots);

    res.json({
      ...getV1Envelope(cfg),
      range: formatV1RangeLabel(rangeMinutes),
      rangeMinutes,
      excludeBots,
      ...origin,
    });
  } catch (err) {
    console.error('Error in /api/v1/origin:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 6. Granular Players, Devices & Raw User-Agent Intelligence
app.get('/api/v1/players', (req, res) => {
  try {
    const cfg = getConfig();
    const excludeBots = parseV1ExcludeBots(req.query.excludeBots);
    const rangeMinutes = parseV1Range(req.query.range, 10080, [0, 1440, 10080]);
    const mode = getV1SourceMode(req);
    const players = getPlayerGranularIntelligence(rangeMinutes, mode, excludeBots);

    res.json({
      ...getV1Envelope(cfg),
      range: formatV1RangeLabel(rangeMinutes),
      rangeMinutes,
      excludeBots,
      ...players,
    });
  } catch (err) {
    console.error('Error in /api/v1/players:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 7. Detractor Songs (Tune-Outs & Drop-Offs)
app.get('/api/v1/detractors', (req, res) => {
  try {
    const cfg = getConfig();
    const excludeBots = parseV1ExcludeBots(req.query.excludeBots);
    const rangeMinutes = parseV1Range(req.query.range, 1440, [0, 1440, 10080]);
    const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '20', 10) || 20));
    const mode = getV1SourceMode(req);

    const songs = getDetractorSongs(rangeMinutes, mode, excludeBots, limit);
    const summary = getDetractorSummary(rangeMinutes, mode, excludeBots);
    const ignoredTracks = getIgnoredDetractorTracks();

    res.json({
      ...getV1Envelope(cfg),
      range: formatV1RangeLabel(rangeMinutes),
      rangeMinutes,
      excludeBots,
      limit,
      summary,
      songs,
      ignoredTracks,
    });
  } catch (err) {
    console.error('Error in /api/v1/detractors:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 8. Time-of-Day Schedule & Daypart Profile
app.get('/api/v1/schedule', (req, res) => {
  try {
    const cfg = getConfig();
    const day = String(req.query.day || 'all').trim().toLowerCase();
    const excludeBots = parseV1ExcludeBots(req.query.excludeBots);
    const mode = getV1SourceMode(req);
    const profile = getTimeOfDayProfile(mode, excludeBots, day);

    res.json({
      ...getV1Envelope(cfg),
      day,
      excludeBots,
      profile,
    });
  } catch (err) {
    console.error('Error in /api/v1/schedule:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 9. Historical Listener Time-Series & Track Changes
app.get('/api/v1/history', (req, res) => {
  try {
    const cfg = getConfig();
    const excludeBots = parseV1ExcludeBots(req.query.excludeBots);
    const rangeMinutes = parseV1Range(req.query.range, 1440);
    const mode = getV1SourceMode(req);

    const series = getHistoricalSeries(rangeMinutes, mode, excludeBots);
    const trackChanges = getHistoricalTrackChanges(rangeMinutes, mode);

    res.json({
      ...getV1Envelope(cfg),
      range: formatV1RangeLabel(rangeMinutes),
      rangeMinutes,
      excludeBots,
      pointsCount: series.length,
      series,
      trackChanges,
    });
  } catch (err) {
    console.error('Error in /api/v1/history:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 10. Top Listeners, Habits & Retention
app.get('/api/v1/listeners/top', (req, res) => {
  try {
    const cfg = getConfig();
    const rangeMinutes = parseV1Range(req.query.range, 10080);
    const sortBy = req.query.sortBy === 'sessions' ? 'sessions' : 'total_time';
    const limit = Math.min(25, Math.max(1, parseInt(req.query.limit || '10', 10) || 10));
    const mode = getV1SourceMode(req);

    const habits = getTopListenerHabitSummary(limit, mode, { sortBy, rangeMinutes });
    const returningListeners = getTopReturningListeners(Math.min(limit, 10), mode, sortBy);
    const retention24h = getNewListenerRetentionSummary(1440, mode);

    res.json({
      ...getV1Envelope(cfg),
      range: formatV1RangeLabel(rangeMinutes),
      rangeMinutes,
      sortBy,
      limit,
      habits,
      returningListeners,
      retention24h,
    });
  } catch (err) {
    console.error('Error in /api/v1/listeners/top:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 11. Listener Dossier by IP
app.get('/api/v1/listeners/:ip', async (req, res) => {
  try {
    const cfg = getConfig();
    const geo = await resolveIpHighAccuracy(req.params.ip, 1500);
    const mode = getV1SourceMode(req);
    const history = getIpHistory(geo.ip, mode);
    const linkedIps = Array.isArray(history?.linkedIps) && history.linkedIps.length > 0 ? history.linkedIps : [geo.ip];
    const linkedIpSet = new Set(linkedIps);
    const activeConnections = (latestState.listeners || []).filter(l => linkedIpSet.has(l.ip));

    const sessions = (history?.sessions || []).map(s => ({
      ...s,
      joinedAtIso: s.joined_at ? new Date(s.joined_at).toISOString() : null,
      leftAtIso: s.left_at ? new Date(s.left_at).toISOString() : null,
    }));

    res.json({
      ...getV1Envelope(cfg),
      ip: geo.ip,
      tag: history?.friendlyName || null,
      notes: history?.notes || '',
      linkedIps,
      linkedIpDetails: history?.linkedIpDetails || [],
      geo,
      isLiveNow: activeConnections.length > 0,
      activeConnectionsCount: activeConnections.length,
      summary: history?.summary || {},
      sessions,
    });
  } catch (err) {
    console.error('Error in /api/v1/listeners/:ip:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// 12. Bots, Scrapers & Custom Bot User-Agent Rules
app.get('/api/v1/bots', (req, res) => {
  try {
    const cfg = getConfig();
    const rangeMinutes = parseV1Range(req.query.range, 1440, [1440, 10080]);
    const mode = getV1SourceMode(req);
    const activity = getBotActivity(rangeMinutes, mode);
    const customUserAgentRules = getBotUserAgents();

    res.json({
      ...getV1Envelope(cfg),
      range: formatV1RangeLabel(rangeMinutes),
      rangeMinutes,
      activeCount: activity.activeCount || 0,
      totalCount: (activity.bots || []).length,
      categories: activity.categories || [],
      bots: activity.bots || [],
      customUserAgentRules,
      autoDetectConfig: {
        enabled: cfg.autoBotEnabled !== false,
        cloudProbesEnabled: cfg.autoBotCloudProbes !== false,
        minSessions: Number(cfg.autoBotMinSessions) || 8,
        maxAvgSec: Number(cfg.autoBotMaxAvgSec) || 15,
        maxSessionSec: Number(cfg.autoBotMaxSessionSec) || 45,
      },
    });
  } catch (err) {
    console.error('Error in /api/v1/bots:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// =============================================================================
// Radio Directories Status & Telemetry (OnlineRadioBox, TuneIn, RadioExpert, Radio-Browser, Streema)
// =============================================================================
const DIRECTORY_CACHE_TTL_MS = 15 * 60 * 1000;
let directoryCache = { fetchedAt: 0, payload: null };
let directoryFetchInFlight = null;

async function buildDirectoryPayload(forceRefresh = false, sourceMode = 'live') {
  const cfg = getConfig();
  const urls = sanitizeDirectoryUrls(cfg.directoryUrls || {});
  const now = Date.now();
  const cacheFresh = directoryCache.payload && (now - directoryCache.fetchedAt) < DIRECTORY_CACHE_TTL_MS;

  let rawResult = directoryCache.payload;
  if (forceRefresh || !cacheFresh) {
    if (!directoryFetchInFlight) {
      directoryFetchInFlight = fetchAllDirectories(urls)
        .then(res => {
          for (const d of res.directories || []) {
            if (d.status !== 'error' && d.status !== 'disabled') {
              saveDirectorySnapshot(d);
            }
          }
          directoryCache = { fetchedAt: Date.now(), payload: res };
          return res;
        })
        .finally(() => {
          directoryFetchInFlight = null;
        });
    }
    rawResult = await directoryFetchInFlight;
  }

  const snapshots = getDirectorySnapshotsSummary();
  const attribution = getDirectoryIcecastAttribution(sourceMode);

  const directories = (rawResult?.directories || []).map(dir => {
    const snap = snapshots[dir.id] || null;
    // If live fetch errored but we have a previous persisted snapshot, surface last known metrics with stale indicator
    let effective = dir;
    let isStaleFallback = false;
    if (dir.status === 'error' && snap?.latest && snap.latest.metrics) {
      isStaleFallback = true;
      effective = {
        ...dir,
        metrics: snap.latest.metrics,
        details: snap.latest.details || dir.details,
        lastSuccessfulFetchAt: snap.fetchedAt,
      };
    }

    const icecast = attribution[dir.id] || {
      live: 0,
      sessions24h: 0,
      uniqueListeners24h: 0,
      sessions7d: 0,
      uniqueListeners7d: 0,
      totalSeconds7d: 0,
    };

    return {
      ...effective,
      isStaleFallback,
      deltas: snap?.deltas || null,
      historyCount: Array.isArray(snap?.history) ? snap.history.length : 0,
      icecast,
    };
  });

  const activeDirs = directories.filter(d => d.status !== 'disabled');
  const onlineCount = activeDirs.filter(d => ['online', 'reachable', 'linked'].includes(d.status)).length;
  const totalLikes = directories.reduce((acc, d) => acc + (Number(d.metrics?.likes) || 0), 0);
  const totalLikesDelta = directories.reduce((acc, d) => acc + (Number(d.deltas?.likes) || 0), 0);
  const totalLiveReported = directories.reduce((acc, d) => acc + (Number(d.metrics?.listenersLive) || 0), 0);
  const radioExpert7d = directories.find(d => d.id === 'radioexpert')?.metrics?.listeners7d ?? null;
  const rbClicks30d = directories.find(d => d.id === 'radiobrowser')?.metrics?.clicks30d ?? null;
  const totalIcecastSessions7d = Object.values(attribution).reduce((acc, b) => acc + (b.sessions7d || 0), 0);
  const totalIcecastSeconds7d = Object.values(attribution).reduce((acc, b) => acc + (b.totalSeconds7d || 0), 0);
  const totalIcecastLive = Object.values(attribution).reduce((acc, b) => acc + (b.live || 0), 0);

  return {
    ok: true,
    fetchedAt: directoryCache.fetchedAt || now,
    cacheTtlMinutes: Math.round(DIRECTORY_CACHE_TTL_MS / 60000),
    urls,
    summary: {
      totalDirectories: activeDirs.length,
      onlineCount,
      totalLikes,
      totalLikesDelta,
      totalLiveReported,
      radioExpert7d,
      rbClicks30d,
      totalIcecastLive,
      totalIcecastSessions7d,
      totalIcecastSeconds7d,
    },
    directories,
    otherDirectoryIcecast: attribution.otherDirectories || null,
  };
}

app.get('/api/directories', async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const data = await buildDirectoryPayload(forceRefresh, latestState.activeSourceMode || 'live');
    res.json(data);
  } catch (err) {
    console.error('Error in /api/directories:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.post('/api/directories/config', async (req, res) => {
  try {
    const incoming = req.body?.urls || req.body || {};
    const sanitized = sanitizeDirectoryUrls(incoming);
    updateConfig({ directoryUrls: sanitized });
    directoryCache = { fetchedAt: 0, payload: null };
    const data = await buildDirectoryPayload(true, latestState.activeSourceMode || 'live');
    res.json(data);
  } catch (err) {
    console.error('Error in POST /api/directories/config:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

app.get('/api/v1/directories', async (req, res) => {
  try {
    const cfg = getConfig();
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
    const mode = getV1SourceMode(req);
    const data = await buildDirectoryPayload(forceRefresh, mode);
    res.json({
      ...getV1Envelope(cfg),
      ...data,
    });
  } catch (err) {
    console.error('Error in /api/v1/directories:', err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Built-in 10-year self-signed TLS certificate & key fallback so HTTPS (port 3443)
// works out-of-the-box inside slim Docker containers even without /usr/bin/openssl installed.
const BUILTIN_TLS_CERT = `-----BEGIN CERTIFICATE-----
MIIDnzCCAoegAwIBAgIUf5hH1lpr4uzD9aHYpjODs256zqEwDQYJKoZIhvcNAQEL
BQAwXzELMAkGA1UEBhMCUk8xEDAOBgNVBAgMB1ByYWhvdmExETAPBgNVBAcMCFBs
b2llc3RpMREwDwYDVQQKDAhPWk9ORS5GTTEYMBYGA1UEAwwPb3pvbmVjYXN0Lmxv
Y2FsMB4XDTI2MTEwNzE4MjkxMVoXDTM2MTEwNDE4MjkxMVowXzELMAkGA1UEBhMC
Uk8xEDAOBgNVBAgMB1ByYWhvdmExETAPBgNVBAcMCFBsb2llc3RpMREwDwYDVQQK
DAhPWk9ORS5GTTEYMBYGA1UEAwwPb3pvbmVjYXN0LmxvY2FsMIIBIjANBgkqhkiG
9w0BAQEFAAOCAQ8AMIIBCgKCAQEAjEuZPDBM5O8K4jIVdxPbbDEp8PpdVQjcQGVa
KYAncEl6YqLqdF0e42rE1HA6BxoFnSgj+tVUv2kE3VA+czIPIkzrtXZx/9Bd9auW
wgUWtKCicdl0ybKrzbRfblwtPmwN37BowUBxC5QQjTtAiqH/lP2apIrj4QjK8FnN
W8w7OHJ/dTA3WPvz6JcTLwaPG2/eeCDhNYbFkSeFLBdBFMrV67hJfJWsJIT5g5Q8
RKs+X/2MDvQpp7NmALg2kfRLCMgi3pJU3KOqENCLV3ABSCeb/RfVKw3P4fHfmuoM
z6CfPQ8kX/tOtkYZzOfCeklzpdXB8XJKBuc5FitXdX5jgkxvOwIDAQABo1MwUTAd
BgNVHQ4EFgQUwTsnjr/iS8Q8e9Qpb784Oxv5tOEwHwYDVR0jBBgwFoAUwTsnjr/i
S8Q8e9Qpb784Oxv5tOEwDwYDVR0TAQH/BAUwAwEB/zANBgkqhkiG9w0BAQsFAAOC
AQEAS/rinptksg+dLjRLnoIUQR3byL4Bz+qM1/NKrPmzay9mN65WShhjTaBOwQ6c
w9ZKgF7GbcjQ/nxk97Ey4uNxnZ/WmLzv2J83eEnbjTdLfjF7YO8A8kj6xJgl+1uF
RzQMe+JtYfOBLJW2xvvSfpGXzsVL3yauHeANxxMFX2wJQPqIgltbQbSAoWv9STbX
cqpzb3WLo7jE0uAwa37BlcTaHXwW2XLsj0N2dQsqVZgO/omdM5D+tBC4cDNsAY+B
k+vEI8bfoBxQGGZDOxGGROWFFIFCBcIcn2DtjDcPbl/XwHTbsZQw6BMkYNi2VsmA
yv5sANoCaYYWUicVbHycBdHAFw==
-----END CERTIFICATE-----`;

const BUILTIN_TLS_KEY = `-----BEGIN PRIVATE KEY-----
MIIEvAIBADANBgkqhkiG9w0BAQEFAASCBKYwggSiAgEAAoIBAQCMS5k8MEzk7wri
MhV3E9tsMSnw+l1VCNxAZVopgCdwSXpioup0XR7jasTUcDoHGgWdKCP61VS/aQTd
UD5zMg8iTOu1dnH/0F31q5bCBRa0oKJx2XTJsqvNtF9uXC0+bA3fsGjBQHELlBCN
O0CKof+U/ZqkiuPhCMrwWc1bzDs4cn91MDdY+/PolxMvBo8bb954IOE1hsWRJ4Us
F0EUytXruEl8lawkhPmDlDxEqz5f/YwO9Cmns2YAuDaR9EsIyCLeklTco6oQ0ItX
cAFIJ5v9F9UrDc/h8d+a6gzPoJ89DyRf+062RhnM58J6SXOl1cHxckoG5zkWK1d1
fmOCTG87AgMBAAECggEADI0iNz4eUFL0dyUXl4YkGMtTNGxprNcJ7AxFOIuZu6l5
31jc6dkqOhqjY7AV+OxX4+X4m2hk2GpbADkSxTfiyQ+hp3k3x1+gWv9lZuk79/VG
YzIbCS/IwAgANlLdIgWvvhCTEUr5x26RMS7Ds5i8/AWDmsSUO4iPrgNoDxY37BuW
+Pb9SChXcvec0DT9zhgFGcRGdnF0blvKffc/kgEbCd14l4OoKZuwEpS3bd2BB83k
s7F9p2sfJ7EThalO0qMXHaWTpVo0TrhRyTuHf8vcUmeT/Jnr5KtCAPt5OUtidZRD
qHz2nf27/jbkVVvnAxc0CTBdlJGyPSgVqhYTClXWrQKBgQDEUIYgqiUojRaZPdXp
qQm94gWx8i2fwLxsMhLwmkMQNe45tEhke3heVJ90yCwqQUAKSzNjXLMWCWUCdO7i
Vdrb6/H9LemW3aOxMiJhFM9XrDe3EQ12F9VYZ7QiM4yPjPb7et3/Z4pdox1qSqod
kgmhJLfapFoS58nN7viEbwVYlQKBgQC28wHiCMN/iemNX124TEvr3bQStn80enHT
/kzBiegJ7TfjmMHX8/sAmXcccUkNCIbVgWCzvYt38nuiBeqlBV2Dz2HinLVFvhEr
fmlmRoLtWcPfbHKBoKPd5VUY0mlYP8U0kihq0vqNJfmXpycLbfGOS5JmQyr30XBP
aR7UcK8kjwKBgBaDlZ5RZQmNhLX2XX36oN9h+H075PeZRwKxi3KEfoRxauy7PEIp
1tgapF7kRgxih1Gm5jHTA8bXNPpfJrZWWk82c/4xMcTXjlpYAZFYrZ7EZW9dSUnt
2c3VttblSo18ASc+JA+SdE/g0RLLlU7m3KvaZitxBdN9OaugaGfnw5kxAoGAKSFt
FPI/cZcB6QS9v0d38ik/6M0awCOfH7gWbZShlEm+vO6E9hYmIjZebwiREdsO5UVX
BlHg3zCm1wBZhow0QAQJz7bHkkxu88ZRz+qeWNpLjRmGjNoevS5n+VKk2HBN18nc
SFfyeHVHLe8oegtXuVQIL/F94YU2qMPLaJuE5MUCgYABY5Q14+X+PBA45ageRBp5
6G4YBxNt9MdHufGYBN53MvlimpIgacFJTERm09rQCAQhewbECWAh9squYvnnSh1J
7WxHiymL78YghXBSi86j8rs6YI6rEJQad9FVr3t3z67zvSLWX+t17ccl3E2TBwVH
rzoJmLcBNELSgBqJT2NMFg==
-----END PRIVATE KEY-----`;

function ensureTlsCertificates() {
  const dataDir = path.join(__dirname, 'data');
  const certPath = process.env.TLS_CERT_PATH || path.join(dataDir, 'tls-cert.pem');
  const keyPath = process.env.TLS_KEY_PATH || path.join(dataDir, 'tls-key.pem');

  if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    try {
      return {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
      };
    } catch (_) {}
  }

  try {
    fs.writeFileSync(certPath, BUILTIN_TLS_CERT, 'utf8');
    fs.writeFileSync(keyPath, BUILTIN_TLS_KEY, 'utf8');
  } catch (_) {}

  return {
    key: BUILTIN_TLS_KEY,
    cert: BUILTIN_TLS_CERT,
  };
}

// Graceful shutdown handlers so Synology Container Manager does not log exit 143 as an unexpected crash
process.on('SIGTERM', () => {
  console.log('Received SIGTERM, shutting down gracefully...');
  process.exit(0);
});
process.on('SIGINT', () => {
  console.log('Received SIGINT, shutting down gracefully...');
  process.exit(0);
});
process.on('uncaughtException', err => {
  console.error('Uncaught exception (kept alive):', err);
});
process.on('unhandledRejection', err => {
  console.error('Unhandled rejection (kept alive):', err);
});

// Start HTTP + HTTPS servers immediately so container ports & healthcheck are ready without waiting on external poll
app.listen(PORT, '0.0.0.0', () => {
  console.log(`OzoneCast Telemetry Server (HTTP)  running on http://0.0.0.0:${PORT}`);
});

try {
  const tlsCreds = ensureTlsCertificates();
  https.createServer(tlsCreds, app).listen(HTTPS_PORT, '0.0.0.0', () => {
    console.log(`OzoneCast Telemetry Server (HTTPS) running on https://0.0.0.0:${HTTPS_PORT}`);
  });
} catch (err) {
  console.error('HTTPS server error:', err.message);
}

function warmDefaultAnalyticsCache() {
  try {
    const mode = latestState.activeSourceMode === 'imported' ? 'live' : (latestState.activeSourceMode || 'live');
    const cfg = getConfig();
    const returningSortBy = cfg.returningSortBy || 'total_time';
    getCachedAnalytics(`stats24h:${mode}:true`, 30000, () => getAggregatedStats(mode, true));
    getCachedAnalytics(`bd:1440:${mode}:true`, 45000, () => getHistoricalBreakdowns(1440, mode, true));
    getCachedAnalytics(`bd:10080:${mode}:true`, 60000, () => getHistoricalBreakdowns(10080, mode, true));
    getCachedAnalytics(`bd:0:${mode}:true`, 120000, () => getHistoricalBreakdowns(0, mode, true));
    getCachedAnalytics(`ovRot:1440:${mode}:true`, 45000, () => getOverviewRotationIntelligence(1440, mode, true));
    getCachedAnalytics(`orgRot:10080:${mode}:true`, 60000, () => getOriginRotationIntelligence(10080, mode, true));
    getCachedAnalytics(`plrInt:10080:${mode}:true`, 60000, () => getPlayerGranularIntelligence(10080, mode, true));
    getCachedAnalytics(`tod:${mode}:true`, 60000, () => getTimeOfDayProfile(mode, true));
    getCachedAnalytics(`topRet:${mode}:${returningSortBy}`, 60000, () => getTopReturningListeners(5, mode, returningSortBy));
    getCachedAnalytics(`habits:${mode}:total_time:0`, 60000, () => getTopListenerHabitSummary(10, mode, { sortBy: 'total_time', rangeMinutes: 0 }));
    getCachedAnalytics(`listSum:${mode}`, 60000, () => getListenersHistoricalSummary(mode));
    getCachedAnalytics(`botAct:1440:${mode}`, 30000, () => getBotActivity(1440, mode));
  } catch (_) {}
}

executePollCycle()
  .catch(err => console.error('Initial poll failed:', err.message))
  .finally(() => {
    schedulePoller();
    setTimeout(warmDefaultAnalyticsCache, 500);
  });

// Non-blocking background sync for Radio Directories (builds historical snapshot deltas)
setTimeout(() => {
  buildDirectoryPayload(true, 'live').catch(err => console.error('Initial directory sync failed:', err.message));
}, 6000);
setInterval(() => {
  buildDirectoryPayload(true, 'live').catch(err => console.error('Periodic directory sync failed:', err.message));
}, 30 * 60 * 1000);
