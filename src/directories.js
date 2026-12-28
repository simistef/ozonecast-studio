const cheerio = require('cheerio');

const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const DEFAULT_DIRECTORY_URLS = {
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
};

function sanitizeDirectoryUrls(input = {}) {
  const out = { ...DEFAULT_DIRECTORY_URLS };
  if (!input || typeof input !== 'object') return out;
  for (const key of Object.keys(DEFAULT_DIRECTORY_URLS)) {
    if (typeof input[key] === 'string') {
      const trimmed = input[key].trim();
      // Allow empty string to disable a directory, or http(s) URL
      if (!trimmed || /^https?:\/\//i.test(trimmed)) {
        out[key] = trimmed;
      }
    }
  }
  // Guard against accidental all-blank save: restore defaults if every slot is empty
  const anyConfigured = Object.values(out).some(v => typeof v === 'string' && v.trim().length > 0);
  if (!anyConfigured) {
    return { ...DEFAULT_DIRECTORY_URLS };
  }
  // Also recover from the earlier 5-field blank save where the original 5 keys were stored as ""
  const legacyKeys = ['onlineradiobox', 'tunein', 'radioexpert', 'radiobrowser', 'streema'];
  const allLegacyBlank = legacyKeys.every(k => input[k] === '');
  if (allLegacyBlank) {
    for (const k of legacyKeys) {
      out[k] = DEFAULT_DIRECTORY_URLS[k];
    }
  }
  return out;
}

function parseIntSafe(val) {
  if (val === null || val === undefined || val === '') return null;
  const cleaned = String(val).replace(/[^\d-]/g, '');
  if (!cleaned) return null;
  const n = parseInt(cleaned, 10);
  return Number.isFinite(n) ? n : null;
}

function parseFloatSafe(val) {
  if (val === null || val === undefined || val === '') return null;
  const cleaned = String(val).replace(',', '.').replace(/[^\d.-]/g, '');
  if (!cleaned) return null;
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? n : null;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      redirect: 'follow',
      signal: controller.signal,
      headers: {
        'User-Agent': BROWSER_UA,
        'Accept-Language': 'en-US,en;q=0.9,ro;q=0.8',
        ...(options.headers || {}),
      },
      ...options,
    });
    return res;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 1. Online Radio Box parser
 * Extracts: live listeners, likes, star rating, review count, stream URL, now playing, top tracks, reviews
 */
async function fetchOnlineRadioBox(url) {
  const fetchedAt = Date.now();
  const base = {
    id: 'onlineradiobox',
    name: 'Online Radio Box',
    icon: '📻',
    url,
    fetchedAt,
    status: 'unknown',
    statusLabel: 'Checking...',
    metrics: {
      listenersLive: null,
      listeners7d: null,
      likes: null,
      rating: null,
      reviewsCount: null,
      clicks30d: null,
      reliability: null,
    },
    details: {},
    error: null,
  };

  if (!url) {
    return { ...base, status: 'disabled', statusLabel: 'Disabled' };
  }

  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) {
      return { ...base, status: 'error', statusLabel: `HTTP ${res.status}`, error: `HTTP ${res.status}` };
    }
    const html = await res.text();
    const $ = cheerio.load(html);

    const likesText = $('.i-chart[title="rating"]').first().text().trim()
      || $('.i-chart').first().text().trim();
    const listenersText = $('.i-listeners[title="listeners"]').first().text().trim()
      || $('.i-listeners').first().text().trim();
    const ratingText = $('[itemprop="ratingValue"]').first().text().trim();
    const reviewsText = $('[itemprop="reviewCount"]').first().text().trim();

    const likes = parseIntSafe(likesText) ?? parseIntSafe(html.match(/class="i-chart"[^>]*>(\d+)</i)?.[1]);
    const listenersLive = parseIntSafe(listenersText) ?? parseIntSafe(html.match(/class="i-listeners"[^>]*>(\d+)</i)?.[1]);
    const rating = parseFloatSafe(ratingText) ?? parseFloatSafe(html.match(/itemprop="ratingValue"[^>]*>([\d.,]+)</i)?.[1]);
    const reviewsCount = parseIntSafe(reviewsText) ?? parseIntSafe(html.match(/itemprop="reviewCount"[^>]*>(\d+)</i)?.[1]);

    // Stream URL on file
    const streamUrl = $('[stream]').first().attr('stream')
      || html.match(/stream="(https?:\/\/[^"]+)"/i)?.[1]
      || '';
    const streamType = $('[streamType]').first().attr('streamType')
      || html.match(/streamType="([^"]+)"/i)?.[1]
      || '';

    // Now playing / recent playlist items
    const recentTracks = [];
    $('.track_history_item').each((idx, el) => {
      if (idx >= 5) return;
      const text = $(el).text().replace(/\s+/g, ' ').trim();
      if (text) recentTracks.push(text);
    });

    // Top songs on ORB
    const topTracks = [];
    $('.station__top-tracks li, .top-tracks li').each((idx, el) => {
      if (idx >= 5) return;
      const text = $(el).text().replace(/\s+/g, ' ').trim();
      if (text) topTracks.push(text);
    });

    // Latest reviews
    const reviews = [];
    $('.review__item, [itemprop="review"]').each((idx, el) => {
      if (idx >= 3) return;
      const author = $(el).find('[itemprop="author"], .review__author, .author').first().text().trim();
      const body = $(el).find('[itemprop="reviewBody"], .review__text, p').first().text().replace(/\s+/g, ' ').trim();
      const date = $(el).find('[itemprop="datePublished"], time, .review__date').first().text().trim();
      if (body) reviews.push({ author: author || 'Listener', body, date });
    });

    const isOfflineBanner = /stopped broadcasting/i.test(html) && !/display:\s*none[^>]*>[\s\S]{0,80}stopped broadcasting/i.test(html);
    const hasLiveTrack = recentTracks.length > 0;
    const status = (likes !== null || listenersLive !== null || hasLiveTrack)
      ? (isOfflineBanner && listenersLive === 0 ? 'warning' : 'online')
      : 'reachable';

    return {
      ...base,
      status,
      statusLabel: status === 'online' ? 'Online' : (status === 'warning' ? 'Check Stream' : 'Reachable'),
      metrics: {
        ...base.metrics,
        listenersLive,
        likes,
        rating,
        reviewsCount,
      },
      details: {
        streamUrl,
        streamType: streamType ? streamType.toUpperCase() : '',
        nowPlaying: recentTracks[0] || '',
        recentTracks,
        topTracks,
        reviews,
      },
    };
  } catch (err) {
    return {
      ...base,
      status: 'error',
      statusLabel: 'Fetch Error',
      error: err.name === 'AbortError' ? 'Request timed out' : err.message,
    };
  }
}

/**
 * 2. TuneIn parser
 * Extracts: Favorites/followers from tunein.com HTML + station metadata & reliability from OPML API
 */
async function fetchTuneIn(url) {
  const fetchedAt = Date.now();
  const base = {
    id: 'tunein',
    name: 'TuneIn',
    icon: '📡',
    url,
    fetchedAt,
    status: 'unknown',
    statusLabel: 'Checking...',
    metrics: {
      listenersLive: null,
      listeners7d: null,
      likes: null,
      rating: null,
      reviewsCount: null,
      clicks30d: null,
      reliability: null,
    },
    details: {},
    error: null,
  };

  if (!url) {
    return { ...base, status: 'disabled', statusLabel: 'Disabled' };
  }

  try {
    const guideIdMatch = url.match(/-(s\d+)\b/i) || url.match(/stationId=(\d+)/i);
    const guideId = guideIdMatch
      ? (guideIdMatch[1].startsWith('s') ? guideIdMatch[1] : `s${guideIdMatch[1]}`)
      : '';

    const requests = [
      fetchWithTimeout(url).then(async r => (r.ok ? r.text() : '')).catch(() => ''),
    ];
    if (guideId) {
      requests.push(
        fetchWithTimeout(`https://opml.radiotime.com/Describe.ashx?id=${encodeURIComponent(guideId)}&render=json`)
          .then(async r => (r.ok ? r.json() : null))
          .catch(() => null)
      );
      requests.push(
        fetchWithTimeout(`https://opml.radiotime.com/Tune.ashx?id=${encodeURIComponent(guideId)}&render=json`)
          .then(async r => (r.ok ? r.json() : null))
          .catch(() => null)
      );
    }

    const [html, describeJson, tuneJson] = await Promise.all(requests);

    let favorites = null;
    if (html) {
      const jsonFollower = html.match(/"followerCount"\s*:\s*(\d+)/i)?.[1];
      const textFav = html.match(/([\d,]+)\s*Favorites/i)?.[1];
      favorites = parseIntSafe(jsonFollower) ?? parseIntSafe(textFav);
    }

    const stationInfo = describeJson?.body?.[0] || null;
    const streamEntry = Array.isArray(tuneJson?.body) ? tuneJson.body[0] : null;
    const reliability = parseIntSafe(streamEntry?.reliability);

    if (!html && !stationInfo) {
      return { ...base, status: 'error', statusLabel: 'Unreachable', error: 'Could not reach TuneIn' };
    }

    const isAvailable = stationInfo?.is_available === true || (reliability !== null && reliability >= 80);
    const status = isAvailable ? 'online' : (favorites !== null || stationInfo ? 'reachable' : 'warning');

    return {
      ...base,
      status,
      statusLabel: status === 'online' ? 'Online' : 'Listed',
      metrics: {
        ...base.metrics,
        likes: favorites,
        reliability,
      },
      details: {
        guideId,
        stationName: stationInfo?.name || 'OZONE.fm',
        slogan: stationInfo?.slogan || '',
        genre: stationInfo?.genre_name || '',
        location: stationInfo?.location || '',
        bitrate: streamEntry?.bitrate ? `${streamEntry.bitrate} kbps` : '',
        mediaType: streamEntry?.media_type ? String(streamEntry.media_type).toUpperCase() : '',
        shortUrl: stationInfo?.detail_url || '',
        logo: stationInfo?.logo || '',
      },
    };
  } catch (err) {
    return {
      ...base,
      status: 'error',
      statusLabel: 'Fetch Error',
      error: err.name === 'AbortError' ? 'Request timed out' : err.message,
    };
  }
}

/**
 * 3. RadioExpert parser
 * Extracts: 7-day unique listeners, last updated time, stream status, recent tracks
 */
async function fetchRadioExpert(url) {
  const fetchedAt = Date.now();
  const base = {
    id: 'radioexpert',
    name: 'RadioExpert',
    icon: '🎧',
    url,
    fetchedAt,
    status: 'unknown',
    statusLabel: 'Checking...',
    metrics: {
      listenersLive: null,
      listeners7d: null,
      likes: null,
      rating: null,
      reviewsCount: null,
      clicks30d: null,
      reliability: null,
    },
    details: {},
    error: null,
  };

  if (!url) {
    return { ...base, status: 'disabled', statusLabel: 'Disabled' };
  }

  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) {
      return { ...base, status: 'error', statusLabel: `HTTP ${res.status}`, error: `HTTP ${res.status}` };
    }
    const html = await res.text();
    const $ = cheerio.load(html);

    // Match Romanian or English 7-day unique listener count
    const audienceMatch =
      html.match(/ascult[ăa]tori\s+unici[^:]*:\s*<strong>\s*([\d.,]+)\s*<\/strong>/i) ||
      html.match(/unique\s+listeners[^:]*:\s*<strong>\s*([\d.,]+)\s*<\/strong>/i) ||
      html.match(/ultimele\s+7\s+zile[^0-9]*(\d+)/i);
    const listeners7d = parseIntSafe(audienceMatch?.[1]);

    const updatedMatch =
      html.match(/Ultima\s+actualizare:\s*([^<]+)/i) ||
      html.match(/Last\s+update(?:d)?:\s*([^<]+)/i);
    const lastUpdatedLabel = updatedMatch ? updatedMatch[1].trim() : '';

    const currentSongText = $('#currentSong').first().text().replace(/\s+/g, ' ').trim();

    const recentTracks = [];
    $('#previous span[class^="prevsong"]').each((idx, el) => {
      if (idx >= 6) return;
      const clone = $(el).clone();
      clone.find('a').remove();
      const text = clone.text().replace(/\s+/g, ' ').trim();
      if (text) recentTracks.push(text);
    });

    const lowerCurrent = currentSongText.toLowerCase();
    const looksOffline = lowerCurrent.includes('nu funcționează') || lowerCurrent.includes('not working') || lowerCurrent.includes('offline');
    const looksClickToPlay = lowerCurrent.includes('faceți clic') || lowerCurrent.includes('click play') || lowerCurrent.includes('întrerupt');

    let status = 'online';
    let statusLabel = 'Online';
    if (looksOffline) {
      status = 'warning';
      statusLabel = 'Stream Offline?';
    } else if (looksClickToPlay && recentTracks.length === 0 && listeners7d === null) {
      status = 'reachable';
      statusLabel = 'Listed';
    }

    return {
      ...base,
      status,
      statusLabel,
      metrics: {
        ...base.metrics,
        listeners7d,
      },
      details: {
        lastUpdatedLabel,
        nowPlaying: (!looksOffline && !looksClickToPlay) ? currentSongText : '',
        statusNote: looksOffline ? currentSongText : '',
        recentTracks,
      },
    };
  } catch (err) {
    return {
      ...base,
      status: 'error',
      statusLabel: 'Fetch Error',
      error: err.name === 'AbortError' ? 'Request timed out' : err.message,
    };
  }
}

/**
 * 4. Radio-Browser public JSON API parser
 * Extracts: votes, 30-day clicks, click trend, health check status, stream entries
 */
async function fetchRadioBrowser(url) {
  const fetchedAt = Date.now();
  const base = {
    id: 'radiobrowser',
    name: 'Radio-Browser',
    icon: '🌐',
    url: 'https://www.radio-browser.info/search?page=1&order=clickcount&reverse=true&hidebroken=false&name=ozone',
    apiUrl: url,
    fetchedAt,
    status: 'unknown',
    statusLabel: 'Checking...',
    metrics: {
      listenersLive: null,
      listeners7d: null,
      likes: null,
      rating: null,
      reviewsCount: null,
      clicks30d: null,
      reliability: null,
    },
    details: {},
    error: null,
  };

  if (!url) {
    return { ...base, status: 'disabled', statusLabel: 'Disabled' };
  }

  try {
    const res = await fetchWithTimeout(url, {
      headers: {
        'User-Agent': 'OzoneCastStudio/1.0 (https://ozone.fm)',
        Accept: 'application/json',
      },
    });
    if (!res.ok) {
      return { ...base, status: 'error', statusLabel: `HTTP ${res.status}`, error: `HTTP ${res.status}` };
    }
    const all = await res.json();
    const list = Array.isArray(all) ? all : [];
    const matched = list.filter(s => {
      const hp = String(s.homepage || '').toLowerCase();
      const stUrl = String(s.url || '').toLowerCase();
      const cc = String(s.countrycode || '').toUpperCase();
      const nm = String(s.name || '').toLowerCase();
      return hp.includes('ozone.fm') || stUrl.includes('ozone.fm') || (cc === 'RO' && nm.includes('ozone'));
    });

    if (matched.length === 0) {
      return {
        ...base,
        status: 'warning',
        statusLabel: 'Not Listed',
        details: { entries: [] },
      };
    }

    const totalVotes = matched.reduce((acc, s) => acc + (Number(s.votes) || 0), 0);
    const totalClicks = matched.reduce((acc, s) => acc + (Number(s.clickcount) || 0), 0);
    const clickTrend = matched.reduce((acc, s) => acc + (Number(s.clicktrend) || 0), 0);
    const onlineEntries = matched.filter(s => Number(s.lastcheckok) === 1).length;
    const reliability = Math.round((onlineEntries / matched.length) * 100);
    const latestCheck = matched
      .map(s => s.lastchecktime_iso8601 || s.lastchecktime || '')
      .filter(Boolean)
      .sort()
      .reverse()[0] || '';

    const entries = matched.map(s => ({
      uuid: s.stationuuid,
      name: s.name,
      streamUrl: s.url_resolved || s.url || '',
      codec: s.codec || '',
      bitrate: Number(s.bitrate) || 0,
      votes: Number(s.votes) || 0,
      clicks: Number(s.clickcount) || 0,
      ok: Number(s.lastcheckok) === 1,
      sslError: Number(s.ssl_error) === 1,
      lastCheck: s.lastchecktime_iso8601 || s.lastchecktime || '',
    }));

    return {
      ...base,
      status: onlineEntries > 0 ? 'online' : 'warning',
      statusLabel: onlineEntries === matched.length ? 'Online' : (onlineEntries > 0 ? `${onlineEntries}/${matched.length} Online` : 'Check Failed'),
      metrics: {
        ...base.metrics,
        likes: totalVotes,
        clicks30d: totalClicks,
        reliability,
      },
      details: {
        clickTrend,
        onlineEntries,
        totalEntries: matched.length,
        latestCheck,
        codec: entries[0]?.codec || '',
        entries,
      },
    };
  } catch (err) {
    return {
      ...base,
      status: 'error',
      statusLabel: 'Fetch Error',
      error: err.name === 'AbortError' ? 'Request timed out' : err.message,
    };
  }
}

/**
 * 5. Streema / Simple Radio listing
 * Note: Streema often returns 405/403 to non-browser HTTP clients; handled gracefully as link-tracked with Icecast attribution.
 */
async function fetchStreema(url) {
  const fetchedAt = Date.now();
  const base = {
    id: 'streema',
    name: 'Simple Radio (Streema)',
    icon: '📱',
    url,
    fetchedAt,
    status: 'unknown',
    statusLabel: 'Checking...',
    metrics: {
      listenersLive: null,
      listeners7d: null,
      likes: null,
      rating: null,
      reviewsCount: null,
      clicks30d: null,
      reliability: null,
    },
    details: {},
    error: null,
  };

  if (!url) {
    return { ...base, status: 'disabled', statusLabel: 'Disabled' };
  }

  try {
    const res = await fetchWithTimeout(url, {}, 7000);
    if (res.status === 403 || res.status === 405 || res.status === 429) {
      return {
        ...base,
        status: 'linked',
        statusLabel: 'Tracked via Icecast',
        details: {
          note: 'Streema restricts automated page reads — live traffic is tracked directly from your Icecast Simple Radio App sessions.',
        },
      };
    }
    if (!res.ok) {
      return {
        ...base,
        status: 'linked',
        statusLabel: 'Tracked via Icecast',
        details: {
          note: `Streema returned HTTP ${res.status}; audience is tracked via Icecast Simple Radio App logs.`,
        },
      };
    }
    const html = await res.text();
    const isLive = />\s*Live\s*</i.test(html) || /Play Radio/i.test(html);
    const favMatch = html.match(/([\d,]+)\s*(?:Favorites|Followers|Listeners)/i)?.[1];
    return {
      ...base,
      status: isLive ? 'online' : 'reachable',
      statusLabel: isLive ? 'Online' : 'Listed',
      metrics: {
        ...base.metrics,
        likes: parseIntSafe(favMatch),
      },
      details: {
        note: 'Simple Radio by Streema mobile & web directory listing.',
      },
    };
  } catch (err) {
    return {
      ...base,
      status: 'linked',
      statusLabel: 'Tracked via Icecast',
      details: {
        note: 'Direct check unavailable; audience is tracked via Icecast Simple Radio App logs.',
      },
    };
  }
}

/**
 * 6. myTuner Radio parser
 * Extracts: Likes, Dislikes, AggregateRating (ratingValue, ratingCount)
 */
async function fetchMyTuner(url) {
  const fetchedAt = Date.now();
  const base = {
    id: 'mytuner',
    name: 'myTuner Radio',
    icon: '🔴',
    url,
    fetchedAt,
    status: 'unknown',
    statusLabel: 'Checking...',
    metrics: { listenersLive: null, listeners7d: null, likes: null, rating: null, reviewsCount: null, clicks30d: null, reliability: null },
    details: {},
    error: null,
  };
  if (!url) return { ...base, status: 'disabled', statusLabel: 'Disabled' };
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) return { ...base, status: 'error', statusLabel: `HTTP ${res.status}`, error: `HTTP ${res.status}` };
    const html = await res.text();
    const $ = cheerio.load(html);

    const likesDom = parseIntSafe($('#like_button span').first().text().trim());
    const likesRegex = parseIntSafe(html.match(/id="like_button"[\s\S]{0,400}?<span>\s*(\d+)\s*<\/span>/i)?.[1]);
    const likes = likesDom ?? likesRegex;

    const dislikesDom = parseIntSafe($('#dislike_button span').first().text().trim());
    const dislikesRegex = parseIntSafe(html.match(/id="dislike_button"[\s\S]{0,400}?<span>\s*(\d+)\s*<\/span>/i)?.[1]);
    const dislikes = dislikesDom ?? dislikesRegex;

    const ratingValue = parseFloatSafe(html.match(/"ratingValue"\s*:\s*"?([\d.,]+)"?/i)?.[1]);
    const ratingCount = parseIntSafe(html.match(/"ratingCount"\s*:\s*"?(\d+)"?/i)?.[1]);

    return {
      ...base,
      status: 'online',
      statusLabel: 'Online',
      metrics: {
        ...base.metrics,
        likes: likes ?? ratingCount,
        rating: ratingValue,
        reviewsCount: ratingCount,
      },
      details: {
        dislikes: dislikes ?? 0,
      },
    };
  } catch (err) {
    return { ...base, status: 'error', statusLabel: 'Fetch Error', error: err.name === 'AbortError' ? 'Request timed out' : err.message };
  }
}

/**
 * 7. Radio Romania (radio-romania.com) parser
 * Extracts: AggregateRating (ratingValue, ratingCount)
 */
async function fetchRadioRomania(url) {
  const fetchedAt = Date.now();
  const base = {
    id: 'radioromania',
    name: 'Radio Romania',
    icon: '🇷🇴',
    url,
    fetchedAt,
    status: 'unknown',
    statusLabel: 'Checking...',
    metrics: { listenersLive: null, listeners7d: null, likes: null, rating: null, reviewsCount: null, clicks30d: null, reliability: null },
    details: {},
    error: null,
  };
  if (!url) return { ...base, status: 'disabled', statusLabel: 'Disabled' };
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) return { ...base, status: 'error', statusLabel: `HTTP ${res.status}`, error: `HTTP ${res.status}` };
    const html = await res.text();
    const ratingValue = parseFloatSafe(html.match(/"ratingValue"\s*:\s*"?([\d.,]+)"?/i)?.[1]);
    const ratingCount = parseIntSafe(html.match(/"ratingCount"\s*:\s*"?(\d+)"?/i)?.[1]);
    return {
      ...base,
      status: 'online',
      statusLabel: 'Online',
      metrics: {
        ...base.metrics,
        likes: ratingCount,
        rating: ratingValue,
        reviewsCount: ratingCount,
      },
      details: {
        note: 'Romanian online radio directory listing (radio-romania.com).',
      },
    };
  } catch (err) {
    return { ...base, status: 'error', statusLabel: 'Fetch Error', error: err.name === 'AbortError' ? 'Request timed out' : err.message };
  }
}

/**
 * 8. Live Online Radio (liveonlineradio.net) parser
 * Extracts: Like/Dislike counts & Stream URL on file
 */
async function fetchLiveOnlineRadio(url) {
  const fetchedAt = Date.now();
  const base = {
    id: 'liveonlineradio',
    name: 'Live Online Radio',
    icon: '🟢',
    url,
    fetchedAt,
    status: 'unknown',
    statusLabel: 'Checking...',
    metrics: { listenersLive: null, listeners7d: null, likes: null, rating: null, reviewsCount: null, clicks30d: null, reliability: null },
    details: {},
    error: null,
  };
  if (!url) return { ...base, status: 'disabled', statusLabel: 'Disabled' };
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) return { ...base, status: 'error', statusLabel: `HTTP ${res.status}`, error: `HTTP ${res.status}` };
    const html = await res.text();
    const likeMatch = html.match(/data-vote-type="like"[\s\S]{0,200}?likeCount">(\d+)/i)?.[1];
    const dislikeMatch = html.match(/data-vote-type="dislike"[\s\S]{0,200}?likeCount">(\d+)/i)?.[1];
    const streamUrl = html.match(/data-stream="(https?:\/\/[^"]+)"|stream="(https?:\/\/[^"]+)"/i);
    return {
      ...base,
      status: 'online',
      statusLabel: 'Online',
      metrics: {
        ...base.metrics,
        likes: parseIntSafe(likeMatch) ?? 0,
      },
      details: {
        dislikes: parseIntSafe(dislikeMatch) ?? 0,
        streamUrl: streamUrl ? (streamUrl[1] || streamUrl[2] || '') : '',
      },
    };
  } catch (err) {
    return { ...base, status: 'error', statusLabel: 'Fetch Error', error: err.name === 'AbortError' ? 'Request timed out' : err.message };
  }
}

/**
 * 9. FMBox (fmbox.net) parser
 * Extracts: Listing online status & Stream URL on file
 */
async function fetchFmBox(url) {
  const fetchedAt = Date.now();
  const base = {
    id: 'fmbox',
    name: 'FMBox',
    icon: '🟧',
    url,
    fetchedAt,
    status: 'unknown',
    statusLabel: 'Checking...',
    metrics: { listenersLive: null, listeners7d: null, likes: null, rating: null, reviewsCount: null, clicks30d: null, reliability: null },
    details: {},
    error: null,
  };
  if (!url) return { ...base, status: 'disabled', statusLabel: 'Disabled' };
  try {
    const res = await fetchWithTimeout(url);
    if (!res.ok) return { ...base, status: 'error', statusLabel: `HTTP ${res.status}`, error: `HTTP ${res.status}` };
    const html = await res.text();
    const streamUrl = html.match(/data-stream="(https?:\/\/[^"]+)"/i)?.[1] || '';
    return {
      ...base,
      status: streamUrl ? 'online' : 'reachable',
      statusLabel: streamUrl ? 'Online' : 'Listed',
      details: {
        streamUrl,
        note: 'FMBox.net listing verified with live stream URL on file.',
      },
    };
  } catch (err) {
    return { ...base, status: 'error', statusLabel: 'Fetch Error', error: err.name === 'AbortError' ? 'Request timed out' : err.message };
  }
}

/**
 * 10. RadioFM (appradiofm.com) parser
 * Extracts: Favorites (st_fav_cnt), Total Plays (st_play_cnt), Genre & Stream URL on file
 */
async function fetchRadioFm(url) {
  const fetchedAt = Date.now();
  const base = {
    id: 'radiofm',
    name: 'RadioFM',
    icon: '📻',
    url,
    fetchedAt,
    status: 'unknown',
    statusLabel: 'Checking...',
    metrics: { listenersLive: null, listeners7d: null, likes: null, rating: null, reviewsCount: null, clicks30d: null, reliability: null },
    details: {},
    error: null,
  };
  if (!url) return { ...base, status: 'disabled', statusLabel: 'Disabled' };
  try {
    const slugId = url.match(/-([a-z0-9]{4,10})(?:\/)?(?:\?.*)?$/i)?.[1] || '';
    let favCount = null;
    let playCount = null;
    let streamUrl = '';
    let genre = '';
    let hasStation = false;

    // Prefer RadioFM's clean JSON station info endpoint when slug ID is present
    if (slugId) {
      try {
        const apiRes = await fetchWithTimeout(`https://appradiofm.com/api/v2/rfm_station_info.php?st_id=${encodeURIComponent(slugId)}`);
        if (apiRes.ok) {
          const apiJson = await apiRes.json();
          const d = apiJson?.data;
          if (d && typeof d === 'object') {
            hasStation = true;
            favCount = parseIntSafe(d.st_fav_cnt);
            playCount = parseIntSafe(d.st_play_cnt);
            streamUrl = String(d.stream_link || '').replace(/\\\//g, '/');
            genre = String(d.st_genre || '');
          }
        }
      } catch (_) {}
    }

    // Fallback to HTML parsing if API didn't return data
    if (!hasStation || favCount === null) {
      const res = await fetchWithTimeout(encodeURI(decodeURI(url)));
      if (!res.ok && !hasStation) {
        return { ...base, status: 'error', statusLabel: `HTTP ${res.status}`, error: `HTTP ${res.status}` };
      }
      if (res.ok) {
        const html = await res.text();
        if (/ozonefm/i.test(html)) hasStation = true;
        if (favCount === null) {
          favCount = parseIntSafe(html.match(/st_fav_cnt\\?"\s*:\s*\\?"(\d+)\\?"/i)?.[1]);
        }
        if (playCount === null) {
          playCount = parseIntSafe(html.match(/st_play_cnt\\?"\s*:\s*\\?"(\d+)\\?"/i)?.[1]);
        }
        if (!streamUrl) {
          const sm = html.match(/stream_link\\?"\s*:\s*\\?"(https?:[^"\\]+(?:\\\/[^"\\]+)*)\\?"/i)?.[1];
          if (sm) streamUrl = sm.replace(/\\\//g, '/');
        }
        if (!genre) {
          genre = html.match(/st_genre\\?"\s*:\s*\\?"([^"\\]+)\\?"/i)?.[1] || '';
        }
      }
    }

    return {
      ...base,
      status: hasStation ? 'online' : 'reachable',
      statusLabel: hasStation ? 'Online' : 'Listed',
      metrics: {
        ...base.metrics,
        likes: favCount,
      },
      details: {
        playCount,
        genre,
        streamUrl,
      },
    };
  } catch (err) {
    return { ...base, status: 'error', statusLabel: 'Fetch Error', error: err.name === 'AbortError' ? 'Request timed out' : err.message };
  }
}

/**
 * 11. Radio.org.ro parser
 * Note: Radio.org.ro often sits behind Cloudflare protection for automated clients; degrades gracefully to link-tracked.
 */
async function fetchRadioOrgRo(url) {
  const fetchedAt = Date.now();
  const base = {
    id: 'radioorgro',
    name: 'Radio.org.ro',
    icon: '▶️',
    url,
    fetchedAt,
    status: 'unknown',
    statusLabel: 'Checking...',
    metrics: { listenersLive: null, listeners7d: null, likes: null, rating: null, reviewsCount: null, clicks30d: null, reliability: null },
    details: {},
    error: null,
  };
  if (!url) return { ...base, status: 'disabled', statusLabel: 'Disabled' };
  try {
    const res = await fetchWithTimeout(url, {}, 7000);
    if (res.status === 403 || res.status === 405 || res.status === 429) {
      return {
        ...base,
        status: 'linked',
        statusLabel: 'Protected / Linked',
        details: {
          note: 'Radio.org.ro uses Cloudflare bot protection on automated requests — open listing directly to view page.',
        },
      };
    }
    if (!res.ok) {
      return {
        ...base,
        status: 'linked',
        statusLabel: 'Listed',
        details: { note: `Radio.org.ro returned HTTP ${res.status}.` },
      };
    }
    const html = await res.text();
    const ratingValue = parseFloatSafe(html.match(/"ratingValue"\s*:\s*"?([\d.,]+)"?/i)?.[1]);
    const ratingCount = parseIntSafe(html.match(/"ratingCount"\s*:\s*"?(\d+)"?/i)?.[1]);
    return {
      ...base,
      status: 'online',
      statusLabel: 'Online',
      metrics: {
        ...base.metrics,
        likes: ratingCount,
        rating: ratingValue,
        reviewsCount: ratingCount,
      },
      details: {
        note: 'Radio.org.ro listing verified active.',
      },
    };
  } catch (err) {
    return {
      ...base,
      status: 'linked',
      statusLabel: 'Protected / Linked',
      details: { note: 'Direct check unavailable; use Open ↗ to view Radio.org.ro listing.' },
    };
  }
}

/**
 * Fetches all configured radio directories concurrently.
 */
async function fetchAllDirectories(customUrls = {}) {
  const urls = sanitizeDirectoryUrls(customUrls);
  const results = await Promise.all([
    fetchOnlineRadioBox(urls.onlineradiobox),
    fetchTuneIn(urls.tunein),
    fetchRadioExpert(urls.radioexpert),
    fetchMyTuner(urls.mytuner),
    fetchRadioRomania(urls.radioromania),
    fetchLiveOnlineRadio(urls.liveonlineradio),
    fetchFmBox(urls.fmbox),
    fetchRadioFm(urls.radiofm),
    fetchRadioOrgRo(urls.radioorgro),
    fetchStreema(urls.streema),
    fetchRadioBrowser(urls.radiobrowser),
  ]);
  return {
    fetchedAt: Date.now(),
    urls,
    directories: results,
  };
}

module.exports = {
  DEFAULT_DIRECTORY_URLS,
  sanitizeDirectoryUrls,
  fetchOnlineRadioBox,
  fetchTuneIn,
  fetchRadioExpert,
  fetchMyTuner,
  fetchRadioRomania,
  fetchLiveOnlineRadio,
  fetchFmBox,
  fetchRadioFm,
  fetchRadioOrgRo,
  fetchRadioBrowser,
  fetchStreema,
  fetchAllDirectories,
};
