(function () {
  let dashboardState = null;
  let lastFetchClientTime = Date.now();
  let selectedRangeMinutes = 60;
  let excludeBotsSetting = localStorage.getItem('ozonecast_exclude_bots') === '1';
  let graphsExcludeBots = localStorage.getItem('ozonecast_graphs_exclude_bots') !== '0'; // default true
  let dedupeListenersSetting = localStorage.getItem('ozonecast_dedupe_listeners') !== '0'; // default true
  let mapViewMode = 'europe'; // 'europe' | 'romania' | 'world'
  let geoTabMode = 'countries'; // 'countries' | 'cities'
  let rightMidTabMode = 'spins'; // 'spins' | 'retention' | 'events'
  let breakdownScopeMode = localStorage.getItem('ozonecast_breakdown_scope') || 'live'; // 'live' | '24h' | '7d' | 'all'
  let timeOfDayDayMode = localStorage.getItem('ozonecast_time_of_day_day') || 'all'; // 'all' | 'weekdays' | 'weekend' | 'mon' | 'tue' | ...
  let detractorScopeMode = localStorage.getItem('ozonecast_detractor_scope') || 'past_24h';
  let returningSortMode = localStorage.getItem('ozonecast_returning_sort') || 'total_time'; // 'total_time' | 'sessions'
  let habitScopeMode = localStorage.getItem('ozonecast_habit_scope') || 'all_time'; // 'all_time' | 'past_30d' | 'past_7d'
  let habitSortMode = localStorage.getItem('ozonecast_habit_sort') || 'total_time'; // 'total_time' | 'sessions'
  let overviewRotationRange = parseInt(localStorage.getItem('ozonecast_ov_rot_range') || '1440', 10) === 10080 ? 10080 : 1440;
  let scorecardGroupMode = localStorage.getItem('ozonecast_scorecard_mode') === 'artists' ? 'artists' : 'songs';
  let originRotationRange = (() => {
    const saved = parseInt(localStorage.getItem('ozonecast_origin_rot_range') || '10080', 10);
    return [0, 1440, 10080].includes(saved) ? saved : 10080;
  })();
  let originMatrixMode = localStorage.getItem('ozonecast_origin_matrix_mode') === 'cities' ? 'cities' : 'countries';
  let playersIntelRange = (() => {
    const saved = parseInt(localStorage.getItem('ozonecast_players_intel_range') || '10080', 10);
    return [0, 1440, 10080].includes(saved) ? saved : 10080;
  })();
  let playersExplorerTab = (() => {
    const saved = localStorage.getItem('ozonecast_players_tab') || 'players';
    return ['players', 'devices', 'signatures'].includes(saved) ? saved : 'players';
  })();
  let playersSearchQuery = '';
  let tableSearchQuery = '';
  let tableCategoryFilter = 'ALL';
  let tableBadgeFilter = 'ALL';
  let tableSortField = 'connectedSeconds';
  let tableSortAsc = false;
  let currentHistoryData = [];
  let currentTrackChanges = [];
  let historyHoverIdx = null;
  let showTracksSetting = localStorage.getItem('ozonecast_show_tracks') !== '0'; // default true
  // Bot category groups collapsed by default; expanded groups tracked in localStorage
  let expandedBotCategories = new Set(JSON.parse(localStorage.getItem('ozonecast_expanded_bots') || '[]'));
  const expandedCutDropTracks = new Set();
  const expandedDetractorDropTracks = new Set();
  let themeMode = localStorage.getItem('ozonecast_theme_mode') || 'auto'; // 'auto' | 'light' | 'dark'
  let frontendPollTimer = null;
  let vuAnimationTimer = null;

  function isDaytime() {
    const hours = new Date().getHours();
    return hours >= 7 && hours < 19; // 7:00 AM to 6:59 PM is day
  }

  function resolveEffectiveTheme(mode) {
    if (mode === 'light') return 'light';
    if (mode === 'dark') return 'dark';
    return isDaytime() ? 'light' : 'dark';
  }

  function applyTheme(mode, notify = false) {
    themeMode = mode || 'auto';
    localStorage.setItem('ozonecast_theme_mode', themeMode);
    const effective = resolveEffectiveTheme(themeMode);
    document.documentElement.setAttribute('data-theme', effective);
    document.documentElement.setAttribute('data-theme-mode', themeMode);

    // Update active button state
    document.querySelectorAll('#themeSwitchGroup .theme-btn').forEach(btn => {
      const m = btn.getAttribute('data-theme-mode');
      btn.classList.toggle('active', m === themeMode);
    });

    const autoLabel = document.getElementById('themeAutoLabel');
    if (autoLabel) {
      autoLabel.textContent = `Auto (${isDaytime() ? 'Day' : 'Night'})`;
    }

    // Redraw historical chart with updated theme colors if data is available
    if (typeof renderHistoryChart === 'function' && Array.isArray(currentHistoryData) && currentHistoryData.length > 0) {
      renderHistoryChart(currentHistoryData, currentTrackChanges);
    }
    if (typeof renderTimeSlotsRadarChart === 'function' && dashboardState?.timeOfDay) {
      renderTimeSlotsRadarChart(dashboardState.timeOfDay);
      renderListeningTimeRadarChart(dashboardState.timeOfDay);
    }

    if (notify) {
      const modeNames = {
        auto: `Auto mode: ${isDaytime() ? '☀️ White / Day theme (07:00–19:00)' : '🌙 Dark / Night theme'}`,
        light: '☀️ White / Day theme locked',
        dark: '🌙 Dark / Night theme locked',
      };
      showToast(modeNames[themeMode] || `Theme: ${themeMode}`);
    }
  }

  // Apply initial theme immediately on script initialization
  applyTheme(themeMode, false);

  // Format seconds into HH:MM:SS or Xh Ym Zs
  function formatDurationClock(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const pad = n => String(n).padStart(2, '0');
    if (hrs > 0) {
      return `${hrs}:${pad(mins)}:${pad(secs)}`;
    }
    return `${pad(mins)}:${pad(secs)}`;
  }

  function formatDurationHuman(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`;
    if (mins > 0) return `${mins}m ${String(secs).padStart(2, '0')}s`;
    return `${secs}s`;
  }

  // Format duration without displaying seconds (e.g. "1h 24m", "24m", or "< 1m")
  function formatDurationNoSeconds(seconds) {
    const s = Math.max(0, Math.floor(Number(seconds) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    if (hrs > 0) return `${hrs}h ${String(mins).padStart(2, '0')}m`;
    if (mins > 0) return `${mins}m`;
    return '< 1m';
  }

  function formatRelativeTime(ts) {
    if (!ts) return '--';
    const diffSec = Math.max(0, Math.floor((Date.now() - Number(ts)) / 1000));
    if (diffSec < 60) return `${diffSec}s ago`;
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin}m ago`;
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) return `${diffHours}h ago`;
    const diffDays = Math.floor(diffHours / 24);
    return `${diffDays}d ago`;
  }

  function escapeHtml(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // Composite device/agent key:
  // Same IP + same player/user-agent count as 1 listener.
  // Separate players or agents on the same IP count as separate listeners.
  function getListenerDeviceKey(l) {
    const ip = String(l.ip || '').trim();
    const player = (l.ua?.player && l.ua.player !== 'Audio Client' && l.ua.player !== 'Unknown')
      ? l.ua.player.trim().toLowerCase()
      : '';
    const os = (l.ua?.os && l.ua.os !== 'Unknown')
      ? l.ua.os.trim().toLowerCase()
      : '';
    const ua = String(l.userAgent || '').replace(/\s+/g, ' ').trim().toLowerCase();
    const agentKey = (player || os) ? `${player}::${os}` : ua;
    return `${ip}::${agentKey}`;
  }

  // Listener Badges & Loyalty Classification
  function getListenerBadges(listener, liveConnectedSeconds = 0) {
    const badges = [];
    if (!listener) return badges;

    const friendlyName = (listener.friendlyName || '').trim();
    const lowerName = friendlyName.toLowerCase();
    const isMe = lowerName === 'me' || lowerName.startsWith('me ') || lowerName === 'admin' || lowerName.startsWith('admin ');
    const isBot = Boolean(listener.isBot || listener.isManualBot || listener.ua?.isRipper || listener.ua?.category === 'Bot / Ripper');

    // 1. Station Admin ("Me") - Station operator, excluded from audience statistics
    if (isMe) {
      badges.push({
        id: 'admin',
        type: 'admin',
        label: '👑 Station Admin',
        shortLabel: '👑 Admin',
        className: 'badge-admin',
        tooltip: 'Station Admin ("Me") • Excluded from audience retention statistics'
      });
      return badges; // Never attach listener/loyalty badges to station admin
    }

    // 2. Bot / Stream Ripper
    if (isBot) {
      badges.push({
        id: 'bot',
        type: 'bot',
        label: '🤖 Bot / Ripper',
        shortLabel: '🤖 Bot',
        className: 'badge-bot',
        tooltip: 'Classified as stream ripper or automated crawler'
      });
      return badges;
    }

    const h = listener.historySummary || {};
    const visitCount = Number(h.visitCount ?? listener.visitCount ?? h.sessionCount ?? listener.sessionCount ?? 1);
    const activeDays = Number(h.activeDays ?? listener.activeDays ?? 1);
    const totalDuration = Number(h.totalDurationSeconds ?? listener.totalDurationSeconds ?? liveConnectedSeconds);
    const longestSession = Number(h.longestSessionSeconds ?? liveConnectedSeconds);
    const allTimeRank = h.allTimeRank ?? listener.allTimeRank ?? null;
    const firstSeen = Number(h.firstSeen ?? listener.firstSeen ?? 0);

    // 3. Top Listener Rank Badges (requires >= 30m cumulative listening, computed server-side)
    if (allTimeRank && allTimeRank > 0) {
      if (allTimeRank === 1) {
        badges.push({
          id: 'top',
          type: 'top',
          label: '🌟 Top #1 Listener',
          shortLabel: '🌟 #1 Top',
          className: 'badge-top-1',
          tooltip: `#1 Top Listener station-wide • Total listening: ${formatDurationHuman(totalDuration)} (${visitCount} real visits across ${activeDays}d)`
        });
      } else if (allTimeRank <= 3) {
        badges.push({
          id: 'top',
          type: 'top',
          label: `⭐ Top 3 (#${allTimeRank})`,
          shortLabel: `⭐ Top #${allTimeRank}`,
          className: 'badge-top',
          tooltip: `Top 3 Listener station-wide (Rank #${allTimeRank}) • Total: ${formatDurationHuman(totalDuration)} (${visitCount} visits • ${activeDays}d)`
        });
      } else if (allTimeRank <= 5) {
        badges.push({
          id: 'top',
          type: 'top',
          label: `⭐ Top 5 (#${allTimeRank})`,
          shortLabel: `⭐ Top 5`,
          className: 'badge-top',
          tooltip: `Top 5 Listener station-wide (Rank #${allTimeRank}) • Total: ${formatDurationHuman(totalDuration)} (${visitCount} visits • ${activeDays}d)`
        });
      } else if (allTimeRank <= 10) {
        badges.push({
          id: 'top',
          type: 'top',
          label: `⭐ Top 10 (#${allTimeRank})`,
          shortLabel: `⭐ Top 10`,
          className: 'badge-top',
          tooltip: `Top 10 Listener station-wide (Rank #${allTimeRank}) • Total: ${formatDurationHuman(totalDuration)} (${visitCount} visits • ${activeDays}d)`
        });
      }
    }

    // 4. Frequency & Audience Retention Lifecycle Badges (using coalesced real visits + distinct active days)
    const effectiveSec = Math.max(liveConnectedSeconds, listener.connectedSeconds || 0);

    if (visitCount >= 5 && activeDays >= 3) {
      badges.push({
        id: 'frequent',
        type: 'frequent',
        label: `🔄 Frequent (${visitCount} visits • ${activeDays}d)`,
        shortLabel: `🔄 Frequent (${visitCount}x)`,
        className: 'badge-frequent',
        tooltip: `Frequent habit listener • ${visitCount} real listening visits across ${activeDays} distinct days (rapid reconnects within 15m merged)`
      });
    } else if (visitCount >= 2 || activeDays >= 2) {
      const daysSuffix = activeDays >= 2 ? ` • ${activeDays}d` : '';
      badges.push({
        id: 'returning',
        type: 'returning',
        label: `🔁 Returning (${visitCount} visits${daysSuffix})`,
        shortLabel: `🔁 Returning (${visitCount}x)`,
        className: 'badge-returning',
        tooltip: `Returning listener attracted back to station • ${visitCount} real visits across ${activeDays} ${activeDays === 1 ? 'day' : 'days'}`
      });
    } else {
      // 1st real visit: evaluate whether Exploring (< 5m) or Attracted (>= 5m)
      if (effectiveSec >= 300) {
        badges.push({
          id: 'attracted',
          type: 'attracted',
          group: 'new',
          label: `🎯 Attracted (${formatDurationNoSeconds(effectiveSec)})`,
          shortLabel: '🎯 Attracted',
          className: 'badge-attracted',
          tooltip: `New listener attracted to station • Tuned in for ${formatDurationHuman(effectiveSec)} on first real visit`
        });
      } else {
        badges.push({
          id: 'exploring',
          type: 'exploring',
          group: 'new',
          label: '🔍 Exploring',
          shortLabel: '🔍 Exploring',
          className: 'badge-exploring',
          tooltip: `New listener exploring / sampling the station • Tuned in for ${formatDurationHuman(effectiveSec)} (< 5m connected)`
        });
      }
    }

    // 4.5. Rising Superfan / Recently Discovered & Heavy Listening Badge
    // Listeners who first discovered the station recently (within the last 7 days)
    // and have already accumulated heavy listening time (>= 3 hours total, or >= 1.5h/day with >= 2h total).
    const nowTs = Date.now();
    const daysSinceFirstSeen = firstSeen > 0 ? Math.max(0.25, (nowTs - firstSeen) / (24 * 3600 * 1000)) : 999;
    const avgDailyListeningSec = totalDuration / daysSinceFirstSeen;
    const isRecentlyDiscovered = firstSeen > 0 && (nowTs - firstSeen) <= 7 * 24 * 3600 * 1000;
    const isHeavyRecentListener = isRecentlyDiscovered && (
      totalDuration >= 3 * 3600 ||
      (totalDuration >= 2 * 3600 && avgDailyListeningSec >= 5400) ||
      (visitCount >= 2 && (totalDuration / visitCount) >= 3600 && totalDuration >= 7200)
    );
    if (isHeavyRecentListener) {
      const daysLabel = daysSinceFirstSeen < 1
        ? 'today'
        : `${Math.max(1, Math.round(daysSinceFirstSeen))}d ago`;
      badges.push({
        id: 'rising',
        type: 'rising',
        group: 'new',
        label: '🔥 Rising Superfan',
        shortLabel: '🔥 Rising Fan',
        className: 'badge-rising',
        tooltip: `Just discovered the station (${daysLabel}) & listening heavily • ${formatDurationHuman(totalDuration)} across ${visitCount} ${visitCount === 1 ? 'visit' : 'visits'}`
      });
    }

    // 5. Marathon Listening Badge (fixed >= 2h single continuous visit — never flickers based on other live listeners)
    const marathonSec = Math.max(effectiveSec, longestSession);
    const MARATHON_THRESHOLD_SEC = 7200; // 2 hours
    if (marathonSec >= MARATHON_THRESHOLD_SEC) {
      const hrs = (marathonSec / 3600).toFixed(1);
      badges.push({
        id: 'marathon',
        type: 'marathon',
        label: `⚡ Marathon (${hrs}h)`,
        shortLabel: `⚡ Marathon`,
        className: 'badge-marathon',
        tooltip: `Marathon listener • Longest continuous visit: ${formatDurationHuman(marathonSec)} (≥ 2h threshold)`
      });
    }

    // 6. Superfan Badge (cumulative >= 24 hours across >= 3 distinct days, excluding #1 who already has Top #1)
    if (totalDuration >= 86400 && activeDays >= 3 && allTimeRank !== 1) {
      const totHrs = Math.floor(totalDuration / 3600);
      badges.push({
        id: 'superfan',
        type: 'superfan',
        label: `🏆 Superfan (${totHrs}h+)`,
        shortLabel: `🏆 Superfan`,
        className: 'badge-superfan',
        tooltip: `Station Superfan • ${totHrs}+ hours cumulative listening across ${activeDays} distinct days`
      });
    }

    return badges;
  }

  function renderListenerBadgesHtml(badges, maxBadges = 3) {
    if (!badges || badges.length === 0) return '';
    const visible = badges.slice(0, maxBadges);

    return `
      <div class="listener-badges-row">
        ${visible.map(b => `
          <span class="listener-badge ${escapeHtml(b.className)}" title="${escapeHtml(b.tooltip)}">
            ${escapeHtml(b.label)}
          </span>
        `).join('')}
      </div>
    `;
  }

  function isoToFlagEmoji(cc) {
    const code = String(cc || '').trim().toUpperCase();
    if (!/^[A-Z]{2}$/.test(code) || code === 'UN' || code === 'XX' || code === 'LO') return '🌐';
    return String.fromCodePoint(...code.split('').map(c => 127397 + c.charCodeAt(0)));
  }

  function renderCountryFlag(cc, countryName = '', size = 18) {
    const code = String(cc || '').trim().toLowerCase();
    const emoji = isoToFlagEmoji(cc);
    const titleAttr = escapeHtml(countryName ? `${countryName} (${code.toUpperCase()})` : code.toUpperCase());
    if (!/^[a-z]{2}$/.test(code) || code === 'un' || code === 'xx' || code === 'lo') {
      return `<span class="country-flag-badge" title="${titleAttr}" style="font-size:${size - 2}px;line-height:1">${emoji}</span>`;
    }
    const h = Math.round(size * 0.75);
    return `<img class="country-flag-img" src="https://flagcdn.com/24x18/${code}.png" srcset="https://flagcdn.com/48x36/${code}.png 2x" width="${size}" height="${h}" alt="${emoji}" title="${titleAttr}" loading="lazy" style="border-radius:2px;vertical-align:middle;object-fit:cover;box-shadow:0 0 0 1px rgba(255,255,255,0.16);flex-shrink:0" onerror="this.replaceWith(document.createTextNode('${emoji}'))" />`;
  }

  function showToast(message) {
    const region = document.getElementById('toastRegion');
    if (!region) return;
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = message;
    region.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3400);
  }

  function getHabitRangeMinutes(scope) {
    if (scope === 'past_7d') return 10080;
    if (scope === 'past_30d') return 43200;
    return 0;
  }

  async function fetchDashboard() {
    try {
      const habitRangeMinutes = getHabitRangeMinutes(habitScopeMode);
      const res = await fetch(
        `/api/dashboard?rangeMinutes=${selectedRangeMinutes}&returningSortBy=${encodeURIComponent(returningSortMode)}&habitRangeMinutes=${habitRangeMinutes}&habitSortBy=${encodeURIComponent(habitSortMode)}&overviewRangeMinutes=${overviewRotationRange}&originRangeMinutes=${originRotationRange}&playersRangeMinutes=${playersIntelRange}&excludeBots=${graphsExcludeBots ? 1 : 0}`
      );
      if (!res.ok) {
        console.warn(`Dashboard telemetry HTTP ${res.status}`);
        return;
      }
      const data = await res.json();
      if (!data.ok) {
        console.warn('Dashboard telemetry response not ok:', data.error);
        return;
      }
      dashboardState = data;
      lastFetchClientTime = Date.now();
      renderAll();
    } catch (err) {
      console.error('Failed to load dashboard telemetry:', err);
    }
  }

  function getActiveBreakdowns() {
    if (!dashboardState) return null;
    if (dashboardState.breakdownsByPeriod && dashboardState.breakdownsByPeriod[breakdownScopeMode]) {
      return dashboardState.breakdownsByPeriod[breakdownScopeMode];
    }
    return dashboardState.breakdowns || null;
  }

  function updateScopeBadges() {
    const scopeBadge = document.getElementById('breakdownActiveScopeBadge');
    const geoBadge = document.getElementById('geoTimeScopeBadge');
    const geoSub = document.getElementById('geoSubtitle');
    const mapBadge = document.getElementById('mapTimeScopeBadge');
    const mapSub = document.getElementById('mapSubtitle');
    const retentionBadge = document.getElementById('retentionTimeScopeBadge');
    const playersBadge = document.getElementById('playersTimeScopeBadge');
    const playersSub = document.getElementById('playersSubtitle');
    const categoriesBadge = document.getElementById('categoriesTimeScopeBadge');
    const categoriesSub = document.getElementById('categoriesSubtitle');
    const platformsBadge = document.getElementById('platformsTimeScopeBadge');
    const platformsSub = document.getElementById('platformsSubtitle');

    const scopeConfig = {
      live: {
        label: 'Live Active Connections',
        badgeClass: 'time-bound-badge live',
        badgeText: 'Live Active',
        geoSub: 'Listener share & average session time by location (Live active connections)',
        mapSub: 'Real-time MaxMind GeoIP coordinate clustering across active connections',
        retentionText: 'Live Cohort',
        techSub: 'Live active connections',
      },
      '24h': {
        label: 'Past 24 Hours (SQLite)',
        badgeClass: 'time-bound-badge time-24h',
        badgeText: 'Past 24h',
        geoSub: 'Listener share & average session time by location (Unique listeners & connection sessions over 24h)',
        mapSub: 'MaxMind GeoIP locations for unique listener sessions over the past 24 hours',
        retentionText: '24h Sessions',
        techSub: 'All sessions over past 24 hours',
      },
      '7d': {
        label: 'Past 7 Days (SQLite)',
        badgeClass: 'time-bound-badge time-7d',
        badgeText: 'Past 7d',
        geoSub: 'Listener share & average session time by location (Unique listeners & connection sessions over 7d)',
        mapSub: 'MaxMind GeoIP locations for unique listener sessions over the past 7 days',
        retentionText: '7d Sessions',
        techSub: 'All sessions over past 7 days',
      },
      all: {
        label: 'All-Time Station History',
        badgeClass: 'time-bound-badge alltime',
        badgeText: 'All-Time',
        geoSub: 'Lifetime listener share & average session time by location (Unique listeners & connection sessions All-Time)',
        mapSub: 'MaxMind GeoIP locations across all recorded station history in SQLite',
        retentionText: 'All-Time Sessions',
        techSub: 'All recorded station history',
      },
    };

    const cfg = scopeConfig[breakdownScopeMode] || scopeConfig.live;
    if (scopeBadge) {
      scopeBadge.className = cfg.badgeClass;
      scopeBadge.textContent = cfg.label;
    }
    if (geoBadge) {
      geoBadge.className = cfg.badgeClass;
      geoBadge.textContent = cfg.badgeText;
    }
    if (geoSub) geoSub.textContent = cfg.geoSub;
    if (mapBadge) {
      mapBadge.className = cfg.badgeClass;
      mapBadge.textContent = cfg.badgeText;
    }
    if (mapSub) mapSub.textContent = cfg.mapSub;
    if (retentionBadge && rightMidTabMode === 'retention') {
      retentionBadge.className = cfg.badgeClass;
      retentionBadge.textContent = cfg.retentionText;
    }
    if (playersBadge) {
      playersBadge.className = cfg.badgeClass;
      playersBadge.textContent = cfg.badgeText;
    }
    if (playersSub) playersSub.textContent = `Parsed from Icecast User-Agent headers (${cfg.techSub})`;
    if (categoriesBadge) {
      categoriesBadge.className = cfg.badgeClass;
      categoriesBadge.textContent = cfg.badgeText;
    }
    if (categoriesSub) categoriesSub.textContent = `Web Browser vs Native Player vs Smart Speaker (${cfg.techSub})`;
    if (platformsBadge) {
      platformsBadge.className = cfg.badgeClass;
      platformsBadge.textContent = cfg.badgeText;
    }
    if (platformsSub) platformsSub.textContent = `Desktop, Mobile, and Embedded Hardware (${cfg.techSub})`;

    // Sync active segmented button
    document.querySelectorAll('#breakdownScopeTabs .seg-btn').forEach(b => {
      b.classList.toggle('active', b.getAttribute('data-scope') === breakdownScopeMode);
    });
  }

  function renderKpiCards() {
    if (!dashboardState) return;
    const { connection, kpis, breakdowns } = dashboardState;
    const activeBreakdowns = getActiveBreakdowns() || breakdowns || {};
    const mode = breakdownScopeMode || 'live';

    // 1. Listeners Card (Concurrent in live, Unique in historical)
    const card1Title = document.getElementById('kpiCard1Title');
    const card1Badge = document.getElementById('kpiCard1ScopeBadge');
    const card1Number = document.getElementById('kpiCurrentListeners');
    const card1Tag = document.getElementById('kpiUniqueIpsTag');
    const botFilterBadge = document.getElementById('kpiBotsFilterBadge');
    const capPctBadge = document.getElementById('capacityPctBadge');
    const capMeterFill = document.getElementById('capacityMeterFill');
    const card1FooterLeft = document.getElementById('kpiCard1FooterLeft');
    const card1FooterRight = document.getElementById('kpiCard1FooterRight');

    const capPct = Math.min(100, Math.round((kpis.currentListeners / (kpis.maxCapacity || 500)) * 100));

    if (botFilterBadge) {
      if (mode === 'live') {
        const botCount = kpis.botListenersCount || 0;
        botFilterBadge.textContent = botCount > 0 ? `🤖 ${botCount} Bot${botCount === 1 ? '' : 's'} Ignored` : '🤖 Bots Ignored';
        botFilterBadge.title = `${botCount} flagged bot/crawler/probe connections isolated from listener analytics`;
      } else {
        botFilterBadge.textContent = '🤖 Bots Excluded';
        botFilterBadge.title = 'Flagged bot and crawler connections excluded from historical metrics';
      }
      botFilterBadge.classList.remove('hidden');
    }

    if (mode === 'live') {
      if (card1Title) card1Title.textContent = 'CONCURRENT LISTENERS';
      if (card1Badge) {
        card1Badge.className = 'time-bound-badge live';
        card1Badge.textContent = 'Live Now';
        card1Badge.title = 'Real-time live connections currently streaming';
      }
      if (card1Number) card1Number.textContent = kpis.currentListeners;
      const totalStreams = kpis.totalStreams || kpis.totalListenersRaw || kpis.currentListeners;
      const streamSuffix = (totalStreams && totalStreams > kpis.currentListeners)
        ? ` (${totalStreams} streams)`
        : '';
      if (card1Tag) card1Tag.textContent = `${kpis.uniqueIps} unique IPs${streamSuffix}`;
      if (capPctBadge) capPctBadge.textContent = `${capPct}% cap`;
      if (capMeterFill) capMeterFill.style.width = `${Math.max(2, capPct)}%`;
      if (card1FooterLeft) card1FooterLeft.innerHTML = `Mount: <strong id="kpiMountName" class="mono">${escapeHtml(connection.mount || '/listen')}</strong>`;
      if (card1FooterRight) card1FooterRight.innerHTML = `Max: <strong id="kpiMaxCapacity" class="mono">${kpis.maxCapacity || 500}</strong>`;
    } else {
      const modeLabels = {
        '24h': { title: '24H UNIQUE LISTENERS', badge: 'Past 24h', badgeClass: 'time-bound-badge time-24h', footer: '24h Sessions' },
        '7d': { title: '7D UNIQUE LISTENERS', badge: 'Past 7d', badgeClass: 'time-bound-badge time-7d', footer: '7d Sessions' },
        all: { title: 'ALL-TIME UNIQUE LISTENERS', badge: 'All-Time', badgeClass: 'time-bound-badge alltime', footer: 'All Sessions' },
      };
      const cfg = modeLabels[mode] || modeLabels['24h'];
      if (card1Title) card1Title.textContent = cfg.title;
      if (card1Badge) {
        card1Badge.className = cfg.badgeClass;
        card1Badge.textContent = cfg.badge;
        card1Badge.title = `De-duplicated unique listener IPs over ${cfg.badge}`;
      }
      const uniqueCount = activeBreakdowns.uniqueIps ?? (mode === '24h' ? kpis.uniqueIps24h : 0);
      if (card1Number) card1Number.textContent = uniqueCount;
      const sessCount = activeBreakdowns.totalSessions ?? (mode === '24h' ? kpis.totalSessions24h : 0);
      if (card1Tag) card1Tag.textContent = `${sessCount} total sessions`;
      if (capPctBadge) capPctBadge.textContent = `${uniqueCount} unique`;
      const histCap = Math.min(100, Math.round((uniqueCount / (kpis.maxCapacity || 500)) * 100));
      if (capMeterFill) capMeterFill.style.width = `${Math.max(2, histCap)}%`;
      if (card1FooterLeft) card1FooterLeft.innerHTML = `Active Live: <strong class="mono">${kpis.currentListeners}</strong>`;
      if (card1FooterRight) card1FooterRight.innerHTML = `${cfg.footer}: <strong class="mono">${sessCount}</strong>`;
    }

    // 2. Peak Listeners Card
    const peakScopeBadge = document.getElementById('kpiPeakScopeBadge');
    const allTimeBadge = document.getElementById('kpiAllTimePeakBadge');
    const peakNumber = document.getElementById('kpiPeak24h');
    const peakDeltaTag = document.getElementById('kpiPeakDeltaTag');
    const peakTimeEl = document.getElementById('kpiPeakTime');
    const peakFooterRight = document.getElementById('kpiPeakFooterRight');

    if (allTimeBadge) allTimeBadge.textContent = `All-Time: ${kpis.allTimePeak}`;

    if (mode === 'live' || mode === '24h') {
      if (peakScopeBadge) {
        peakScopeBadge.className = 'time-bound-badge time-24h';
        peakScopeBadge.textContent = '24h Peak';
        peakScopeBadge.title = 'Rolling peak concurrency over the last 24 hours';
      }
      if (peakNumber) peakNumber.textContent = kpis.peak24h;
      const diffFromPeak = kpis.peak24h - kpis.currentListeners;
      if (peakDeltaTag) {
        peakDeltaTag.textContent = diffFromPeak <= 0 ? 'At Peak Now!' : `-${diffFromPeak} from peak`;
      }
      if (peakTimeEl) {
        peakTimeEl.textContent = new Date(kpis.peak24hTs).toLocaleTimeString([], {
          hour: '2-digit',
          minute: '2-digit',
        });
      }
      if (peakFooterRight) peakFooterRight.textContent = mode === 'live' ? 'SQLite Tracked' : '24h Concurrency';
    } else if (mode === '7d') {
      const peakVal = activeBreakdowns.peak ?? kpis.peak7d ?? kpis.peak24h;
      const peakTs = activeBreakdowns.peakTs || kpis.peak7dTs || kpis.peak24hTs;
      if (peakScopeBadge) {
        peakScopeBadge.className = 'time-bound-badge time-7d';
        peakScopeBadge.textContent = '7d Peak';
        peakScopeBadge.title = 'Peak listener concurrency recorded over the last 7 days';
      }
      if (peakNumber) peakNumber.textContent = peakVal;
      const diffFromPeak = peakVal - kpis.currentListeners;
      if (peakDeltaTag) {
        peakDeltaTag.textContent = diffFromPeak <= 0 ? 'At 7d Peak Now!' : `-${diffFromPeak} from 7d peak`;
      }
      if (peakTimeEl) {
        peakTimeEl.textContent = `${new Date(peakTs).toLocaleDateString([], { month: 'short', day: 'numeric' })} ${new Date(peakTs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`;
      }
      if (peakFooterRight) peakFooterRight.textContent = '7d Concurrency';
    } else {
      // 'all'
      const peakVal = activeBreakdowns.peak ?? kpis.allTimePeak ?? kpis.peak24h;
      const peakTs = activeBreakdowns.peakTs || kpis.allTimePeakTs || kpis.peak24hTs;
      if (peakScopeBadge) {
        peakScopeBadge.className = 'time-bound-badge alltime';
        peakScopeBadge.textContent = 'Record Peak';
        peakScopeBadge.title = 'Highest listener concurrency ever recorded in SQLite history';
      }
      if (peakNumber) peakNumber.textContent = peakVal;
      const diffFromPeak = peakVal - kpis.currentListeners;
      if (peakDeltaTag) {
        peakDeltaTag.textContent = diffFromPeak <= 0 ? 'At Record Peak!' : `-${diffFromPeak} from record`;
      }
      if (peakTimeEl) {
        peakTimeEl.textContent = `${new Date(peakTs).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })}`;
      }
      if (peakFooterRight) peakFooterRight.textContent = 'All-Time Record';
    }

    // 3. Avg Tune-In Duration Card
    const avgDurationBadge = document.getElementById('kpiAvgDurationScopeBadge');
    const longestTag = document.getElementById('kpiLongestTag');
    const avgDurationEl = document.getElementById('kpiAvgDuration');
    const tlhBadge = document.getElementById('kpiTlhBadge');
    const card3FooterLeft = document.getElementById('kpiCard3FooterLeft');
    const card3FooterRight = document.getElementById('kpiCard3FooterRight');

    const durationScopeConfig = {
      live: { badge: 'Live Active', badgeClass: 'time-bound-badge live' },
      '24h': { badge: 'Past 24h', badgeClass: 'time-bound-badge time-24h' },
      '7d': { badge: 'Past 7d', badgeClass: 'time-bound-badge time-7d' },
      all: { badge: 'All-Time', badgeClass: 'time-bound-badge alltime' },
    };
    const durCfg = durationScopeConfig[mode] || durationScopeConfig.live;
    if (avgDurationBadge) {
      avgDurationBadge.className = durCfg.badgeClass;
      avgDurationBadge.textContent = durCfg.badge;
      avgDurationBadge.title = `Average duration of listeners in ${durCfg.badge}`;
    }

    if (mode === 'live') {
      if (avgDurationEl) avgDurationEl.textContent = formatDurationHuman(kpis.avgSessionDurationSec);
      if (longestTag) longestTag.textContent = `Max: ${formatDurationHuman(kpis.longestSessionSec)}`;
      if (tlhBadge) tlhBadge.textContent = `${kpis.totalActiveListeningHours} TLH`;
      if (card3FooterLeft) card3FooterLeft.innerHTML = `Active TLH (Live): <strong class="mono">${kpis.totalActiveListeningHours} hrs</strong>`;
      if (card3FooterRight) card3FooterRight.innerHTML = `24h Total TLH: <strong class="mono">${kpis.totalListeningHours24h} hrs</strong>`;
    } else {
      const avgSec = activeBreakdowns.avgSessionDurationSec || 0;
      const maxSec = activeBreakdowns.longestSessionSec || 0;
      const medSec = activeBreakdowns.medianSessionDurationSec || 0;
      const tlhVal = activeBreakdowns.totalListeningHours ?? (mode === '24h' ? kpis.totalListeningHours24h : 0);
      if (avgDurationEl) avgDurationEl.textContent = formatDurationHuman(avgSec);
      if (longestTag) longestTag.textContent = `Max: ${formatDurationHuman(maxSec)}`;
      if (tlhBadge) tlhBadge.textContent = `${tlhVal} TLH`;
      if (card3FooterLeft) card3FooterLeft.innerHTML = `Median Stay: <strong class="mono">${formatDurationHuman(medSec)}</strong>`;
      const tlhLabel = mode === '24h' ? '24h Total TLH' : (mode === '7d' ? '7d Total TLH' : 'All-Time TLH');
      if (card3FooterRight) card3FooterRight.innerHTML = `${tlhLabel}: <strong class="mono">${tlhVal} hrs</strong>`;
    }

    // 4. Geographic Reach & Sessions Card
    const geoScopeBadge = document.getElementById('kpiGeoScopeBadge');
    const dupConnectionsTag = document.getElementById('kpiDupConnectionsTag');
    const countriesCountEl = document.getElementById('kpiCountriesCount');
    const topCountryBadge = document.getElementById('kpiTopCountryBadge');
    const card4FooterLeft = document.getElementById('kpiCard4FooterLeft');
    const card4FooterRight = document.getElementById('kpiCard4FooterRight');

    const activeCountries = mode === 'live' ? (breakdowns.countries || []) : (activeBreakdowns.countries || []);
    const countriesCount = activeCountries.length;

    if (geoScopeBadge) {
      const cLabel = `${countriesCount} ${countriesCount === 1 ? 'country' : 'countries'}`;
      if (mode === 'live') {
        geoScopeBadge.className = 'time-bound-badge live';
        geoScopeBadge.textContent = `● Live: ${cLabel}`;
      } else if (mode === '24h') {
        geoScopeBadge.className = 'time-bound-badge time-24h';
        geoScopeBadge.textContent = `24h: ${cLabel}`;
      } else if (mode === '7d') {
        geoScopeBadge.className = 'time-bound-badge time-7d';
        geoScopeBadge.textContent = `7d: ${cLabel}`;
      } else {
        geoScopeBadge.className = 'time-bound-badge alltime';
        geoScopeBadge.textContent = `All-Time: ${cLabel}`;
      }
    }

    if (countriesCountEl) countriesCountEl.textContent = countriesCount;

    const topCountry = activeCountries[0];
    if (topCountryBadge) {
      topCountryBadge.innerHTML = topCountry
        ? `<span style="display:inline-flex;align-items:center;gap:5px">Top: ${renderCountryFlag(topCountry.countryCode, topCountry.countryName, 15)} ${escapeHtml(topCountry.countryName)} (${topCountry.sharePct}%)</span>`
        : 'Top: --';
    }

    if (mode === 'live') {
      if (dupConnectionsTag) dupConnectionsTag.textContent = `${kpis.duplicateConnections} multi-stream`;
      if (card4FooterLeft) card4FooterLeft.innerHTML = `24h Unique IPs: <strong class="mono">${kpis.uniqueIps24h}</strong>`;
      if (card4FooterRight) card4FooterRight.innerHTML = `24h Sessions: <strong class="mono">${kpis.totalSessions24h}</strong>`;
    } else {
      const citiesCount = (activeBreakdowns.cities || []).length;
      if (dupConnectionsTag) dupConnectionsTag.textContent = `${citiesCount} unique ${citiesCount === 1 ? 'city' : 'cities'}`;
      const uniqueIps = activeBreakdowns.uniqueIps ?? (mode === '24h' ? kpis.uniqueIps24h : 0);
      const totalSess = activeBreakdowns.totalSessions ?? (mode === '24h' ? kpis.totalSessions24h : 0);
      const ipLabel = mode === '24h' ? 'Unique Listeners' : (mode === '7d' ? '7d Unique Listeners' : 'All-Time Listeners');
      const sessLabel = mode === '24h' ? 'Total Sessions' : (mode === '7d' ? '7d Sessions' : 'All-Time Sessions');
      if (card4FooterLeft) card4FooterLeft.innerHTML = `${ipLabel}: <strong class="mono">${uniqueIps}</strong>`;
      if (card4FooterRight) card4FooterRight.innerHTML = `${sessLabel}: <strong class="mono">${totalSess}</strong>`;
    }
  }

  let htmlDecodeEl = null;
  function decodeHtmlEntities(str) {
    if (!str || typeof str !== 'string') return str || '';
    if (!str.includes('&')) return str;
    if (!htmlDecodeEl) htmlDecodeEl = document.createElement('textarea');
    htmlDecodeEl.innerHTML = str;
    return htmlDecodeEl.value;
  }

  function renderAll() {
    if (!dashboardState) return;
    const { connection, stream, kpis, listeners, breakdowns, history, recentEvents } = dashboardState;

    // 1. Header & Connection Status
    const hostShort = (connection.baseUrl || 'https://live.ozone.fm:8443').replace(/^https?:\/\//, '');
    document.getElementById('stationNameHeading').textContent = stream.serverName || 'OZONE.FM';
    document.getElementById('mountBadge').textContent = connection.mount || '/listen';
    document.getElementById('endpointHostDisplay').textContent = hostShort;
    const formatLabel = (stream.contentType || 'audio/aacp').includes('aac') ? 'AAC+' : 'MP3';
    document.getElementById('streamFormatSpec').textContent = `${stream.bitrate || 320} kbps ${formatLabel}`;
    const liveStreamTitle = decodeHtmlEntities(stream.title || 'OZONE.FM Live Stream');
    document.getElementById('nowPlayingTitle').textContent = liveStreamTitle;
    const mobileTrack = document.getElementById('mobileNowPlayingTitle');
    if (mobileTrack) mobileTrack.textContent = liveStreamTitle;
    const mobileMount = document.getElementById('mobilePlayerMount');
    if (mobileMount) mobileMount.textContent = connection.mount || '/listen';
    const mobileListeners = document.getElementById('mobilePlayerListeners');
    if (mobileListeners) mobileListeners.textContent = `${kpis?.currentListeners || 0} live`;
    const topbarTrack = document.getElementById('topbarNowPlayingTitle');
    if (topbarTrack) topbarTrack.textContent = liveStreamTitle;
    const topbarMount = document.getElementById('topbarPlayerMount');
    if (topbarMount) topbarMount.textContent = connection.mount || '/listen';
    const topbarListeners = document.getElementById('topbarPlayerListeners');
    if (topbarListeners) topbarListeners.textContent = `${kpis?.currentListeners || 0} live`;
    const mobileHeaderCount = document.getElementById('mobileHeaderLiveCount');
    if (mobileHeaderCount) mobileHeaderCount.textContent = kpis?.currentListeners || 0;
    const mobileTabBadge = document.getElementById('mobileNavListenersBadge');
    if (mobileTabBadge) mobileTabBadge.textContent = kpis?.currentListeners || 0;

    const totalBots = dashboardState.bots?.totalSessions || 0;
    const mobileBotsBadge = document.getElementById('mobileSheetBotsBadge');
    if (mobileBotsBadge) {
      mobileBotsBadge.textContent = totalBots;
      mobileBotsBadge.classList.toggle('hidden', totalBots === 0);
    }
    const mobileMoreBadge = document.getElementById('mobileNavMoreBadge');
    if (mobileMoreBadge) {
      mobileMoreBadge.classList.toggle('hidden', totalBots === 0);
    }
    document.getElementById('lastUpdatedClock').textContent = new Date(dashboardState.timestamp).toLocaleTimeString([], {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });

    const badge = document.getElementById('connectionStatusBadge');
    const badgeText = document.getElementById('connectionStatusText');
    const banner = document.getElementById('diagnosticBanner');
    const diagMsg = document.getElementById('diagnosticMessage');

    badge.className = 'status-badge';
    if (connection.activeSourceMode === 'live' && connection.status === 'connected') {
      badge.classList.add('live');
      badgeText.textContent = `LIVE • ${hostShort} (${connection.latencyMs || 40}ms)`;
      banner.classList.add('hidden');
    } else if (connection.activeSourceMode === 'imported') {
      badge.classList.add('live');
      badgeText.textContent = 'IMPORTED XSL SNAPSHOT';
      banner.classList.add('hidden');
    } else {
      badge.classList.add('simulated');
      if (connection.status === 'proxy_blocked') {
        badgeText.textContent = 'SIMULATION FEED (8443 Proxy-Restricted)';
        banner.classList.remove('hidden');
        diagMsg.textContent = `Outbound port 8443 to ${connection.endpointUrl} returned "${connection.error}" from the cloud sandbox proxy. Showing live-simulated OZONE.FM (/listen) telemetry. Run locally on your machine for direct port 8443 polling, or click "Paste listclients.xsl HTML" to inspect a snapshot right now.`;
      } else if (connection.status === 'unreachable') {
        badgeText.textContent = 'SIMULATION FALLBACK';
        banner.classList.remove('hidden');
        diagMsg.textContent = `Could not reach ${connection.endpointUrl} (${connection.error}). Showing simulated telemetry feed.`;
      } else {
        badgeText.textContent = 'SIMULATION DEMO MODE';
        banner.classList.add('hidden');
      }
    }

    // Sync poll select
    const pollSel = document.getElementById('pollIntervalSelect');
    if (pollSel && String(connection.pollIntervalSec) !== pollSel.value) {
      const opt = Array.from(pollSel.options).find(o => o.value === String(connection.pollIntervalSec));
      if (opt) pollSel.value = String(connection.pollIntervalSec);
    }

    // 2. KPI Cards (dynamically reactive to active period scope)
    renderKpiCards();

    const historyScopeBadge = document.getElementById('historyTimeScopeBadge');
    if (historyScopeBadge) {
      const rangeMap = {
        15: '⏱️ 15m Window',
        60: '⏱️ 1h Window',
        360: '⏱️ 6h Window',
        1440: '⏱️ 24h Window',
        10080: '📅 7d Window',
      };
      historyScopeBadge.textContent = rangeMap[selectedRangeMinutes] || `⏱️ ${selectedRangeMinutes}m Window`;
      historyScopeBadge.className = selectedRangeMinutes > 1440 ? 'time-bound-badge time-7d' : 'time-bound-badge time-24h';
    }

    const globalBotCb = document.getElementById('globalExcludeBotsCheckbox');
    const globalBotWrap = document.getElementById('globalExcludeBotsWrap');
    if (globalBotCb) globalBotCb.checked = graphsExcludeBots;
    if (globalBotWrap) globalBotWrap.classList.toggle('checked', graphsExcludeBots);

    updateScopeBadges();

    // Render only the currently visible tab (hidden tabs render immediately when selected)
    renderActiveNavView(activeNavKey);

    // Persistent Right Live Data Sidebar & Left Nav Badges (always live)
    renderLiveSidebar();
  }

  let activeNavKey = 'overview';

  function renderActiveNavView(viewKey) {
    if (!dashboardState) return;
    const key = viewKey || activeNavKey || 'overview';
    const { connection, kpis, listeners, breakdowns, history, recentEvents } = dashboardState;
    const activeBreakdowns = getActiveBreakdowns() || breakdowns || {};

    if (key === 'overview') {
      renderHistoryChart(history, dashboardState.trackChanges);
      if (dashboardState.overviewRotation) {
        renderOverviewRotationCommandCenter(dashboardState.overviewRotation);
      }
      renderRetentionAndEvents(activeBreakdowns.durationBuckets, recentEvents);
    } else if (key === 'origin') {
      const svgEl = document.getElementById('worldMapSvg');
      const tooltipEl = document.getElementById('mapTooltip');
      if (window.OzoneWorldMap && svgEl) {
        let mapLocations = [];
        if (breakdownScopeMode === 'live') {
          mapLocations = graphsExcludeBots
            ? (listeners || []).filter(l => !l.isBot && !l.isAdmin)
            : (listeners || []).filter(l => !l.isAdmin);
        } else if (activeBreakdowns && activeBreakdowns.mapLocations) {
          mapLocations = graphsExcludeBots
            ? activeBreakdowns.mapLocations.filter(l => !l.isBot)
            : activeBreakdowns.mapLocations;
        }
        window.OzoneWorldMap.renderWorldMap(svgEl, tooltipEl, mapLocations, mapViewMode, ip => openIpInspector(ip));
      }
      renderGeoBreakdown(activeBreakdowns);
      if (dashboardState.originRotation) {
        renderOriginRotationIntelligence(dashboardState.originRotation);
      }
    } else if (key === 'schedule') {
      renderTimeOfDayAndConnectedStats(dashboardState.timeOfDay, kpis);
    } else if (key === 'listeners') {
      renderTopReturningListeners(dashboardState.topReturningListeners, kpis);
      if (dashboardState.topListenerHabits) {
        renderTopListenerHabits(dashboardState.topListenerHabits);
      }
      renderTagRotationSuggestions(dashboardState.tagRotationSuggestions || []);
      if (dashboardState.listenerRetention) {
        renderListenerRetention(dashboardState.listenerRetention);
      }
      const epEl = document.getElementById('tableEndpointLabel');
      if (epEl && connection?.endpointUrl) epEl.textContent = connection.endpointUrl;
      renderClientsTable();
    } else if (key === 'detractors') {
      renderDetractorSongs(
        activeBreakdowns.detractorSongs || dashboardState.detractorSongs,
        activeBreakdowns.detractorSummary || dashboardState.detractorSummary
      );
    } else if (key === 'players') {
      if (dashboardState.playerIntelligence) {
        renderPlayerGranularIntelligence(dashboardState.playerIntelligence);
      }
      renderDistributionList('playersDistList', activeBreakdowns.players, 'amber');
      renderDistributionList('categoriesDistList', activeBreakdowns.categories, 'cyan');
      renderDistributionList('platformsDistList', activeBreakdowns.platforms, 'emerald');
    } else if (key === 'bots') {
      renderBotCard(dashboardState.botActivity);
    }
  }

  function renderLiveSidebar() {
    if (!dashboardState) return;
    const { connection, stream, kpis, breakdowns, botActivity } = dashboardState;
    const activeBreakdowns = getActiveBreakdowns() || breakdowns || {};

    const liveListeners = kpis?.currentListeners ?? 0;
    const periodSessions = activeBreakdowns?.totalSessions ?? kpis?.totalSessions24h ?? 0;
    const peak24h = kpis?.peak24h ?? 0;
    const peakTs = kpis?.peak24hTs ? new Date(kpis.peak24hTs).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '--:--';
    const allTimePeak = kpis?.allTimePeak ?? 0;
    const formatLabel = (stream?.contentType || 'audio/aacp').includes('aac') ? 'AAC+' : 'MP3';
    const activeBotsCount = botActivity?.activeCount ?? kpis?.botListenersCount ?? 0;

    const setEl = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.textContent = val;
    };

    setEl('sidebarLiveListeners', liveListeners);
    setEl('sidebarPeriodSessions', periodSessions);
    setEl('sidebarPeakListeners', peak24h);
    setEl('sidebarPeakTime', peakTs);
    setEl('sidebarServerListeners', liveListeners);
    setEl('sidebarServerPeak', allTimePeak);
    setEl('sidebarServerMount', connection?.mount || '/listen');
    setEl('sidebarServerFormat', `${stream?.bitrate || 320} kbps ${formatLabel}`);

    const botsBtn = document.getElementById('sidebarBotsCountBtn');
    if (botsBtn) {
      botsBtn.textContent = `${activeBotsCount} active`;
    }

    const navListenersBadge = document.getElementById('navListenersBadge');
    if (navListenersBadge) {
      navListenersBadge.textContent = liveListeners;
    }

    const navBotsBadge = document.getElementById('navBotsBadge');
    if (navBotsBadge) {
      navBotsBadge.textContent = activeBotsCount;
      navBotsBadge.classList.toggle('hidden', activeBotsCount <= 0);
    }

    // Update browser tab title and dynamic favicon with active listener count
    const stationName = stream?.serverName || 'OZONE.FM';
    document.title = `(${liveListeners}) ${stationName} — OzoneCast Studio`;
    updateDynamicFavicon(liveListeners);

    // Populate 2-Column Statcast-style Overview Cards
    // 1. Peak Time Slot
    const tod = dashboardState.timeOfDay;
    const todProfile = tod?.profiles?.all || tod;
    const hourly = todProfile?.hourly || [];
    if (hourly.length > 0) {
      const bestH = hourly.reduce((best, h) => ((h.avgListeners || 0) > (best.avgListeners || 0) ? h : best), hourly[0]);
      const hStart = String(bestH.hour ?? 0).padStart(2, '0');
      const hEnd = String(((bestH.hour ?? 0) + 2) % 24).padStart(2, '0');
      setEl('ovSlotValue', `${hStart}:00 - ${hEnd}:59`);
      setEl('ovSlotSub', `Avg ${(bestH.avgListeners || 0).toFixed(1)} listeners`);
    }

    // 2. Top Origin
    const topCountry = (activeBreakdowns?.countries || [])[0];
    const topCity = (activeBreakdowns?.cities || [])[0];
    if (topCountry) {
      const cityDisplay = topCity?.hasCity && topCity?.city ? topCity.city : '';
      const countryDisplay = topCountry.countryName || topCountry.name || 'Unknown';
      setEl('ovOriginValue', cityDisplay || countryDisplay);
      setEl('ovOriginCountry', cityDisplay ? countryDisplay : 'Top listener country');
      const totalC = (activeBreakdowns.countries || []).reduce((s, c) => s + (c.count || 0), 0) || 1;
      const pct = topCountry.sharePct ?? Math.round(((topCountry.count || 0) / totalC) * 100);
      setEl('ovOriginSub', `${pct}% of listeners`);
    } else {
      setEl('ovOriginValue', '--');
      setEl('ovOriginCountry', 'Top listener origin');
      setEl('ovOriginSub', '0% share');
    }

    // 3. Mobile vs Desktop
    const cats = activeBreakdowns?.categories || [];
    const totalCats = cats.reduce((s, c) => s + (c.count || 0), 0);
    const mobileCount = cats.filter(c => /mobile|native/i.test(c.name)).reduce((s, c) => s + (c.count || 0), 0);
    const desktopCount = cats.filter(c => /desktop|web/i.test(c.name)).reduce((s, c) => s + (c.count || 0), 0);
    const mobilePct = totalCats > 0 ? ((mobileCount / totalCats) * 100).toFixed(1) : '0';
    const desktopPct = totalCats > 0 ? ((desktopCount / totalCats) * 100).toFixed(1) : '0';
    setEl('ovMobilePct', `${mobilePct}%`);
    setEl('ovMobileSub', `${mobileCount} listener${mobileCount === 1 ? '' : 's'}`);
    setEl('ovDesktopPct', `${desktopPct}%`);
    setEl('ovDesktopSub', `${desktopCount} listener${desktopCount === 1 ? '' : 's'}`);

    // 4. Bounce (< 60s short tune-ins)
    const buckets = activeBreakdowns?.durationBuckets || [];
    const totalBuckets = buckets.reduce((s, b) => s + (b.count || 0), 0);
    const shortBucket = buckets.find(b => /<|60s|1m|short|0-/i.test(b.label || b.name || ''));
    const bounceCount = shortBucket?.count || 0;
    const bouncePct = totalBuckets > 0 ? ((bounceCount / totalBuckets) * 100).toFixed(1) : '0';
    setEl('ovBouncePct', `${bouncePct}%`);
    setEl('ovBounceSub', `${bounceCount} of ${totalBuckets} sessions`);

    // 5. Bot sessions %
    const totalWithBots = liveListeners + activeBotsCount;
    const botPct = totalWithBots > 0 ? ((activeBotsCount / totalWithBots) * 100).toFixed(1) : '0';
    setEl('ovBotPct', `${botPct}%`);
    setEl('ovBotSub', `${activeBotsCount} active bot${activeBotsCount === 1 ? '' : 's'}`);
  }

  let lastFaviconCount = null;
  function updateDynamicFavicon(count) {
    const safeCount = Math.max(0, Number(count) || 0);
    if (lastFaviconCount === safeCount) return;
    lastFaviconCount = safeCount;

    const link = document.getElementById('appFavicon');
    if (!link) return;

    try {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      const ctx = canvas.getContext('2d');

      // Rounded amber broadcast tile
      ctx.fillStyle = '#f5821f';
      ctx.beginPath();
      ctx.roundRect(2, 2, 60, 60, 14);
      ctx.fill();

      // Broadcast arcs + center dot
      ctx.strokeStyle = '#0b111c';
      ctx.fillStyle = '#0b111c';
      ctx.lineWidth = 4.5;
      ctx.lineCap = 'round';

      ctx.beginPath();
      ctx.arc(24, 34, 5, 0, Math.PI * 2);
      ctx.fill();

      const drawArc = (r, start, end) => {
        ctx.beginPath();
        ctx.arc(24, 34, r, start, end);
        ctx.stroke();
      };
      drawArc(12, Math.PI * 0.72, Math.PI * 1.28);
      drawArc(12, -Math.PI * 0.28, Math.PI * 0.28);
      drawArc(20, Math.PI * 0.75, Math.PI * 1.25);

      // High-contrast listener count badge in bottom-right
      const label = safeCount > 99 ? '99+' : String(safeCount);
      ctx.font = 'bold 26px "JetBrains Mono", monospace';
      const tw = ctx.measureText(label).width;
      const pillW = Math.max(30, tw + 14);
      const pillH = 30;
      const px = 64 - pillW;
      const py = 64 - pillH;

      ctx.fillStyle = '#0b111c';
      ctx.beginPath();
      ctx.roundRect(px, py, pillW, pillH, 9);
      ctx.fill();

      ctx.strokeStyle = '#10b981';
      ctx.lineWidth = 2.5;
      ctx.stroke();

      ctx.fillStyle = '#10b981';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(label, px + pillW / 2, py + pillH / 2 + 1);

      link.type = 'image/png';
      link.href = canvas.toDataURL('image/png');
    } catch (_) {}
  }

  function renderTimeOfDayAndConnectedStats(timeOfDay, kpis) {
    if (!timeOfDay) return;

    // Resolve the active profile based on timeOfDayDayMode
    const activeKey = (timeOfDay.profiles && timeOfDay.profiles[timeOfDayDayMode]) ? timeOfDayDayMode : 'all';
    const profile = (timeOfDay.profiles && timeOfDay.profiles[activeKey]) ? timeOfDay.profiles[activeKey] : timeOfDay;

    // 1. Update Scope Badge, Subtitle & Summary Tag
    const scopeBadge = document.getElementById('timeOfDayScopeBadge');
    const subtitleEl = document.getElementById('timeOfDaySubtitle');
    const summaryTag = document.getElementById('activeDaySummaryTag');

    const dayMeta = {
      all: { badge: '📅 7-Day Rolling Average', sub: 'When listeners usually tune in across the day (7-day hourly averages & dayparts from SQLite)', tag: '7-Day Combined' },
      weekdays: { badge: '📅 Weekdays Average (Mon–Fri)', sub: 'Audience listening curve and dayparts averaged across Monday through Friday', tag: 'Mon–Fri Weekdays' },
      weekend: { badge: '📅 Weekend Average (Sat–Sun)', sub: 'Audience listening curve and dayparts averaged across Saturday and Sunday', tag: 'Sat–Sun Weekend' },
      mon: { badge: '📅 Monday Audience Profile', sub: 'Hourly listening curve and daypart breakdown for Mondays', tag: 'Monday' },
      tue: { badge: '📅 Tuesday Audience Profile', sub: 'Hourly listening curve and daypart breakdown for Tuesdays', tag: 'Tuesday' },
      wed: { badge: '📅 Wednesday Audience Profile', sub: 'Hourly listening curve and daypart breakdown for Wednesdays', tag: 'Wednesday' },
      thu: { badge: '📅 Thursday Audience Profile', sub: 'Hourly listening curve and daypart breakdown for Thursdays', tag: 'Thursday' },
      fri: { badge: '📅 Friday Audience Profile', sub: 'Hourly listening curve and daypart breakdown for Fridays', tag: 'Friday' },
      sat: { badge: '📅 Saturday Audience Profile', sub: 'Hourly listening curve and daypart breakdown for Saturdays', tag: 'Saturday' },
      sun: { badge: '📅 Sunday Audience Profile', sub: 'Hourly listening curve and daypart breakdown for Sundays', tag: 'Sunday' },
    };

    const cfg = dayMeta[activeKey] || dayMeta.all;
    if (scopeBadge) {
      scopeBadge.textContent = cfg.badge;
      scopeBadge.className = activeKey === 'all' ? 'time-bound-badge time-7d' : 'time-bound-badge time-24h';
    }
    if (subtitleEl) {
      subtitleEl.textContent = cfg.sub;
    }
    if (summaryTag) {
      const avg = Number(profile.overallAvg) || 0;
      const peak = Number(profile.overallPeak) || 0;
      summaryTag.textContent = avg > 0
        ? `${cfg.tag} • Avg ${avg} (Peak ${peak})`
        : cfg.tag;
    }

    // 2. Update Peak Hour Tag
    const bestTag = document.getElementById('bestHourTag');
    if (bestTag) {
      bestTag.textContent = profile.bestHourAvg > 0
        ? `Peak Hour: ${profile.bestHourLabel} (avg ${profile.bestHourAvg})`
        : `Peak Hour: ${profile.bestHourLabel}`;
    }

    // 3. Render 7-Day Performance Cards Strip
    const dowStrip = document.getElementById('dayOfWeekOverviewStrip');
    if (dowStrip && Array.isArray(timeOfDay.daysOfWeek)) {
      dowStrip.innerHTML = timeOfDay.daysOfWeek
        .map(d => {
          const isSelected = activeKey === d.key;
          const todayDot = d.isToday ? '<span class="dow-card-today" title="Today"></span>' : '';
          const todayText = d.isToday ? ' <span style="font-size:9.5px;color:var(--accent-emerald)">(Today)</span>' : '';
          return `
            <div class="dow-card ${isSelected ? 'active' : ''}" data-select-day="${d.key}" title="Click to view ${d.name}'s hourly profile &amp; dayparts">
              <div class="dow-card-header">
                <span>${d.shortName}${todayText}</span>
                ${todayDot}
              </div>
              <div class="dow-card-metrics">
                <span style="color:var(--accent-amber)">avg ${d.avgListeners}</span>
                <span class="dow-card-sub">pk ${d.peakListeners}</span>
              </div>
              <div class="dow-card-sub" title="${d.bestHourLabel}">
                ${d.bestHourAvg > 0 ? `🔥 ${d.bestHourLabel.split(' – ')[0]}` : '💤 Quiet'}
              </div>
            </div>
          `;
        })
        .join('');
    }

    // 4. Update Segmented Day Tabs active class
    document.querySelectorAll('#timeOfDayDayTabs .seg-btn').forEach(btn => {
      const day = btn.getAttribute('data-day');
      btn.classList.toggle('active', day === activeKey);
    });

    // 5. Render 24-hour bar chart on #timeOfDayCanvas
    const canvas = document.getElementById('timeOfDayCanvas');
    if (canvas) {
      const ctx = canvas.getContext('2d');
      const rect = canvas.parentElement.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      const w = Math.max(240, Math.floor(rect.width || canvas.parentElement.clientWidth || 600));
      const h = Math.max(140, Math.floor(rect.height || 185));

      canvas.width = Math.floor(w * dpr);
      canvas.height = Math.floor(h * dpr);
      canvas.style.width = `${w}px`;
      canvas.style.height = `${h}px`;
      ctx.scale(dpr, dpr);

      ctx.clearRect(0, 0, w, h);

      const hourly = profile.hourly || [];
      const padL = 36;
      const padR = 14;
      const padT = 16;
      const padB = 26;
      const pw = w - padL - padR;
      const ph = h - padT - padB;

      const peakObserved = Math.max(0, ...hourly.map(x => Math.max(x.avgListeners || 0, x.peakListeners || 0)));
      const maxVal = Math.max(5, Math.ceil(peakObserved * 1.2));
      const currentHour = new Date().getHours();

      // Reference horizontal gridlines
      const steps = 3;
      ctx.strokeStyle = 'hsla(210, 20%, 90%, 0.08)';
      ctx.lineWidth = 1;
      ctx.fillStyle = 'hsl(214, 12%, 52%)';
      ctx.font = '10.5px "JetBrains Mono", monospace';
      ctx.textAlign = 'right';

      for (let i = 0; i <= steps; i++) {
        const y = padT + (ph / steps) * i;
        const val = Math.round(maxVal * (1 - i / steps));
        ctx.beginPath();
        ctx.moveTo(padL, y);
        ctx.lineTo(w - padR, y);
        ctx.stroke();
        ctx.fillText(String(val), padL - 8, y + 3.5);
      }

      const slotW = pw / 24;
      const barW = Math.max(5, Math.min(24, slotW * 0.72));

      hourly.forEach((b, idx) => {
        const xCenter = padL + idx * slotW + slotW / 2;
        const xLeft = xCenter - barW / 2;
        const avg = Number(b.avgListeners) || 0;
        const peak = Number(b.peakListeners) || 0;
        const isCurrent = idx === currentHour;
        const isPeakHour = avg === profile.bestHourAvg && avg > 0;

        // Background slot track so every hour slot is clearly visible
        ctx.fillStyle = isCurrent ? 'hsla(152, 76%, 46%, 0.12)' : 'hsla(210, 20%, 90%, 0.035)';
        ctx.fillRect(xLeft, padT, barW, ph);

        // Peak surge line if peak > avg
        if (peak > avg && peak > 0) {
          const peakH = Math.min(ph, (peak / maxVal) * ph);
          const yPeak = padT + ph - peakH;
          ctx.strokeStyle = 'hsla(28, 95%, 56%, 0.5)';
          ctx.lineWidth = 1.5;
          ctx.beginPath();
          ctx.moveTo(xLeft, yPeak);
          ctx.lineTo(xLeft + barW, yPeak);
          ctx.stroke();
        }

        // Active average listener bar
        if (avg > 0) {
          const barH = Math.max(4, Math.min(ph, (avg / maxVal) * ph));
          const yTop = padT + ph - barH;

          const grad = ctx.createLinearGradient(0, yTop, 0, padT + ph);
          if (isCurrent) {
            grad.addColorStop(0, 'hsl(152, 76%, 52%)');
            grad.addColorStop(1, 'hsl(152, 76%, 36%)');
          } else if (isPeakHour) {
            grad.addColorStop(0, 'hsl(28, 95%, 58%)');
            grad.addColorStop(1, 'hsl(18, 92%, 46%)');
          } else {
            grad.addColorStop(0, 'hsl(28, 95%, 54%)');
            grad.addColorStop(1, 'hsla(28, 95%, 44%, 0.75)');
          }

          ctx.fillStyle = grad;
          if (typeof ctx.roundRect === 'function') {
            ctx.beginPath();
            ctx.roundRect(xLeft, yTop, barW, barH, [3, 3, 0, 0]);
            ctx.fill();
          } else {
            ctx.fillRect(xLeft, yTop, barW, barH);
          }

          if (avg >= 2 && barH >= 16) {
            ctx.fillStyle = '#ffffff';
            ctx.font = 'bold 9.5px "JetBrains Mono", monospace';
            ctx.textAlign = 'center';
            ctx.fillText(String(avg), xCenter, yTop - 3);
          }
        } else {
          // Subtle baseline tick for monitored hours with 0 listeners
          ctx.fillStyle = isCurrent ? 'hsl(152, 76%, 46%)' : 'hsla(210, 20%, 90%, 0.16)';
          ctx.fillRect(xLeft, padT + ph - 2, barW, 2);
        }

        // X-axis Hour Labels (every 3 hours: 00h, 03h, 06h, 09h, 12h, 15h, 18h, 21h, 23h)
        if (idx % 3 === 0 || idx === 23) {
          ctx.fillStyle = isCurrent ? 'hsl(152, 76%, 50%)' : 'hsl(214, 12%, 48%)';
          ctx.font = isCurrent ? 'bold 10px "JetBrains Mono", monospace' : '9.5px "JetBrains Mono", monospace';
          ctx.textAlign = 'center';
          ctx.fillText(`${String(idx).padStart(2, '0')}h`, xCenter, h - 7);
        }
      });
    }

    // 6. Render 4 Daypart cards
    const dpGrid = document.getElementById('daypartSummaryGrid');
    if (dpGrid && Array.isArray(profile.dayparts)) {
      dpGrid.innerHTML = profile.dayparts
        .map(
          dp => `
          <div style="background:var(--bg-canvas);border:1px solid var(--border-subtle);border-radius:6px;padding:8px 10px">
            <div style="font-size:11px;color:var(--text-muted);font-weight:600">${escapeHtml(dp.name)}</div>
            <div class="mono" style="font-size:10.5px;color:var(--text-secondary)">${escapeHtml(dp.hours)}</div>
            <div class="mono" style="margin-top:4px;font-size:14px;font-weight:700;color:var(--text-primary)">
              Avg ${dp.avgListeners} <span style="font-size:11px;font-weight:500;color:var(--accent-amber)">(Peak ${dp.peakListeners})</span>
            </div>
          </div>
        `
        )
        .join('');
    }

    // 7. Render Connected Time Stats Strip (Mean, Median, P90, Longest)
    const ctStrip = document.getElementById('connectedTimeStatsStrip');
    if (ctStrip) {
      const stats = (profile.connectedTime && profile.connectedTime.sessionCount > 0)
        ? profile.connectedTime
        : kpis || {};

      ctStrip.innerHTML = `
        <div>
          <div style="font-size:11px;color:var(--text-muted)">MEAN CONNECTED TIME</div>
          <div class="mono" style="font-size:14px;font-weight:700;color:var(--accent-emerald)">${formatDurationHuman(stats.avgSessionDurationSec || 0)}</div>
        </div>
        <div>
          <div style="font-size:11px;color:var(--text-muted)">MEDIAN SESSION</div>
          <div class="mono" style="font-size:14px;font-weight:700">${formatDurationHuman(stats.medianSessionDurationSec || stats.avgSessionDurationSec || 0)}</div>
        </div>
        <div>
          <div style="font-size:11px;color:var(--text-muted)">90TH PERCENTILE</div>
          <div class="mono" style="font-size:14px;font-weight:700;color:var(--accent-cyan)">${formatDurationHuman(stats.p90SessionDurationSec || stats.longestSessionSec || 0)}</div>
        </div>
        <div>
          <div style="font-size:11px;color:var(--text-muted)">LONGEST SESSION</div>
          <div class="mono" style="font-size:14px;font-weight:700;color:var(--accent-amber)">${formatDurationHuman(stats.longestSessionSec || 0)}</div>
        </div>
      `;
    }

    // 8. Render Weekly Spider Web (Radar) Charts
    renderTimeSlotsRadarChart(timeOfDay);
    renderListeningTimeRadarChart(timeOfDay);
  }

  function updateRadarTooltipPosition(tooltip, r, mx, my, curCx, curCy) {
    const tw = tooltip.offsetWidth || 180;
    const th = tooltip.offsetHeight || 80;

    // Horizontal: if pointer is to the left of center, place tooltip to the right of cursor
    let left = mx < curCx ? (mx + 16) : (mx - tw - 16);
    // Vertical: if pointer is above center, place tooltip below cursor
    let top = my < curCy ? (my + 16) : (my - th - 16);

    // Keep cleanly within canvas boundaries
    left = Math.max(10, Math.min(r.width - tw - 10, left));
    top = Math.max(10, Math.min(r.height - th - 10, top));

    tooltip.style.left = `${Math.round(left)}px`;
    tooltip.style.top = `${Math.round(top)}px`;
  }

  let radarMetricMode = 'both';

  function renderTimeSlotsRadarChart(timeOfDay) {
    const canvas = document.getElementById('timeSlotsRadarCanvas');
    if (!canvas || !timeOfDay) return;

    const days = Array.isArray(timeOfDay.daysOfWeek) ? timeOfDay.daysOfWeek : [];
    const orderedKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const orderedDays = orderedKeys.map(k => days.find(d => d.key === k) || {
      key: k,
      name: k.charAt(0).toUpperCase() + k.slice(1),
      uniqueListeners: 0,
      sessions: 0,
      avgListeners: 0,
    });

    const rect = canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(280, Math.floor(rect.width || canvas.parentElement.clientWidth || 440));
    const h = Math.max(260, Math.floor(rect.height || 360));

    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const gridColor = isLight ? 'rgba(15, 23, 42, 0.1)' : 'rgba(148, 163, 184, 0.14)';
    const labelColor = isLight ? '#475569' : '#94a3b8';
    const tickColor = isLight ? '#64748b' : '#94a3b8';
    const tickBg = isLight ? 'rgba(255, 255, 255, 0.88)' : 'rgba(15, 23, 42, 0.88)';

    const cx = Math.floor(w / 2);
    const cy = Math.floor(h / 2) + 10;
    const radius = Math.floor(Math.min(w, h) * 0.30);
    const count = orderedDays.length; // 7
    const rings = 5;

    const listenersVals = orderedDays.map(d => Number(d.uniqueListeners || 0));
    const sessionsVals = orderedDays.map(d => Number(d.sessions || 0));

    const maxListeners = Math.max(0, ...listenersVals);
    const maxSessions = Math.max(0, ...sessionsVals);

    const lisLegend = document.getElementById('radarListenersLegendLabel');
    if (lisLegend) {
      lisLegend.textContent = maxListeners > 0 ? `Unique Listeners (Peak: ${maxListeners})` : 'Unique Listeners';
    }
    const sesLegend = document.getElementById('radarSessionsLegendLabel');
    if (sesLegend) {
      sesLegend.textContent = maxSessions > 0 ? `Total Sessions (Peak: ${maxSessions})` : 'Total Sessions';
    }

    let maxVal = 0;
    if (radarMetricMode === 'listeners') {
      maxVal = maxListeners;
    } else if (radarMetricMode === 'sessions') {
      maxVal = maxSessions;
    } else {
      maxVal = Math.max(0, maxListeners, maxSessions);
    }
    const scaleMax = maxVal > 0 ? Math.ceil(maxVal * 1.15) : 5;

    const angleFor = idx => -Math.PI / 2 + (idx * 2 * Math.PI) / count;

    // Draw concentric heptagon rings
    ctx.lineWidth = 1;
    ctx.strokeStyle = gridColor;
    for (let r = 1; r <= rings; r++) {
      const rr = (radius * r) / rings;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const a = angleFor(i);
        const px = cx + Math.cos(a) * rr;
        const py = cy + Math.sin(a) * rr;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
    }

    // Draw radial spokes & day labels
    ctx.font = '600 12px Inter, sans-serif';
    for (let i = 0; i < count; i++) {
      const a = angleFor(i);
      const ex = cx + Math.cos(a) * radius;
      const ey = cy + Math.sin(a) * radius;

      ctx.strokeStyle = gridColor;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(ex, ey);
      ctx.stroke();

      const lx = cx + Math.cos(a) * (radius + 24);
      const ly = cy + Math.sin(a) * (radius + 20);
      const cosA = Math.cos(a);
      if (Math.abs(cosA) < 0.2) ctx.textAlign = 'center';
      else if (cosA > 0) ctx.textAlign = 'left';
      else ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = labelColor;
      ctx.fillText(orderedDays[i].name, lx, ly);
    }

    // Scale tick labels along top Sunday axis
    ctx.font = '500 10.5px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    for (let r = 1; r <= rings; r++) {
      const val = Math.round((scaleMax * r) / rings);
      const ty = cy - (radius * r) / rings;
      const txt = String(val);
      const tw = ctx.measureText(txt).width + 6;
      ctx.fillStyle = tickBg;
      ctx.fillRect(cx - tw / 2, ty - 7, tw, 14);
      ctx.fillStyle = tickColor;
      ctx.fillText(txt, cx, ty);
    }

    const drawSeries = (vals, strokeColor, fillColor) => {
      const pts = vals.map((v, i) => {
        const ratio = Math.min(1, v / scaleMax);
        const a = angleFor(i);
        return {
          x: cx + Math.cos(a) * (radius * ratio),
          y: cy + Math.sin(a) * (radius * ratio),
        };
      });

      ctx.beginPath();
      pts.forEach((p, idx) => {
        if (idx === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.closePath();
      ctx.fillStyle = fillColor;
      ctx.fill();
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = strokeColor;
      ctx.stroke();

      pts.forEach(p => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = strokeColor;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = isLight ? '#ffffff' : '#0f172a';
        ctx.stroke();
      });
    };

    if (maxVal === 0) {
      ctx.font = '500 13px Inter, sans-serif';
      ctx.fillStyle = labelColor;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('No data available', cx, cy);
    } else {
      if (radarMetricMode === 'both' || radarMetricMode === 'sessions') {
        drawSeries(sessionsVals, 'hsl(28, 95%, 56%)', 'hsla(28, 95%, 56%, 0.18)');
      }
      if (radarMetricMode === 'both' || radarMetricMode === 'listeners') {
        drawSeries(listenersVals, 'hsl(199, 92%, 56%)', 'hsla(199, 92%, 56%, 0.22)');
      }
    }

    // Hover & touch tooltip interaction on nearest spoke vertex
    if (!canvas._radarBound) {
      canvas._radarBound = true;
      const handlePointer = e => {
        const tooltip = document.getElementById('radarTooltip');
        if (!tooltip || !dashboardState?.timeOfDay) return;
        const r = canvas.getBoundingClientRect();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;
        const mx = clientX - r.left;
        const my = clientY - r.top;
        const curCx = r.width / 2;
        const curCy = r.height / 2 + 10;
        const dist = Math.hypot(mx - curCx, my - curCy);
        const curRad = Math.min(r.width, r.height) * 0.30;

        if (dist > curRad + 35) {
          tooltip.classList.add('hidden');
          return;
        }

        let ang = Math.atan2(my - curCy, mx - curCx) + Math.PI / 2;
        if (ang < 0) ang += Math.PI * 2;
        const sector = Math.round((ang / (Math.PI * 2)) * 7) % 7;
        const curDays = (dashboardState.timeOfDay.daysOfWeek || []);
        const key = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][sector];
        const dayObj = curDays.find(d => d.key === key);
        if (!dayObj) return;

        tooltip.innerHTML = `
          <div style="font-weight:700;margin-bottom:4px">${escapeHtml(dayObj.name)}</div>
          <div class="mono" style="font-size:11.5px;color:hsl(199,92%,56%)">Unique Listeners: <strong>${dayObj.uniqueListeners || 0}</strong></div>
          <div class="mono" style="font-size:11.5px;color:hsl(28,95%,56%)">Total Sessions: <strong>${dayObj.sessions || 0}</strong></div>
          <div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:2px">Avg Concurrent: ${dayObj.avgListeners || 0}</div>
        `;
        updateRadarTooltipPosition(tooltip, r, mx, my, curCx, curCy);
        tooltip.classList.remove('hidden');
      };

      canvas.addEventListener('mousemove', handlePointer);
      canvas.addEventListener('touchstart', handlePointer, { passive: true });
      canvas.addEventListener('touchmove', handlePointer, { passive: true });
      canvas.addEventListener('mouseleave', () => {
        document.getElementById('radarTooltip')?.classList.add('hidden');
      });
      canvas.addEventListener('touchend', () => {
        setTimeout(() => document.getElementById('radarTooltip')?.classList.add('hidden'), 2500);
      });
    }
  }

  let radarTimeMetricMode = 'both';

  function renderListeningTimeRadarChart(timeOfDay) {
    const canvas = document.getElementById('timeSlotsTimeRadarCanvas');
    if (!canvas || !timeOfDay) return;

    const days = Array.isArray(timeOfDay.daysOfWeek) ? timeOfDay.daysOfWeek : [];
    const orderedKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
    const orderedDays = orderedKeys.map(k => days.find(d => d.key === k) || {
      key: k,
      name: k.charAt(0).toUpperCase() + k.slice(1),
      avgSessionDurationSec: 0,
      totalDurationSec: 0,
      sessions: 0,
      uniqueListeners: 0,
    });

    const rect = canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(280, Math.floor(rect.width || canvas.parentElement.clientWidth || 440));
    const h = Math.max(260, Math.floor(rect.height || 360));

    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;

    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);

    const isLight = document.documentElement.getAttribute('data-theme') === 'light';
    const gridColor = isLight ? 'rgba(15, 23, 42, 0.1)' : 'rgba(148, 163, 184, 0.14)';
    const labelColor = isLight ? '#475569' : '#94a3b8';
    const tickColor = isLight ? '#64748b' : '#94a3b8';
    const tickBg = isLight ? 'rgba(255, 255, 255, 0.88)' : 'rgba(15, 23, 42, 0.88)';

    const cx = Math.floor(w / 2);
    const cy = Math.floor(h / 2) + 10;
    const radius = Math.floor(Math.min(w, h) * 0.30);
    const count = orderedDays.length; // 7
    const rings = 5;

    const avgVals = orderedDays.map(d => Number(d.avgSessionDurationSec || 0));
    const totalVals = orderedDays.map(d => Number(d.totalDurationSec || 0));

    const maxAvgSec = Math.max(0, ...avgVals);
    const maxTotalSec = Math.max(0, ...totalVals);
    const hasData = maxAvgSec > 0 || maxTotalSec > 0;

    // Apply 15% headroom so maximum points stay gracefully inside the outer heptagon (~87%), exactly matching Radar 1
    const scaleMaxAvg = maxAvgSec > 0 ? Math.ceil(maxAvgSec * 1.15) : 300;
    const maxHours = maxTotalSec / 3600;
    const scaleMaxHours = maxHours > 0 ? (Math.ceil(maxHours * 1.15 * 10) / 10) : 5;
    const scaleMaxTotal = scaleMaxHours * 3600;

    // Update legend peak badges
    const avgLegend = document.getElementById('radarAvgTimeLegendLabel');
    if (avgLegend) {
      avgLegend.textContent = maxAvgSec > 0 ? `Average Stay (Peak: ${formatDurationNoSeconds(maxAvgSec)})` : 'Average Stay';
    }
    const totalLegend = document.getElementById('radarTotalTimeLegendLabel');
    if (totalLegend) {
      const peakHoursStr = scaleMaxHours >= 10 ? Math.round(maxHours) : maxHours.toFixed(1);
      totalLegend.textContent = maxTotalSec > 0 ? `Total Listening Time (Peak: ${peakHoursStr}h)` : 'Total Listening Time';
    }

    const angleFor = idx => -Math.PI / 2 + (idx * 2 * Math.PI) / count;

    // Draw concentric heptagon rings
    ctx.lineWidth = 1;
    ctx.strokeStyle = gridColor;
    for (let r = 1; r <= rings; r++) {
      const rr = (radius * r) / rings;
      ctx.beginPath();
      for (let i = 0; i < count; i++) {
        const a = angleFor(i);
        const px = cx + Math.cos(a) * rr;
        const py = cy + Math.sin(a) * rr;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.stroke();
    }

    // Draw radial spokes & day labels
    ctx.font = '600 12px Inter, sans-serif';
    for (let i = 0; i < count; i++) {
      const a = angleFor(i);
      const ex = cx + Math.cos(a) * radius;
      const ey = cy + Math.sin(a) * radius;

      ctx.strokeStyle = gridColor;
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.lineTo(ex, ey);
      ctx.stroke();

      const lx = cx + Math.cos(a) * (radius + 24);
      const ly = cy + Math.sin(a) * (radius + 20);
      const cosA = Math.cos(a);
      if (Math.abs(cosA) < 0.2) ctx.textAlign = 'center';
      else if (cosA > 0) ctx.textAlign = 'left';
      else ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillStyle = labelColor;
      ctx.fillText(orderedDays[i].name, lx, ly);
    }

    // Scale tick labels along top Sunday axis with real time units
    ctx.font = '500 10px "JetBrains Mono", monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    if (radarTimeMetricMode === 'average') {
      for (let r = 1; r <= rings; r++) {
        const val = Math.round((scaleMaxAvg * r) / rings);
        const ty = cy - (radius * r) / rings;
        const txt = formatDurationNoSeconds(val);
        const tw = ctx.measureText(txt).width + 6;
        ctx.fillStyle = tickBg;
        ctx.fillRect(cx - tw / 2, ty - 7, tw, 14);
        ctx.fillStyle = tickColor;
        ctx.fillText(txt, cx, ty);
      }
    } else if (radarTimeMetricMode === 'total') {
      for (let r = 1; r <= rings; r++) {
        const val = (scaleMaxHours * r) / rings;
        const ty = cy - (radius * r) / rings;
        const txt = `${val >= 10 ? Math.round(val) : val.toFixed(1).replace('.0', '')}h`;
        const tw = ctx.measureText(txt).width + 6;
        ctx.fillStyle = tickBg;
        ctx.fillRect(cx - tw / 2, ty - 7, tw, 14);
        ctx.fillStyle = tickColor;
        ctx.fillText(txt, cx, ty);
      }
    } else {
      // Both mode: dual ticks showing both average duration and total hours along the axis
      for (let r = 1; r <= rings; r++) {
        const avgVal = Math.round((scaleMaxAvg * r) / rings);
        const totVal = (scaleMaxHours * r) / rings;
        const avgStr = formatDurationNoSeconds(avgVal);
        const totStr = `${totVal >= 10 ? Math.round(totVal) : totVal.toFixed(1).replace('.0', '')}h`;
        const txt = `${avgStr} · ${totStr}`;
        const ty = cy - (radius * r) / rings;
        const tw = ctx.measureText(txt).width + 8;
        ctx.fillStyle = tickBg;
        ctx.fillRect(cx - tw / 2, ty - 7, tw, 14);
        ctx.fillStyle = tickColor;
        ctx.fillText(txt, cx, ty);
      }
    }

    const drawSeriesWithRatios = (ratios, strokeColor, fillColor) => {
      const pts = ratios.map((ratio, i) => {
        const clamped = Math.max(0, Math.min(1, ratio));
        const a = angleFor(i);
        return {
          x: cx + Math.cos(a) * (radius * clamped),
          y: cy + Math.sin(a) * (radius * clamped),
        };
      });

      ctx.beginPath();
      pts.forEach((p, idx) => {
        if (idx === 0) ctx.moveTo(p.x, p.y);
        else ctx.lineTo(p.x, p.y);
      });
      ctx.closePath();
      ctx.fillStyle = fillColor;
      ctx.fill();
      ctx.lineWidth = 2.2;
      ctx.strokeStyle = strokeColor;
      ctx.stroke();

      pts.forEach(p => {
        ctx.beginPath();
        ctx.arc(p.x, p.y, 4, 0, Math.PI * 2);
        ctx.fillStyle = strokeColor;
        ctx.fill();
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = isLight ? '#ffffff' : '#0f172a';
        ctx.stroke();
      });
    };

    if (!hasData) {
      ctx.font = '500 13px Inter, sans-serif';
      ctx.fillStyle = labelColor;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText('No duration data recorded yet', cx, cy);
    } else {
      if (radarTimeMetricMode === 'both' || radarTimeMetricMode === 'total') {
        const totalRatios = totalVals.map(v => (scaleMaxTotal > 0 ? v / scaleMaxTotal : 0));
        drawSeriesWithRatios(totalRatios, 'hsl(268, 88%, 62%)', 'hsla(268, 88%, 62%, 0.20)');
      }
      if (radarTimeMetricMode === 'both' || radarTimeMetricMode === 'average') {
        const avgRatios = avgVals.map(v => (scaleMaxAvg > 0 ? v / scaleMaxAvg : 0));
        drawSeriesWithRatios(avgRatios, 'hsl(158, 85%, 44%)', 'hsla(158, 85%, 44%, 0.22)');
      }
    }

    // Hover & touch tooltip interaction on nearest spoke vertex
    if (!canvas._radarBound) {
      canvas._radarBound = true;
      const handlePointer = e => {
        const tooltip = document.getElementById('radarTimeTooltip');
        if (!tooltip || !dashboardState?.timeOfDay) return;
        const r = canvas.getBoundingClientRect();
        const clientX = e.touches ? e.touches[0].clientX : e.clientX;
        const clientY = e.touches ? e.touches[0].clientY : e.clientY;
        const mx = clientX - r.left;
        const my = clientY - r.top;
        const curCx = r.width / 2;
        const curCy = r.height / 2 + 10;
        const dist = Math.hypot(mx - curCx, my - curCy);
        const curRad = Math.min(r.width, r.height) * 0.30;

        if (dist > curRad + 35) {
          tooltip.classList.add('hidden');
          return;
        }

        let ang = Math.atan2(my - curCy, mx - curCx) + Math.PI / 2;
        if (ang < 0) ang += Math.PI * 2;
        const sector = Math.round((ang / (Math.PI * 2)) * 7) % 7;
        const curDays = (dashboardState.timeOfDay.daysOfWeek || []);
        const key = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'][sector];
        const dayObj = curDays.find(d => d.key === key);
        if (!dayObj) return;

        const avgSec = Number(dayObj.avgSessionDurationSec || 0);
        const totalSec = Number(dayObj.totalDurationSec || 0);
        const totalHours = (totalSec / 3600).toFixed(1);

        tooltip.innerHTML = `
          <div style="font-weight:700;margin-bottom:4px">${escapeHtml(dayObj.name)}</div>
          <div class="mono" style="font-size:11.5px;color:hsl(158,85%,44%)">Avg Stay: <strong>${formatDurationHuman(avgSec)}</strong></div>
          <div class="mono" style="font-size:11.5px;color:hsl(268,88%,62%)">Total Time: <strong>${formatDurationNoSeconds(totalSec)}</strong> (${totalHours}h)</div>
          <div class="mono" style="font-size:11px;color:var(--text-muted);margin-top:2px">Sessions: ${dayObj.sessions || 0} • Listeners: ${dayObj.uniqueListeners || 0}</div>
        `;
        updateRadarTooltipPosition(tooltip, r, mx, my, curCx, curCy);
        tooltip.classList.remove('hidden');
      };

      canvas.addEventListener('mousemove', handlePointer);
      canvas.addEventListener('touchstart', handlePointer, { passive: true });
      canvas.addEventListener('touchmove', handlePointer, { passive: true });
      canvas.addEventListener('mouseleave', () => {
        document.getElementById('radarTimeTooltip')?.classList.add('hidden');
      });
      canvas.addEventListener('touchend', () => {
        setTimeout(() => document.getElementById('radarTimeTooltip')?.classList.add('hidden'), 2500);
      });
    }
  }

  let currentRetentionScope = 'past_24h';

  function renderListenerRetention(retention) {
    if (!retention) return;

    const exploringVal = document.getElementById('retentionExploringVal');
    const exploringSub = document.getElementById('retentionExploringSub');
    const attractedVal = document.getElementById('retentionAttractedVal');
    const attractedSub = document.getElementById('retentionAttractedSub');
    const returningVal = document.getElementById('retentionReturningVal');
    const returningSub = document.getElementById('retentionReturningSub');
    const oneOffVal = document.getElementById('retentionOneOffVal');
    const oneOffSub = document.getElementById('retentionOneOffSub');
    const totalBadge = document.getElementById('retentionTotalListenersBadge');
    const attractionPill = document.getElementById('retentionAttractionRatePill');
    const returnPill = document.getElementById('retentionReturnRatePill');
    const funnelSummary = document.getElementById('retentionFunnelSummary');
    const barExploring = document.getElementById('retentionBarExploring');
    const barAttracted = document.getElementById('retentionBarAttracted');
    const barReturning = document.getElementById('retentionBarReturning');
    const listEl = document.getElementById('retentionListenersList');

    const total = retention.totalUnique || 0;
    const exploring = retention.exploringCount || 0;
    const attracted = retention.attractedCount || 0;
    const returning = retention.returningCount || 0;
    const oneOff = retention.oneOffCount || 0;
    const newTotal = exploring + attracted;

    if (totalBadge) totalBadge.textContent = `${total} Listeners`;
    if (exploringVal) exploringVal.textContent = exploring;
    if (exploringSub) exploringSub.textContent = newTotal > 0 ? `${Math.round((exploring / newTotal) * 100)}% of new listeners` : 'Sampled stream';
    if (attractedVal) attractedVal.textContent = attracted;
    if (attractedSub) attractedSub.textContent = newTotal > 0 ? `${Math.round((attracted / newTotal) * 100)}% of new listeners` : 'Engaged on 1st visit';
    if (returningVal) returningVal.textContent = returning;
    if (returningSub) returningSub.textContent = total > 0 ? `${Math.round((returning / total) * 100)}% return rate` : 'Attracted back (2+ visits)';
    if (oneOffVal) oneOffVal.textContent = oneOff;
    if (oneOffSub) oneOffSub.textContent = `${oneOff} single-session bounces`;

    if (attractionPill) attractionPill.textContent = `Attraction Rate: ${retention.attractionRate ?? 0}%`;
    if (returnPill) returnPill.textContent = `Return Rate: ${retention.returnRate ?? 0}%`;
    if (funnelSummary) funnelSummary.textContent = `${total} unique listeners (${retention.activeCount || 0} active now)`;

    const exploringPct = total > 0 ? (exploring / total) * 100 : 0;
    const attractedPct = total > 0 ? (attracted / total) * 100 : 0;
    const returningPct = total > 0 ? (returning / total) * 100 : 0;

    if (barExploring) barExploring.style.width = `${exploringPct}%`;
    if (barAttracted) barAttracted.style.width = `${attractedPct}%`;
    if (barReturning) barReturning.style.width = `${returningPct}%`;

    if (listEl) {
      const recent = retention.recentListeners || [];
      if (recent.length === 0) {
        listEl.innerHTML = `<div style="text-align:center;padding:16px;color:var(--text-muted);font-size:12px">No listener retention activity recorded for this period.</div>`;
      } else {
        listEl.innerHTML = recent.map(l => {
          const flag = isoToFlagEmoji(l.countryCode);
          const loc = l.city ? `${escapeHtml(l.city)}, ${escapeHtml(l.countryName || l.countryCode)}` : escapeHtml(l.countryName || l.countryCode);
          const activeDot = l.isActive ? '<span class="status-dot online" style="width:7px;height:7px;display:inline-block;border-radius:50%;background:var(--accent-emerald);margin-right:4px" title="Active live stream connection"></span>' : '';
          const mergedIps = Array.isArray(l.ips) && l.ips.length > 1 ? l.ips : [];
          const mergedBadge = mergedIps.length > 1
            ? `<span class="mount-tag" style="font-size:10.5px;padding:1px 6px" title="Merged under tag &quot;${escapeHtml(l.friendlyName || '')}&quot;: ${escapeHtml(mergedIps.join(', '))}">🔗 ${mergedIps.length} IPs</span>`
            : '';
          const namePart = l.friendlyName ? `<span style="font-weight:600;color:var(--text-primary)">${escapeHtml(l.friendlyName)}</span> <span class="mono" style="font-size:11px;color:var(--text-muted)">(${escapeHtml(l.ip)})</span>` : `<span class="mono" style="font-weight:600">${escapeHtml(l.ip)}</span>`;

          const risingTag = l.isRisingSuperfan
            ? `<span class="listener-badge badge-rising" title="${escapeHtml(l.risingTooltip || 'Just discovered the station & listening heavily')}">🔥 Rising Superfan</span>`
            : '';

          return `
            <div style="background:var(--bg-elevated);border:1px solid var(--border-subtle);border-radius:6px;padding:8px 12px;display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap">
              <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                ${activeDot}
                <button type="button" class="btn-dossier" data-ip="${escapeHtml(l.ip)}" style="background:none;border:none;padding:0;cursor:pointer;color:inherit;text-align:left">
                  ${namePart}
                </button>
                ${mergedBadge}
                <span class="listener-badge ${escapeHtml(l.statusClass)}" title="${escapeHtml(l.statusTooltip || '')}">${escapeHtml(l.statusLabel)}</span>
                ${risingTag}
              </div>
              <div style="display:flex;align-items:center;gap:14px;font-size:11.5px">
                <span style="color:var(--text-secondary)">${flag} ${loc}</span>
                <span class="mono" style="color:var(--accent-amber)">${formatDurationNoSeconds(l.totalDurationSeconds || 0)}</span>
                <span class="mono" style="color:var(--text-muted)">${escapeHtml(l.player || 'Audio Client')}</span>
                <span style="color:var(--text-muted);font-size:11px">${formatRelativeTime(l.lastSeen)}</span>
              </div>
            </div>
          `;
        }).join('');
      }
    }
  }

  function renderTopReturningListeners(topList, kpis) {
    const container = document.getElementById('topReturningList');
    const tag = document.getElementById('returningTotalTag');
    const quickSelect = document.getElementById('returningMinAvgQuickSelect');
    const minAvgSec =
      kpis && Number.isFinite(Number(kpis.returningMinAvgSec))
        ? Number(kpis.returningMinAvgSec)
        : 60;

    if (quickSelect) {
      const strVal = String(minAvgSec);
      const exists = Array.from(quickSelect.options).some(opt => opt.value === strVal);
      if (!exists) {
        const customOpt = document.createElement('option');
        customOpt.value = strVal;
        customOpt.textContent = `Min Avg ≥ ${formatDurationHuman(minAvgSec)}`;
        quickSelect.appendChild(customOpt);
      }
      quickSelect.value = strVal;
    }

    if (tag && kpis) {
      tag.textContent = `${kpis.returningListenerCount ?? (topList || []).length} Repeat Listeners`;
    }

    const sortSelect = document.getElementById('returningSortByQuickSelect');
    if (sortSelect) {
      const activeSort = kpis?.returningSortBy || returningSortMode || 'total_time';
      sortSelect.value = activeSort;
    }

    if (!container) return;

    const items = (topList || []).slice(0, 5);
    if (items.length === 0) {
      container.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px">No returning human listeners with average session ≥ ${formatDurationHuman(minAvgSec)} yet (bots excluded).</div>`;
      return;
    }

    container.innerHTML = items
      .map(item => {
        const statusBadge = item.isActive
          ? `<span class="event-badge join">LIVE NOW</span>`
          : `<span class="event-badge leave">RECENT</span>`;
        const locLabel =
          item.city && item.city !== item.countryName && !item.city.startsWith('Unresolved') && item.city !== 'Unknown City' && item.city !== 'Unknown'
            ? `${escapeHtml(item.city)}, <span style="color:var(--text-secondary)">${escapeHtml(item.countryName || item.countryCode)}</span>`
            : escapeHtml(item.countryName || item.countryCode || 'Unknown');
        const mergedIps = Array.isArray(item.ips) && item.ips.length > 1 ? item.ips : [];
        const mergedIpsPill = mergedIps.length > 1
          ? `<span class="mount-tag" style="font-size:10.5px;padding:1px 6px" title="Merged under tag &quot;${escapeHtml(item.friendlyName || '')}&quot; — IPs: ${escapeHtml(mergedIps.join(', '))}">🔗 ${mergedIps.length} IPs</span>`
          : '';
        const identityPrimaryHtml = item.friendlyName
          ? `<button type="button" class="ip-link" data-inspect-ip="${escapeHtml(item.ip)}" style="font-family:var(--font-sans);font-weight:700;background:hsla(28,95%,56%,0.16);color:var(--accent-amber);border:1px solid hsla(28,95%,56%,0.38);border-radius:5px;padding:1px 8px;font-size:12px" title="Inspect merged listener history for ${escapeHtml(item.friendlyName)}">${escapeHtml(item.friendlyName)}</button>
             <button type="button" class="ip-link" data-inspect-ip="${escapeHtml(item.ip)}" style="font-size:11.5px;color:var(--text-secondary)" title="Current IP for ${escapeHtml(item.friendlyName)}">${escapeHtml(item.ip)}</button>
             ${mergedIpsPill}`
          : `<button type="button" class="ip-link" data-inspect-ip="${escapeHtml(item.ip)}" title="Click to set friendly name or inspect history">${escapeHtml(item.ip)}</button>`;

        const itemBadges = getListenerBadges({
          ...item,
          allTimeRank: item.rank,
        }, item.longestSessionSeconds || 0);

        return `
          <div class="event-row" style="padding:10px 12px">
            <div style="display:flex;align-items:center;gap:10px;min-width:0">
              <span class="mono" style="font-weight:700;font-size:13px;color:var(--accent-amber);width:22px">#${item.rank}</span>
              <div style="min-width:0">
                <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
                  ${identityPrimaryHtml}
                  ${renderCountryFlag(item.countryCode, item.countryName, 18)}
                  <span style="font-weight:500">${locLabel}</span>
                  ${statusBadge}
                  ${renderListenerBadgesHtml(itemBadges, 3)}
                </div>
                <div style="font-size:11.5px;color:var(--text-secondary);margin-top:2px">
                  ${escapeHtml(item.player)} (${escapeHtml(item.os)}) • Avg visit: <span class="mono">${formatDurationHuman(item.avgDurationSeconds)}</span>
                </div>
              </div>
            </div>
            <div style="text-align:right;flex-shrink:0" class="mono">
              <div style="font-size:13px;font-weight:700;color:var(--accent-emerald)">${item.sessionCount} sessions</div>
              <div style="font-size:11.5px;color:var(--text-secondary)">Total: ${formatDurationHuman(item.totalDurationSeconds)}</div>
            </div>
          </div>
        `;
      })
      .join('');

    container.querySelectorAll('[data-inspect-ip]').forEach(btn => {
      btn.addEventListener('click', () => openIpInspector(btn.getAttribute('data-inspect-ip')));
    });
  }

  function renderHabitSpark24h(hourlyMinutes, isCohort = false) {
    const arr = Array.isArray(hourlyMinutes) && hourlyMinutes.length === 24 ? hourlyMinutes : new Array(24).fill(0);
    const maxVal = Math.max(...arr, 0.1);
    const getDpClass = (h) => {
      if (h >= 6 && h < 11) return 'dp-morning';
      if (h >= 11 && h < 17) return 'dp-midday';
      if (h >= 17 && h < 23) return 'dp-evening';
      return 'dp-lateNight';
    };

    return arr.map((mins, h) => {
      const hh = String(h).padStart(2, '0');
      const hhNext = String((h + 1) % 24).padStart(2, '0');
      const val = Number(mins) || 0;
      const pct = val > 0 ? Math.max(12, Math.round((val / maxVal) * 100)) : 0;
      const tip = val > 0
        ? `${hh}:00–${hhNext}:00 • ${formatDurationNoSeconds(Math.round(val * 60))}`
        : `${hh}:00–${hhNext}:00 • No listening recorded`;
      const cls = val > 0 ? `habit-spark-bar ${getDpClass(h)}` : 'habit-spark-bar empty';
      return `<div class="${cls}" style="height:${val > 0 ? pct : 6}%" title="${escapeHtml(tip)}"></div>`;
    }).join('');
  }

  function renderHabitDowStrip(dowMinutes, dowSessions = null, isCohort = false) {
    const labels = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
    const shortLabels = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
    const arr = Array.isArray(dowMinutes) && dowMinutes.length === 7 ? dowMinutes : new Array(7).fill(0);
    const maxVal = Math.max(...arr, 0.1);
    let peakIdx = -1;
    let peakVal = 0;
    for (let i = 0; i < 7; i++) {
      if ((arr[i] || 0) > peakVal) {
        peakVal = arr[i] || 0;
        peakIdx = i;
      }
    }

    return labels.map((dayName, i) => {
      const mins = Number(arr[i]) || 0;
      const pct = mins > 0 ? Math.max(10, Math.round((mins / maxVal) * 100)) : 0;
      const isWeekend = i >= 5;
      const isPeak = i === peakIdx && mins > 0;
      const sessPart = Array.isArray(dowSessions) ? ` • ${dowSessions[i] || 0} visit${(dowSessions[i] || 0) === 1 ? '' : 's'}` : '';
      const tip = mins > 0
        ? `${dayName}: ${formatDurationNoSeconds(Math.round(mins * 60))}${sessPart}`
        : `${dayName}: No listening recorded`;
      const cellClass = `habit-dow-cell${isCohort ? ' cohort-cell' : ''}${isWeekend ? ' weekend' : ''}${isPeak ? ' peak' : ''}`;
      return `
        <div class="${cellClass}" title="${escapeHtml(tip)}">
          <span>${isCohort ? dayName : shortLabels[i]}</span>
          <div class="habit-dow-bar-track">
            <div class="habit-dow-bar-fill" style="width:${pct}%"></div>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderTopListenerHabits(habitsData) {
    const listEl = document.getElementById('topListenerHabitsList');
    if (!listEl) return;

    // Sync controls & badges
    document.querySelectorAll('#habitScopeTabs .seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-habit-scope') === habitScopeMode);
    });
    const scopeBadge = document.getElementById('habitScopeBadge');
    if (scopeBadge) {
      const badgeMeta = {
        all_time: { text: '🏆 All-Time', cls: 'time-bound-badge alltime' },
        past_30d: { text: '📅 Past 30d', cls: 'time-bound-badge time-7d' },
        past_7d: { text: '📅 Past 7d', cls: 'time-bound-badge time-7d' },
      };
      const meta = badgeMeta[habitScopeMode] || badgeMeta.all_time;
      scopeBadge.textContent = meta.text;
      scopeBadge.className = meta.cls;
    }
    const sortSelect = document.getElementById('habitSortSelect');
    if (sortSelect && sortSelect.value !== habitSortMode) {
      sortSelect.value = habitSortMode;
    }

    const cohort = habitsData?.cohort || {};
    const top10 = (habitsData?.listeners || []).slice(0, 10);

    const countBadge = document.getElementById('habitCohortCountBadge');
    if (countBadge) {
      countBadge.textContent = `Top ${top10.length || 10} Only`;
    }

    const setTxt = (id, txt) => {
      const el = document.getElementById(id);
      if (el) el.textContent = txt;
    };

    // Cohort KPI strip
    const sharePct = Number(cohort.stationSharePct || 0);
    setTxt('habitCohortShareVal', `${sharePct}%`);
    setTxt(
      'habitCohortShareSub',
      `${formatDurationNoSeconds(cohort.totalDurationSeconds || 0)} of ${formatDurationNoSeconds(cohort.totalStationDurationSeconds || 0)} total`
    );

    const dp = cohort.dominantDaypart || { emoji: '🕒', label: '--' };
    setTxt('habitCohortDaypartVal', top10.length > 0 ? `${dp.emoji || ''} ${dp.label}` : '--');
    setTxt(
      'habitCohortDaypartSub',
      top10.length > 0
        ? `Window ${cohort.preferredWindow || '--:--'} • ${cohort.dominantDaypartPct || 0}% of hours`
        : 'No window data yet'
    );

    setTxt('habitCohortRhythmVal', `${cohort.weekdayPct ?? 0}% / ${cohort.weekendPct ?? 0}%`);
    setTxt(
      'habitCohortRhythmSub',
      top10.length > 0 ? `Peak day: ${cohort.topDay || '—'}` : 'Peak day: —'
    );

    setTxt('habitCohortAvgVal', formatDurationNoSeconds(cohort.avgDurationSeconds || 0));
    setTxt(
      'habitCohortAvgSub',
      `${cohort.avgSessionsPerListener ?? 0} visits avg • ${cohort.activeNowCount ?? 0} live now`
    );

    // Cohort visual banner
    setTxt(
      'habitCohortHeadline',
      cohort.headlineInsight || 'Not enough human listening history recorded yet to profile Top 10 habits.'
    );

    const cohortHourlyEl = document.getElementById('habitCohortHourlyBars');
    if (cohortHourlyEl) {
      cohortHourlyEl.innerHTML = renderHabitSpark24h(cohort.hourlyMinutes, true);
    }

    const cohortDpPills = document.getElementById('habitCohortDaypartPills');
    if (cohortDpPills) {
      const s = cohort.daypartShares || {};
      cohortDpPills.innerHTML = `
        <span class="habit-dp-dot morning">Morning ${s.morning ?? 0}%</span>
        <span class="habit-dp-dot midday">Midday ${s.midday ?? 0}%</span>
        <span class="habit-dp-dot evening">Evening ${s.evening ?? 0}%</span>
        <span class="habit-dp-dot lateNight">Night ${s.lateNight ?? 0}%</span>
      `;
    }

    const cohortDowEl = document.getElementById('habitCohortDowBars');
    if (cohortDowEl) {
      cohortDowEl.innerHTML = renderHabitDowStrip(cohort.dowMinutes, null, true);
    }

    const cohortTopDayNote = document.getElementById('habitCohortTopDayNote');
    if (cohortTopDayNote) {
      cohortTopDayNote.textContent = top10.length > 0
        ? `Peak: ${cohort.topDay} • ${cohort.avgActiveDays || 0} active days avg`
        : 'Top 10 combined';
    }

    const cohortDevicesEl = document.getElementById('habitCohortDevices');
    if (cohortDevicesEl) {
      const devs = cohort.topDevices || [];
      cohortDevicesEl.innerHTML = devs.length > 0
        ? devs.map(d => `<span class="habit-device-pill"><strong>${escapeHtml(d.player)}</strong> <span class="mono">${d.sharePct}%</span></span>`).join('')
        : `<span class="habit-device-pill">No platform breakdown yet</span>`;
    }

    // Individual Top 10 cards
    if (top10.length === 0) {
      listEl.innerHTML = `<div style="text-align:center;padding:20px;color:var(--text-muted);font-size:12.5px">No human listener session history recorded for this window yet (Station Admin &amp; bots excluded).</div>`;
      return;
    }

    listEl.innerHTML = top10.map(item => {
      const rankClass = item.rank <= 3 ? ` rank-${item.rank}` : '';
      const badgeRankCls = item.rank <= 3 ? ` r${item.rank}` : '';
      const statusBadge = item.isActive
        ? `<span class="event-badge join">LIVE NOW</span>`
        : `<span class="event-badge leave">RECENT</span>`;

      const locLabel =
        item.city && item.city !== item.countryName && !item.city.startsWith('Unresolved') && item.city !== 'Unknown City' && item.city !== 'Unknown'
          ? `${escapeHtml(item.city)}, <span style="color:var(--text-secondary)">${escapeHtml(item.countryName || item.countryCode)}</span>`
          : escapeHtml(item.countryName || item.countryCode || 'Unknown');

      const mergedIps = Array.isArray(item.ips) && item.ips.length > 1 ? item.ips : [];
      const mergedIpsPill = mergedIps.length > 1
        ? `<span class="mount-tag" style="font-size:10.5px;padding:1px 6px" title="Merged under tag &quot;${escapeHtml(item.friendlyName || '')}&quot; — IPs: ${escapeHtml(mergedIps.join(', '))}">🔗 ${mergedIps.length} IPs merged</span>`
        : '';
      const identityPrimaryHtml = item.friendlyName
        ? `<button type="button" class="ip-link" data-inspect-ip="${escapeHtml(item.ip)}" style="font-family:var(--font-sans);font-weight:700;background:hsla(28,95%,56%,0.16);color:var(--accent-amber);border:1px solid hsla(28,95%,56%,0.38);border-radius:5px;padding:2px 8px;font-size:12.5px" title="Inspect merged listener dossier for ${escapeHtml(item.friendlyName)}">${escapeHtml(item.friendlyName)}</button>
           <button type="button" class="ip-link" data-inspect-ip="${escapeHtml(item.ip)}" style="font-size:11.5px;color:var(--text-secondary)" title="Latest IP for ${escapeHtml(item.friendlyName)}">${escapeHtml(item.ip)}</button>
           ${mergedIpsPill}`
        : `<button type="button" class="ip-link" data-inspect-ip="${escapeHtml(item.ip)}" title="Inspect full listener dossier &amp; set alias">${escapeHtml(item.ip)}</button>`;

      const arch = item.archetype || { emoji: '📻', label: 'Regular Listener', tone: 'cyan' };
      const archetypePill = `<span class="habit-archetype-pill tone-${escapeHtml(arch.tone || 'cyan')}" title="${escapeHtml(item.sessionStyle || '')} • ${escapeHtml(item.cadenceLabel || '')}">${escapeHtml(arch.emoji || '')} ${escapeHtml(arch.label || '')}</span>`;

      const gapSub = item.medianGapHours !== null && item.medianGapHours !== undefined
        ? (item.medianGapHours >= 24 ? `~${(item.medianGapHours / 24).toFixed(1)}d between visits` : `~${item.medianGapHours}h between visits`)
        : `${item.activeDays} active day${item.activeDays === 1 ? '' : 's'}`;

      const deviceLoyaltySub = item.deviceCount > 1
        ? `${item.deviceLoyaltyPct}% primary • ${item.deviceCount} devices`
        : `100% loyal • ${item.primaryOs || 'Unknown OS'}`;

      return `
        <article class="habit-card${rankClass}">
          <div class="habit-card-top">
            <div class="habit-card-identity">
              <span class="habit-rank-badge mono${badgeRankCls}">#${item.rank}</span>
              ${identityPrimaryHtml}
              ${renderCountryFlag(item.countryCode, item.countryName, 18)}
              <span style="font-weight:500;font-size:12.5px">${locLabel}</span>
              ${statusBadge}
              ${archetypePill}
            </div>
            <div class="habit-card-totals mono">
              <div style="font-size:13px;font-weight:700;color:var(--accent-amber)">${formatDurationNoSeconds(item.totalDurationSeconds)} <span style="font-size:11px;font-weight:500;color:var(--text-secondary)">(${item.stationSharePct}% TLH)</span></div>
              <div style="font-size:11px;color:var(--text-muted)">${item.sessionCount} session${item.sessionCount === 1 ? '' : 's'} • ${item.activeDays} active day${item.activeDays === 1 ? '' : 's'} • Last ${formatRelativeTime(item.lastSeen)}</div>
            </div>
          </div>

          <div class="habit-summary-text">${escapeHtml(item.habitSummary || '')}</div>

          <div class="habit-metrics-row">
            <div class="habit-metric-box">
              <div class="habit-metric-label">Preferred Window</div>
              <div class="habit-metric-value mono">${escapeHtml(item.preferredWindow || '--:--')}</div>
              <div class="habit-metric-sub">${escapeHtml(item.primaryDaypartEmoji || '')} ${escapeHtml(item.primaryDaypart || '')} (${item.primaryDaypartPct ?? 0}%)</div>
            </div>
            <div class="habit-metric-box">
              <div class="habit-metric-label">Weekly Rhythm</div>
              <div class="habit-metric-value">${escapeHtml(item.scheduleRhythm || 'All-Week')}</div>
              <div class="habit-metric-sub">${item.weekdayPct ?? 0}% Wkday • Peak ${escapeHtml(item.favoriteDayShort || '—')} • ${escapeHtml(item.cadenceLabel || '')}</div>
            </div>
            <div class="habit-metric-box">
              <div class="habit-metric-label">Session Depth</div>
              <div class="habit-metric-value mono">Avg ${formatDurationNoSeconds(item.avgDurationSeconds)}</div>
              <div class="habit-metric-sub">Max ${formatDurationNoSeconds(item.longestSessionSeconds)} • ${escapeHtml(gapSub)}</div>
            </div>
            <div class="habit-metric-box">
              <div class="habit-metric-label">Device Loyalty</div>
              <div class="habit-metric-value" title="${escapeHtml(item.primaryPlayer || '')}">${escapeHtml(item.primaryPlayer || 'Audio Client')}</div>
              <div class="habit-metric-sub">${escapeHtml(deviceLoyaltySub)}</div>
            </div>
          </div>

          <div class="habit-card-visuals">
            <div class="habit-card-viz-block">
              <div class="habit-mini-label">
                <span>24h Listening Pattern</span>
                <span class="mono">Peak ${escapeHtml(item.peakHourLabel || '--:--')}</span>
              </div>
              <div class="habit-spark-24h">${renderHabitSpark24h(item.hourlyMinutes, false)}</div>
            </div>
            <div class="habit-card-viz-block">
              <div class="habit-mini-label">
                <span>Mon–Sun Activity</span>
                <span>Peak ${escapeHtml(item.favoriteDayShort || '—')}</span>
              </div>
              <div class="habit-dow-strip">${renderHabitDowStrip(item.dowMinutes, item.dowSessions, false)}</div>
            </div>
          </div>
        </article>
      `;
    }).join('');
  }

  async function fetchTopListenerHabits() {
    try {
      const range = getHabitRangeMinutes(habitScopeMode);
      const res = await fetch(`/api/listeners/habits?range=${range}&sortBy=${encodeURIComponent(habitSortMode)}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.ok && data.habits) {
        if (dashboardState) {
          dashboardState.topListenerHabits = data.habits;
        }
        renderTopListenerHabits(data.habits);
      }
    } catch (err) {
      console.error('Error fetching Top 10 listener habits:', err);
    }
  }

  function renderTagRotationSuggestions(suggestions) {
    const panel = document.getElementById('tagSuggestionsPanel');
    const listEl = document.getElementById('tagSuggestionsList');
    const badge = document.getElementById('tagSuggestionsCountBadge');
    if (!panel || !listEl) return;

    const items = Array.isArray(suggestions) ? suggestions : [];
    if (items.length === 0) {
      panel.classList.add('hidden');
      listEl.innerHTML = '';
      return;
    }

    panel.classList.remove('hidden');
    if (badge) {
      badge.textContent = `${items.length} Suggestion${items.length === 1 ? '' : 's'}`;
    }

    listEl.innerHTML = items.map(s => {
      const loc = s.city && s.city !== s.countryName && !s.city.startsWith('Unresolved')
        ? `${escapeHtml(s.city)}, ${escapeHtml(s.countryName || s.countryCode)}`
        : escapeHtml(s.countryName || s.countryCode || 'Unknown');
      const livePill = s.isActive ? `<span class="event-badge join">LIVE NOW</span>` : '';
      return `
        <div class="tag-suggestion-row">
          <div class="tag-suggestion-meta">
            <div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap">
              <button type="button" class="ip-link" data-inspect-ip="${escapeHtml(s.ip)}" title="Inspect ${escapeHtml(s.ip)}">${escapeHtml(s.ip)}</button>
              <span style="color:var(--text-muted);font-size:12px">→ looks like</span>
              <span style="background:hsla(28,95%,56%,0.16);color:var(--accent-amber);border:1px solid hsla(28,95%,56%,0.38);border-radius:5px;padding:1px 7px;font-size:12px;font-weight:700">${escapeHtml(s.suggestedTag)}</span>
              <span class="tag-confidence-pill mono">${Number(s.confidence) || 0}% match</span>
              ${livePill}
            </div>
            <div style="font-size:11.5px;color:var(--text-secondary)">
              ${renderCountryFlag(s.countryCode, s.countryName, 14)} ${loc} • ${escapeHtml(s.reason || '')} • <span class="mono">${s.sessionCount || 1} visit${(s.sessionCount || 1) === 1 ? '' : 's'} (${formatDurationNoSeconds(s.totalDurationSeconds || 0)})</span>
            </div>
          </div>
          <div class="tag-suggestion-actions">
            <button type="button" class="btn btn-primary btn-accept-tag-suggestion" data-ip="${escapeHtml(s.ip)}" data-tag="${escapeHtml(s.suggestedTag)}" style="padding:5px 11px;font-size:11.5px;white-space:nowrap">
              Merge into ${escapeHtml(s.suggestedTag)}
            </button>
            <button type="button" class="btn btn-dismiss-tag-suggestion" data-ip="${escapeHtml(s.ip)}" data-tag="${escapeHtml(s.suggestedTag)}" style="padding:5px 10px;font-size:11.5px;white-space:nowrap">
              Dismiss
            </button>
          </div>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('[data-inspect-ip]').forEach(btn => {
      btn.addEventListener('click', () => openIpInspector(btn.getAttribute('data-inspect-ip')));
    });

    listEl.querySelectorAll('.btn-accept-tag-suggestion').forEach(btn => {
      btn.addEventListener('click', async () => {
        const ip = btn.getAttribute('data-ip');
        const tag = btn.getAttribute('data-tag');
        btn.disabled = true;
        try {
          const res = await fetch('/api/listeners/tag-suggestions/accept', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ip, tag }),
          });
          const data = await res.json();
          if (data.ok) {
            showToast(`Merged ${ip} into "${tag}"`);
            await fetchDashboard();
          }
        } catch (err) {
          console.error('Failed to merge suggestion:', err);
          btn.disabled = false;
        }
      });
    });

    listEl.querySelectorAll('.btn-dismiss-tag-suggestion').forEach(btn => {
      btn.addEventListener('click', async () => {
        const ip = btn.getAttribute('data-ip');
        const tag = btn.getAttribute('data-tag');
        btn.disabled = true;
        try {
          const res = await fetch('/api/listeners/tag-suggestions/dismiss', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ip, tag }),
          });
          const data = await res.json();
          if (data.ok) {
            showToast(`Dismissed suggestion for ${ip}`);
            renderTagRotationSuggestions(data.suggestions || []);
          }
        } catch (err) {
          console.error('Failed to dismiss suggestion:', err);
          btn.disabled = false;
        }
      });
    });
  }

  function renderRecentSpinsFeed(spins) {
    const el = document.getElementById('recentSpinsFeed');
    if (!el) return;
    const list = Array.isArray(spins) ? spins : [];
    if (list.length === 0) {
      el.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px;padding:10px 0">No track spins recorded in this window yet.</div>`;
      return;
    }

    el.innerHTML = list.map(sp => {
      const timeStr = new Date(sp.startTs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      const delta = Number(sp.netDelta) || 0;
      const deltaCls = delta > 0 ? 'pos' : (delta < 0 ? 'neg' : 'flat');
      const deltaText = delta > 0 ? `+${delta}` : (delta < 0 ? `${delta}` : '±0');
      const livePill = sp.isLive ? `<span class="event-badge join" style="font-size:9.5px;padding:1px 5px">ON AIR</span>` : '';
      const joinsDrops = (sp.joins || sp.drops)
        ? ` • +${sp.joins || 0} in / -${sp.drops || 0} out`
        : '';
      return `
        <div class="ov-spin-row${sp.isLive ? ' live' : ''}">
          <div class="ov-spin-info">
            <div class="ov-spin-track" title="${escapeHtml(sp.track)}">${escapeHtml(sp.track)}</div>
            <div class="ov-spin-sub mono">${timeStr} • ${formatDurationNoSeconds(sp.durationSec || 0)}${joinsDrops}</div>
          </div>
          <div class="ov-spin-metrics mono">
            ${livePill}
            <span style="font-size:11px;color:var(--text-secondary)" title="Human listeners at track start → track end">${sp.startListeners}→${sp.endListeners}</span>
            <span class="ov-delta-pill ${deltaCls}" title="Net human listener change during this spin">${deltaText}</span>
          </div>
        </div>
      `;
    }).join('');
  }

  function renderOverviewRotationCommandCenter(rotData) {
    if (!rotData) return;
    const k = rotData.kpis || {};
    const pulse = rotData.pulse || {};
    const deltas = pulse.deltas || {};
    const sc = rotData.scorecard || {};
    const recs = rotData.recommendations || [];
    const dayparts = rotData.dayparts || [];
    const is7d = Number(rotData.rangeMinutes || overviewRotationRange) === 10080;

    // Sync scope controls & badges
    document.querySelectorAll('#overviewRotationScopeTabs .seg-btn').forEach(btn => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-ov-range')) === (is7d ? 10080 : 1440));
    });
    const scopeBadge = document.getElementById('ovRotationScopeBadge');
    if (scopeBadge) {
      scopeBadge.textContent = is7d ? '📅 Past 7d Rotation Window' : '⏱️ Past 24h Rotation Window';
      scopeBadge.className = is7d ? 'time-bound-badge time-7d' : 'time-bound-badge time-24h';
    }
    const ovBotBadge = document.getElementById('ovBotStatusBadge');
    if (ovBotBadge) {
      const botsHidden = rotData.excludeBots !== undefined ? Boolean(rotData.excludeBots) : graphsExcludeBots;
      ovBotBadge.textContent = botsHidden ? '🤖 Bots Excluded' : '🤖 Bots Included';
      ovBotBadge.className = botsHidden ? 'kpi-subtag emerald' : 'kpi-subtag warning';
    }
    const scScopeBadge = document.getElementById('scorecardScopeBadge');
    if (scScopeBadge) {
      scScopeBadge.textContent = is7d ? 'Past 7d' : 'Past 24h';
      scScopeBadge.className = is7d ? 'time-bound-badge time-7d' : 'time-bound-badge time-24h';
    }
    document.querySelectorAll('#scorecardModeTabs .seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-scorecard-mode') === scorecardGroupMode);
    });

    const setTxt = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.textContent = v;
    };
    const setHtml = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = v;
    };

    const setDeltaBadge = (id, pct, invertGood = false, customTitle = '') => {
      const el = document.getElementById(id);
      if (!el) return;
      const priorLabel = is7d ? 'vs prev 7d' : 'vs prev 24h';
      if (pct === null || pct === undefined || Number.isNaN(Number(pct))) {
        el.textContent = 'Baseline';
        el.className = 'ov-delta-badge flat mono';
        el.title = customTitle || `Collecting previous ${is7d ? '7d' : '24h'} comparison baseline`;
        return;
      }
      const n = Number(pct);
      if (n === 0) {
        el.textContent = '0%';
        el.className = 'ov-delta-badge flat mono';
        el.title = customTitle || `No change ${priorLabel}`;
      } else {
        const isPositive = n > 0;
        const isGood = invertGood ? !isPositive : isPositive;
        el.textContent = `${isPositive ? '▲ +' : '▼ '}${n}%`;
        el.className = `ov-delta-badge ${isGood ? 'up' : 'down'} mono`;
        el.title = customTitle || `${isPositive ? '+' : ''}${n}% ${priorLabel}`;
      }
    };

    // 0. Audience Volume & Flow Strip (Listeners, Connections, Drop-Ins, Drop-Outs)
    const liveNowCount = dashboardState?.kpis?.currentListeners ?? pulse.activeSessionsNow ?? 0;
    const peakTimeStr = pulse.peakConcurrentTs
      ? new Date(pulse.peakConcurrentTs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : '';
    setTxt('ovPulseListenersVal', pulse.uniqueListeners ?? k.uniqueListeners ?? 0);
    setDeltaBadge('ovPulseListenersDelta', deltas.listenersPct, false);
    setTxt('ovPulsePeakTag', peakTimeStr ? `Peak: ${pulse.peakConcurrent || 0} (${peakTimeStr})` : `Peak: ${pulse.peakConcurrent || 0}`);
    setHtml(
      'ovPulseListenersFooterLeft',
      `New: <strong class="mono">${pulse.newListeners || 0}</strong> • Return: <strong class="mono">${pulse.returningListeners || 0}</strong>`
    );
    setHtml('ovPulseListenersFooterRight', `Live: <strong class="mono">${liveNowCount}</strong>`);

    setTxt('ovPulseConnVal', pulse.totalConnections ?? k.totalSessions ?? 0);
    setDeltaBadge('ovPulseConnDelta', deltas.connectionsPct, false);
    setTxt('ovPulseTlhTag', `${pulse.totalTlhHours || 0}h TLH`);
    setHtml('ovPulseConnFooterLeft', `Avg: <strong class="mono">${pulse.connectionsPerListener || 0}</strong> conn/listener`);
    setHtml('ovPulseConnFooterRight', `Avg live: <strong class="mono">${pulse.avgConcurrent || 0}</strong>`);

    setTxt('ovPulseDropInsVal', `+${pulse.dropIns || 0}`);
    setDeltaBadge('ovPulseDropInsDelta', deltas.dropInsPct, false);
    setTxt(
      'ovPulsePeakInTag',
      pulse.peakDropInCount > 0 ? `Peak: ${pulse.peakDropInLabel} (+${pulse.peakDropInCount})` : 'Peak: --'
    );
    setHtml('ovPulseDropInsFooterLeft', `First-time: <strong class="mono">${pulse.firstTimeDropIns || 0}</strong>`);
    setHtml('ovPulseDropInsFooterRight', `Returning: <strong class="mono">${pulse.returningDropIns || 0}</strong>`);

    setTxt('ovPulseDropOutsVal', `-${pulse.dropOuts || 0}`);
    setDeltaBadge('ovPulseDropOutsDelta', deltas.dropOutsPct, true);
    setTxt('ovPulseEarlyTag', `${pulse.earlyDropOuts || 0} early <5m`);
    setHtml(
      'ovPulseDropOutsFooterLeft',
      `Early &lt;5m: <strong class="mono">${pulse.earlyDropOuts || 0}</strong> (${pulse.earlyDropOutRatePct || 0}%)`
    );
    setHtml('ovPulseDropOutsFooterRight', `Natural ≥5m: <strong class="mono">${pulse.naturalExits || 0}</strong>`);

    // 0b. Audience Flow Chart (24h Hourly / 7d Daily Drop-Ins vs. Drop-Outs)
    const flowScopeBadge = document.getElementById('ovFlowScopeBadge');
    if (flowScopeBadge) {
      flowScopeBadge.textContent = is7d ? '📅 7 Daily Buckets' : '⏱️ 24 Hourly Buckets';
      flowScopeBadge.className = is7d ? 'time-bound-badge time-7d' : 'time-bound-badge time-24h';
    }
    const flowNetBadge = document.getElementById('ovFlowNetBadge');
    if (flowNetBadge) {
      const nf = Number(pulse.netFlow || 0);
      flowNetBadge.textContent = `Net: ${nf > 0 ? `+${nf}` : nf}`;
      flowNetBadge.style.color = nf > 0
        ? 'var(--accent-emerald)'
        : (nf < 0 ? 'var(--accent-crimson)' : 'var(--text-secondary)');
    }
    const flowEl = document.getElementById('ovFlowChart');
    if (flowEl) {
      const series = Array.isArray(pulse.flowSeries) ? pulse.flowSeries : [];
      if (series.length === 0) {
        flowEl.innerHTML = `<div style="color:var(--text-muted);font-size:12px;padding:12px 4px">Waiting for listener tune-ins &amp; exits in this window.</div>`;
      } else {
        const maxIn = Math.max(1, ...series.map(b => b.dropIns || 0));
        const maxOut = Math.max(1, ...series.map(b => b.totalDropOuts || 0));
        const scaleMax = Math.max(maxIn, maxOut, 1);

        flowEl.innerHTML = series.map((b, idx) => {
          const inCount = b.dropIns || 0;
          const earlyCount = b.earlyDropOuts || 0;
          const natCount = b.naturalExits || 0;
          const outCount = b.totalDropOuts || 0;
          const inPct = inCount > 0 ? Math.max(8, Math.round((inCount / scaleMax) * 100)) : 0;
          const earlyPct = earlyCount > 0 ? Math.max(6, Math.round((earlyCount / scaleMax) * 100)) : 0;
          const natPct = natCount > 0 ? Math.max(6, Math.round((natCount / scaleMax) * 100)) : 0;
          // Cap combined bottom stack at 100%
          const totalBotPct = earlyPct + natPct;
          const normEarlyPct = totalBotPct > 100 ? Math.round((earlyPct / totalBotPct) * 100) : earlyPct;
          const normNatPct = totalBotPct > 100 ? Math.max(0, 100 - normEarlyPct) : natPct;

          const showLabel = is7d || idx % 2 === 0 || idx === series.length - 1;
          const tooltip = `${b.label} — Drop-Ins: +${inCount} | Early Drop-Outs (<5m): -${earlyCount} | Natural Exits (≥5m): -${natCount} | Net: ${b.netFlow > 0 ? `+${b.netFlow}` : b.netFlow} | Peak Live: ${b.peakListeners || 0}`;

          return `
            <div class="ov-flow-col" title="${escapeHtml(tooltip)}">
              <div class="ov-flow-count mono${inCount > 0 ? ' in' : ''}">${inCount > 0 ? `+${inCount}` : ''}</div>
              <div class="ov-flow-top">
                <div class="ov-flow-bar-in" style="height:${inPct}%"></div>
              </div>
              <div class="ov-flow-axis"></div>
              <div class="ov-flow-bottom">
                ${earlyCount > 0 ? `<div class="ov-flow-bar-early${natCount === 0 ? ' only-out' : ''}" style="height:${normEarlyPct}%"></div>` : ''}
                ${natCount > 0 ? `<div class="ov-flow-bar-natural" style="height:${normNatPct}%"></div>` : ''}
              </div>
              <div class="ov-flow-count mono${outCount > 0 ? ' out' : ''}">${outCount > 0 ? `-${outCount}` : ''}</div>
              <div class="ov-flow-label mono">${showLabel ? escapeHtml(is7d ? b.label : b.shortLabel) : '&nbsp;'}</div>
            </div>
          `;
        }).join('');
      }
    }

    // 1. Decision KPIs (with period-over-period evolution badges)
    const kDeltas = k.deltas || {};
    const priorWindowName = is7d ? 'prev 7d' : 'prev 24h';

    const hookPct = Number(k.hookRatePct || 0);
    setTxt('ovHookRateVal', `${hookPct}%`);
    setDeltaBadge(
      'ovHookRateDelta',
      kDeltas.hookRateDeltaPct,
      false,
      kDeltas.prevHookRatePct !== null && kDeltas.prevHookRatePct !== undefined
        ? `${kDeltas.hookRateDeltaPct > 0 ? '+' : ''}${kDeltas.hookRateDeltaPct} pts (${hookPct}% vs ${kDeltas.prevHookRatePct}% ${priorWindowName})`
        : ''
    );
    setTxt('ovHookDeltaTag', `${k.totalSessions || 0} sessions`);
    const hookBar = document.getElementById('ovHookRateBar');
    if (hookBar) {
      hookBar.style.width = `${Math.max(2, Math.min(100, hookPct))}%`;
      hookBar.style.background = hookPct >= 65
        ? 'var(--accent-emerald)'
        : (hookPct >= 45 ? 'var(--accent-amber)' : 'var(--accent-crimson)');
    }
    setHtml('ovHookFooterLeft', `Hooked ≥5m: <strong class="mono">${k.hookedSessions || 0}</strong>`);
    setHtml('ovHookFooterRight', `Bounced &lt;5m: <strong class="mono">${k.bouncedSessions || 0}</strong>`);

    setTxt('ovStickinessVal', formatDurationNoSeconds(k.medianStaySec || 0));
    setDeltaBadge(
      'ovStickinessDelta',
      kDeltas.medianStayDeltaPct,
      false,
      kDeltas.prevMedianStaySec !== null && kDeltas.prevMedianStaySec !== undefined
        ? `Median stay: ${kDeltas.medianStayDeltaPct > 0 ? '+' : ''}${kDeltas.medianStayDeltaPct}% (${formatDurationNoSeconds(k.medianStaySec || 0)} vs ${formatDurationNoSeconds(kDeltas.prevMedianStaySec)} ${priorWindowName})`
        : ''
    );
    setTxt('ovReturnRateBadge', `${k.returnRatePct || 0}% returning`);
    setHtml('ovStickinessFooterLeft', `Avg stay: <strong class="mono">${formatDurationNoSeconds(k.avgStaySec || 0)}</strong>`);
    setHtml('ovStickinessFooterRight', `Humans: <strong class="mono">${k.uniqueListeners || 0}</strong>`);

    const healthScore = Number(k.rotationHealthScore || 0);
    setTxt('ovRotationHealthVal', `${healthScore}%`);
    setDeltaBadge(
      'ovRotationHealthDelta',
      kDeltas.rotationHealthDeltaPct,
      false,
      kDeltas.prevRotationHealthScore !== null && kDeltas.prevRotationHealthScore !== undefined
        ? `${kDeltas.rotationHealthDeltaPct > 0 ? '+' : ''}${kDeltas.rotationHealthDeltaPct} pts (${healthScore}% vs ${kDeltas.prevRotationHealthScore}% ${priorWindowName})`
        : ''
    );
    setTxt('ovRotationSpinsBadge', `${k.totalSpins || 0} spins`);
    const avgDelta = Number(k.avgNetDeltaPerSpin || 0);
    setTxt('ovRotationDeltaTag', avgDelta > 0 ? `+${avgDelta}/spin` : `${avgDelta}/spin`);
    setHtml('ovRotationFooterLeft', `Built: <strong class="mono">${k.crowdBuilderSpins || 0}</strong> • Held: <strong class="mono">${k.heldSpins || 0}</strong>`);
    setHtml('ovRotationFooterRight', `Dropped: <strong class="mono">${k.tuneOutSpins || 0}</strong>`);

    const lever = k.biggestGrowthLever;
    if (lever) {
      setTxt('ovGrowthLeverVal', `${lever.emoji || ''} ${lever.label}`);
      setTxt('ovLeverBadge', lever.hoursLabel || 'Clock Focus');
      setTxt('ovGrowthLeverSub', lever.reason || '');
      setDeltaBadge(
        'ovGrowthLeverDelta',
        kDeltas.growthLeverBounceDeltaPct,
        true,
        kDeltas.prevGrowthLeverBouncePct !== null && kDeltas.prevGrowthLeverBouncePct !== undefined
          ? `${lever.label} bounce: ${kDeltas.growthLeverBounceDeltaPct > 0 ? '+' : ''}${kDeltas.growthLeverBounceDeltaPct} pts (${lever.bounceRatePct}% vs ${kDeltas.prevGrowthLeverBouncePct}% ${priorWindowName})`
          : ''
      );
    } else {
      setTxt('ovGrowthLeverVal', 'Collecting...');
      setTxt('ovLeverBadge', 'Baseline');
      setTxt('ovGrowthLeverSub', 'Waiting for daypart listener sessions');
      setDeltaBadge('ovGrowthLeverDelta', null, true);
    }

    // 2. Actionable Rotation Brief
    const briefEl = document.getElementById('rotationBriefList');
    if (briefEl) {
      briefEl.innerHTML = recs.map(r => `
        <article class="ov-brief-card sev-${escapeHtml(r.severity || 'clock')}">
          <div class="ov-brief-top">
            <span class="ov-brief-badge">${escapeHtml(r.badge || '')}</span>
            ${r.targetNav ? `<button type="button" class="ov-brief-cta" data-nav-jump="${escapeHtml(r.targetNav)}">${escapeHtml(r.ctaLabel || 'Inspect')} →</button>` : ''}
          </div>
          <div class="ov-brief-title">${escapeHtml(r.title || '')}</div>
          <div class="ov-brief-detail">${escapeHtml(r.detail || '')}</div>
        </article>
      `).join('');

      briefEl.querySelectorAll('[data-nav-jump]').forEach(btn => {
        btn.addEventListener('click', () => {
          const target = btn.getAttribute('data-nav-jump');
          if (target) setActiveNavView(target);
        });
      });
    }

    // 3. 2-Column Rotation Scorecard (Songs vs Artists)
    const isArtists = scorecardGroupMode === 'artists';
    const promoteItems = isArtists ? (sc.promoteArtists || []) : (sc.promoteSongs || []);
    const cutItems = isArtists ? (sc.cutArtists || []) : (sc.cutSongs || []);

    const promoteEl = document.getElementById('promoteScorecardList');
    if (promoteEl) {
      if (promoteItems.length === 0) {
        promoteEl.innerHTML = `<div style="color:var(--text-muted);font-size:12px;padding:8px 2px">No crowd-building ${isArtists ? 'artists' : 'songs'} recorded in this window yet.</div>`;
      } else {
        promoteEl.innerHTML = promoteItems.map((item, idx) => {
          const label = isArtists ? item.artist : item.track;
          const delta = Number(item.totalNetDelta || 0);
          const deltaCls = delta > 0 ? 'pos' : 'flat';
          const deltaLabel = delta > 0 ? `+${delta} net` : `${item.holdRatePct}% hold`;
          const metaSub = isArtists
            ? `${item.spins} spin${item.spins === 1 ? '' : 's'} across ${item.trackCount} track${item.trackCount === 1 ? '' : 's'} • ${item.holdRatePct}% hold`
            : `${item.spins} spin${item.spins === 1 ? '' : 's'} • ${item.holdRatePct}% hold • avg ${item.avgStartListeners}→${item.avgEndListeners}`;
          const burnoutTag = item.burnout ? `<span class="ov-burnout-pill" title="Tight repeat separation (${item.minGapMinutes || '?'}m)">⚠️ Burnout</span>` : '';
          return `
            <div class="ov-score-row">
              <div class="ov-score-main">
                <span class="ov-score-rank mono">#${idx + 1}</span>
                <div class="ov-score-info">
                  <div class="ov-score-name" title="${escapeHtml(label)}">${escapeHtml(label)}</div>
                  <div class="ov-score-sub mono">${escapeHtml(metaSub)} ${burnoutTag}</div>
                </div>
              </div>
              <div class="ov-score-right">
                <span class="ov-delta-pill ${deltaCls} mono">${escapeHtml(deltaLabel)}</span>
              </div>
            </div>
          `;
        }).join('');
      }
    }

    const renderDroppedListenersDrawer = (listeners, trackName, isOpen = false) => {
      if (!Array.isArray(listeners) || listeners.length === 0) return '';
      return `
        <div class="drop-inspect-drawer${isOpen ? '' : ' hidden'}">
          <div class="drop-inspect-head">
            <span>Listeners who left during this track (${listeners.length})</span>
            <span>Click IP for Dossier &bull; 🚫 to flag bot</span>
          </div>
          ${listeners.map(l => {
            const loc = l.city && l.city !== l.countryName && !l.city.startsWith('Unresolved')
              ? `${l.city}, ${l.countryName || l.countryCode}`
              : (l.countryName || l.countryCode || 'Unknown');
            const nameBadge = l.friendlyName
              ? `<span class="drop-tag-pill">${escapeHtml(l.friendlyName)}</span>`
              : '';
            const cloudPill = l.isCloud
              ? `<span class="plr-cloud-pill" title="Cloud / Datacenter ISP">☁️ Cloud/DC</span>`
              : '';
            const exitStr = l.exitProgressSec > 0 ? `at ${formatDurationClock(l.exitProgressSec)}` : '';
            const stayStr = l.staySec > 0 ? `stayed ${formatDurationHuman(l.staySec)}` : '';
            const metaParts = [l.player || 'Audio Client', stayStr, exitStr, l.leftAt ? formatRelativeTime(l.leftAt) : ''].filter(Boolean).join(' • ');
            return `
              <div class="drop-inspect-row">
                <div class="drop-inspect-left">
                  ${renderCountryFlag(l.countryCode, l.countryName, 14)}
                  ${nameBadge}
                  <button type="button" class="plr-ip-link mono" data-drop-inspect-ip="${escapeHtml(l.ip)}" title="Open Listener Dossier for ${escapeHtml(l.ip)}">${escapeHtml(l.ip)}</button>
                  <span class="drop-inspect-loc">${escapeHtml(loc)}</span>
                  ${l.isp ? `<span class="plr-ip-isp" title="${escapeHtml(l.isp)}">• ${escapeHtml(l.isp)}</span>` : ''}
                  ${cloudPill}
                </div>
                <div class="drop-inspect-right">
                  <span class="drop-inspect-meta mono">${escapeHtml(metaParts)}</span>
                  <button type="button" class="btn drop-flag-bot-btn" data-drop-bot-ip="${escapeHtml(l.ip)}" data-drop-bot-track="${escapeHtml(trackName || '')}" title="Flag ${escapeHtml(l.ip)} as Bot / Ripper and remove from analytics">🚫 Bot</button>
                </div>
              </div>
            `;
          }).join('')}
        </div>
      `;
    };

    const bindDroppedListenerDrawerActions = (rootEl) => {
      if (!rootEl) return;
      rootEl.querySelectorAll('[data-drop-inspect-ip]').forEach(btn => {
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const ip = btn.getAttribute('data-drop-inspect-ip');
          if (ip) openIpInspector(ip);
        });
      });
      rootEl.querySelectorAll('[data-drop-bot-ip]').forEach(btn => {
        btn.addEventListener('click', async e => {
          e.stopPropagation();
          const ip = btn.getAttribute('data-drop-bot-ip');
          const track = btn.getAttribute('data-drop-bot-track') || '';
          if (!ip) return;
          btn.disabled = true;
          btn.textContent = '...';
          try {
            const res = await fetch(`/api/ip/${encodeURIComponent(ip)}/bot`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                isBot: true,
                reason: track ? `Flagged as Bot from drop-off inspector (${track})` : 'Flagged as Bot from drop-off inspector',
              }),
            });
            const d = await res.json();
            if (d.ok) {
              showToast(`Flagged ${ip} as Bot — removed from drop-offs & charts`);
              await fetchDashboard();
            } else {
              btn.disabled = false;
              btn.textContent = '🚫 Bot';
            }
          } catch (_) {
            btn.disabled = false;
            btn.textContent = '🚫 Bot';
          }
        });
      });
    };

    const cutEl = document.getElementById('cutScorecardList');
    if (cutEl) {
      if (cutItems.length === 0) {
        cutEl.innerHTML = `<div style="color:var(--text-muted);font-size:12px;padding:8px 2px">No tune-out ${isArtists ? 'artists' : 'songs'} detected in this window — clean rotation!</div>`;
      } else {
        cutEl.innerHTML = cutItems.map((item, idx) => {
          const label = isArtists ? item.artist : item.track;
          const drops = Number(item.uniqueDrops || 0);
          const delta = Number(item.totalNetDelta || 0);
          const droppedListeners = !isArtists && Array.isArray(item.droppedListeners) ? item.droppedListeners : [];
          const hasDrawer = droppedListeners.length > 0;
          const trackKey = String(item.track || '').trim();
          const isOpen = hasDrawer && expandedCutDropTracks.has(trackKey);
          const rightText = drops > 0
            ? `-${drops} drop${drops === 1 ? '' : 's'}`
            : `${delta} net`;
          const exitPart = !isArtists && item.avgExitSec > 0
            ? ` • left at ${formatDurationClock(item.avgExitSec)}`
            : '';
          const metaSub = isArtists
            ? `${item.spins} spin${item.spins === 1 ? '' : 's'} • ${item.trackCount} track${item.trackCount === 1 ? '' : 's'} • ${item.holdRatePct}% hold`
            : `${item.spins} spin${item.spins === 1 ? '' : 's'}${exitPart}${delta < 0 ? ` • net ${delta}` : ''}`;
          const burnoutTag = item.burnout ? `<span class="ov-burnout-pill" title="Repeated quickly (${item.minGapMinutes || '?'}m gap)">⚠️ Repeat</span>` : '';
          const ignoreBtn = !isArtists
            ? `<button type="button" class="btn ov-ignore-track-btn" data-ignore-track="${escapeHtml(item.track)}" style="padding:2px 6px;font-size:10.5px;color:var(--text-muted)" title="Ignore placeholder / non-song title">✕</button>`
            : '';
          return `
            <div class="ov-score-item${hasDrawer ? ' expandable' : ''}${isOpen ? ' is-open' : ''}" data-drop-track="${escapeHtml(trackKey)}">
              <div class="ov-score-row${hasDrawer ? ' is-clickable' : ''}" ${hasDrawer ? 'title="Click to inspect the exact listeners who dropped off during this song"' : ''}>
                <div class="ov-score-main">
                  <span class="ov-score-rank mono">#${idx + 1}</span>
                  <div class="ov-score-info">
                    <div class="ov-score-name" title="${escapeHtml(label)}">${escapeHtml(label)}</div>
                    <div class="ov-score-sub mono">${escapeHtml(metaSub)} ${burnoutTag}${hasDrawer ? ` <span class="drop-expand-hint">${isOpen ? '▴ hide' : '▾ who left?'}</span>` : ''}</div>
                  </div>
                </div>
                <div class="ov-score-right">
                  <span class="ov-delta-pill neg mono">${escapeHtml(rightText)}</span>
                  ${ignoreBtn}
                </div>
              </div>
              ${hasDrawer ? renderDroppedListenersDrawer(droppedListeners, item.track, isOpen) : ''}
            </div>
          `;
        }).join('');

        cutEl.querySelectorAll('.ov-score-item.expandable > .ov-score-row').forEach(rowEl => {
          rowEl.addEventListener('click', () => {
            const parent = rowEl.closest('.ov-score-item');
            const drawer = parent?.querySelector('.drop-inspect-drawer');
            const hint = parent?.querySelector('.drop-expand-hint');
            const trackKey = parent?.getAttribute('data-drop-track') || '';
            if (!drawer) return;
            const isOpening = drawer.classList.contains('hidden');
            drawer.classList.toggle('hidden', !isOpening);
            parent.classList.toggle('is-open', isOpening);
            if (hint) hint.textContent = isOpening ? '▴ hide' : '▾ who left?';
            if (trackKey) {
              if (isOpening) expandedCutDropTracks.add(trackKey);
              else expandedCutDropTracks.delete(trackKey);
            }
          });
        });
        bindDroppedListenerDrawerActions(cutEl);

        cutEl.querySelectorAll('.ov-ignore-track-btn').forEach(btn => {
          btn.addEventListener('click', async e => {
            e.stopPropagation();
            const track = btn.getAttribute('data-ignore-track');
            if (!track) return;
            btn.disabled = true;
            try {
              const res = await fetch('/api/detractor-songs/ignore', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ track, reason: 'Excluded from Overview rotation scorecard' }),
              });
              const d = await res.json();
              if (d.ok) {
                showToast(`Ignored "${track}" from rotation rankings`);
                await fetchDashboard();
              }
            } catch (err) {
              console.error('Failed to ignore track:', err);
              btn.disabled = false;
            }
          });
        });
      }
    }

    // 4. Daypart Clock Health Grid
    const dpEl = document.getElementById('daypartClockGrid');
    if (dpEl) {
      const statusLabels = { strong: 'Strong', watch: 'Watch', leak: 'Leaking', quiet: 'Quiet' };
      dpEl.innerHTML = dayparts.map(dp => {
        const bestText = dp.topTrack ? dp.topTrack.track : 'No crowd-builder yet';
        const worstText = dp.worstTrack ? dp.worstTrack.track : 'No drops recorded';
        const bounceColor = dp.bounceRatePct >= 45
          ? 'var(--accent-crimson)'
          : (dp.bounceRatePct >= 28 ? 'var(--accent-amber)' : 'var(--accent-emerald)');
        return `
          <article class="ov-daypart-card health-${escapeHtml(dp.healthStatus || 'quiet')}">
            <div class="ov-dp-head">
              <div>
                <div class="ov-dp-title">${escapeHtml(dp.emoji || '')} ${escapeHtml(dp.label)}</div>
                <div class="ov-dp-hours mono">${escapeHtml(dp.hoursLabel)}</div>
              </div>
              <span class="ov-dp-status ${escapeHtml(dp.healthStatus || 'quiet')}">${statusLabels[dp.healthStatus] || 'Quiet'}</span>
            </div>
            <div class="ov-dp-stats mono">
              <div>
                <div class="ov-dp-stat-label">Avg Live</div>
                <div class="ov-dp-stat-val">${dp.avgListeners ?? 0}</div>
              </div>
              <div>
                <div class="ov-dp-stat-label">Bounce</div>
                <div class="ov-dp-stat-val" style="color:${bounceColor}">${dp.bounceRatePct ?? 0}%</div>
              </div>
              <div>
                <div class="ov-dp-stat-label">Avg Stay</div>
                <div class="ov-dp-stat-val">${formatDurationNoSeconds(dp.avgStaySec || 0)}</div>
              </div>
            </div>
            <div class="ov-dp-tracks">
              <div class="ov-dp-track-line" title="Best track in ${escapeHtml(dp.label)}: ${escapeHtml(bestText)}">
                <span>🟢</span>
                <span class="ov-dp-track-name">${escapeHtml(bestText)}</span>
              </div>
              <div class="ov-dp-track-line" title="Worst drop-off in ${escapeHtml(dp.label)}: ${escapeHtml(worstText)}">
                <span>🔴</span>
                <span class="ov-dp-track-name" style="color:var(--text-secondary)">${escapeHtml(worstText)}</span>
              </div>
            </div>
          </article>
        `;
      }).join('');
    }

    // 5. Recent Spins Impact Feed
    renderRecentSpinsFeed(rotData.recentSpins || []);
  }

  async function fetchOverviewRotation() {
    try {
      const res = await fetch(`/api/overview/rotation?range=${overviewRotationRange}&excludeBots=${graphsExcludeBots ? 1 : 0}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.ok && data.overviewRotation) {
        if (dashboardState) {
          dashboardState.overviewRotation = data.overviewRotation;
        }
        renderOverviewRotationCommandCenter(data.overviewRotation);
      }
    } catch (err) {
      console.error('Error fetching overview rotation intelligence:', err);
    }
  }

  function renderOriginRotationIntelligence(orgData) {
    if (!orgData) return;
    const k = orgData.kpis || {};
    const recs = orgData.recommendations || [];
    const clocks = orgData.clockByRegion || [];
    const markets = orgData.markets || [];
    const cities = orgData.cities || [];
    const rangeVal = orgData.rangeMinutes !== undefined ? Number(orgData.rangeMinutes) : originRotationRange;

    // Sync scope tabs & badges
    document.querySelectorAll('#originRotationScopeTabs .seg-btn').forEach(btn => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-org-range')) === rangeVal);
    });
    const scopeMeta = rangeVal === 0
      ? { badge: '🏆 All-Time Geo Window', short: 'All-Time', cls: 'time-bound-badge alltime' }
      : (rangeVal === 1440
        ? { badge: '⏱️ Past 24h Geo Window', short: 'Past 24h', cls: 'time-bound-badge time-24h' }
        : { badge: '📅 Past 7d Geo Window', short: 'Past 7d', cls: 'time-bound-badge time-7d' });

    const scopeBadge = document.getElementById('originRotationScopeBadge');
    if (scopeBadge) {
      scopeBadge.textContent = scopeMeta.badge;
      scopeBadge.className = scopeMeta.cls;
    }
    const matrixScopeBadge = document.getElementById('originMatrixScopeBadge');
    if (matrixScopeBadge) {
      matrixScopeBadge.textContent = scopeMeta.short;
      matrixScopeBadge.className = scopeMeta.cls;
    }
    document.querySelectorAll('#originMatrixModeTabs .seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-org-matrix') === originMatrixMode);
    });

    const setTxt = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.textContent = v;
    };
    const setHtml = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = v;
    };

    // 1. 4 Geo-Rotation Decision KPIs
    const homeCC = k.homeCountryCode || 'RO';
    const homePct = Number(k.homeSharePct || 0);
    const intlPct = Number(k.intlSharePct || 0);
    const totalCountries = Number(k.totalCountries || 0);
    setTxt('orgHomeIntlBadge', `${totalCountries} countr${totalCountries === 1 ? 'y' : 'ies'}`);
    setTxt('orgHomeIntlVal', `${homePct}% / ${intlPct}%`);
    setTxt('orgHomeIntlDeltaTag', `${k.totalTlhHours || 0}h TLH`);
    const homeIntlBar = document.getElementById('orgHomeIntlBar');
    if (homeIntlBar) {
      homeIntlBar.style.width = `${Math.max(2, Math.min(100, homePct))}%`;
      homeIntlBar.style.background = homePct >= 75
        ? 'var(--accent-amber)'
        : (homePct >= 45 ? 'var(--accent-emerald)' : 'var(--accent-cyan)');
    }
    setHtml(
      'orgHomeFooterLeft',
      `${escapeHtml(homeCC)}: <strong class="mono">${k.homeTlhHours || 0}h</strong> (${k.homeBouncePct || 0}% bounce)`
    );
    setHtml(
      'orgHomeFooterRight',
      `Intl (${k.intlCountryCount || 0}): <strong class="mono">${k.intlTlhHours || 0}h</strong>`
    );

    const sm = k.stickiestMarket;
    if (sm) {
      setTxt('orgStickiestBadge', `${sm.hookRatePct}% hooked`);
      setHtml(
        'orgStickiestVal',
        `${renderCountryFlag(sm.countryCode, sm.countryName, 18)}<span style="overflow:hidden;text-overflow:ellipsis">${escapeHtml(sm.countryName)}</span>`
      );
      setHtml('orgStickiestFooterLeft', `Avg stay: <strong class="mono">${formatDurationNoSeconds(sm.avgStaySec || 0)}</strong>`);
      setHtml('orgStickiestFooterRight', `Peak: <strong class="mono">${escapeHtml(sm.preferredWindow || '--')}</strong>`);
    } else {
      setTxt('orgStickiestBadge', 'Baseline');
      setTxt('orgStickiestVal', 'Collecting...');
      setHtml('orgStickiestFooterLeft', `Avg stay: <strong class="mono">0m</strong>`);
      setHtml('orgStickiestFooterRight', `Peak: <strong class="mono">--</strong>`);
    }

    const bm = k.highestBounceMarket;
    if (bm) {
      setTxt('orgBounceMarketBadge', `${bm.bounceRatePct}% bounce`);
      setHtml(
        'orgBounceMarketVal',
        `${renderCountryFlag(bm.countryCode, bm.countryName, 18)}<span style="overflow:hidden;text-overflow:ellipsis">${escapeHtml(bm.countryName)}</span>`
      );
      if (bm.topDropTrack && bm.topDropTrack.track) {
        setHtml(
          'orgBounceMarketFooter',
          `Peak <strong class="mono">${escapeHtml(bm.preferredWindow || '--')}</strong> • Top exit: <strong>${escapeHtml(bm.topDropTrack.track)}</strong>`
        );
      } else {
        setHtml(
          'orgBounceMarketFooter',
          `<strong class="mono">${bm.sessions || 0}</strong> sessions • Peak <strong class="mono">${escapeHtml(bm.preferredWindow || '--')}</strong> station time`
        );
      }
    } else {
      setTxt('orgBounceMarketBadge', '0% bounce');
      setTxt('orgBounceMarketVal', 'Clean');
      setTxt('orgBounceMarketFooter', 'No <5m bounce markets in this window');
    }

    const oa = k.offPeakAnchor;
    if (oa) {
      setTxt('orgOffPeakBadge', `${oa.lateNightSharePct}% of 23–06`);
      setHtml(
        'orgOffPeakVal',
        `${renderCountryFlag(oa.countryCode, oa.countryName, 18)}<span style="overflow:hidden;text-overflow:ellipsis">${escapeHtml(oa.countryName)}</span>`
      );
      setHtml(
        'orgOffPeakFooter',
        `<strong class="mono">${oa.lateNightHours || 0}h</strong> overnight TLH • ${oa.isHome ? 'Home night owls' : 'International timezone lift'}`
      );
    } else {
      setTxt('orgOffPeakBadge', '23:00–06:00');
      setTxt('orgOffPeakVal', 'Quiet');
      setTxt('orgOffPeakFooter', 'No Late Night listening recorded yet');
    }

    // 2. Actionable Geo-Rotation Brief
    const briefEl = document.getElementById('originBriefList');
    if (briefEl) {
      briefEl.innerHTML = recs.map(r => `
        <article class="ov-brief-card sev-${escapeHtml(r.severity || 'clock')}">
          <div class="ov-brief-top">
            <span class="ov-brief-badge">${escapeHtml(r.badge || '')}</span>
            ${r.targetNav ? `<button type="button" class="ov-brief-cta" data-nav-jump="${escapeHtml(r.targetNav)}">${escapeHtml(r.ctaLabel || 'Inspect')} →</button>` : ''}
          </div>
          <div class="ov-brief-title">${escapeHtml(r.title || '')}</div>
          <div class="ov-brief-detail">${escapeHtml(r.detail || '')}</div>
        </article>
      `).join('');

      briefEl.querySelectorAll('[data-nav-jump]').forEach(btn => {
        btn.addEventListener('click', () => {
          const target = btn.getAttribute('data-nav-jump');
          if (target) setActiveNavView(target);
        });
      });
    }

    // 3. Broadcast Clocks by Region
    const clockEl = document.getElementById('originClockRegionGrid');
    if (clockEl) {
      clockEl.innerHTML = clocks.map(c => {
        const toneCls = c.totalHours <= 0
          ? ''
          : (c.intlSharePct >= 40 ? 'intl-heavy' : (c.homeSharePct >= 75 ? 'home-heavy' : 'balanced'));
        const topListHtml = (c.topMarkets && c.topMarkets.length > 0)
          ? c.topMarkets.map(m => `
              <div class="org-clock-market-row">
                <span class="org-clock-market-name" title="${escapeHtml(m.countryName)}">
                  ${renderCountryFlag(m.countryCode, m.countryName, 15)}
                  <span>${escapeHtml(m.countryName)}</span>
                </span>
                <span class="org-clock-market-share mono">${m.sharePct}% (${m.hours}h)</span>
              </div>
            `).join('')
          : `<div style="font-size:11px;color:var(--text-muted);padding:2px 0">No listening recorded in this clock yet</div>`;
        return `
          <article class="org-clock-card ${toneCls}">
            <div class="ov-dp-head">
              <div>
                <div class="ov-dp-title">${escapeHtml(c.emoji || '')} ${escapeHtml(c.label || '')}</div>
                <div class="ov-dp-hours mono">${escapeHtml(c.hoursLabel || '')}</div>
              </div>
              <span class="kpi-subtag mono">${c.totalHours || 0}h TLH</span>
            </div>
            <div class="org-split-wrap">
              <div class="org-split-labels mono">
                <span>${escapeHtml(homeCC)} ${c.homeSharePct || 0}%</span>
                <span>Intl ${c.intlSharePct || 0}%</span>
              </div>
              <div class="org-split-bar" title="Home (${c.homeSharePct || 0}%) vs International (${c.intlSharePct || 0}%)">
                <div class="org-split-home" style="width:${c.totalHours > 0 ? c.homeSharePct : 0}%"></div>
                <div class="org-split-intl" style="width:${c.totalHours > 0 ? c.intlSharePct : 0}%"></div>
              </div>
            </div>
            <div class="org-clock-markets">
              ${topListHtml}
            </div>
          </article>
        `;
      }).join('');
    }

    // 4. Market Rotation Scorecard (Countries vs. Cities)
    const matrixEl = document.getElementById('originMarketMatrixList');
    if (matrixEl) {
      const isCities = originMatrixMode === 'cities';
      const rows = isCities ? cities : markets;
      if (!rows || rows.length === 0) {
        matrixEl.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px;padding:12px 4px;grid-column:1 / -1">No human listener sessions recorded for ${isCities ? 'cities' : 'countries'} in this window yet. Try switching to Past 7d or All-Time.</div>`;
      } else {
        matrixEl.innerHTML = rows.map((m, idx) => {
          const tone = m.marketTag?.tone || 'cyan';
          const tagLabel = m.marketTag?.label || '📻 Steady Market';
          const primaryName = isCities ? (m.city || m.countryName) : m.countryName;
          const subLine = isCities
            ? `${escapeHtml(m.countryName)} • ${m.uniqueListeners} human${m.uniqueListeners === 1 ? '' : 's'} • ${m.sessions} session${m.sessions === 1 ? '' : 's'}`
            : `${m.uniqueListeners} human${m.uniqueListeners === 1 ? '' : 's'} • ${m.sessions} session${m.sessions === 1 ? '' : 's'} • ${m.returnRatePct || 0}% returning`;
          const hookColor = m.hookRatePct >= 65
            ? 'var(--accent-emerald)'
            : (m.hookRatePct >= 45 ? 'var(--accent-amber)' : 'var(--accent-crimson)');
          const bounceColor = m.bounceRatePct >= 45
            ? 'var(--accent-crimson)'
            : (m.bounceRatePct >= 28 ? 'var(--accent-amber)' : 'var(--accent-emerald)');
          const dropHtml = m.topDropTrack && m.topDropTrack.track
            ? `<span class="org-market-drop" title="Top exit track in ${escapeHtml(primaryName)}: ${escapeHtml(m.topDropTrack.track)} (${m.topDropTrack.drops} drop${m.topDropTrack.drops === 1 ? '' : 's'})">📉 <span class="org-market-drop-title">${escapeHtml(m.topDropTrack.track)}</span></span>`
            : `<span style="color:var(--accent-emerald)">✓ No exit tracks</span>`;

          return `
            <article class="org-market-card tone-${escapeHtml(tone)}">
              <div class="org-market-head">
                <div class="org-market-id">
                  <span class="org-market-rank mono">#${idx + 1}</span>
                  ${renderCountryFlag(m.countryCode, m.countryName, 20)}
                  <div class="org-market-titles">
                    <div class="org-market-name">
                      <span>${escapeHtml(primaryName)}</span>
                      ${m.isHome && !isCities ? `<span class="org-market-home-pill">Home</span>` : ''}
                    </div>
                    <div class="org-market-sub mono">${subLine}</div>
                  </div>
                </div>
                <span class="org-market-tag tone-${escapeHtml(tone)}">${escapeHtml(tagLabel)}</span>
              </div>

              <div class="org-market-metrics mono">
                <div>
                  <div class="org-market-metric-label">TLH Share</div>
                  <div class="org-market-metric-val">${m.tlhHours}h <span style="font-size:10px;color:var(--text-muted)">(${m.tlhSharePct}%)</span></div>
                </div>
                <div>
                  <div class="org-market-metric-label">Hook ≥5m</div>
                  <div class="org-market-metric-val" style="color:${hookColor}">${m.hookRatePct}%</div>
                </div>
                <div>
                  <div class="org-market-metric-label">Bounce</div>
                  <div class="org-market-metric-val" style="color:${bounceColor}">${m.bounceRatePct}%</div>
                </div>
                <div>
                  <div class="org-market-metric-label">Avg Stay</div>
                  <div class="org-market-metric-val">${formatDurationNoSeconds(m.avgStaySec || 0)}</div>
                </div>
              </div>

              <div class="org-market-spark-row">
                <div class="org-market-spark-head mono">
                  <span>${escapeHtml(m.primaryDaypartEmoji || '🕒')} Peak: <strong>${escapeHtml(m.preferredWindow || '--')}</strong> (${escapeHtml(m.primaryDaypart || '')})</span>
                  <span>Late Night: <strong>${m.lateNightPct || 0}%</strong></span>
                </div>
                <div class="habit-spark-24h">${renderHabitSpark24h(m.hourlyMinutes || [], false)}</div>
              </div>

              <div class="org-market-foot">
                <span>Device: <strong>${escapeHtml(m.topDeviceCategory || 'Unknown')}</strong> • Return: <strong class="mono">${m.returnRatePct || 0}%</strong></span>
                ${dropHtml}
              </div>
            </article>
          `;
        }).join('');
      }
    }
  }

  async function fetchOriginRotation() {
    try {
      const res = await fetch(`/api/origin/rotation?range=${originRotationRange}&excludeBots=${graphsExcludeBots ? 1 : 0}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.ok && data.originRotation) {
        if (dashboardState) {
          dashboardState.originRotation = data.originRotation;
        }
        renderOriginRotationIntelligence(data.originRotation);
      }
    } catch (err) {
      console.error('Error fetching origin rotation intelligence:', err);
    }
  }

  function renderPlayersExplorer(plrData) {
    const contentEl = document.getElementById('playersExplorerContent');
    const countBadge = document.getElementById('playersExplorerCountBadge');
    const excludedBar = document.getElementById('playersExcludedBotsBar');
    if (!contentEl || !plrData) return;

    // Render custom excluded bot rules strip
    const botRules = plrData.customBotRules || dashboardState?.botUserAgents || [];
    if (excludedBar) {
      if (botRules.length === 0) {
        excludedBar.classList.add('hidden');
        excludedBar.innerHTML = '';
      } else {
        excludedBar.classList.remove('hidden');
        excludedBar.innerHTML = `
          <span style="font-weight:700;color:var(--accent-crimson)">🚫 Excluded as Bot (${botRules.length}):</span>
          ${botRules.map(r => `
            <span class="plr-excluded-chip" title="${escapeHtml(r.pattern)} (${escapeHtml(r.matchType || 'exact')})">
              <span class="plr-excluded-chip-label mono">${escapeHtml(r.label || r.pattern)}</span>
              <button type="button" class="plr-excluded-restore" data-restore-bot-pattern="${escapeHtml(r.pattern)}" title="Restore to graphs">×</button>
            </span>
          `).join('')}
        `;
      }
    }

    const q = (playersSearchQuery || '').trim().toLowerCase();
    const tab = playersExplorerTab || 'players';

    document.querySelectorAll('#playersExplorerTabs .seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-plr-tab') === tab);
    });

    const matchesQuery = (fields) => {
      if (!q) return true;
      return fields.some(f => String(f || '').toLowerCase().includes(q));
    };

    const renderCountryChips = (countries, cities = []) => {
      if (!countries || countries.length === 0) {
        return `<span class="plr-geo-chip">🌍 Geo pending</span>`;
      }
      const countryChips = countries.map(c =>
        `<span class="plr-geo-chip" title="${escapeHtml(c.countryName)} (${c.sharePct}% of this client's TLH)">${renderCountryFlag(c.countryCode, c.countryName, 14)} ${escapeHtml(c.countryCode)} <strong class="mono">${c.sharePct}%</strong></span>`
      ).join('');
      const cityChip = cities && cities.length > 0
        ? `<span class="plr-geo-chip" title="Top cities">📍 ${escapeHtml(cities.map(c => c.city).join(', '))}</span>`
        : '';
      return countryChips + cityChip;
    };

    const renderTopIpsDrilldown = (topIps = [], uniqueIpCount = 0, cloudSharePct = 0, sourceTitle = '') => {
      if (!topIps || topIps.length === 0) return '';
      const totalLabel = uniqueIpCount > topIps.length
        ? `Top ${topIps.length} of ${uniqueIpCount} IPs`
        : `${topIps.length} IP${topIps.length === 1 ? '' : 's'}`;
      const cloudBadge = cloudSharePct >= 25
        ? `<span class="plr-cloud-pill" title="Percentage of listening hours from Cloud / Datacenter ISPs (AWS, GCP, OVH, DigitalOcean, etc.)">☁️ ${cloudSharePct}% Cloud/DC</span>`
        : '';
      const rowsHtml = topIps.map(ipItem => {
        const displayLabel = ipItem.friendlyName
          ? `${ipItem.friendlyName} (${ipItem.ip})`
          : ipItem.ip;
        const locPart = ipItem.city ? `${ipItem.city}, ${ipItem.countryCode}` : (ipItem.countryName || ipItem.countryCode || '');
        const ispText = ipItem.isp ? ipItem.isp : (locPart || 'ISP unresolved');
        const cloudTag = ipItem.isCloud
          ? `<span class="plr-cloud-pill" title="Cloud / Datacenter / Hosting ISP">☁️ Cloud/DC</span>`
          : '';
        const flagBtn = !ipItem.isBotIp
          ? `<button type="button" class="plr-flag-bot-btn" data-flag-bot-ip="${escapeHtml(ipItem.ip)}" data-flag-bot-source="${escapeHtml(sourceTitle)}" title="Flag ${escapeHtml(ipItem.ip)} as Bot / Ripper (excludes only this IP)">🚫</button>`
          : `<span class="plr-ver-pill" style="color:var(--accent-crimson)">🤖 Bot</span>`;
        return `
          <div class="plr-ip-row ${ipItem.isCloud ? 'is-cloud' : ''}">
            <div class="plr-ip-main">
              ${renderCountryFlag(ipItem.countryCode, ipItem.countryName, 13)}
              <button type="button" class="plr-ip-link mono" data-inspect-ip="${escapeHtml(ipItem.ip)}" title="Click to open full IP Dossier &amp; session history">${escapeHtml(displayLabel)}</button>
              ${cloudTag}
              <span class="plr-ip-isp" title="${escapeHtml(ispText)}${locPart ? ` • ${escapeHtml(locPart)}` : ''}">${escapeHtml(ispText)}</span>
            </div>
            <div class="plr-ip-right mono">
              <span title="${ipItem.sessions} session(s), avg ${formatDurationNoSeconds(ipItem.avgStaySec)}">${ipItem.sessions}× • avg ${formatDurationNoSeconds(ipItem.avgStaySec)}</span>
              ${flagBtn}
            </div>
          </div>
        `;
      }).join('');

      return `
        <details class="plr-ips-details">
          <summary class="plr-ips-summary">
            <span>🔍 Inspect ${escapeHtml(totalLabel)} &amp; ISPs ▾</span>
            <span>${cloudBadge}</span>
          </summary>
          <div class="plr-ips-list">${rowsHtml}</div>
        </details>
      `;
    };

    if (tab === 'players') {
      const rows = (plrData.players || []).filter(p => matchesQuery([
        p.player, p.channel, p.contextLabel, p.formFactor, p.topDeviceModel, p.topOsDetail,
        ...(p.versions || []),
        ...(p.topCountries || []).map(c => `${c.countryCode} ${c.countryName}`),
        ...(p.topCities || []).map(c => c.city),
        ...(p.topIps || []).map(i => `${i.ip} ${i.friendlyName} ${i.isp} ${i.city}`),
      ]));
      if (countBadge) countBadge.textContent = `${rows.length} player${rows.length === 1 ? '' : 's'}`;
      if (rows.length === 0) {
        contentEl.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px;padding:12px 4px">No players match your filter in this window.</div>`;
        return;
      }

      contentEl.innerHTML = `<div class="org-market-grid">${rows.map((p, idx) => {
        const tone = p.healthTag?.tone || 'cyan';
        const tagLabel = p.healthTag?.label || '📻 Steady Client';
        const hookColor = p.hookRatePct >= 65
          ? 'var(--accent-emerald)'
          : (p.hookRatePct >= 45 ? 'var(--accent-amber)' : 'var(--accent-crimson)');
        const bounceColor = p.bounceRatePct >= 45
          ? 'var(--accent-crimson)'
          : (p.bounceRatePct >= 28 ? 'var(--accent-amber)' : 'var(--accent-emerald)');
        const verPills = (p.versions || []).length > 0
          ? p.versions.map(v => `<span class="plr-ver-pill mono">v${escapeHtml(v)}</span>`).join('')
          : '';
        const dropHtml = p.topDropTrack && p.topDropTrack.track
          ? `<span class="org-market-drop" title="Top exit track on ${escapeHtml(p.player)}: ${escapeHtml(p.topDropTrack.track)}">📉 <span class="org-market-drop-title">${escapeHtml(p.topDropTrack.track)}</span></span>`
          : `<span style="color:var(--accent-emerald)">✓ No drop tracks</span>`;
        const flagBotBtn = !p.isBot
          ? `<button type="button" class="plr-flag-bot-btn" data-exclude-bot-pattern="${escapeHtml(p.player)}" data-exclude-bot-type="player" data-exclude-bot-label="${escapeHtml(p.player)}" title="Exclude all sessions from ${escapeHtml(p.player)} as a Bot across all graphs">🚫 Bot</button>`
          : '';

        return `
          <article class="org-market-card tone-${escapeHtml(tone)}">
            <div class="org-market-head">
              <div class="org-market-id">
                <span class="org-market-rank mono">#${idx + 1}</span>
                <div class="org-market-titles">
                  <div class="org-market-name">
                    <span>${escapeHtml(p.player)}</span>
                    <span class="plr-channel-badge">${escapeHtml(p.channel || '')}</span>
                    ${verPills}
                  </div>
                  <div class="org-market-sub mono">
                    ${p.uniqueListeners} human${p.uniqueListeners === 1 ? '' : 's'} • ${p.sessions} sess (${p.sessionsPerListener}/human) • ${p.returnRatePct}% return
                  </div>
                </div>
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-shrink:0">
                <span class="org-market-tag tone-${escapeHtml(tone)}">${escapeHtml(tagLabel)}</span>
                ${flagBotBtn}
              </div>
            </div>

            <div class="org-market-metrics mono">
              <div>
                <div class="org-market-metric-label">TLH Share</div>
                <div class="org-market-metric-val">${p.tlhHours}h <span style="font-size:10px;color:var(--text-muted)">(${p.tlhSharePct}%)</span></div>
              </div>
              <div>
                <div class="org-market-metric-label">Hook ≥5m</div>
                <div class="org-market-metric-val" style="color:${hookColor}">${p.hookRatePct}%</div>
              </div>
              <div>
                <div class="org-market-metric-label">Bounce</div>
                <div class="org-market-metric-val" style="color:${bounceColor}">${p.bounceRatePct}%</div>
              </div>
              <div>
                <div class="org-market-metric-label">Avg / Med</div>
                <div class="org-market-metric-val">${formatDurationNoSeconds(p.avgStaySec)} <span style="font-size:10px;color:var(--text-muted)">/ ${formatDurationNoSeconds(p.medianStaySec)}</span></div>
              </div>
            </div>

            <div class="plr-geo-chips">
              ${renderCountryChips(p.topCountries, p.topCities)}
              ${p.topOsDetail ? `<span class="plr-geo-chip">⚙️ ${escapeHtml(p.topOsDetail)}</span>` : ''}
            </div>

            <div class="org-market-spark-row">
              <div class="org-market-spark-head mono">
                <span>${escapeHtml(p.primaryDaypartEmoji || '🕒')} Peak: <strong>${escapeHtml(p.preferredWindow || '--')}</strong> (${escapeHtml(p.primaryDaypart || '')})</span>
                <span>${escapeHtml(p.contextLabel || '')}</span>
              </div>
              <div class="habit-spark-24h">${renderHabitSpark24h(p.hourlyMinutes || [], false)}</div>
            </div>

            <div class="org-market-foot">
              <span>Device: <strong>${escapeHtml(p.topDeviceModel || p.formFactor || 'Unknown')}</strong></span>
              ${dropHtml}
            </div>
            ${renderTopIpsDrilldown(p.topIps, p.uniqueIpCount, p.cloudSharePct, p.player)}
          </article>
        `;
      }).join('')}</div>`;
      return;
    }

    if (tab === 'devices') {
      const rows = (plrData.devices || []).filter(d => matchesQuery([
        d.deviceModel, d.osDetail, d.os, d.formFactor, d.topPlayer, d.topChannel,
        ...(d.topCountries || []).map(c => `${c.countryCode} ${c.countryName}`),
        ...(d.topCities || []).map(c => c.city),
        ...(d.topIps || []).map(i => `${i.ip} ${i.friendlyName} ${i.isp} ${i.city}`),
      ]));
      if (countBadge) countBadge.textContent = `${rows.length} device${rows.length === 1 ? '' : 's'} / OS`;
      if (rows.length === 0) {
        contentEl.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px;padding:12px 4px">No devices or OS builds match your filter.</div>`;
        return;
      }

      contentEl.innerHTML = `<div class="org-market-grid">${rows.map((d, idx) => {
        const tone = d.formFactor === 'Smart Speaker / TV'
          ? 'emerald'
          : (d.formFactor === 'Mobile' ? 'amber' : (d.formFactor === 'Bot' ? 'crimson' : 'cyan'));
        const hookColor = d.hookRatePct >= 65
          ? 'var(--accent-emerald)'
          : (d.hookRatePct >= 45 ? 'var(--accent-amber)' : 'var(--accent-crimson)');
        const bounceColor = d.bounceRatePct >= 45
          ? 'var(--accent-crimson)'
          : (d.bounceRatePct >= 28 ? 'var(--accent-amber)' : 'var(--accent-emerald)');
        return `
          <article class="org-market-card tone-${tone}">
            <div class="org-market-head">
              <div class="org-market-id">
                <span class="org-market-rank mono">#${idx + 1}</span>
                <div class="org-market-titles">
                  <div class="org-market-name">
                    <span>${escapeHtml(d.deviceModel)}</span>
                    <span class="plr-ver-pill mono">${escapeHtml(d.osDetail)}</span>
                  </div>
                  <div class="org-market-sub mono">
                    ${d.uniqueListeners} human${d.uniqueListeners === 1 ? '' : 's'} • ${d.sessions} sess • ${d.returnRatePct}% return
                  </div>
                </div>
              </div>
              <span class="org-market-tag tone-${tone}">${escapeHtml(d.formFactor || 'Device')}</span>
            </div>

            <div class="org-market-metrics mono">
              <div>
                <div class="org-market-metric-label">TLH Share</div>
                <div class="org-market-metric-val">${d.tlhHours}h <span style="font-size:10px;color:var(--text-muted)">(${d.tlhSharePct}%)</span></div>
              </div>
              <div>
                <div class="org-market-metric-label">Hook ≥5m</div>
                <div class="org-market-metric-val" style="color:${hookColor}">${d.hookRatePct}%</div>
              </div>
              <div>
                <div class="org-market-metric-label">Bounce</div>
                <div class="org-market-metric-val" style="color:${bounceColor}">${d.bounceRatePct}%</div>
              </div>
              <div>
                <div class="org-market-metric-label">Avg Stay</div>
                <div class="org-market-metric-val">${formatDurationNoSeconds(d.avgStaySec)}</div>
              </div>
            </div>

            <div class="plr-geo-chips">
              ${renderCountryChips(d.topCountries, d.topCities)}
            </div>

            <div class="org-market-spark-row">
              <div class="org-market-spark-head mono">
                <span>${escapeHtml(d.primaryDaypartEmoji || '🕒')} Peak: <strong>${escapeHtml(d.preferredWindow || '--')}</strong></span>
                <span>Channel: <strong>${escapeHtml(d.topChannel || '')}</strong></span>
              </div>
              <div class="habit-spark-24h">${renderHabitSpark24h(d.hourlyMinutes || [], false)}</div>
            </div>

            <div class="org-market-foot">
              <span>Top Player: <strong>${escapeHtml(d.topPlayer || 'Unknown')}</strong></span>
              <span class="mono">${d.sessionsPerListener} sess/human</span>
            </div>
            ${renderTopIpsDrilldown(d.topIps, d.uniqueIpCount, d.cloudSharePct, `${d.deviceModel} (${d.osDetail})`)}
          </article>
        `;
      }).join('')}</div>`;
      return;
    }

    // Tab 3: Raw User-Agent Signatures Inspector
    const sigs = (plrData.signatures || []).filter(s => matchesQuery([
      s.rawUa, s.player, s.playerVersion, s.channel, s.contextLabel, s.deviceModel, s.osDetail,
      s.topCountry?.countryCode, s.topCountry?.countryName, s.topCity?.city,
      ...(s.topIps || []).map(i => `${i.ip} ${i.friendlyName} ${i.isp} ${i.city}`),
    ]));
    if (countBadge) countBadge.textContent = `${sigs.length} signature${sigs.length === 1 ? '' : 's'}`;
    if (sigs.length === 0) {
      contentEl.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px;padding:12px 4px">No raw User-Agent signatures match your filter.</div>`;
      return;
    }

    contentEl.innerHTML = `<div class="plr-sig-list">${sigs.map((s, idx) => {
      const geoLabel = s.topCountry
        ? `${renderCountryFlag(s.topCountry.countryCode, s.topCountry.countryName, 14)} ${escapeHtml(s.topCity ? `${s.topCity.city}, ${s.topCountry.countryCode}` : s.topCountry.countryName)}`
        : '🌍 Unknown';
      const hookColor = s.hookRatePct >= 65
        ? 'var(--accent-emerald)'
        : (s.hookRatePct >= 45 ? 'var(--accent-amber)' : 'var(--accent-crimson)');
      const sigLabel = s.playerVersion ? `${s.player} v${s.playerVersion}` : s.player;
      const flagSigBtn = !s.isBot
        ? `<button type="button" class="plr-flag-bot-btn" data-exclude-bot-pattern="${escapeHtml(s.rawUa)}" data-exclude-bot-type="exact" data-exclude-bot-label="${escapeHtml(sigLabel)}" title="Exclude this exact raw User-Agent as a Bot from all graphs">🚫 Exclude UA as Bot</button>`
        : `<span class="org-market-tag tone-crimson">🤖 Bot / Probe</span>`;
      return `
        <article class="plr-sig-row">
          <div class="plr-sig-top">
            <div class="plr-sig-tags">
              <span class="org-market-rank mono">#${idx + 1}</span>
              <strong style="font-size:12.5px;color:var(--text-primary)">${escapeHtml(s.player)}</strong>
              ${s.playerVersion ? `<span class="plr-ver-pill mono">v${escapeHtml(s.playerVersion)}</span>` : ''}
              <span class="plr-channel-badge">${escapeHtml(s.channel)}</span>
              <span class="plr-ver-pill">${escapeHtml(s.deviceModel)}</span>
              <span class="plr-ver-pill mono">${escapeHtml(s.osDetail)}</span>
            </div>
            <div style="display:flex;align-items:center;gap:8px">
              <span class="mono" style="font-size:11.5px;font-weight:700;color:var(--text-primary)">${s.tlhHours}h (${s.tlhSharePct}%)</span>
              ${flagSigBtn}
            </div>
          </div>
          <div class="plr-sig-raw mono">${escapeHtml(s.rawUa)}</div>
          <div class="plr-sig-meta mono">
            <span>${s.uniqueListeners} human${s.uniqueListeners === 1 ? '' : 's'} • ${s.sessions} sess • Hook: <strong style="color:${hookColor}">${s.hookRatePct}%</strong> • Avg: <strong>${formatDurationNoSeconds(s.avgStaySec)}</strong> • Peak: <strong>${escapeHtml(s.preferredWindow || '--')}</strong></span>
            <span style="display:inline-flex;align-items:center;gap:6px">${geoLabel} • Last seen ${formatRelativeTime(s.lastSeen)}</span>
          </div>
          ${renderTopIpsDrilldown(s.topIps, s.uniqueIpCount, s.cloudSharePct, sigLabel)}
        </article>
      `;
    }).join('')}</div>`;
  }

  function renderPlayerGranularIntelligence(plrData) {
    if (!plrData) return;
    const k = plrData.kpis || {};
    const recs = plrData.recommendations || [];
    const contexts = plrData.contexts || [];
    const channels = plrData.channels || [];
    const rangeVal = plrData.rangeMinutes !== undefined ? Number(plrData.rangeMinutes) : playersIntelRange;

    // Sync scope tabs & badges
    document.querySelectorAll('#playersIntelScopeTabs .seg-btn').forEach(btn => {
      btn.classList.toggle('active', Number(btn.getAttribute('data-plr-range')) === rangeVal);
    });
    const scopeMeta = rangeVal === 0
      ? { badge: '🏆 All-Time Player Telemetry', short: 'All-Time', cls: 'time-bound-badge alltime' }
      : (rangeVal === 1440
        ? { badge: '⏱️ Past 24h Player Telemetry', short: 'Past 24h', cls: 'time-bound-badge time-24h' }
        : { badge: '📅 Past 7d Player Telemetry', short: 'Past 7d', cls: 'time-bound-badge time-7d' });

    const scopeBadge = document.getElementById('playersIntelScopeBadge');
    if (scopeBadge) {
      scopeBadge.textContent = scopeMeta.badge;
      scopeBadge.className = scopeMeta.cls;
    }
    const botStatusBadge = document.getElementById('playersBotStatusBadge');
    if (botStatusBadge) {
      const botsHidden = plrData.excludeBots !== undefined ? Boolean(plrData.excludeBots) : graphsExcludeBots;
      botStatusBadge.textContent = botsHidden ? '🤖 Bots Excluded' : '🤖 Bots Included';
      botStatusBadge.className = botsHidden ? 'kpi-subtag emerald' : 'kpi-subtag warning';
    }
    const ctxScopeBadge = document.getElementById('playersContextScopeBadge');
    if (ctxScopeBadge) {
      ctxScopeBadge.textContent = scopeMeta.short;
      ctxScopeBadge.className = scopeMeta.cls;
    }

    const setTxt = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.textContent = v;
    };
    const setHtml = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.innerHTML = v;
    };

    // 1. 4 Decision KPIs
    const mobPct = Number(k.mobileSharePct || 0);
    const deskPct = Number(k.desktopSharePct || 0);
    const spkPct = Number(k.speakerSharePct || 0);
    setTxt('plrFormBadge', `${k.uniquePlayers || 0} client${(k.uniquePlayers || 0) === 1 ? '' : 's'}`);
    setTxt('plrFormVal', `${mobPct}% / ${deskPct}% / ${spkPct}%`);
    setTxt('plrFormDeltaTag', `${k.totalTlhHours || 0}h TLH`);
    const bMob = document.getElementById('plrBarMobile');
    const bDesk = document.getElementById('plrBarDesktop');
    const bSpk = document.getElementById('plrBarSpeaker');
    if (bMob) bMob.style.width = `${mobPct}%`;
    if (bDesk) bDesk.style.width = `${deskPct}%`;
    if (bSpk) bSpk.style.width = `${spkPct}%`;
    setHtml('plrFormFooterLeft', `Mob: <strong class="mono">${k.mobileTlhHours || 0}h</strong> • Desk: <strong class="mono">${k.desktopTlhHours || 0}h</strong>`);
    setHtml('plrFormFooterRight', `Hi-Fi: <strong class="mono">${k.speakerTlhHours || 0}h</strong>`);

    const sp = k.stickiestPlayer;
    if (sp) {
      setTxt('plrStickiestBadge', `${sp.hookRatePct}% hooked`);
      setTxt('plrStickiestVal', sp.player);
      setHtml('plrStickiestFooterLeft', `Avg stay: <strong class="mono">${formatDurationNoSeconds(sp.avgStaySec)}</strong>`);
      setHtml('plrStickiestFooterRight', `${escapeHtml(sp.channel || '')}`);
    } else {
      setTxt('plrStickiestBadge', 'Baseline');
      setTxt('plrStickiestVal', 'Collecting...');
      setHtml('plrStickiestFooterLeft', `Avg stay: <strong class="mono">0m</strong>`);
      setHtml('plrStickiestFooterRight', `Channel: <strong class="mono">--</strong>`);
    }

    const bp = k.highestBouncePlayer;
    if (bp) {
      setTxt('plrBounceBadge', `${bp.bounceRatePct}% bounce`);
      setTxt('plrBounceVal', bp.player);
      const dropPart = bp.topDropTrack?.track
        ? ` • Exit: <strong>${escapeHtml(bp.topDropTrack.track)}</strong>`
        : '';
      setHtml(
        'plrBounceFooter',
        `<strong class="mono">${bp.sessions}</strong> sess • Avg <strong class="mono">${formatDurationNoSeconds(bp.avgStaySec)}</strong>${dropPart}`
      );
    } else {
      setTxt('plrBounceBadge', '0% bounce');
      setTxt('plrBounceVal', 'Clean');
      setTxt('plrBounceFooter', 'No <5m bounce clients in this window');
    }

    setTxt('plrChannelBadge', `${k.uniqueSignatures || 0} UA sig${(k.uniqueSignatures || 0) === 1 ? '' : 's'}`);
    setTxt('plrChannelVal', `${k.directorySharePct || 0}% / ${k.directWebSharePct || 0}%`);
    setHtml('plrChannelFooterLeft', `Dir: <strong class="mono">${k.directoryTlhHours || 0}h</strong> • Web: <strong class="mono">${k.directWebTlhHours || 0}h</strong>`);
    setHtml(
      'plrChannelFooterRight',
      k.topDirectoryApp
        ? `Top dir: <strong>${escapeHtml(k.topDirectoryApp.player)}</strong>`
        : `Native OS: <strong class="mono">${k.nativeOsSharePct || 0}%</strong>`
    );

    // 2. Actionable Player & Distribution Brief
    const briefEl = document.getElementById('playersBriefList');
    if (briefEl) {
      briefEl.innerHTML = recs.map(r => `
        <article class="ov-brief-card sev-${escapeHtml(r.severity || 'clock')}">
          <div class="ov-brief-top">
            <span class="ov-brief-badge">${escapeHtml(r.badge || '')}</span>
            ${r.targetNav ? `<button type="button" class="ov-brief-cta" data-nav-jump="${escapeHtml(r.targetNav)}" data-cta-label="${escapeHtml(r.ctaLabel || '')}">${escapeHtml(r.ctaLabel || 'Inspect')} →</button>` : ''}
          </div>
          <div class="ov-brief-title">${escapeHtml(r.title || '')}</div>
          <div class="ov-brief-detail">${escapeHtml(r.detail || '')}</div>
        </article>
      `).join('');

      briefEl.querySelectorAll('[data-nav-jump]').forEach(btn => {
        btn.addEventListener('click', () => {
          const target = btn.getAttribute('data-nav-jump');
          const label = btn.getAttribute('data-cta-label') || '';
          if (target === 'players' && /signature/i.test(label)) {
            playersExplorerTab = 'signatures';
            localStorage.setItem('ozonecast_players_tab', 'signatures');
            renderPlayersExplorer(plrData);
            document.getElementById('playersExplorerPanel')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
          } else if (target) {
            setActiveNavView(target);
          }
        });
      });
    }

    // 3. Access Channels Strip
    const chStrip = document.getElementById('playersChannelStrip');
    if (chStrip) {
      if (channels.length === 0) {
        chStrip.innerHTML = `<span style="font-size:11.5px;color:var(--text-muted)">No access channel sessions recorded in this window yet.</span>`;
      } else {
        chStrip.innerHTML = channels.map(ch => `
          <span class="plr-channel-pill" title="${escapeHtml(ch.channel)}: ${ch.tlhHours}h TLH, ${ch.uniqueListeners} humans, ${ch.hookRatePct}% hooked">
            <span>${escapeHtml(ch.channel)}</span>
            <strong class="mono">${ch.tlhSharePct}%</strong>
            <span class="plr-ch-meta mono">(${ch.tlhHours}h • ${ch.hookRatePct}% hook)</span>
          </span>
        `).join('');
      }
    }

    // 4. Listening Contexts Grid ("How & Where They Listen")
    const ctxGrid = document.getElementById('playersContextGrid');
    if (ctxGrid) {
      if (contexts.length === 0) {
        ctxGrid.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px;padding:12px 4px;grid-column:1 / -1">No human sessions recorded in this window yet. Switch to Past 7d or All-Time to inspect listening contexts.</div>`;
      } else {
        ctxGrid.innerHTML = contexts.map(c => {
          const bounceColor = c.bounceRatePct >= 45
            ? 'var(--accent-crimson)'
            : (c.bounceRatePct >= 28 ? 'var(--accent-amber)' : 'var(--accent-emerald)');
          const geoChips = (c.topCountries && c.topCountries.length > 0)
            ? c.topCountries.map(g => `<span class="plr-geo-chip">${renderCountryFlag(g.countryCode, g.countryName, 13)} ${escapeHtml(g.countryCode)} <strong class="mono">${g.sharePct}%</strong></span>`).join('')
            : `<span class="plr-geo-chip">🌍 Geo pending</span>`;
          const topPlrText = (c.topPlayers && c.topPlayers.length > 0)
            ? c.topPlayers.slice(0, 2).map(p => `${p.player} (${p.sharePct}%)`).join(', ')
            : 'None';

          return `
            <article class="plr-context-card ctx-${escapeHtml(c.key)}">
              <div class="ov-dp-head">
                <div>
                  <div class="ov-dp-title">${escapeHtml(c.emoji || '')} ${escapeHtml(c.label)}</div>
                  <div class="plr-ctx-desc">${escapeHtml(c.description || '')}</div>
                </div>
                <span class="kpi-subtag mono">${c.tlhSharePct}% TLH</span>
              </div>

              <div class="ov-dp-stats mono">
                <div>
                  <div class="ov-dp-stat-label">TLH / Humans</div>
                  <div class="ov-dp-stat-val">${c.tlhHours}h <span style="font-size:10px;color:var(--text-muted)">(${c.uniqueListeners})</span></div>
                </div>
                <div>
                  <div class="ov-dp-stat-label">Bounce</div>
                  <div class="ov-dp-stat-val" style="color:${bounceColor}">${c.bounceRatePct}%</div>
                </div>
                <div>
                  <div class="ov-dp-stat-label">Avg Stay</div>
                  <div class="ov-dp-stat-val">${formatDurationNoSeconds(c.avgStaySec)}</div>
                </div>
              </div>

              <div class="plr-geo-chips">
                ${geoChips}
                <span class="plr-geo-chip mono">${escapeHtml(c.primaryDaypartEmoji || '🕒')} ${escapeHtml(c.preferredWindow || '--')}</span>
              </div>

              <div style="font-size:11px;color:var(--text-secondary);white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="Top clients in this context: ${escapeHtml(topPlrText)}">
                Top clients: <strong style="color:var(--text-primary)">${escapeHtml(topPlrText)}</strong>
              </div>
            </article>
          `;
        }).join('');
      }
    }

    // 5. Granular Explorer (Players / Devices & OS / Raw User-Agents)
    renderPlayersExplorer(plrData);
  }

  async function fetchPlayersIntelligence() {
    try {
      const res = await fetch(`/api/players/intelligence?range=${playersIntelRange}&excludeBots=${graphsExcludeBots ? 1 : 0}`);
      if (!res.ok) return;
      const data = await res.json();
      if (data.ok && data.playerIntelligence) {
        if (dashboardState) {
          dashboardState.playerIntelligence = data.playerIntelligence;
        }
        renderPlayerGranularIntelligence(data.playerIntelligence);
      }
    } catch (err) {
      console.error('Error fetching granular player intelligence:', err);
    }
  }

  // Render Detractor Songs (Tune-Outs & Drop-Off Analytics)
  function renderDetractorSongs(songsData, summaryData) {
    const listEl = document.getElementById('detractorSongsList');
    const kpiEl = document.getElementById('detractorKpiStrip');
    const scopeBadge = document.getElementById('detractorScopeBadge');
    const dropsBadge = document.getElementById('detractorTotalDropsBadge');

    let songs = songsData;
    let summary = summaryData;

    const periodKeyMap = {
      past_24h: '24h',
      past_7d: '7d',
      all_time: 'all',
    };
    const periodKey = periodKeyMap[detractorScopeMode] || '24h';
    if (dashboardState?.breakdownsByPeriod && dashboardState.breakdownsByPeriod[periodKey]) {
      const pData = dashboardState.breakdownsByPeriod[periodKey];
      if (pData.detractorSongs) songs = pData.detractorSongs;
      if (pData.detractorSummary) summary = pData.detractorSummary;
    }

    const scopeLabels = {
      past_24h: { text: '⏱️ Past 24h', badgeClass: 'time-bound-badge time-24h' },
      past_7d: { text: '📅 Past 7d', badgeClass: 'time-bound-badge time-7d' },
      all_time: { text: '🏆 All-Time', badgeClass: 'time-bound-badge alltime' },
    };
    const curScope = scopeLabels[detractorScopeMode] || scopeLabels.past_24h;

    if (scopeBadge) {
      scopeBadge.textContent = curScope.text;
      scopeBadge.className = curScope.badgeClass;
    }

    const totalUniqueIpsLost = summary?.uniqueDroppedListeners ?? (songs || []).reduce((acc, s) => acc + (s.uniqueIps || 0), 0);
    if (dropsBadge) {
      dropsBadge.textContent = `📉 ${totalUniqueIpsLost} Unique Listener IP${totalUniqueIpsLost === 1 ? '' : 's'} Lost`;
    }

    // Sync button active state
    document.querySelectorAll('#detractorScopeTabs .seg-btn').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-scope') === detractorScopeMode);
    });

    // 1. Render 4-Card Summary Strip
    if (kpiEl) {
      const topTrack = (songs && songs[0]) || null;
      const topTrackTitle = topTrack ? topTrack.track : 'None';
      const avgPlaytime = summary?.avgPlaytimeWhenLeftSec || (topTrack ? topTrack.avgPlaytimeWhenLeftSec : 0);
      const avgStationStay = summary?.avgStationStaySec || (topTrack ? topTrack.avgStationStaySec : 0);
      const totalLostHrs = ((summary?.totalLostListeningSec || 0) / 3600).toFixed(1);

      kpiEl.innerHTML = `
        <div style="background:var(--bg-canvas);border:1px solid var(--border-subtle);border-radius:6px;padding:9px 12px">
          <div style="font-size:11px;color:var(--text-muted);font-weight:600">UNIQUE LISTENERS LOST</div>
          <div class="mono" style="margin-top:2px;font-size:16px;font-weight:700;color:var(--accent-crimson)">
            ${totalUniqueIpsLost} <span style="font-size:11px;font-weight:500;color:var(--text-secondary)">unique IPs</span>
          </div>
          <div style="font-size:11px;color:var(--text-muted);margin-top:3px">
            ${summary?.songsAffected || (songs || []).length} songs affected • Admin ("Me") &amp; bots excluded
          </div>
        </div>

        <div style="background:var(--bg-canvas);border:1px solid var(--border-subtle);border-radius:6px;padding:9px 12px;min-width:0">
          <div style="font-size:11px;color:var(--text-muted);font-weight:600">TOP DETRACTOR SONG</div>
          <div class="mono" style="margin-top:2px;font-size:14px;font-weight:700;color:var(--accent-amber);white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${escapeHtml(topTrackTitle)}">
            ${topTrack ? `#1 (${topTrack.uniqueIps} unique IPs)` : 'None'}
          </div>
          <div style="font-size:11px;color:var(--text-secondary);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis" title="${escapeHtml(topTrackTitle)}">
            ${escapeHtml(topTrackTitle)}
          </div>
        </div>

        <div style="background:var(--bg-canvas);border:1px solid var(--border-subtle);border-radius:6px;padding:9px 12px">
          <div style="font-size:11px;color:var(--text-muted);font-weight:600">AVG PLAYTIME WHEN LEFT</div>
          <div class="mono" style="margin-top:2px;font-size:16px;font-weight:700;color:var(--accent-cyan)">
            ${avgPlaytime > 0 ? formatDurationClock(avgPlaytime) : '--:--'}
          </div>
          <div style="font-size:11px;color:var(--text-muted);margin-top:3px">
            ${avgPlaytime > 0 ? `${formatDurationHuman(avgPlaytime)} into track` : 'No track progress recorded'}
          </div>
        </div>

        <div style="background:var(--bg-canvas);border:1px solid var(--border-subtle);border-radius:6px;padding:9px 12px">
          <div style="font-size:11px;color:var(--text-muted);font-weight:600">PREVIOUS STATION STAY</div>
          <div class="mono" style="margin-top:2px;font-size:16px;font-weight:700;color:var(--accent-emerald)">
            ${avgStationStay > 0 ? formatDurationHuman(avgStationStay) : '0s'}
          </div>
          <div style="font-size:11px;color:var(--text-muted);margin-top:3px">
            Avg station stay • ${totalLostHrs} hrs lost
          </div>
        </div>
      `;
    }

    // 2. Render Leaderboard List
    if (!listEl) return;
    const items = songs || [];
    if (items.length === 0) {
      listEl.innerHTML = `
        <div style="color:var(--text-muted);font-size:12.5px;padding:18px 14px;background:var(--bg-canvas);border:1px solid var(--border-subtle);border-radius:6px;text-align:center">
          No unique listener drop-offs recorded for ${curScope.text.replace(/^[^\w]+/, '')} yet.
          <div style="font-size:11.5px;color:var(--text-secondary);margin-top:4px">
            Whenever unique listeners disconnect while a track is broadcasting, OzoneCast records the song title, playtime progress at disconnect, and their previous station listening time. (Station Admin "Me" IPs and bots are automatically excluded).
          </div>
        </div>
      `;
      return;
    }

    const maxDrops = items[0]?.uniqueIps || 1;

    listEl.innerHTML = items
      .map(song => {
        const pctOfTop = Math.min(100, Math.max(8, Math.round((song.uniqueIps / maxDrops) * 100)));
        const isNumOne = song.rank === 1;
        const rankColor = isNumOne ? 'var(--accent-crimson)' : 'var(--accent-amber)';
        const rankBg = isNumOne ? 'hsla(355,84%,60%,0.15)' : 'hsla(28,95%,56%,0.12)';
        const rankBorder = isNumOne ? 'hsla(355,84%,60%,0.35)' : 'hsla(28,95%,56%,0.3)';

        const timingTags = [];
        if (song.earlyDropoffs30s > 0) {
          timingTags.push(`<span class="kpi-subtag amber" style="font-size:10.5px;padding:1px 6px" title="${song.earlyDropoffs30s} unique listener(s) left in the first 30s (immediate intro skip)">⚡ ${song.earlyDropoffPct}% &lt;30s (Intro)</span>`);
        }
        if (song.midDropoffs2m > 0) {
          timingTags.push(`<span class="kpi-subtag cyan" style="font-size:10.5px;padding:1px 6px" title="${song.midDropoffs2m} unique listener(s) left between 30s and 2m (mid-track)">⏯️ ${song.midDropoffPct}% 30s–2m (Mid)</span>`);
        }
        if (song.lateDropoffs > 0) {
          timingTags.push(`<span class="kpi-subtag emerald" style="font-size:10.5px;padding:1px 6px" title="${song.lateDropoffs} unique listener(s) left after 2 minutes (late/outro)">⏳ ${song.lateDropoffPct}% &gt;2m (Late)</span>`);
        }
        const timingBadgesHtml = timingTags.join(' ');

        const minMaxStay = (song.minStationStaySec > 0 || song.maxStationStaySec > 0)
          ? `<span style="color:var(--text-muted);font-size:11px">(Min ${formatDurationHuman(song.minStationStaySec)} • Max ${formatDurationHuman(song.maxStationStaySec)})</span>`
          : '';

        const droppedListeners = Array.isArray(song.droppedListeners) ? song.droppedListeners : [];
        const hasDrawer = droppedListeners.length > 0;
        const trackKey = String(song.track || '').trim();
        const isOpen = hasDrawer && expandedDetractorDropTracks.has(trackKey);
        const drawerHtml = hasDrawer
          ? `<div class="drop-inspect-drawer${isOpen ? '' : ' hidden'}">
              <div class="drop-inspect-head">
                <span>Listeners who left during this track (${droppedListeners.length})</span>
                <span>Click IP for Dossier &bull; 🚫 to flag bot</span>
              </div>
              ${droppedListeners.map(l => {
                const loc = l.city && l.city !== l.countryName && !l.city.startsWith('Unresolved')
                  ? `${l.city}, ${l.countryName || l.countryCode}`
                  : (l.countryName || l.countryCode || 'Unknown');
                const nameBadge = l.friendlyName ? `<span class="drop-tag-pill">${escapeHtml(l.friendlyName)}</span>` : '';
                const cloudPill = l.isCloud ? `<span class="plr-cloud-pill" title="Cloud / Datacenter ISP">☁️ Cloud/DC</span>` : '';
                const exitStr = l.exitProgressSec > 0 ? `at ${formatDurationClock(l.exitProgressSec)}` : '';
                const stayStr = l.staySec > 0 ? `stayed ${formatDurationHuman(l.staySec)}` : '';
                const metaParts = [l.player || 'Audio Client', stayStr, exitStr, l.leftAt ? formatRelativeTime(l.leftAt) : ''].filter(Boolean).join(' • ');
                return `
                  <div class="drop-inspect-row">
                    <div class="drop-inspect-left">
                      ${renderCountryFlag(l.countryCode, l.countryName, 14)}
                      ${nameBadge}
                      <button type="button" class="plr-ip-link mono" data-drop-inspect-ip="${escapeHtml(l.ip)}" title="Open Listener Dossier for ${escapeHtml(l.ip)}">${escapeHtml(l.ip)}</button>
                      <span class="drop-inspect-loc">${escapeHtml(loc)}</span>
                      ${l.isp ? `<span class="plr-ip-isp" title="${escapeHtml(l.isp)}">• ${escapeHtml(l.isp)}</span>` : ''}
                      ${cloudPill}
                    </div>
                    <div class="drop-inspect-right">
                      <span class="drop-inspect-meta mono">${escapeHtml(metaParts)}</span>
                      <button type="button" class="btn drop-flag-bot-btn" data-drop-bot-ip="${escapeHtml(l.ip)}" data-drop-bot-track="${escapeHtml(song.track)}" title="Flag ${escapeHtml(l.ip)} as Bot / Ripper">🚫 Bot</button>
                    </div>
                  </div>
                `;
              }).join('')}
            </div>`
          : '';

        return `
          <div class="detractor-item-wrap${hasDrawer ? ' expandable' : ''}${isOpen ? ' is-open' : ''}" data-drop-track="${escapeHtml(trackKey)}">
            <div class="event-row detractor-row${hasDrawer ? ' is-clickable' : ''}" ${hasDrawer ? 'title="Click to inspect the exact listeners who left during this song"' : ''} style="padding:10px 14px;display:flex;align-items:center;justify-content:space-between;gap:12px;background:var(--bg-canvas);border:1px solid var(--border-subtle);border-radius:6px">
              <div style="display:flex;align-items:flex-start;gap:12px;min-width:0;flex:1">
                <span class="mono" style="font-weight:700;font-size:13px;color:${rankColor};background:${rankBg};border:1px solid ${rankBorder};border-radius:4px;padding:2px 7px;width:30px;text-align:center;flex-shrink:0">#${song.rank}</span>
                <div style="min-width:0;flex:1">
                  <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap">
                    <span style="font-size:13.5px;font-weight:600;color:var(--text-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:440px" title="${escapeHtml(song.track)}">
                      🎵 ${escapeHtml(song.track)}
                    </span>
                    <span class="mount-tag" style="background:hsla(355,84%,60%,0.15);color:hsl(355,95%,80%);border-color:hsla(355,80%,65%,0.3);font-size:11px;font-weight:600">
                      📉 ${song.uniqueIps} unique listener${song.uniqueIps === 1 ? '' : 's'}
                    </span>
                    ${timingBadgesHtml}
                    ${hasDrawer ? `<span class="drop-expand-hint mono">${isOpen ? '▴ hide' : '▾ who left?'}</span>` : ''}
                  </div>

                  <div style="display:flex;align-items:center;gap:14px;margin-top:5px;font-size:12px;color:var(--text-secondary);flex-wrap:wrap">
                    <div>
                      ⏱️ Playtime when left: <strong class="mono" style="color:var(--accent-amber);font-weight:600">${song.avgPlaytimeWhenLeftSec > 0 ? formatDurationClock(song.avgPlaytimeWhenLeftSec) : '--:--'}</strong>
                      <span style="color:var(--text-muted);font-size:11px">${song.avgPlaytimeWhenLeftSec > 0 ? `(${formatDurationHuman(song.avgPlaytimeWhenLeftSec)} into track)` : ''}</span>
                    </div>
                    <div>
                      📻 Previous station stay: <strong class="mono" style="color:var(--accent-emerald);font-weight:600">${formatDurationHuman(song.avgStationStaySec)}</strong>
                      ${minMaxStay}
                    </div>
                    <div>
                      📉 Total listening lost: <strong class="mono" style="color:var(--text-primary);font-weight:600">${(song.totalLostListeningSec / 3600).toFixed(2)} hrs</strong>
                    </div>
                  </div>

                  <!-- Relative Intensity Meter -->
                  <div style="width:100%;height:3px;background:hsla(210,20%,90%,0.08);border-radius:2px;margin-top:7px;overflow:hidden">
                    <div style="width:${pctOfTop}%;height:100%;background:linear-gradient(90deg, var(--accent-amber), var(--accent-crimson));border-radius:2px"></div>
                  </div>
                </div>
              </div>

              <div style="display:flex;align-items:center;gap:10px;flex-shrink:0">
                <div style="text-align:right" class="mono">
                  <div style="font-size:13.5px;font-weight:700;color:var(--accent-crimson)">${song.uniqueIps} Unique</div>
                  <div style="font-size:11px;color:var(--text-muted);margin-top:3px">${formatRelativeTime(song.lastDropTs)}</div>
                </div>
                <button type="button" class="btn ignore-detractor-btn" data-track="${escapeHtml(song.track)}" title="Exclude &quot;${escapeHtml(song.track)}&quot; from detractor stats (e.g. downtime / test placeholder)" style="padding:4px 8px;font-size:11px;border-color:hsla(355,84%,60%,0.3);color:hsl(355,95%,80%);background:hsla(355,84%,60%,0.1)">
                  🚫 Exclude
                </button>
              </div>
            </div>
            ${drawerHtml}
          </div>
        `;
      })
      .join('');

    listEl.querySelectorAll('.detractor-item-wrap.expandable > .detractor-row').forEach(rowEl => {
      rowEl.addEventListener('click', () => {
        const parent = rowEl.closest('.detractor-item-wrap');
        const drawer = parent?.querySelector('.drop-inspect-drawer');
        const hint = parent?.querySelector('.drop-expand-hint');
        const trackKey = parent?.getAttribute('data-drop-track') || '';
        if (!drawer) return;
        const isOpening = drawer.classList.contains('hidden');
        drawer.classList.toggle('hidden', !isOpening);
        parent.classList.toggle('is-open', isOpening);
        if (hint) hint.textContent = isOpening ? '▴ hide' : '▾ who left?';
        if (trackKey) {
          if (isOpening) expandedDetractorDropTracks.add(trackKey);
          else expandedDetractorDropTracks.delete(trackKey);
        }
      });
    });

    listEl.querySelectorAll('[data-drop-inspect-ip]').forEach(btn => {
      btn.addEventListener('click', e => {
        e.stopPropagation();
        const ip = btn.getAttribute('data-drop-inspect-ip');
        if (ip) openIpInspector(ip);
      });
    });

    listEl.querySelectorAll('[data-drop-bot-ip]').forEach(btn => {
      btn.addEventListener('click', async e => {
        e.stopPropagation();
        const ip = btn.getAttribute('data-drop-bot-ip');
        const track = btn.getAttribute('data-drop-bot-track') || '';
        if (!ip) return;
        btn.disabled = true;
        btn.textContent = '...';
        try {
          const res = await fetch(`/api/ip/${encodeURIComponent(ip)}/bot`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              isBot: true,
              reason: track ? `Flagged as Bot from Top & Flop (${track})` : 'Flagged as Bot from Top & Flop',
            }),
          });
          const d = await res.json();
          if (d.ok) {
            showToast(`Flagged ${ip} as Bot — removed from drop-offs & charts`);
            await fetchDashboard();
          } else {
            btn.disabled = false;
            btn.textContent = '🚫 Bot';
          }
        } catch (_) {
          btn.disabled = false;
          btn.textContent = '🚫 Bot';
        }
      });
    });

    // Attach click handlers to row exclude buttons
    listEl.querySelectorAll('.ignore-detractor-btn').forEach(btn => {
      btn.addEventListener('click', async (e) => {
        e.stopPropagation();
        const track = btn.getAttribute('data-track');
        if (!track) return;
        if (!confirm(`Exclude "${track}" from detractor rankings?\n\nThis will ignore this title (e.g. downtime / test stream placeholder) across detractor charts and KPIs.`)) {
          return;
        }
        try {
          btn.disabled = true;
          btn.textContent = 'Excluding...';
          const res = await fetch('/api/detractor-songs/ignore', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ track, reason: 'Excluded by user from leaderboard' }),
          });
          const data = await res.json();
          if (data.ok) {
            showToast(`Excluded "${track}" from detractor statistics`);
            await fetchDashboard();
          } else {
            showToast(data.error || 'Failed to exclude track', 'error');
            btn.disabled = false;
            btn.textContent = '🚫 Exclude';
          }
        } catch (err) {
          console.error('Error excluding track:', err);
          showToast('Error excluding track', 'error');
          btn.disabled = false;
          btn.textContent = '🚫 Exclude';
        }
      });
    });
  }

  function renderGeoBreakdown(breakdowns) {
    const container = document.getElementById('geoBreakdownList');
    if (!container) return;
    const items = geoTabMode === 'countries' ? breakdowns.countries.slice(0, 7) : breakdowns.cities.slice(0, 7);

    if (items.length === 0) {
      container.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px">No geographic listener data available.</div>`;
      return;
    }

    container.innerHTML = items
      .map(item => {
        let label = '';
        if (geoTabMode === 'countries') {
          label = `${renderCountryFlag(item.countryCode, item.countryName, 18)}<span>${escapeHtml(item.countryName)}</span>`;
        } else {
          if (item.hasCity) {
            label = `${renderCountryFlag(item.countryCode, item.countryName, 18)}<span>${escapeHtml(item.city)}</span>`;
          } else {
            label = `${renderCountryFlag(item.countryCode, item.countryName, 18)}<span style="color:var(--text-secondary);font-style:italic" title="Specific city not resolved by GeoIP">${escapeHtml(item.city)}</span>`;
          }
        }
        const hasDivergentConns = item.uniqueIps && item.uniqueIps !== item.count;
        const countDisplay = hasDivergentConns
          ? `${item.uniqueIps} unique (${item.count} conns)`
          : `${item.count}`;
        return `
          <div class="dist-item">
            <div class="dist-item-header">
              <div class="dist-label">${label}</div>
              <div class="dist-metrics">
                <span>avg ${formatDurationHuman(item.avgDurationSec)}</span>
                <strong style="color:var(--text-primary)">${countDisplay} • ${item.sharePct}%</strong>
              </div>
            </div>
            <div class="dist-bar-track">
              <div class="dist-bar-fill" style="width:${Math.max(3, item.sharePct)}%"></div>
            </div>
          </div>
        `;
      })
      .join('');
  }

  function renderDistributionList(elementId, list, colorClass) {
    const el = document.getElementById(elementId);
    if (!el) return;
    const top = (list || []).slice(0, 6);
    if (top.length === 0) {
      el.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px">No active clients</div>`;
      return;
    }
    el.innerHTML = top
      .map(
        item => `
        <div class="dist-item">
          <div class="dist-item-header">
            <div class="dist-label">${escapeHtml(item.name)}</div>
            <div class="dist-metrics">
              <strong style="color:var(--text-primary)">${item.count}</strong>
              <span>${item.sharePct}%</span>
            </div>
          </div>
          <div class="dist-bar-track">
            <div class="dist-bar-fill ${colorClass || ''}" style="width:${Math.max(3, item.sharePct)}%"></div>
          </div>
        </div>
      `
      )
      .join('');
  }

  function renderRetentionAndEvents(buckets, recentEvents) {
    const spinsEl = document.getElementById('recentSpinsFeed');
    const retEl = document.getElementById('retentionBucketList');
    const evEl = document.getElementById('eventFeedContainer');
    if (!retEl || !evEl) return;

    if (rightMidTabMode === 'spins') {
      if (spinsEl) spinsEl.style.display = 'flex';
      retEl.style.display = 'none';
      evEl.style.display = 'none';
      if (dashboardState?.overviewRotation?.recentSpins) {
        renderRecentSpinsFeed(dashboardState.overviewRotation.recentSpins);
      }
      return;
    }

    if (spinsEl) spinsEl.style.display = 'none';

    if (rightMidTabMode === 'retention') {
      retEl.style.display = 'flex';
      evEl.style.display = 'none';
      retEl.innerHTML = (buckets || [])
        .map(
          b => `
          <div class="dist-item">
            <div class="dist-item-header">
              <div class="dist-label mono">${escapeHtml(b.label)}</div>
              <div class="dist-metrics">
                <strong style="color:var(--text-primary)">${b.count} listeners</strong>
                <span>${b.sharePct}%</span>
              </div>
            </div>
            <div class="dist-bar-track">
              <div class="dist-bar-fill emerald" style="width:${Math.max(2, b.sharePct)}%"></div>
            </div>
          </div>
        `
        )
        .join('');
    } else {
      retEl.style.display = 'none';
      evEl.style.display = 'flex';
      if (!recentEvents || recentEvents.length === 0) {
        evEl.innerHTML = `<div style="color:var(--text-muted);font-size:12.5px">No join/leave events recorded yet.</div>`;
        return;
      }
      evEl.innerHTML = recentEvents
        .slice(0, 25)
        .map(ev => {
          const timeStr = new Date(ev.ts).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          });
          const locStr = ev.city ? `${ev.city}, ${ev.country_code}` : '';
          const mainText = ev.ip
            ? `<strong class="mono">${escapeHtml(ev.ip)}</strong> ${locStr ? `(${escapeHtml(locStr)})` : ''} — ${escapeHtml(ev.details || ev.player)}`
            : escapeHtml(ev.details);
          return `
            <div class="event-row">
              <div class="event-left">
                <span class="event-badge ${escapeHtml(ev.event_type)}">${escapeHtml(ev.event_type)}</span>
                <span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${mainText}</span>
              </div>
              <span class="mono" style="color:var(--text-muted);font-size:11px;flex-shrink:0">${timeStr}</span>
            </div>
          `;
        })
        .join('');
    }
  }

  function getDynamicYScale(rawMax) {
    if (rawMax <= 1) return { maxVal: 2, steps: 2 };
    if (rawMax <= 2) return { maxVal: 3, steps: 3 };
    if (rawMax <= 4) return { maxVal: 4, steps: 4 };
    if (rawMax <= 6) return { maxVal: 8, steps: 4 };
    if (rawMax <= 8) return { maxVal: 10, steps: 5 };
    if (rawMax <= 10) return { maxVal: 12, steps: 4 };
    if (rawMax <= 12) return { maxVal: 15, steps: 5 };
    if (rawMax <= 16) return { maxVal: 20, steps: 4 };
    if (rawMax <= 20) return { maxVal: 24, steps: 4 };
    if (rawMax <= 25) return { maxVal: 30, steps: 5 };
    if (rawMax <= 32) return { maxVal: 40, steps: 4 };
    if (rawMax <= 45) return { maxVal: 50, steps: 5 };
    if (rawMax <= 60) return { maxVal: 75, steps: 5 };
    if (rawMax <= 80) return { maxVal: 100, steps: 4 };
    if (rawMax <= 100) return { maxVal: 120, steps: 4 };

    // Generic formula for larger numbers
    const targetSteps = 4;
    const roughStep = (rawMax * 1.15) / targetSteps;
    const pow = Math.pow(10, Math.floor(Math.log10(roughStep)));
    const fraction = roughStep / pow;
    let niceFactor = 1;
    if (fraction > 5) niceFactor = 10;
    else if (fraction > 2) niceFactor = 5;
    else if (fraction > 1) niceFactor = 2;
    const step = niceFactor * pow;
    const maxVal = Math.ceil((rawMax * 1.08) / step) * step;
    const steps = Math.round(maxVal / step);
    return { maxVal, steps };
  }

  function renderHistoryChart(historySeries, trackChangesList) {
    const canvas = document.getElementById('historyChartCanvas');
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const rect = canvas.parentElement.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    canvas.width = rect.width * dpr;
    canvas.height = rect.height * dpr;
    ctx.scale(dpr, dpr);

    const w = rect.width;
    const h = rect.height;
    ctx.clearRect(0, 0, w, h);

    currentHistoryData = Array.isArray(historySeries) ? historySeries : [];
    if (trackChangesList !== undefined) {
      currentTrackChanges = Array.isArray(trackChangesList) ? trackChangesList : [];
    }
    const pts = currentHistoryData;
    if (pts.length === 0) {
      ctx.fillStyle = 'hsl(214, 12%, 48%)';
      ctx.font = '12px Inter, sans-serif';
      ctx.fillText('Collecting time-series snapshots...', 20, h / 2);
      const tip = document.getElementById('historyTooltip');
      if (tip) tip.classList.add('hidden');
      const badge = document.getElementById('historyTrackCountBadge');
      if (badge) badge.textContent = '🎵 0 track changes';
      return;
    }

    const padLeft = 38;
    const padRight = 14;
    const padTop = 18;
    const padBottom = 26;
    const plotW = w - padLeft - padRight;
    const plotH = h - padTop - padBottom;

    // Scale dynamically to the actual peak in the specified interval
    const intervalMax = Math.max(1, ...pts.map(p => Math.max(Number(p.listener_count) || 0, Number(p.unique_ips) || 0)));
    const { maxVal, steps } = getDynamicYScale(intervalMax);

    const isLight = document.documentElement.getAttribute('data-theme') === 'light';

    // Horizontal reference lines
    ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.08)' : 'hsla(210, 20%, 90%, 0.06)';
    ctx.lineWidth = 1;
    ctx.fillStyle = isLight ? '#64748b' : 'hsl(214, 12%, 48%)';
    ctx.font = '11px "JetBrains Mono", monospace';
    ctx.textAlign = 'right';

    for (let i = 0; i <= steps; i++) {
      const y = padTop + (plotH / steps) * i;
      const val = Math.round(maxVal * (1 - i / steps));
      ctx.beginPath();
      ctx.moveTo(padLeft, y);
      ctx.lineTo(w - padRight, y);
      ctx.stroke();
      ctx.fillText(String(val), padLeft - 8, y + 4);
    }

    const minTs = pts[0].ts;
    const maxTs = pts[pts.length - 1].ts;

    const getX = idx =>
      pts.length === 1 ? padLeft + plotW / 2 : padLeft + (idx / (pts.length - 1)) * plotW;
    const getY = val => padTop + plotH - (Math.min(maxVal, Math.max(0, val)) / maxVal) * plotH;

    // Draw area fill under listener_count curve
    const grad = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
    grad.addColorStop(0, isLight ? 'hsla(28, 95%, 48%, 0.20)' : 'hsla(28, 95%, 56%, 0.34)');
    grad.addColorStop(1, 'hsla(28, 95%, 56%, 0.0)');

    ctx.beginPath();
    pts.forEach((p, idx) => {
      const x = getX(idx);
      const y = getY(p.listener_count);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.lineTo(getX(pts.length - 1), padTop + plotH);
    ctx.lineTo(getX(0), padTop + plotH);
    ctx.closePath();
    ctx.fillStyle = grad;
    ctx.fill();

    // Draw listener_count line
    ctx.beginPath();
    pts.forEach((p, idx) => {
      const x = getX(idx);
      const y = getY(p.listener_count);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = 'hsl(28, 95%, 56%)';
    ctx.lineWidth = 2.2;
    ctx.stroke();

    // Draw unique_ips dashed line
    ctx.beginPath();
    ctx.setLineDash([4, 4]);
    pts.forEach((p, idx) => {
      const x = getX(idx);
      const y = getY(p.unique_ips || p.listener_count);
      if (idx === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = 'hsl(196, 88%, 54%)';
    ctx.lineWidth = 1.4;
    ctx.stroke();
    ctx.setLineDash([]);

    // -------------------------------------------------------------
    // Track Change Transitions Resolution & Deduplication
    // -------------------------------------------------------------
    const allTransitions = [];

    // 1. From server track changes
    for (const t of currentTrackChanges) {
      if (t && t.track && t.ts >= minTs - 60000 && t.ts <= maxTs + 60000) {
        allTransitions.push({
          ts: t.ts,
          track: t.track,
          listener_count: t.listener_count || 0,
        });
      }
    }

    // 2. From snapshots current_track transitions
    let lastSnapTrack = '';
    for (const p of pts) {
      if (p.current_track && p.current_track !== lastSnapTrack) {
        lastSnapTrack = p.current_track;
        const exists = allTransitions.some(t => t.track === p.current_track && Math.abs(t.ts - p.ts) < 45000);
        if (!exists) {
          allTransitions.push({
            ts: p.ts,
            track: p.current_track,
            listener_count: p.listener_count || 0,
          });
        }
      }
    }

    allTransitions.sort((a, b) => a.ts - b.ts);

    // Deduplicate identical tracks occurring within 45s
    const visibleTracks = [];
    for (const t of allTransitions) {
      const prev = visibleTracks[visibleTracks.length - 1];
      if (!prev || prev.track !== t.track || Math.abs(t.ts - prev.ts) > 45000) {
        visibleTracks.push(t);
      }
    }

    // Update track counter badge in panel header
    const trackBadge = document.getElementById('historyTrackCountBadge');
    if (trackBadge) {
      const n = visibleTracks.length;
      trackBadge.textContent = `🎵 ${n} track ${n === 1 ? 'change' : 'changes'}`;
    }

    // Map each track transition to exact X and listener curve Y
    const mappedTracks = visibleTracks.map(tr => {
      let trX = padLeft;
      let curveCount = pts[0].listener_count || 0;

      if (pts.length === 1) {
        trX = padLeft + plotW / 2;
        curveCount = pts[0].listener_count;
      } else if (tr.ts <= pts[0].ts) {
        trX = getX(0);
        curveCount = pts[0].listener_count;
      } else if (tr.ts >= pts[pts.length - 1].ts) {
        trX = getX(pts.length - 1);
        curveCount = pts[pts.length - 1].listener_count;
      } else {
        for (let i = 0; i < pts.length - 1; i++) {
          if (tr.ts >= pts[i].ts && tr.ts <= pts[i + 1].ts) {
            const segSpan = Math.max(1, pts[i + 1].ts - pts[i].ts);
            const segFrac = (tr.ts - pts[i].ts) / segSpan;
            const x0 = getX(i);
            const x1 = getX(i + 1);
            trX = x0 + segFrac * (x1 - x0);
            curveCount = (pts[i].listener_count || 0) + segFrac * ((pts[i + 1].listener_count || 0) - (pts[i].listener_count || 0));
            break;
          }
        }
      }
      return {
        ...tr,
        trX: Math.max(padLeft, Math.min(w - padRight, trX)),
        curveY: getY(curveCount),
        curveCount: Math.round(curveCount),
      };
    });

    // -------------------------------------------------------------
    // Render Track Markers when enabled
    // -------------------------------------------------------------
    if (showTracksSetting) {
      const canShowTitles = mappedTracks.length <= 10 && (plotW / Math.max(1, mappedTracks.length)) >= 45;

      mappedTracks.forEach(tr => {
        // 1. Vertical track marker dashed line
        ctx.save();
        ctx.beginPath();
        ctx.setLineDash([3, 4]);
        ctx.strokeStyle = 'hsla(280, 80%, 65%, 0.42)';
        ctx.lineWidth = 1.3;
        ctx.moveTo(tr.trX, padTop + 14);
        ctx.lineTo(tr.trX, padTop + plotH);
        ctx.stroke();
        ctx.restore();

        // 2. Glowing pin rooted on the listener curve
        ctx.beginPath();
        ctx.arc(tr.trX, tr.curveY, 6.5, 0, Math.PI * 2);
        ctx.fillStyle = 'hsla(280, 90%, 65%, 0.28)';
        ctx.fill();

        ctx.beginPath();
        ctx.arc(tr.trX, tr.curveY, 3.8, 0, Math.PI * 2);
        ctx.fillStyle = 'hsl(280, 88%, 66%)';
        ctx.fill();

        ctx.beginPath();
        ctx.arc(tr.trX, tr.curveY, 1.8, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();

        // 3. Music note badge at top of line
        ctx.beginPath();
        ctx.arc(tr.trX, padTop + 7, 7.5, 0, Math.PI * 2);
        ctx.fillStyle = 'hsla(280, 60%, 18%, 0.92)';
        ctx.fill();
        ctx.strokeStyle = 'hsla(280, 85%, 68%, 0.8)';
        ctx.lineWidth = 1.2;
        ctx.stroke();

        ctx.fillStyle = 'hsl(280, 95%, 92%)';
        ctx.font = '10px Inter, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('♪', tr.trX, padTop + 7.5);

        // 4. Clean rotated song title label if spacing permits
        if (canShowTitles) {
          ctx.save();
          ctx.translate(tr.trX + 3.5, padTop + 22);
          ctx.rotate(Math.PI / 2);
          ctx.font = '500 9.5px "JetBrains Mono", monospace';
          ctx.fillStyle = 'hsla(280, 80%, 88%, 0.82)';
          ctx.textAlign = 'left';
          ctx.textBaseline = 'middle';
          let label = tr.track;
          if (label.length > 22) label = label.substring(0, 20) + '…';
          ctx.fillText(label, 0, 0);
          ctx.restore();
        }
      });
    }

    // X-axis time labels
    ctx.fillStyle = isLight ? '#64748b' : 'hsl(214, 12%, 48%)';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    const labelCount = Math.min(6, pts.length);
    for (let i = 0; i < labelCount; i++) {
      const idx = Math.floor((i / Math.max(1, labelCount - 1)) * (pts.length - 1));
      const p = pts[idx];
      const x = getX(idx);
      const label = new Date(p.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      ctx.fillText(label, x, h - 6);
    }

    // -------------------------------------------------------------
    // Hover Tracking Overlay & Tooltip
    // -------------------------------------------------------------
    const tooltip = document.getElementById('historyTooltip');
    if (historyHoverIdx !== null && pts[historyHoverIdx]) {
      const p = pts[historyHoverIdx];
      const ptX = getX(historyHoverIdx);
      const ptY1 = getY(p.listener_count);
      const ptY2 = getY(p.unique_ips || p.listener_count);

      // Check proximity to any track transition
      let closestTr = null;
      let closestDist = Infinity;
      if (mappedTracks.length > 0) {
        for (const tr of mappedTracks) {
          const dist = Math.abs(tr.trX - ptX);
          if (dist < closestDist) {
            closestDist = dist;
            closestTr = tr;
          }
        }
      }
      const isNearTrack = showTracksSetting && closestTr && closestDist <= 16;

      // 1. Vertical guideline
      ctx.beginPath();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = isLight ? 'rgba(15, 23, 42, 0.35)' : 'hsla(210, 20%, 90%, 0.45)';
      ctx.lineWidth = 1;
      ctx.moveTo(ptX, padTop);
      ctx.lineTo(ptX, padTop + plotH);
      ctx.stroke();
      ctx.setLineDash([]);

      // 2. Highlight track marker if hovering near transition
      if (isNearTrack) {
        ctx.beginPath();
        ctx.arc(closestTr.trX, closestTr.curveY, 11, 0, Math.PI * 2);
        ctx.strokeStyle = 'hsl(280, 95%, 75%)';
        ctx.lineWidth = 2;
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(closestTr.trX, padTop + 7, 10.5, 0, Math.PI * 2);
        ctx.strokeStyle = 'hsl(280, 95%, 75%)';
        ctx.lineWidth = 1.8;
        ctx.stroke();
      }

      // 3. Active Listeners dot (amber)
      ctx.beginPath();
      ctx.arc(ptX, ptY1, 6.5, 0, Math.PI * 2);
      ctx.fillStyle = 'hsla(28, 95%, 56%, 0.32)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(ptX, ptY1, 4.5, 0, Math.PI * 2);
      ctx.fillStyle = 'hsl(28, 95%, 56%)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(ptX, ptY1, 2.2, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();

      // 4. Unique IPs dot (cyan)
      ctx.beginPath();
      ctx.arc(ptX, ptY2, 5.5, 0, Math.PI * 2);
      ctx.fillStyle = 'hsla(196, 88%, 54%, 0.32)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(ptX, ptY2, 3.8, 0, Math.PI * 2);
      ctx.fillStyle = 'hsl(196, 88%, 54%)';
      ctx.fill();
      ctx.beginPath();
      ctx.arc(ptX, ptY2, 1.8, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();

      // 5. Update and position HTML tooltip
      if (tooltip) {
        const isMultiDay = selectedRangeMinutes > 1440;
        const timeStr = isMultiDay
          ? new Date(p.ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
          : new Date(p.ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });

        // Resolve current track playing at this timestamp
        let playingTrack = p.current_track;
        if (!playingTrack && mappedTracks.length > 0) {
          for (let i = mappedTracks.length - 1; i >= 0; i--) {
            if (mappedTracks[i].ts <= p.ts) {
              playingTrack = mappedTracks[i].track;
              break;
            }
          }
        }

        let trackSectionHtml = '';
        if (isNearTrack) {
          const trackTimeStr = new Date(closestTr.ts).toLocaleTimeString([], {
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit',
          });
          const spinDelta = Number(closestTr.net_delta || 0);
          const deltaColor = spinDelta > 0 ? 'hsl(152,82%,64%)' : (spinDelta < 0 ? 'hsl(355,88%,68%)' : 'hsl(196,88%,68%)');
          const deltaLabel = spinDelta > 0 ? `+${spinDelta} gained` : (spinDelta < 0 ? `${spinDelta} lost` : '±0 held');
          trackSectionHtml = `
            <div style="margin-top:8px;padding:6px 9px;background:hsla(280,75%,45%,0.2);border:1px solid hsla(280,85%,65%,0.45);border-radius:6px">
              <div style="font-size:10px;font-weight:700;color:hsl(280,95%,85%);text-transform:uppercase;letter-spacing:0.06em;display:flex;align-items:center;justify-content:space-between;gap:6px">
                <span>✨ TRACK CHANGED HERE</span>
                <span style="color:var(--text-muted);font-weight:400;font-family:'JetBrains Mono',monospace">${trackTimeStr}</span>
              </div>
              <div style="font-weight:600;font-size:12px;color:#ffffff;margin-top:3px;max-width:270px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(closestTr.track)}">
                🎵 ${escapeHtml(closestTr.track)}
              </div>
              <div style="font-size:11px;color:hsl(280,80%,85%);margin-top:2px;font-family:'JetBrains Mono',monospace">
                Start: <strong>${closestTr.curveCount}</strong> • Spin impact: <strong style="color:${deltaColor}">${deltaLabel}</strong>
              </div>
            </div>
          `;
        } else if (playingTrack) {
          trackSectionHtml = `
            <div style="margin-top:6px;padding-top:6px;border-top:1px solid var(--border-subtle);font-size:11.5px;color:var(--text-secondary);max-width:270px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(playingTrack)}">
              🎵 <span style="color:hsl(280,90%,85%)">${escapeHtml(playingTrack)}</span>
            </div>
          `;
        }

        tooltip.innerHTML = `
          <div style="font-size:11px;font-weight:700;color:var(--text-muted);letter-spacing:0.04em;margin-bottom:6px">
            ${timeStr}
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:16px;margin-bottom:3px">
            <span style="display:inline-flex;align-items:center;gap:6px;color:var(--text-secondary);font-size:12px">
              <span style="width:8px;height:8px;border-radius:50%;background:hsl(28,95%,56%);display:inline-block"></span>
              Active Listeners
            </span>
            <strong style="color:var(--accent-amber);font-family:'JetBrains Mono',monospace;font-size:13px">${p.listener_count}</strong>
          </div>
          <div style="display:flex;align-items:center;justify-content:space-between;gap:16px">
            <span style="display:inline-flex;align-items:center;gap:6px;color:var(--text-secondary);font-size:12px">
              <span style="width:8px;height:2px;background:hsl(196,88%,54%);display:inline-block"></span>
              Unique IPs
            </span>
            <strong style="color:hsl(196,88%,54%);font-family:'JetBrains Mono',monospace;font-size:13px">${p.unique_ips || p.listener_count}</strong>
          </div>
          ${trackSectionHtml}
        `;

        const containerW = rect.width;
        let left = Math.max(110, Math.min(containerW - 110, ptX));

        if (ptY1 < 85) {
          tooltip.style.transform = 'translate(-50%, 0)';
          tooltip.style.marginTop = '14px';
          tooltip.style.left = left + 'px';
          tooltip.style.top = ptY1 + 'px';
        } else {
          tooltip.style.transform = 'translate(-50%, -100%)';
          tooltip.style.marginTop = '-12px';
          tooltip.style.left = left + 'px';
          tooltip.style.top = ptY1 + 'px';
        }
        tooltip.classList.remove('hidden');
      }
    } else if (tooltip) {
      tooltip.classList.add('hidden');
    }
  }

  function getLiveElapsedSec() {
    return Math.max(0, Math.floor((Date.now() - lastFetchClientTime) / 1000));
  }

  function renderClientsTable() {
    if (!dashboardState) return;
    const tbody = document.getElementById('clientsTableBody');
    const countBadge = document.getElementById('tableCountBadge');
    if (!tbody) return;

    const elapsedSec = getLiveElapsedSec();
    const q = tableSearchQuery.trim().toLowerCase();

    let rows = (dashboardState.listeners || []).map(l => {
      const liveConnectedSeconds = (l.connectedSeconds || 0) + elapsedSec;
      const badges = getListenerBadges(l, liveConnectedSeconds);
      const badgesText = badges.map(b => `${b.label} ${b.shortLabel || ''} ${b.type} ${b.id}`).join(' ').toLowerCase();
      return {
        ...l,
        liveConnectedSeconds,
        badges,
        badgesText,
      };
    });

    if (excludeBotsSetting) {
      rows = rows.filter(r => !r.isBot);
    }

    if (tableCategoryFilter !== 'ALL') {
      rows = rows.filter(r => r.ua?.category === tableCategoryFilter);
    }

    if (tableBadgeFilter !== 'ALL') {
      rows = rows.filter(r => r.badges.some(b => b.type === tableBadgeFilter || b.id === tableBadgeFilter || (tableBadgeFilter === 'new' && b.group === 'new')));
    }

    if (q) {
      rows = rows.filter(
        r =>
          r.ip.toLowerCase().includes(q) ||
          (r.friendlyName || '').toLowerCase().includes(q) ||
          (r.notes || '').toLowerCase().includes(q) ||
          (r.badgesText || '').includes(q) ||
          (r.geo?.city || '').toLowerCase().includes(q) ||
          (r.geo?.countryName || '').toLowerCase().includes(q) ||
          (r.geo?.countryCode || '').toLowerCase().includes(q) ||
          (r.ua?.player || '').toLowerCase().includes(q) ||
          (r.ua?.os || '').toLowerCase().includes(q) ||
          (r.userAgent || '').toLowerCase().includes(q)
      );
    }

    const totalRawStreams = rows.length;
    let duplicateStreamsCount = 0;

    if (dedupeListenersSetting) {
      const groupMap = new Map();
      for (const r of rows) {
        // Group by (IP + Player / User-Agent):
        // If listeners are on the same IP and player user agent, count as 1.
        // Unless under the same IP there are two separate players or agents!
        const key = getListenerDeviceKey(r);
        if (!groupMap.has(key)) {
          groupMap.set(key, {
            ...r,
            streams: [r],
            allClientIds: [String(r.clientId)],
          });
        } else {
          const group = groupMap.get(key);
          group.streams.push(r);
          group.allClientIds.push(String(r.clientId));
          duplicateStreamsCount++;
          // Keep highest connected seconds as primary row representation
          if (r.liveConnectedSeconds > group.liveConnectedSeconds) {
            group.liveConnectedSeconds = r.liveConnectedSeconds;
            group.connectedSeconds = r.connectedSeconds;
            group.clientId = r.clientId;
            group.badges = r.badges;
            group.badgesText = r.badgesText;
            if (r.ua?.player && r.ua.player !== 'Audio Client') {
              group.ua = r.ua;
              group.userAgent = r.userAgent;
            }
          }
          group.connectionsFromIp = group.streams.length;
        }
      }
      rows = Array.from(groupMap.values());
    }

    rows.sort((a, b) => {
      let va, vb;
      switch (tableSortField) {
        case 'ip':
          va = (a.friendlyName || a.ip).toLowerCase();
          vb = (b.friendlyName || b.ip).toLowerCase();
          break;
        case 'location':
          va = `${a.geo?.countryName || ''} ${a.geo?.city || ''}`;
          vb = `${b.geo?.countryName || ''} ${b.geo?.city || ''}`;
          break;
        case 'player':
          va = a.ua?.player || '';
          vb = b.ua?.player || '';
          break;
        case 'os':
          va = a.ua?.os || '';
          vb = b.ua?.os || '';
          break;
        case 'connectedSeconds':
        default:
          va = a.liveConnectedSeconds;
          vb = b.liveConnectedSeconds;
          break;
      }
      if (va < vb) return tableSortAsc ? -1 : 1;
      if (va > vb) return tableSortAsc ? 1 : -1;
      return 0;
    });

    if (countBadge) {
      if (dedupeListenersSetting) {
        if (excludeBotsSetting) {
          const botCount = (dashboardState.kpis?.botListenersCount ?? (dashboardState.listeners || []).filter(l => l.isBot).length);
          const streamInfo = duplicateStreamsCount > 0 ? ` (${totalRawStreams} streams, ${botCount} bots excluded)` : ` (${botCount} bots excluded)`;
          countBadge.textContent = `${rows.length} unique human ${rows.length === 1 ? 'listener' : 'listeners'}${streamInfo}`;
        } else {
          const streamInfo = duplicateStreamsCount > 0 ? ` (${totalRawStreams} streams total)` : '';
          countBadge.textContent = `${rows.length} unique ${rows.length === 1 ? 'listener' : 'listeners'}${streamInfo}`;
        }
      } else {
        if (excludeBotsSetting) {
          const botCount = (dashboardState.kpis?.botListenersCount ?? (dashboardState.listeners || []).filter(l => l.isBot).length);
          countBadge.textContent = `${rows.length} human connections (${botCount} bots excluded)`;
        } else {
          countBadge.textContent = `${rows.length} of ${dashboardState.listeners.length} clients`;
        }
      }
    }

    if (rows.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="6" style="text-align:center;padding:28px;color:var(--text-muted)">
            No active listeners match the current filter.
          </td>
        </tr>
      `;
      return;
    }

    tbody.innerHTML = rows
      .map(r => {
        const sec = r.liveConnectedSeconds;
        const durClass = sec >= 3600 ? 'long' : sec >= 900 ? 'medium' : '';
        const streamCount = r.streams ? r.streams.length : (r.connectionsFromIp || 1);
        let dupHtml = '';
        if (streamCount > 1) {
          const streamDetails = (r.streams || [r])
            .map((s, idx) => `• Stream #${idx + 1}: ${formatDurationNoSeconds(s.liveConnectedSeconds)} [Client #${s.clientId}]`)
            .join('&#10;');
          dupHtml = `<span class="dup-badge" title="${streamCount} simultaneous streams from this IP:&#10;${streamDetails}">${streamCount}x</span>`;
        }
        const isBot = Boolean(r.isBot || r.isManualBot || r.ua?.isRipper || r.ua?.category === 'Bot / Ripper');
        const catClass = isBot ? 'ripper' : '';
        const botBtnHtml = isBot
          ? `<button type="button" class="btn btn-warning-ghost" style="padding:4px 8px;font-size:11.5px" data-bot-ip="${escapeHtml(r.ip)}" data-bot-state="1" title="Marked as Bot / Ripper. Click to remove bot classification">🤖 Unmark Bot</button>`
          : `<button type="button" class="btn" style="padding:4px 8px;font-size:11.5px" data-bot-ip="${escapeHtml(r.ip)}" data-bot-state="0" title="Flag this IP as a Bot or Stream Ripper">🤖 Mark Bot</button>`;
        const friendlyBadgeHtml = r.friendlyName
          ? `<button type="button" data-inspect-ip="${escapeHtml(r.ip)}" style="background:hsla(28,95%,56%,0.16);color:var(--accent-amber);border:1px solid hsla(28,95%,56%,0.42);border-radius:4px;padding:2px 7px;font-size:12px;font-weight:600;cursor:pointer;text-align:left" title="Click to edit friendly name or inspect IP">${escapeHtml(r.friendlyName)}</button>`
          : '';

        const allIdsAttr = (r.allClientIds || [String(r.clientId)]).join(',');
        const kickLabel = streamCount > 1 ? `Kick All (${streamCount})` : 'Kick';
        const extraStreamNote = streamCount > 1
          ? `<div style="font-size:10.5px;color:var(--accent-amber);margin-top:2px;font-family:var(--font-mono)" title="${streamCount} simultaneous connections from this IP">⚡ ${streamCount} active streams</div>`
          : '';

        return `
          <tr data-client-id="${escapeHtml(r.clientId)}">
            <td>
              <div style="display:flex;flex-direction:column;gap:3px;align-items:flex-start">
                ${friendlyBadgeHtml}
                <div class="ip-cell">
                  <button type="button" class="ip-link" data-inspect-ip="${escapeHtml(r.ip)}" title="Click to assign a friendly name &amp; view session history for ${escapeHtml(r.ip)}">
                    ${escapeHtml(r.ip)}
                  </button>
                  <button type="button" class="copy-ip-btn" data-copy-ip="${escapeHtml(r.ip)}" title="Copy IP address">Copy</button>
                  ${dupHtml}
                </div>
                ${renderListenerBadgesHtml(r.badges)}
              </div>
            </td>
            <td>
              <div style="display:flex;align-items:center;gap:8px">
                ${renderCountryFlag(r.geo?.countryCode, r.geo?.countryName, 18)}
                <span>${
                  r.geo?.city && r.geo.city !== r.geo.countryName && !r.geo.city.startsWith('Unresolved') && r.geo.city !== 'Unknown City' && r.geo.city !== 'Unknown'
                    ? `${escapeHtml(r.geo.city)}, <span style="color:var(--text-secondary)">${escapeHtml(r.geo?.countryName || '')}</span>`
                    : `${escapeHtml(r.geo?.countryName || 'Unknown')}`
                }</span>
              </div>
            </td>
            <td>
              <span class="duration-pill ${durClass}" data-base-sec="${r.connectedSeconds}" title="${sec}s connected (${formatDurationClock(sec)})">
                ${formatDurationNoSeconds(sec)}
              </span>
              ${extraStreamNote}
            </td>
            <td class="ua-cell">
              <div class="ua-parsed-row">
                <span>${escapeHtml(r.ua?.player || 'Audio Client')}</span>
              </div>
              <div class="ua-raw-sub" title="${escapeHtml(r.userAgent)}">${escapeHtml(r.userAgent)}</div>
            </td>
            <td>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                <span class="cat-tag ${catClass}">${isBot ? '🤖 Bot / Ripper' : escapeHtml(r.ua?.category || 'Client')}</span>
                <span style="font-size:12px;color:var(--text-secondary)">${escapeHtml(r.ua?.os || '')}</span>
              </div>
            </td>
            <td>
              <div style="display:flex;align-items:center;gap:6px">
                <button type="button" class="btn" style="padding:4px 8px;font-size:11.5px" data-inspect-ip="${escapeHtml(r.ip)}" title="Set friendly name &amp; view history">Name / History</button>
                ${botBtnHtml}
                <button type="button" class="btn btn-danger-ghost" data-kick-id="${escapeHtml(r.clientId)}" data-kick-ip="${escapeHtml(r.ip)}" data-client-ids="${escapeHtml(allIdsAttr)}" title="Disconnect listener from Icecast">${kickLabel}</button>
              </div>
            </td>
          </tr>
        `;
      })
      .join('');
  }

  function renderBotCard(botActivity) {
    const container = document.getElementById('botsAccordion');
    const activeBadge = document.getElementById('botActiveBadge');
    const trackedBadge = document.getElementById('bot24hBadge');
    if (!container) return;

    const data = botActivity || { activeCount: 0, total24hCount: 0, categories: [], bots: [] };
    const autoCfg = data.autoDetectConfig;
    const autoBar = document.getElementById('autoBotRuleBar');
    if (autoCfg && autoBar && !autoBar.contains(document.activeElement)) {
      const enabledEl = document.getElementById('autoBotEnabledToggle');
      const cloudEl = document.getElementById('autoBotCloudProbesToggle');
      const minSessEl = document.getElementById('autoBotMinSessionsInput');
      const maxAvgEl = document.getElementById('autoBotMaxAvgSecInput');
      const maxSingleEl = document.getElementById('autoBotMaxSessionSecInput');
      if (enabledEl) enabledEl.checked = autoCfg.enabled !== false;
      if (cloudEl) cloudEl.checked = autoCfg.cloudProbesEnabled !== false;
      if (minSessEl && autoCfg.minSessions !== undefined) minSessEl.value = autoCfg.minSessions;
      if (maxAvgEl && autoCfg.maxAvgSec !== undefined) maxAvgEl.value = autoCfg.maxAvgSec;
      if (maxSingleEl && autoCfg.maxSessionSec !== undefined) maxSingleEl.value = autoCfg.maxSessionSec;
    }
    const bots = data.bots || [];
    const activeCount = data.activeCount ?? bots.filter(b => b.isActive).length;
    const totalCount = data.total24hCount ?? bots.length;

    if (activeBadge) {
      activeBadge.textContent = `${activeCount} Active Live`;
      activeBadge.className = activeCount > 0 ? 'time-bound-badge live' : 'time-bound-badge';
    }
    if (trackedBadge) {
      trackedBadge.textContent = `${totalCount} tracked IP${totalCount === 1 ? '' : 's'} (24h)`;
    }

    if (bots.length === 0) {
      container.innerHTML = `
        <div class="empty-state" style="text-align:center;padding:32px 16px;color:var(--text-muted)">
          🛡️ No automated bots, scrapers, or stream rippers detected in the past 24 hours.
        </div>
      `;
      return;
    }

    let categories = data.categories;
    if (!categories || categories.length === 0) {
      const catMap = new Map();
      for (const b of bots) {
        const catId = b.categoryGroup?.id || 'other';
        if (!catMap.has(catId)) {
          catMap.set(catId, {
            id: catId,
            name: b.categoryGroup?.name || 'Automated Probes',
            icon: b.categoryGroup?.icon || '🤖',
            description: b.categoryGroup?.description || '',
            activeCount: 0,
            totalCount: 0,
            bots: [],
          });
        }
        const grp = catMap.get(catId);
        grp.totalCount++;
        if (b.isActive) grp.activeCount++;
        grp.bots.push(b);
      }
      categories = Array.from(catMap.values());
    }

    container.innerHTML = categories
      .map(cat => {
        // Collapsed by default unless explicitly opened by user
        const isOpen = expandedBotCategories.has(cat.id);
        const liveTag = cat.activeCount > 0
          ? `<span class="bot-cat-live-tag"><span class="status-dot" style="background:#10b981;box-shadow:0 0 6px #10b981;width:6px;height:6px"></span> ${cat.activeCount} Live</span>`
          : '';

        const rowsHtml = (cat.bots || [])
          .map(b => {
            const friendlyBadgeHtml = b.friendlyName
              ? `<button type="button" data-inspect-ip="${escapeHtml(b.ip)}" style="background:hsla(28,95%,56%,0.16);color:var(--accent-amber);border:1px solid hsla(28,95%,56%,0.42);border-radius:4px;padding:2px 7px;font-size:12px;font-weight:600;cursor:pointer;text-align:left" title="Click to edit friendly name">${escapeHtml(b.friendlyName)}</button>`
              : '';

            const isExplicit = Boolean(b.isExplicitBot);
            const actionBtnHtml = isExplicit
              ? `<button type="button" class="btn btn-warning-ghost" style="padding:4px 8px;font-size:11.5px" data-bot-ip="${escapeHtml(b.ip)}" data-bot-state="1" title="Flagged explicitly. Click to remove bot classification">🤖 Unmark Bot</button>`
              : `<button type="button" class="btn" style="padding:4px 8px;font-size:11.5px" data-bot-ip="${escapeHtml(b.ip)}" data-bot-state="0" title="Classified by signature. Click to pin as explicit bot IP">📌 Pin Bot Flag</button>`;

            const statusPill = b.isActive
              ? `<span class="status-badge" style="background:hsla(142,71%,45%,0.15);color:var(--accent-emerald);border:1px solid hsla(142,71%,45%,0.35);padding:2px 8px;border-radius:9999px;font-size:11px;font-weight:600;display:inline-flex;align-items:center;gap:5px"><span class="status-dot" style="background:#10b981;box-shadow:0 0 6px #10b981"></span> Live</span>`
              : `<span style="font-size:11px;color:var(--text-muted);font-weight:500">Offline</span>`;

            const sessionsText = b.sessionCount > 0
              ? `<div style="font-size:11px;color:var(--text-secondary);margin-top:2px">${b.sessionCount} session${b.sessionCount === 1 ? '' : 's'} (${formatDurationHuman(b.totalDurationSeconds)})</div>`
              : '';

            const locationText = b.city && b.city !== b.countryName && !b.city.startsWith('Unresolved') && b.city !== 'Unknown City' && b.city !== 'Unknown'
              ? `${escapeHtml(b.city)}, <span style="color:var(--text-secondary)">${escapeHtml(b.countryName || '')}</span>`
              : escapeHtml(b.countryName || 'Unknown');

            const ispText = b.isp
              ? `<div style="font-size:11px;color:var(--text-muted);margin-top:2px;font-family:var(--font-mono)">${escapeHtml(b.isp)}</div>`
              : '';

            const lastSeenAgo = b.lastSeen
              ? formatRelativeTime(b.lastSeen)
              : 'Unknown';

            return `
              <tr data-bot-ip-row="${escapeHtml(b.ip)}">
                <td>
                  <div style="display:flex;flex-direction:column;gap:3px;align-items:flex-start">
                    ${friendlyBadgeHtml}
                    <div class="ip-cell">
                      <button type="button" class="ip-link" data-inspect-ip="${escapeHtml(b.ip)}" title="Inspect IP history &amp; geolocation">
                        ${escapeHtml(b.ip)}
                      </button>
                      <button type="button" class="copy-ip-btn" data-copy-ip="${escapeHtml(b.ip)}" title="Copy IP address">Copy</button>
                    </div>
                  </div>
                </td>
                <td>
                  <div style="display:flex;align-items:center;gap:8px">
                    ${renderCountryFlag(b.countryCode, b.countryName, 18)}
                    <span>${locationText}</span>
                  </div>
                  ${ispText}
                </td>
                <td class="ua-cell">
                  <div class="ua-parsed-row" style="font-weight:600">
                    <span>${escapeHtml(b.player || 'Bot / Ripper')}</span>
                  </div>
                  <div class="ua-raw-sub" title="${escapeHtml(b.userAgent)}">${escapeHtml(b.userAgent || 'Unknown')}</div>
                </td>
                <td>
                  <span class="cat-tag ripper">${escapeHtml(b.reason || 'Bot / Ripper')}</span>
                </td>
                <td>
                  ${statusPill}
                  ${sessionsText}
                </td>
                <td>
                  <span style="font-size:12px;color:var(--text-secondary)" title="${b.lastSeen ? new Date(b.lastSeen).toLocaleString() : ''}">${lastSeenAgo}</span>
                </td>
                <td>
                  <div style="display:flex;align-items:center;gap:6px">
                    <button type="button" class="btn" style="padding:4px 8px;font-size:11.5px" data-inspect-ip="${escapeHtml(b.ip)}" title="View full connection dossier">Dossier</button>
                    ${actionBtnHtml}
                  </div>
                </td>
              </tr>
            `;
          })
          .join('');

        return `
          <details class="bot-category-group" ${isOpen ? 'open' : ''} data-category-id="${escapeHtml(cat.id)}">
            <summary class="bot-category-header">
              <div class="bot-category-info">
                <span class="bot-cat-icon">${cat.icon || '🤖'}</span>
                <div>
                  <div class="bot-cat-name">
                    <span>${escapeHtml(cat.name)}</span>
                    <span class="bot-cat-count-tag">${cat.totalCount} ${cat.totalCount === 1 ? 'IP' : 'IPs'}</span>
                    ${liveTag}
                  </div>
                  <div class="bot-cat-desc">${escapeHtml(cat.description || '')}</div>
                </div>
              </div>
              <div class="bot-cat-chevron">
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
                  <polyline points="6 9 12 15 18 9"></polyline>
                </svg>
              </div>
            </summary>
            <div class="table-scroll">
              <table class="clients-table">
                <thead>
                  <tr>
                    <th>Bot / Scanner IP</th>
                    <th>Location &amp; ISP</th>
                    <th>Detected Agent / Player</th>
                    <th>Category / Reason</th>
                    <th>Status / Sessions</th>
                    <th>Last Seen</th>
                    <th>Admin Action</th>
                  </tr>
                </thead>
                <tbody>
                  ${rowsHtml}
                </tbody>
              </table>
            </div>
          </details>
        `;
      })
      .join('');
  }

  // Live duration ticker so Connected Time updates smoothly as minutes progress without seconds
  setInterval(() => {
    if (!dashboardState) return;
    const elapsed = getLiveElapsedSec();
    const pills = document.querySelectorAll('#clientsTableBody .duration-pill[data-base-sec]');
    pills.forEach(pill => {
      const base = parseInt(pill.getAttribute('data-base-sec') || '0', 10);
      const total = base + elapsed;
      pill.textContent = formatDurationNoSeconds(total);
      pill.title = `${total}s connected (${formatDurationClock(total)})`;
      const durClass = total >= 3600 ? 'long' : total >= 900 ? 'medium' : '';
      if (!pill.classList.contains(durClass)) {
        pill.classList.remove('long', 'medium');
        if (durClass) pill.classList.add(durClass);
      }
    });
  }, 1000);

  // Open IP Dossier & Friendly Name Modal
  async function openIpInspector(ip) {
    const backdrop = document.getElementById('ipModalBackdrop');
    const title = document.getElementById('ipModalTitle');
    const content = document.getElementById('ipModalContent');
    if (!backdrop || !content) return;

    title.textContent = `Listener Dossier — ${ip}`;
    content.innerHTML = `
      <div style="padding:28px 16px;text-align:center;color:var(--text-secondary)">
        <div style="margin:0 auto 12px;width:24px;height:24px;border:2.5px solid var(--border-subtle);border-top-color:var(--accent-amber);border-radius:50%;animation:spin 0.8s linear infinite"></div>
        <div style="font-size:13px">Loading session history and telemetry for <span class="mono" style="color:var(--text-primary);font-weight:600">${escapeHtml(ip)}</span>...</div>
      </div>
    `;
    backdrop.classList.remove('hidden');

    try {
      const abortCtrl = new AbortController();
      const timer = setTimeout(() => abortCtrl.abort(), 4500);
      const res = await fetch(`/api/ip/${encodeURIComponent(ip)}`, { signal: abortCtrl.signal });
      clearTimeout(timer);

      const data = await res.json();
      if (!data || !data.ok) {
        content.innerHTML = `
          <div style="padding:16px;background:var(--bg-elevated);border-radius:8px;border:1px solid hsla(355,84%,60%,0.3)">
            <div style="color:var(--accent-crimson);font-weight:600">Failed to load dossier for ${escapeHtml(ip)}.</div>
            <button type="button" class="btn btn-primary" style="margin-top:12px" id="retryLoadDossierBtn">Retry</button>
          </div>
        `;
        document.getElementById('retryLoadDossierBtn')?.addEventListener('click', () => openIpInspector(ip));
        return;
      }

      const { geo = {}, activeConnections = [], history = {}, friendlyName, linkedIps: topLinkedIps, linkedIpDetails: topLinkedDetails, currentTrack: liveTrack, currentTrackProgressSec: liveTrackProgressSec } = data;
      const sum = history?.summary || {};
      const rawSessions = history?.sessions || [];
      const activeDbKeys = new Set(
        rawSessions
          .filter(s => Number(s.is_active) === 1)
          .map(s => `${s.ip}|${String(s.player || '').toLowerCase()}`)
      );
      const synthesizedLiveSessions = (activeConnections || [])
        .filter(c => !activeDbKeys.has(`${c.ip}|${String(c.ua?.player || '').toLowerCase()}`))
        .map(c => {
          const dur = Math.max(0, Number(c.connectedSeconds) || 0);
          const nowMs = Date.now();
          return {
            ip: c.ip,
            player: c.ua?.player || 'Audio Client',
            os: c.ua?.os || 'Unknown',
            user_agent: c.userAgent || '',
            duration_seconds: dur,
            first_seen: nowMs - dur * 1000,
            last_seen: nowMs,
            joined_at: nowMs - dur * 1000,
            left_at: null,
            is_active: 1,
            last_track: liveTrack || dashboardState?.stream?.title || '',
            last_track_progress_sec: Number(liveTrackProgressSec || 0),
          };
        });
      const sessions = [...synthesizedLiveSessions, ...rawSessions];
      const currentName = friendlyName || history?.friendlyName || '';
      const linkedIps = Array.isArray(topLinkedIps) && topLinkedIps.length > 0
        ? topLinkedIps
        : (Array.isArray(history?.linkedIps) && history.linkedIps.length > 0 ? history.linkedIps : [ip]);
      const linkedDetailsArr = Array.isArray(topLinkedDetails) && topLinkedDetails.length > 0
        ? topLinkedDetails
        : (Array.isArray(history?.linkedIpDetails) ? history.linkedIpDetails : []);
      const linkedDetailByIp = new Map(linkedDetailsArr.map(d => [d.ip, d]));
      const isMergedTag = Boolean(currentName && linkedIps.length > 1);
      const activeIpSet = new Set((activeConnections || []).map(c => c.ip));
      const isBot = Boolean(history?.isBot);
      const botReason = history?.botReason || '';
      const isCurrentlyConnected = activeConnections.length > 0;
      const currentStreamTrack = liveTrack || dashboardState?.stream?.title || '';
      const exitTrack = history?.lastExitTrack || sessions[0]?.last_track || '';
      const exitProgressSec = Number(history?.lastExitTrackProgressSec || sessions[0]?.last_track_progress_sec || 0);
      const activeProgressSec = Number(liveTrackProgressSec || 0);

      const displayTrack = isCurrentlyConnected
        ? (currentStreamTrack || exitTrack || 'Live Stream')
        : (exitTrack || 'No track metadata recorded at disconnect');

      const displayProgressSec = isCurrentlyConnected ? activeProgressSec : exitProgressSec;
      const progressBadge = displayProgressSec > 0
        ? `<span class="duration-pill" style="font-size:11px;padding:2px 8px;background:hsla(28,95%,54%,0.16);color:var(--accent-amber);border:1px solid hsla(28,95%,54%,0.35);font-family:var(--font-mono);white-space:nowrap" title="Track progress when left">${formatDurationClock(displayProgressSec)} into song (${formatDurationHuman(displayProgressSec)})</span>`
        : '';

      const isMeAdmin = Boolean(
        currentName && (
          currentName.trim().toLowerCase() === 'me' ||
          currentName.trim().toLowerCase().startsWith('me ') ||
          currentName.trim().toLowerCase() === 'admin'
        )
      );

      const dossierListener = {
        ip,
        friendlyName: currentName,
        isBot,
        sessionCount: sum.session_count,
        totalDurationSeconds: sum.total_seconds,
        longestSessionSeconds: sum.longest_session,
        firstSeen: sum.first_ever_seen,
        allTimeRank: sum.all_time_rank,
      };
      const dossierBadges = getListenerBadges(dossierListener, activeProgressSec);

      title.textContent = currentName
        ? (isMergedTag ? `${currentName} (${linkedIps.length} merged IPs • ${ip})` : `${currentName} (${ip})`)
        : `Listener Dossier — ${ip}`;

      const linkedIpsBannerHtml = isMergedTag
        ? `<div style="background:hsla(28,95%,56%,0.08);padding:10px 14px;border-radius:8px;border:1px solid hsla(28,95%,56%,0.32);display:flex;flex-direction:column;gap:6px">
             <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap">
               <span style="font-size:11px;font-weight:700;color:var(--accent-amber);letter-spacing:0.04em">🔗 MERGED UNDER TAG "${escapeHtml(currentName.toUpperCase())}" (${linkedIps.length} IPs)</span>
               <span style="font-size:11px;color:var(--text-secondary)">Tag once → auto-follows IP rotations • Click × to unlink</span>
             </div>
             <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
               ${linkedIps.map(lip => {
                 const isViewing = lip === ip;
                 const isLiveIp = activeIpSet.has(lip);
                 const detail = linkedDetailByIp.get(lip);
                 const isAuto = Boolean(detail?.autoLinked);
                 const autoTip = isAuto
                   ? `Auto-linked (${detail.autoLinkConfidence || 0}% match): ${detail.autoLinkReason || 'IP rotation detected'}`
                   : (isViewing ? 'Currently editing this IP' : `Switch dossier to ${lip}`);
                 const autoBadge = isAuto
                   ? `<span class="auto-link-badge" title="${escapeHtml(autoTip)}">⚡ Auto${detail.autoLinkConfidence ? ` ${detail.autoLinkConfidence}%` : ''}</span>`
                   : '';
                 return `<span class="auto-link-chip${isViewing ? ' selected' : ''}">
                   <button type="button" class="dossier-linked-ip-btn" data-linked-ip="${escapeHtml(lip)}" style="border:none;background:transparent;cursor:pointer;padding:4px 8px;font-size:11.5px;font-family:var(--font-mono);display:inline-flex;align-items:center;gap:5px;${isViewing ? 'color:var(--accent-amber);font-weight:700' : 'color:var(--text-primary)'}" title="${escapeHtml(autoTip)}">
                     ${isLiveIp ? '🟢 ' : ''}${escapeHtml(lip)}${autoBadge}
                   </button>
                   <button type="button" class="dossier-unlink-btn" data-unlink-ip="${escapeHtml(lip)}" title="Unlink ${escapeHtml(lip)} from &quot;${escapeHtml(currentName)}&quot; (won't re-link automatically)">×</button>
                 </span>`;
               }).join('')}
             </div>
           </div>`
        : '';

      content.innerHTML = `
        <form id="ipAliasForm" style="background:var(--bg-elevated);padding:12px 14px;border-radius:8px;border:1px solid var(--border-strong);display:flex;flex-direction:column;gap:8px">
          <div style="display:flex;align-items:center;justify-content:space-between">
            <label for="ipFriendlyNameInput" style="font-size:11.5px;font-weight:700;color:var(--accent-amber);letter-spacing:0.04em">FRIENDLY NAME &amp; ADMIN TAG FOR ${escapeHtml(ip)}</label>
            <span style="font-size:11px;color:var(--text-muted)">Saved in SQLite</span>
          </div>
          <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
            <input type="text" id="ipFriendlyNameInput" class="form-input" placeholder="e.g. Finu, Me, Studio Monitor, DJ Alex..." value="${escapeHtml(currentName)}" style="flex:1;min-width:180px" autocomplete="off" />
            <button type="submit" class="btn btn-primary" style="white-space:nowrap">Save Name</button>
            <button type="button" id="markAsMeBtn" class="btn" style="white-space:nowrap;background:hsla(210,100%,60%,0.15);color:hsl(210,100%,75%);border-color:hsla(210,100%,60%,0.35)" title="Mark this IP as Station Admin ('Me') so it is completely ignored in track drop-outs and detractor telemetry">👑 Mark as "Me"</button>
            ${
              currentName
                ? `<button type="button" id="clearIpAliasBtn" class="btn btn-danger-ghost" style="white-space:nowrap">Remove</button>`
                : ''
            }
          </div>
          ${
            isMeAdmin
              ? `<div style="font-size:11.5px;color:hsl(210,100%,75%);display:flex;align-items:center;gap:6px;margin-top:2px;background:hsla(210,100%,60%,0.1);padding:5px 10px;border-radius:4px;border:1px solid hsla(210,100%,60%,0.25)">
                  <span>👑</span>
                  <span><strong>Station Admin IP ("Me"):</strong> Sessions are recorded in your personal dossier below, but excluded from all station audience analytics.</span>
                 </div>`
              : `<div style="font-size:11px;color:var(--text-muted);margin-top:1px">Tip: Tagging multiple IPs with the same name (e.g. <code>Finu</code>) merges all their sessions, ranks &amp; Top 10 habits under that tag. Name your own IP <code>Me</code> to exclude it.</div>`
          }
        </form>

        ${linkedIpsBannerHtml}

        <div style="background:var(--bg-elevated);padding:10px 14px;border-radius:8px;border:1px solid var(--border-subtle);display:flex;flex-direction:column;gap:6px">
          <div style="display:flex;align-items:center;justify-content:space-between">
            <span style="font-size:11px;font-weight:700;color:var(--text-muted);letter-spacing:0.04em">LISTENER BADGES &amp; LOYALTY PROFILE</span>
            <span style="font-size:11.5px;color:var(--accent-amber);font-weight:600">${sum.all_time_rank ? `🌟 Rank #${sum.all_time_rank} Station-Wide` : (isMeAdmin ? 'Station Operator' : 'Station Visitor')}</span>
          </div>
          <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
            ${renderListenerBadgesHtml(dossierBadges, 5)}
          </div>
        </div>

        <div style="background:var(--bg-elevated);padding:10px 14px;border-radius:8px;border:1px solid ${isBot ? 'hsla(355,84%,60%,0.4)' : 'var(--border-subtle)'};display:flex;align-items:center;justify-content:space-between;gap:12px">
          <div>
            <div style="font-size:11px;font-weight:700;color:var(--text-muted);letter-spacing:0.04em">BOT / RIPPER CLASSIFICATION</div>
            <div style="font-size:12.5px;margin-top:2px">
              ${
                isBot
                  ? '<span style="color:var(--accent-crimson);font-weight:700">🤖 Flagged as Bot / Ripper</span> — Excluded from station analytics'
                  : (isMeAdmin
                    ? '<span style="color:var(--accent-cyan);font-weight:600">👑 Station Admin ("Me")</span> — Excluded from station audience analytics'
                    : '<span style="color:var(--accent-emerald);font-weight:600">👤 Standard Listener</span> — Included in listener analytics')
              }
            </div>
            ${isBot && botReason ? `<div style="font-size:11.5px;color:var(--text-secondary);margin-top:3px">Reason: <span class="mono">${escapeHtml(botReason)}</span></div>` : ''}
          </div>
          <button type="button" id="modalToggleBotBtn" class="btn ${isBot ? 'btn-warning-ghost' : 'btn'}" style="white-space:nowrap;padding:5px 12px">
            ${isBot ? 'Remove Bot Flag' : '🤖 Flag as Bot / Ripper'}
          </button>
        </div>

        <div style="background:var(--bg-elevated);padding:11px 14px;border-radius:8px;border:1px solid ${isCurrentlyConnected ? 'hsla(158,82%,54%,0.35)' : 'hsla(28,95%,54%,0.35)'};display:flex;align-items:center;gap:12px">
          <div style="width:36px;height:36px;border-radius:6px;background:${isCurrentlyConnected ? 'hsla(158,82%,54%,0.15)' : 'hsla(28,95%,54%,0.15)'};border:1px solid ${isCurrentlyConnected ? 'hsla(158,82%,54%,0.4)' : 'hsla(28,95%,54%,0.4)'};display:flex;align-items:center;justify-content:center;color:${isCurrentlyConnected ? 'var(--accent-emerald)' : 'var(--accent-amber)'};font-size:16px;flex-shrink:0">
            ${isCurrentlyConnected ? '📻' : '🎵'}
          </div>
          <div style="flex:1;min-width:0">
            <div style="font-size:11px;font-weight:700;color:var(--text-muted);letter-spacing:0.04em">
              ${isCurrentlyConnected ? 'NOW PLAYING (LISTENER CURRENTLY CONNECTED)' : 'TRACK PLAYED WHEN LISTENER LEFT'}
            </div>
            <div style="display:flex;align-items:center;gap:8px;margin-top:2px;flex-wrap:wrap">
              <span style="font-size:13.5px;font-weight:600;color:var(--text-primary);overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:360px" title="${escapeHtml(displayTrack)}">
                ${escapeHtml(displayTrack)}
              </span>
              ${progressBadge}
            </div>
          </div>
          ${
            isCurrentlyConnected
              ? '<span class="status-badge live" style="padding:2px 8px;font-size:11px">Live Now</span>'
              : ''
          }
        </div>

        <div class="form-grid-2" style="background:var(--bg-canvas);padding:12px 14px;border-radius:8px;border:1px solid var(--border-subtle)">
          <div>
            <div style="font-size:11px;color:var(--text-muted);display:flex;align-items:center;justify-content:space-between">
              <span>LOCATION &amp; NETWORK</span>
              <span class="mount-tag" style="font-size:10px;padding:1px 5px">${escapeHtml(geo.source || 'GeoIP')}</span>
            </div>
            <div style="font-weight:600;margin-top:2px;display:flex;align-items:center;gap:6px">${renderCountryFlag(geo.countryCode, geo.countryName, 18)} <span>${escapeHtml(geo.hasCity && geo.city && geo.city !== geo.countryName && !geo.city.startsWith('Unresolved') ? `${geo.city}, ${geo.countryName}` : `${geo.countryName || 'Unknown'}`)}</span></div>
            <div class="mono" style="font-size:11.5px;color:var(--text-secondary);margin-top:2px">Coords: ${geo.lat}, ${geo.lon} • TZ: ${escapeHtml(geo.timezone)}</div>
            ${geo.isp ? `<div style="font-size:11.5px;color:var(--accent-amber);margin-top:3px;font-weight:600">📡 ISP: ${escapeHtml(geo.isp)}</div>` : ''}
          </div>
          <div>
            <div style="font-size:11px;color:var(--text-muted)">${isMergedTag ? `COMBINED TAG STATS (${linkedIps.length} IPs)` : 'CUMULATIVE SQLITE STATS'}</div>
            <div class="mono" style="font-weight:600;margin-top:2px">${sum.session_count || 1} recorded session(s)</div>
            <div class="mono" style="font-size:11.5px;color:var(--accent-emerald);margin-top:2px">
              Total Listen Time: ${formatDurationHuman(sum.total_seconds || 0)} • Active Now: ${activeConnections.length}
            </div>
          </div>
        </div>

        <div style="display:flex;align-items:center;justify-content:space-between;margin-top:6px">
          <div style="font-size:12.5px;font-weight:600">${isMergedTag ? `Combined Sessions Across "${escapeHtml(currentName)}"` : 'Recorded Sessions &amp; Disconnect Tracks'}</div>
          <div class="mono" style="font-size:11px;color:var(--text-muted)">${sessions.length} recorded session${sessions.length === 1 ? '' : 's'}</div>
        </div>
        <div class="dossier-sessions-list" style="display:flex;flex-direction:column;gap:8px">
          ${
            sessions.length === 0
              ? `<div style="color:var(--text-muted);font-size:12px;padding:12px;background:var(--bg-canvas);border-radius:6px;border:1px solid var(--border-subtle);text-align:center">No stored sessions yet for this listener.</div>`
              : sessions
                  .map((s, idx) => {
                    const trackText = s.last_track || 'No track metadata recorded';
                    const trackLabel = s.is_active ? 'Listening to:' : 'Left during:';
                    const progSec = Number(s.last_track_progress_sec || 0);
                    const progPill = progSec > 0
                      ? `<span class="mono" style="font-size:11px;color:var(--accent-amber);background:hsla(28,95%,54%,0.14);padding:2px 7px;border-radius:3px;border:1px solid hsla(28,95%,54%,0.3);white-space:nowrap" title="Progress into song when session ended">at ${formatDurationClock(progSec)} (${formatDurationHuman(progSec)})</span>`
                      : '';
                    const sessionIpPill = isMergedTag && s.ip
                      ? `<span class="mono" style="font-size:10px;padding:1px 6px;border-radius:4px;background:var(--bg-surface-elevated);border:1px solid var(--border-subtle);color:var(--text-secondary)">${escapeHtml(s.ip)}</span>`
                      : '';

                    // Compute exact Join & Leave timestamps
                    const durSec = Math.max(0, Number(s.duration_seconds) || 0);
                    const lastTs = Number(s.last_seen) || 0;
                    const firstTs = Number(s.first_seen) || 0;
                    const joinTs = Number(s.joined_at) || ((lastTs > 0 && durSec > 0) ? Math.min(firstTs || lastTs, lastTs - durSec * 1000) : (firstTs || lastTs));
                    const leaveTs = s.is_active ? null : (Number(s.left_at) || lastTs);

                    const joinDate = joinTs ? new Date(joinTs) : null;
                    const leaveDate = leaveTs ? new Date(leaveTs) : null;
                    const fmtDayTime = d => d
                      ? `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`
                      : '--';
                    const fmtTimeOnly = d => d
                      ? d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })
                      : '--';
                    const sameCalendarDay = joinDate && leaveDate
                      && joinDate.getFullYear() === leaveDate.getFullYear()
                      && joinDate.getMonth() === leaveDate.getMonth()
                      && joinDate.getDate() === leaveDate.getDate();

                    const joinStr = fmtDayTime(joinDate);
                    const leaveStr = s.is_active
                      ? 'Live now'
                      : (sameCalendarDay ? fmtTimeOnly(leaveDate) : fmtDayTime(leaveDate));
                    const joinFullTitle = joinDate ? `Joined: ${joinDate.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}` : '';
                    const leaveFullTitle = s.is_active
                      ? 'Listener is currently connected'
                      : (leaveDate ? `Left: ${leaveDate.toLocaleString([], { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}` : '');

                    const cleanFirstTrack = (s.first_track || '').trim();
                    const showFirstTrack = Boolean(
                      cleanFirstTrack &&
                      cleanFirstTrack.toLowerCase() !== String(s.last_track || '').trim().toLowerCase() &&
                      cleanFirstTrack.length >= 3 &&
                      !cleanFirstTrack.startsWith('/')
                    );
                    const joinTrackRow = showFirstTrack
                      ? `<div style="display:flex;align-items:center;gap:6px;margin-top:4px;font-size:11.5px;flex-wrap:wrap" title="Track playing when listener joined: ${escapeHtml(cleanFirstTrack)}">
                           <span style="color:var(--accent-emerald);font-size:10px">●</span>
                           <span style="font-size:11px;font-weight:600;color:var(--accent-emerald)">Joined during:</span>
                           <span style="color:var(--text-secondary)">${escapeHtml(cleanFirstTrack)}</span>
                         </div>`
                      : '';

                    const isOverflow = idx >= 15;
                    return `
                  <div class="event-row dossier-session-row ${isOverflow ? 'dossier-session-overflow hidden' : ''}" style="padding:10px 14px;border-radius:6px;background:var(--bg-canvas);border:1px solid var(--border-subtle);display:flex;align-items:center;justify-content:space-between;gap:14px">
                    <div style="flex:1;min-width:0">
                      <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap">
                        <span style="font-weight:600">${escapeHtml(s.player)}</span>
                        <span style="font-size:11.5px;color:var(--text-muted)">(${escapeHtml(s.os)})</span>
                        ${sessionIpPill}
                        ${s.is_active ? '<span class="status-badge live" style="padding:1px 6px;font-size:10px">Active</span>' : ''}
                      </div>
                      ${joinTrackRow}
                      <div style="display:flex;align-items:center;gap:6px;margin-top:4px;font-size:12px;flex-wrap:wrap" title="${escapeHtml(trackText)}">
                        <span style="color:var(--accent-amber);font-size:12px">🎵</span>
                        <span style="font-size:11px;font-weight:600;color:var(--accent-amber)">${trackLabel}</span>
                        <span style="color:var(--text-primary);font-weight:500">${escapeHtml(trackText)}</span>
                        ${progPill}
                      </div>
                      <div class="mono" style="font-size:10.5px;color:var(--text-muted);margin-top:3px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${escapeHtml(s.user_agent)}">${escapeHtml(s.user_agent)}</div>
                    </div>
                    <div class="dossier-session-times mono">
                      <div class="dossier-session-dur">${formatDurationHuman(durSec)}</div>
                      <div class="dossier-time-line" title="${escapeHtml(joinFullTitle)}">
                        <span class="dossier-time-lbl in">In</span>
                        <span class="dossier-time-val">${escapeHtml(joinStr)}</span>
                      </div>
                      <div class="dossier-time-line" title="${escapeHtml(leaveFullTitle)}">
                        <span class="dossier-time-lbl ${s.is_active ? 'live' : 'out'}">${s.is_active ? 'Live' : 'Out'}</span>
                        <span class="dossier-time-val${s.is_active ? ' live' : ''}">${escapeHtml(leaveStr)}</span>
                      </div>
                    </div>
                  </div>
                `;
                  })
                  .join('')
          }
          ${
            sessions.length > 15
              ? `<div style="text-align:center;padding:4px 0">
                   <button type="button" id="dossierShowAllSessionsBtn" class="btn" style="font-size:11.5px;padding:6px 14px;background:var(--bg-canvas);border:1px solid var(--border-strong)">
                     Show all ${sessions.length} recorded sessions (${sessions.length - 15} more)
                   </button>
                 </div>`
              : ''
          }
        </div>
      `;

      content.querySelectorAll('.dossier-linked-ip-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          const targetIp = btn.getAttribute('data-linked-ip');
          if (targetIp && targetIp !== ip) {
            openIpInspector(targetIp);
          }
        });
      });

      content.querySelectorAll('.dossier-unlink-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const targetIp = btn.getAttribute('data-unlink-ip');
          if (!targetIp) return;
          btn.disabled = true;
          try {
            const unlinkRes = await fetch(`/api/ip/${encodeURIComponent(targetIp)}/unlink-tag`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
            });
            const unlinkData = await unlinkRes.json();
            if (unlinkData.ok) {
              showToast(`Unlinked ${targetIp} from "${currentName}" (won't re-link automatically)`);
              await fetchDashboard();
              const nextIp = linkedIps.find(x => x !== targetIp) || targetIp;
              openIpInspector(nextIp);
            }
          } catch (err) {
            console.error('Failed to unlink IP:', err);
            btn.disabled = false;
          }
        });
      });

      const showAllBtn = document.getElementById('dossierShowAllSessionsBtn');
      if (showAllBtn) {
        showAllBtn.addEventListener('click', () => {
          content.querySelectorAll('.dossier-session-overflow').forEach(el => el.classList.remove('hidden'));
          showAllBtn.parentElement?.remove();
        });
      }

      const nameInput = document.getElementById('ipFriendlyNameInput');
      if (nameInput) {
        setTimeout(() => {
          nameInput.focus();
          nameInput.select();
        }, 40);
      }

      document.getElementById('modalToggleBotBtn')?.addEventListener('click', async () => {
        const nextState = !isBot;
        const botRes = await fetch(`/api/ip/${encodeURIComponent(ip)}/bot`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ isBot: nextState }),
        });
        const botData = await botRes.json();
        if (botData.ok) {
          showToast(nextState ? `Flagged ${ip} as Bot / Ripper` : `Removed Bot flag from ${ip} (permanently allowlisted from auto-detection)`);
          await fetchDashboard();
          openIpInspector(ip);
        }
      });

      document.getElementById('ipAliasForm')?.addEventListener('submit', async e => {
        e.preventDefault();
        const newName = (document.getElementById('ipFriendlyNameInput')?.value || '').trim();
        const saveRes = await fetch(`/api/ip/${encodeURIComponent(ip)}/alias`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ friendlyName: newName }),
        });
        const saveData = await saveRes.json();
        if (saveData.ok) {
          const autoCount = Array.isArray(saveData.autoLinked) ? saveData.autoLinked.length : 0;
          const autoSuffix = autoCount > 0 ? ` • ⚡ Auto-linked ${autoCount} rotated IP${autoCount === 1 ? '' : 's'}` : '';
          showToast(newName ? `Named ${ip} "${newName}"${autoSuffix}` : `Cleared friendly name for ${ip}`);
          await fetchDashboard();
          openIpInspector(ip);
        }
      });

      document.getElementById('markAsMeBtn')?.addEventListener('click', async () => {
        const saveRes = await fetch(`/api/ip/${encodeURIComponent(ip)}/alias`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ friendlyName: 'Me' }),
        });
        const saveData = await saveRes.json();
        if (saveData.ok) {
          showToast(`Marked ${ip} as "Me" (Station Admin - Ignored in Track Drop-Outs)`);
          title.textContent = `Me (${ip})`;
          await fetchDashboard();
          openIpInspector(ip);
        }
      });

      document.getElementById('clearIpAliasBtn')?.addEventListener('click', async () => {
        await fetch(`/api/ip/${encodeURIComponent(ip)}/alias`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ friendlyName: '' }),
        });
        showToast(`Cleared friendly name for ${ip}`);
        await fetchDashboard();
        openIpInspector(ip);
      });
    } catch (err) {
      const isTimeout = err.name === 'AbortError' || err.message.includes('abort');
      const msg = isTimeout
        ? 'Dossier query timed out. The server or network is slow to respond.'
        : escapeHtml(err.message);
      content.innerHTML = `
        <div style="padding:16px;background:var(--bg-elevated);border-radius:8px;border:1px solid hsla(355,84%,60%,0.3)">
          <div style="color:var(--accent-crimson);font-weight:600">Error loading dossier: ${msg}</div>
          <button type="button" class="btn btn-primary" style="margin-top:12px" id="retryCatchDossierBtn">Retry</button>
        </div>
      `;
      document.getElementById('retryCatchDossierBtn')?.addEventListener('click', () => openIpInspector(ip));
    }
  }

  // Open Ignored Downtime & Test Stream Placeholders Modal
  async function openIgnoredTracksModal() {
    const backdrop = document.getElementById('ignoredTracksModalBackdrop');
    const tbody = document.getElementById('ignoredTracksTableBody');
    if (!backdrop || !tbody) return;

    backdrop.classList.remove('hidden');
    tbody.innerHTML = '<tr><td colspan="3" style="padding:14px;text-align:center;color:var(--text-secondary)">Loading excluded titles...</td></tr>';

    try {
      const res = await fetch('/api/detractor-songs/ignored');
      const data = await res.json();
      const list = data.ignoredTracks || [];

      if (list.length === 0) {
        tbody.innerHTML = '<tr><td colspan="3" style="padding:14px;text-align:center;color:var(--text-muted)">No excluded titles. All track titles are active in detractor analysis.</td></tr>';
        return;
      }

      tbody.innerHTML = list.map(item => `
        <tr style="border-bottom:1px solid var(--border-subtle)">
          <td style="padding:8px 10px;font-weight:600;color:var(--text-primary)">
            ${escapeHtml(item.track)}
          </td>
          <td style="padding:8px 10px;color:var(--text-secondary);font-size:11.5px">
            ${escapeHtml(item.reason || 'Downtime / Test stream placeholder')}
          </td>
          <td style="padding:8px 10px;text-align:right">
            <button type="button" class="btn unignore-track-btn" data-track="${escapeHtml(item.track)}" style="padding:3px 8px;font-size:11px" title="Restore this title to detractor analysis">
              Restore
            </button>
          </td>
        </tr>
      `).join('');

      tbody.querySelectorAll('.unignore-track-btn').forEach(btn => {
        btn.addEventListener('click', async () => {
          const track = btn.getAttribute('data-track');
          if (!track) return;
          try {
            btn.disabled = true;
            btn.textContent = 'Restoring...';
            const unres = await fetch('/api/detractor-songs/unignore', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ track }),
            });
            const undata = await unres.json();
            if (undata.ok) {
              showToast(`Restored "${track}" to detractor analysis`);
              await openIgnoredTracksModal();
              await fetchDashboard();
            } else {
              showToast(undata.error || 'Failed to restore track', 'error');
              btn.disabled = false;
              btn.textContent = 'Restore';
            }
          } catch (err) {
            console.error('Error restoring track:', err);
            showToast('Error restoring track', 'error');
            btn.disabled = false;
            btn.textContent = 'Restore';
          }
        });
      });
    } catch (err) {
      console.error('Error loading ignored detractor tracks:', err);
      tbody.innerHTML = `<tr><td colspan="3" style="padding:14px;text-align:center;color:var(--accent-crimson)">Failed to load excluded titles: ${escapeHtml(err.message)}</td></tr>`;
    }
  }

  // Event Listeners Setup
  function setupInteractions() {
    // Map View Tabs ('europe' | 'romania' | 'world')
    ['mapViewEuropeBtn', 'mapViewRomaniaBtn', 'mapViewWorldBtn'].forEach(btnId => {
      document.getElementById(btnId)?.addEventListener('click', e => {
        const mode = e.currentTarget.getAttribute('data-map-view') || 'europe';
        mapViewMode = mode;
        ['mapViewEuropeBtn', 'mapViewRomaniaBtn', 'mapViewWorldBtn'].forEach(id => {
          document.getElementById(id)?.classList.toggle('active', id === btnId);
        });
        renderAll();
      });
    });

    // Audience Breakdown Scope Tabs
    document.querySelectorAll('#breakdownScopeTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const scope = btn.getAttribute('data-scope') || 'live';
        breakdownScopeMode = scope;
        localStorage.setItem('ozonecast_breakdown_scope', scope);
        updateScopeBadges();
        renderKpiCards();
        if (dashboardState) {
          const activeBreakdowns = getActiveBreakdowns();
          renderGeoBreakdown(activeBreakdowns);
          renderRetentionAndEvents(activeBreakdowns.durationBuckets, dashboardState.recentEvents);
          renderDetractorSongs(activeBreakdowns.detractorSongs, activeBreakdowns.detractorSummary);
          renderDistributionList('playersDistList', activeBreakdowns.players, 'amber');
          renderDistributionList('categoriesDistList', activeBreakdowns.categories, 'cyan');
          renderDistributionList('platformsDistList', activeBreakdowns.platforms, 'emerald');

          const svgEl = document.getElementById('worldMapSvg');
          const tooltipEl = document.getElementById('mapTooltip');
          if (window.OzoneWorldMap && svgEl) {
            let mapLocations = [];
            if (scope === 'live') {
              mapLocations = (dashboardState.listeners || []).filter(l => !l.isBot);
            } else if (activeBreakdowns && activeBreakdowns.mapLocations) {
              mapLocations = activeBreakdowns.mapLocations.filter(l => !l.isBot);
            } else {
              mapLocations = [];
            }
            window.OzoneWorldMap.renderWorldMap(svgEl, tooltipEl, mapLocations, mapViewMode, ip => openIpInspector(ip));
          }
        }
        const scopeNames = {
          live: 'Live Active Connections',
          '24h': 'Past 24 Hours (SQLite)',
          '7d': 'Past 7 Days (SQLite)',
          all: 'All-Time Station History',
        };
        showToast(`Period scope switched to: ${scopeNames[scope] || scope}`);
      });
    });

    // Detractor Songs Scope Tabs
    document.querySelectorAll('#detractorScopeTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const scope = btn.getAttribute('data-scope') || 'past_24h';
        detractorScopeMode = scope;
        localStorage.setItem('ozonecast_detractor_scope', scope);
        const activeBreakdowns = getActiveBreakdowns();
        renderDetractorSongs(activeBreakdowns?.detractorSongs, activeBreakdowns?.detractorSummary);
        const scopeNames = {
          past_24h: 'Past 24 Hours',
          past_7d: 'Past 7 Days',
          all_time: 'All-Time Station History',
        };
        showToast(`Detractor songs scope: ${scopeNames[scope] || scope}`);
      });
    });

    // Time-of-Day Audience Profile Day of Week Tabs
    document.querySelectorAll('#timeOfDayDayTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const day = btn.getAttribute('data-day') || 'all';
        timeOfDayDayMode = day;
        localStorage.setItem('ozonecast_time_of_day_day', day);
        if (dashboardState) {
          renderTimeOfDayAndConnectedStats(dashboardState.timeOfDay, dashboardState.kpis);
        }
        const dayLabels = {
          all: 'All Week (7-Day Average)',
          weekdays: 'Weekdays (Mon–Fri Average)',
          weekend: 'Weekend (Sat–Sun Average)',
          mon: 'Monday Audience Schedule',
          tue: 'Tuesday Audience Schedule',
          wed: 'Wednesday Audience Schedule',
          thu: 'Thursday Audience Schedule',
          fri: 'Friday Audience Schedule',
          sat: 'Saturday Audience Schedule',
          sun: 'Sunday Audience Schedule',
        };
        showToast(`Audience schedule: ${dayLabels[day] || day}`);
      });
    });

    // Day of Week Mini Performance Strip click delegation
    document.getElementById('dayOfWeekOverviewStrip')?.addEventListener('click', e => {
      const card = e.target.closest('[data-select-day]');
      if (!card) return;
      const day = card.getAttribute('data-select-day');
      if (!day) return;
      timeOfDayDayMode = day;
      localStorage.setItem('ozonecast_time_of_day_day', day);
      if (dashboardState) {
        renderTimeOfDayAndConnectedStats(dashboardState.timeOfDay, dashboardState.kpis);
      }
      const dayLabels = {
        mon: 'Monday',
        tue: 'Tuesday',
        wed: 'Wednesday',
        thu: 'Thursday',
        fri: 'Friday',
        sat: 'Saturday',
        sun: 'Sunday',
      };
      showToast(`Showing hourly curve & dayparts for ${dayLabels[day] || day}`);
    });

    // Geo Breakdown Tabs
    document.getElementById('geoTabCountriesBtn')?.addEventListener('click', e => {
      geoTabMode = 'countries';
      e.currentTarget.classList.add('active');
      document.getElementById('geoTabCitiesBtn')?.classList.remove('active');
      const b = getActiveBreakdowns() || dashboardState?.breakdowns;
      if (b) renderGeoBreakdown(b);
    });
    document.getElementById('geoTabCitiesBtn')?.addEventListener('click', e => {
      geoTabMode = 'cities';
      e.currentTarget.classList.add('active');
      document.getElementById('geoTabCountriesBtn')?.classList.remove('active');
      const b = getActiveBreakdowns() || dashboardState?.breakdowns;
      if (b) renderGeoBreakdown(b);
    });

    // Historical Track Markers Toggle
    const showTracksCb = document.getElementById('historyShowTracksCheckbox');
    const showTracksWrap = document.getElementById('historyShowTracksWrap');
    if (showTracksCb) {
      showTracksCb.checked = showTracksSetting;
      if (showTracksWrap) showTracksWrap.classList.toggle('checked', showTracksSetting);
      showTracksCb.addEventListener('change', () => {
        showTracksSetting = showTracksCb.checked;
        localStorage.setItem('ozonecast_show_tracks', showTracksSetting ? '1' : '0');
        if (showTracksWrap) showTracksWrap.classList.toggle('checked', showTracksSetting);
        showToast(
          showTracksSetting
            ? '🎵 Showing track change markers on historical curve'
            : '🎵 Hidden track change markers on historical curve'
        );
        renderHistoryChart(currentHistoryData, currentTrackChanges);
      });
    }

    // Historical Range Tabs
    document.querySelectorAll('#historyRangeTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('#historyRangeTabs .seg-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        selectedRangeMinutes = parseInt(btn.getAttribute('data-range') || '60', 10);
        historyHoverIdx = null;

        const historyScopeBadge = document.getElementById('historyTimeScopeBadge');
        if (historyScopeBadge) {
          const rangeMap = {
            15: '⏱️ 15m Window',
            60: '⏱️ 1h Window',
            360: '⏱️ 6h Window',
            1440: '⏱️ 24h Window',
            10080: '📅 7d Window',
          };
          historyScopeBadge.textContent = rangeMap[selectedRangeMinutes] || `⏱️ ${selectedRangeMinutes}m Window`;
          historyScopeBadge.className = selectedRangeMinutes > 1440 ? 'time-bound-badge time-7d' : 'time-bound-badge time-24h';
        }

        fetchDashboard();
      });
    });

    // Historical Chart Hover Interaction
    const histCanvas = document.getElementById('historyChartCanvas');
    const histTooltip = document.getElementById('historyTooltip');

    function handleHistPointer(e) {
      if (!histCanvas || currentHistoryData.length === 0) return;
      const rect = histCanvas.getBoundingClientRect();
      const clientX = e.touches ? e.touches[0].clientX : e.clientX;
      const clientY = e.touches ? e.touches[0].clientY : e.clientY;
      const x = clientX - rect.left;
      const y = clientY - rect.top;

      const padLeft = 38;
      const padRight = 14;
      const plotW = rect.width - padLeft - padRight;

      if (x < padLeft - 10 || x > rect.width - padRight + 10 || y < 0 || y > rect.height) {
        handleHistLeave();
        return;
      }

      const frac = Math.max(0, Math.min(1, (x - padLeft) / Math.max(1, plotW)));
      const nearestIdx = Math.round(frac * (currentHistoryData.length - 1));

      if (historyHoverIdx !== nearestIdx) {
        historyHoverIdx = nearestIdx;
        renderHistoryChart(currentHistoryData);
      }
    }

    function handleHistLeave() {
      if (historyHoverIdx !== null) {
        historyHoverIdx = null;
        renderHistoryChart(currentHistoryData);
      }
      if (histTooltip) {
        histTooltip.classList.add('hidden');
      }
    }

    if (histCanvas) {
      histCanvas.addEventListener('mousemove', handleHistPointer);
      histCanvas.addEventListener('mouseleave', handleHistLeave);
      histCanvas.addEventListener('touchmove', handleHistPointer, { passive: true });
      histCanvas.addEventListener('touchend', handleHistLeave);
    }

    // Recent Spins vs Stay Cohorts vs Join/Leave Log Tabs
    document.getElementById('tabSpinsBtn')?.addEventListener('click', e => {
      rightMidTabMode = 'spins';
      e.currentTarget.classList.add('active');
      document.getElementById('tabRetentionBtn')?.classList.remove('active');
      document.getElementById('tabEventFeedBtn')?.classList.remove('active');
      document.getElementById('rightMidPanelTitle').textContent = 'Recent Spins Impact Ledger';
      document.getElementById('rightMidPanelSub').textContent = 'Latest tracks played with start → end listener impact';
      const retBadge = document.getElementById('retentionTimeScopeBadge');
      if (retBadge) {
        retBadge.className = overviewRotationRange === 10080 ? 'time-bound-badge time-7d' : 'time-bound-badge time-24h';
        retBadge.textContent = 'Spin Delta';
      }
      const b = getActiveBreakdowns() || dashboardState?.breakdowns;
      if (b && dashboardState) renderRetentionAndEvents(b.durationBuckets, dashboardState.recentEvents);
    });
    document.getElementById('tabRetentionBtn')?.addEventListener('click', e => {
      rightMidTabMode = 'retention';
      e.currentTarget.classList.add('active');
      document.getElementById('tabSpinsBtn')?.classList.remove('active');
      document.getElementById('tabEventFeedBtn')?.classList.remove('active');
      document.getElementById('rightMidPanelTitle').textContent = 'Listener Retention & Tune-In Duration';
      document.getElementById('rightMidPanelSub').textContent = 'Distribution of active listener loyalty cohorts';
      const b = getActiveBreakdowns() || dashboardState?.breakdowns;
      if (b && dashboardState) renderRetentionAndEvents(b.durationBuckets, dashboardState.recentEvents);
      updateScopeBadges();
    });
    document.getElementById('tabEventFeedBtn')?.addEventListener('click', e => {
      rightMidTabMode = 'events';
      e.currentTarget.classList.add('active');
      document.getElementById('tabSpinsBtn')?.classList.remove('active');
      document.getElementById('tabRetentionBtn')?.classList.remove('active');
      document.getElementById('rightMidPanelTitle').textContent = 'Real-Time Join / Leave Activity Log';
      document.getElementById('rightMidPanelSub').textContent = 'Audit trail of listener connections and disconnections (Last 24h)';
      const retBadge = document.getElementById('retentionTimeScopeBadge');
      if (retBadge) {
        retBadge.className = 'time-bound-badge time-24h';
        retBadge.textContent = '⏱️ Last 24h Log';
      }
      const b = getActiveBreakdowns() || dashboardState?.breakdowns;
      if (b && dashboardState) renderRetentionAndEvents(b.durationBuckets, dashboardState.recentEvents);
    });

    // Search & Category filter
    document.getElementById('clientSearchInput')?.addEventListener('input', e => {
      tableSearchQuery = e.target.value || '';
      renderClientsTable();
    });
    document.getElementById('categoryFilterSelect')?.addEventListener('change', e => {
      tableCategoryFilter = e.target.value || 'ALL';
      renderClientsTable();
    });
    document.getElementById('badgeFilterSelect')?.addEventListener('change', e => {
      tableBadgeFilter = e.target.value || 'ALL';
      renderClientsTable();
    });

    // Table sorting
    document.querySelectorAll('#clientsTable thead th[data-sort]').forEach(th => {
      th.addEventListener('click', () => {
        const field = th.getAttribute('data-sort');
        if (tableSortField === field) {
          tableSortAsc = !tableSortAsc;
        } else {
          tableSortField = field;
          tableSortAsc = field !== 'connectedSeconds';
        }
        renderClientsTable();
      });
    });

    // Table row actions delegation (Inspect IP, Copy IP, Kick Client, Mark/Unmark Bot)
    const handleTableRowAction = async e => {
      const inspectBtn = e.target.closest('[data-inspect-ip]');
      if (inspectBtn) {
        openIpInspector(inspectBtn.getAttribute('data-inspect-ip'));
        return;
      }

      const copyBtn = e.target.closest('[data-copy-ip]');
      if (copyBtn) {
        const ip = copyBtn.getAttribute('data-copy-ip');
        try {
          if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(ip);
          } else {
            const ta = document.createElement('textarea');
            ta.value = ip;
            ta.style.position = 'fixed';
            ta.style.opacity = '0';
            document.body.appendChild(ta);
            ta.focus();
            ta.select();
            document.execCommand('copy');
            ta.remove();
          }
          showToast(`Copied IP ${ip} to clipboard`);
        } catch (_) {
          showToast(`IP: ${ip}`);
        }
        return;
      }

      const botBtn = e.target.closest('[data-bot-ip]');
      if (botBtn) {
        const ip = botBtn.getAttribute('data-bot-ip');
        const currentState = botBtn.getAttribute('data-bot-state') === '1';
        const newState = !currentState;
        botBtn.disabled = true;
        botBtn.textContent = newState ? 'Marking...' : 'Unmarking...';
        try {
          const res = await fetch(`/api/ip/${encodeURIComponent(ip)}/bot`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ isBot: newState }),
          });
          const data = await res.json();
          if (data.ok) {
            showToast(newState ? `Flagged ${ip} as Bot / Ripper (excluded from Top 5)` : `Removed Bot flag from ${ip}`);
            await fetchDashboard();
          } else {
            showToast(`Error: ${data.error}`);
            botBtn.disabled = false;
            botBtn.textContent = currentState ? '🤖 Unmark Bot' : '🤖 Mark Bot';
          }
        } catch (err) {
          showToast(`Request failed: ${err.message}`);
          botBtn.disabled = false;
          botBtn.textContent = currentState ? '🤖 Unmark Bot' : '🤖 Mark Bot';
        }
        return;
      }

      const kickBtn = e.target.closest('[data-kick-id]');
      if (kickBtn) {
        const clientId = kickBtn.getAttribute('data-kick-id');
        const ip = kickBtn.getAttribute('data-kick-ip');
        const clientIdsAttr = kickBtn.getAttribute('data-client-ids');
        const clientIds = clientIdsAttr ? clientIdsAttr.split(',').filter(Boolean) : (clientId ? [clientId] : []);
        kickBtn.disabled = true;
        kickBtn.textContent = 'Kicking...';
        try {
          const res = await fetch('/api/kick', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ clientId, clientIds, ip }),
          });
          const data = await res.json();
          if (data.ok) {
            showToast(data.message || `Disconnected listener ${ip || clientId}`);
            fetchDashboard();
          } else {
            showToast(`Kick error: ${data.error}`);
            kickBtn.disabled = false;
            kickBtn.textContent = 'Kick';
          }
        } catch (err) {
          showToast(`Kick request failed: ${err.message}`);
          kickBtn.disabled = false;
          kickBtn.textContent = 'Kick';
        }
      }
    };

    document.getElementById('clientsTableBody')?.addEventListener('click', handleTableRowAction);

    const botsAccordion = document.getElementById('botsAccordion');
    if (botsAccordion) {
      botsAccordion.addEventListener('click', handleTableRowAction);
      // 'toggle' does not bubble, so listen on capture phase
      botsAccordion.addEventListener('toggle', e => {
        const details = e.target.closest('details[data-category-id]');
        if (!details) return;
        const catId = details.getAttribute('data-category-id');
        if (!catId) return;
        if (details.open) {
          expandedBotCategories.add(catId);
        } else {
          expandedBotCategories.delete(catId);
        }
        localStorage.setItem('ozonecast_expanded_bots', JSON.stringify(Array.from(expandedBotCategories)));
      }, true);
    }

    document.getElementById('botsExpandAllBtn')?.addEventListener('click', () => {
      document.querySelectorAll('#botsAccordion details.bot-category-group').forEach(d => {
        const catId = d.getAttribute('data-category-id');
        if (catId) expandedBotCategories.add(catId);
        d.open = true;
      });
      localStorage.setItem('ozonecast_expanded_bots', JSON.stringify(Array.from(expandedBotCategories)));
      showToast('Expanded all bot categories');
    });

    document.getElementById('botsCollapseAllBtn')?.addEventListener('click', () => {
      expandedBotCategories.clear();
      localStorage.setItem('ozonecast_expanded_bots', JSON.stringify([]));
      document.querySelectorAll('#botsAccordion details.bot-category-group').forEach(d => {
        d.open = false;
      });
      showToast('Collapsed all bot categories');
    });

    async function saveAndRunAutoBotScan() {
      const enabled = document.getElementById('autoBotEnabledToggle')?.checked !== false;
      const cloudProbesEnabled = document.getElementById('autoBotCloudProbesToggle')?.checked !== false;
      const minSessions = Math.max(3, Math.min(200, parseInt(document.getElementById('autoBotMinSessionsInput')?.value, 10) || 8));
      const maxAvgSec = Math.max(3, Math.min(120, parseInt(document.getElementById('autoBotMaxAvgSecInput')?.value, 10) || 15));
      const maxSessionSec = Math.max(10, Math.min(300, parseInt(document.getElementById('autoBotMaxSessionSecInput')?.value, 10) || 45));
      const btn = document.getElementById('runAutoBotScanBtn');
      const prevText = btn ? btn.textContent : '';
      if (btn) {
        btn.disabled = true;
        btn.textContent = 'Scanning...';
      }
      try {
        const res = await fetch('/api/bots/auto-detect', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ enabled, cloudProbesEnabled, minSessions, maxAvgSec, maxSessionSec }),
        });
        const data = await res.json();
        if (!data.ok) {
          showToast(data.error || 'Auto-bot scan failed');
          return;
        }
        const n = Number(data.flaggedCount) || 0;
        if (!enabled && !cloudProbesEnabled) {
          showToast('Automatic bot probe detection disabled');
        } else if (n > 0) {
          showToast(`Auto-bot scan: marked ${n} probe IP${n === 1 ? '' : 's'} as bots`);
        } else {
          showToast('Auto-bot rules saved — no new probes found');
        }
        await fetchDashboard();
      } catch (err) {
        showToast(`Auto-bot scan error: ${err.message}`);
      } finally {
        if (btn) {
          btn.disabled = false;
          btn.textContent = prevText || 'Save & Scan Now';
        }
      }
    }

    document.getElementById('runAutoBotScanBtn')?.addEventListener('click', saveAndRunAutoBotScan);
    document.getElementById('autoBotEnabledToggle')?.addEventListener('change', saveAndRunAutoBotScan);
    document.getElementById('autoBotCloudProbesToggle')?.addEventListener('change', saveAndRunAutoBotScan);

    // Theme Switcher (Auto based on time of day, Day / White, Dark)
    document.getElementById('themeSwitchGroup')?.addEventListener('click', e => {
      const btn = e.target.closest('.theme-btn');
      if (!btn) return;
      const mode = btn.getAttribute('data-theme-mode');
      if (mode) applyTheme(mode, true);
    });

    // Minute ticker to check if time of day changes in Auto theme mode
    setInterval(() => {
      if (themeMode === 'auto') {
        const currentEffective = document.documentElement.getAttribute('data-theme');
        const expected = resolveEffectiveTheme('auto');
        if (currentEffective !== expected) {
          applyTheme('auto', true);
        } else {
          const autoLabel = document.getElementById('themeAutoLabel');
          if (autoLabel) {
            autoLabel.textContent = `Auto (${isDaytime() ? 'Day' : 'Night'})`;
          }
        }
      }
    }, 60000);

    // Deduplicate Listeners toggle in table toolbar
    const dedupeCb = document.getElementById('dedupeListenersCheckbox');
    const dedupeWrap = document.getElementById('dedupeToggleWrap');
    if (dedupeCb) {
      dedupeCb.checked = dedupeListenersSetting;
      if (dedupeWrap) dedupeWrap.classList.toggle('checked', dedupeListenersSetting);
      dedupeCb.addEventListener('change', () => {
        dedupeListenersSetting = dedupeCb.checked;
        localStorage.setItem('ozonecast_dedupe_listeners', dedupeListenersSetting ? '1' : '0');
        if (dedupeWrap) dedupeWrap.classList.toggle('checked', dedupeListenersSetting);
        showToast(
          dedupeListenersSetting
            ? '✨ Grouping simultaneous connections (1 row per listener)'
            : '📡 Showing all raw Icecast client connections'
        );
        renderClientsTable();
      });
    }

    // Exclude Bots checkbox toggle in Connected Clients toolbar
    const excludeBotsCb = document.getElementById('excludeBotsCheckbox');
    const excludeBotsWrap = document.getElementById('excludeBotsWrap');
    if (excludeBotsCb) {
      excludeBotsCb.checked = excludeBotsSetting;
      if (excludeBotsWrap) excludeBotsWrap.classList.toggle('checked', excludeBotsSetting);
      excludeBotsCb.addEventListener('change', () => {
        excludeBotsSetting = excludeBotsCb.checked;
        localStorage.setItem('ozonecast_exclude_bots', excludeBotsSetting ? '1' : '0');
        if (excludeBotsWrap) excludeBotsWrap.classList.toggle('checked', excludeBotsSetting);
        showToast(
          excludeBotsSetting
            ? '🤖 Flagged bots hidden from connected clients table'
            : '👥 Flagged bots shown in connected clients table'
        );
        renderClientsTable();
      });
    }

    // Manual Refresh & Retry Live
    document.getElementById('manualRefreshBtn')?.addEventListener('click', async () => {
      showToast('Polling Icecast telemetry...');
      await fetch('/api/poll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
      await fetchDashboard();
    });
    document.getElementById('retryLiveBtn')?.addEventListener('click', async () => {
      showToast('Probing live.ozone.fm:8443...');
      await fetch('/api/poll', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ forceLive: true }) });
      await fetchDashboard();
    });

    // Returning Listeners Sort By quick selector
    document.getElementById('returningSortByQuickSelect')?.addEventListener('change', async e => {
      const val = e.target.value === 'sessions' ? 'sessions' : 'total_time';
      returningSortMode = val;
      localStorage.setItem('ozonecast_returning_sort', val);
      await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ returningSortBy: val }),
      });
      showToast(`Top Returning ranked by: ${val === 'sessions' ? 'Session Reconnects' : 'Total Listening Time'}`);
      await fetchDashboard();
    });

    // Returning Listeners Min Avg Duration quick selector
    document.getElementById('returningMinAvgQuickSelect')?.addEventListener('change', async e => {
      const minSec = Math.max(0, parseInt(e.target.value, 10) || 0);
      await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ returningMinAvgSec: minSec }),
      });
      showToast(`Top Returning filter updated: Min Avg ≥ ${formatDurationHuman(minSec)}`);
      await fetchDashboard();
    });

    // Poll interval selector
    document.getElementById('pollIntervalSelect')?.addEventListener('change', async e => {
      const sec = parseInt(e.target.value, 10) || 10;
      await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pollIntervalSec: sec }),
      });
      restartFrontendTimer(sec);
      showToast(`Polling interval updated to ${sec}s`);
    });

    // Helper: deduplicate raw listeners array by (IP + Player / User-Agent)
    function getDeduplicatedListeners(listeners) {
      const groupMap = new Map();
      for (const l of listeners || []) {
        const key = getListenerDeviceKey(l);
        if (!groupMap.has(key)) {
          groupMap.set(key, {
            ...l,
            streams: [l],
            allClientIds: [String(l.clientId)],
            connectionsFromIp: l.connectionsFromIp || 1,
          });
        } else {
          const group = groupMap.get(key);
          group.streams.push(l);
          group.allClientIds.push(String(l.clientId));
          if ((l.connectedSeconds || 0) > (group.connectedSeconds || 0)) {
            group.connectedSeconds = l.connectedSeconds;
            group.clientId = l.clientId;
            if (l.ua?.player && l.ua.player !== 'Audio Client') {
              group.ua = l.ua;
              group.userAgent = l.userAgent;
            }
          }
          group.connectionsFromIp = group.streams.length;
        }
      }
      return Array.from(groupMap.values());
    }

    // Export CSV & JSON
    document.getElementById('exportCsvBtn')?.addEventListener('click', () => {
      if (!dashboardState || !dashboardState.listeners) return;
      const headers = ['ClientID', 'IP', 'FriendlyName', 'CountryCode', 'Country', 'City', 'ConnectedSeconds', 'ActiveStreams', 'Player', 'Category', 'OS', 'Mount', 'UserAgent'];
      const lines = [headers.join(',')];
      let exportRows = dedupeListenersSetting ? getDeduplicatedListeners(dashboardState.listeners) : dashboardState.listeners;
      if (excludeBotsSetting) exportRows = exportRows.filter(r => !r.isBot);
      for (const l of exportRows) {
        const row = [
          l.clientId,
          l.ip,
          `"${(l.friendlyName || '').replace(/"/g, '""')}"`,
          l.geo?.countryCode || '',
          `"${(l.geo?.countryName || '').replace(/"/g, '""')}"`,
          `"${(l.geo?.city || '').replace(/"/g, '""')}"`,
          l.connectedSeconds,
          l.connectionsFromIp || (l.streams ? l.streams.length : 1),
          `"${(l.ua?.player || '').replace(/"/g, '""')}"`,
          `"${(l.ua?.category || '').replace(/"/g, '""')}"`,
          `"${(l.ua?.os || '').replace(/"/g, '""')}"`,
          l.mount || '/listen',
          `"${(l.userAgent || '').replace(/"/g, '""')}"`,
        ];
        lines.push(row.join(','));
      }
      downloadBlob(lines.join('\n'), `ozone-fm-listeners-${Date.now()}.csv`, 'text/csv');
    });

    document.getElementById('exportJsonBtn')?.addEventListener('click', () => {
      if (!dashboardState) return;
      downloadBlob(JSON.stringify(dashboardState, null, 2), `ozone-fm-telemetry-${Date.now()}.json`, 'application/json');
    });

    // Audio Stream Preview Player (Unified Desktop Sidebar + Topbar + Mobile Mini-Player)
    const audioEl = document.getElementById('liveStreamAudio');
    const playBtn = document.getElementById('toggleAudioBtn');
    const mobilePlayBtn = document.getElementById('mobilePlayBtn');
    const topbarPlayBtn = document.getElementById('topbarPlayBtn');
    const playSvg = document.getElementById('playIconSvg');
    const mobilePlaySvg = document.getElementById('mobilePlayIconSvg');
    const topbarPlaySvg = document.getElementById('topbarPlayIconSvg');

    function syncPlayState(isPlaying) {
      const pauseIcon = `<rect x="6" y="4" width="4" height="16"></rect><rect x="14" y="4" width="4" height="16"></rect>`;
      const playIcon = `<polygon points="6 4 20 12 6 20 6 4"></polygon>`;
      if (isPlaying) {
        playBtn?.classList.add('playing');
        mobilePlayBtn?.classList.add('playing');
        topbarPlayBtn?.classList.add('playing');
        if (playSvg) playSvg.innerHTML = pauseIcon;
        if (mobilePlaySvg) mobilePlaySvg.innerHTML = pauseIcon;
        if (topbarPlaySvg) topbarPlaySvg.innerHTML = pauseIcon;
        startVuAnimation();
      } else {
        playBtn?.classList.remove('playing');
        mobilePlayBtn?.classList.remove('playing');
        topbarPlayBtn?.classList.remove('playing');
        if (playSvg) playSvg.innerHTML = playIcon;
        if (mobilePlaySvg) mobilePlaySvg.innerHTML = playIcon;
        if (topbarPlaySvg) topbarPlaySvg.innerHTML = playIcon;
        stopVuAnimation();
      }
    }

    async function toggleAudioStream() {
      if (!audioEl) return;
      if (audioEl.paused) {
        const streamUrl = dashboardState?.stream?.listenUrl || 'https://live.ozone.fm:8443/listen';
        audioEl.src = streamUrl;
        try {
          await audioEl.play();
          syncPlayState(true);
          showToast(`Playing live stream: ${streamUrl}`);
        } catch (err) {
          showToast(`Stream monitor notice: Direct browser connection to ${streamUrl} requires network access to port 8443.`);
        }
      } else {
        audioEl.pause();
        audioEl.src = '';
        syncPlayState(false);
      }
    }

    playBtn?.addEventListener('click', toggleAudioStream);
    mobilePlayBtn?.addEventListener('click', toggleAudioStream);
    topbarPlayBtn?.addEventListener('click', toggleAudioStream);

    audioEl?.addEventListener('pause', () => syncPlayState(false));
    audioEl?.addEventListener('ended', () => syncPlayState(false));
    audioEl?.addEventListener('error', () => syncPlayState(false));

    // Settings Modal
    const settingsBackdrop = document.getElementById('settingsModalBackdrop');
    document.getElementById('openSettingsModalBtn')?.addEventListener('click', async () => {
      const res = await fetch('/api/config');
      const data = await res.json();
      if (data.ok && data.config) {
        document.getElementById('cfgBaseUrl').value = data.config.baseUrl || 'https://live.ozone.fm:8443';
        document.getElementById('cfgMount').value = data.config.mount || '/listen';
        document.getElementById('cfgUsername').value = data.config.username || 'admin';
        document.getElementById('cfgPassword').value = data.config.password || '';
        document.getElementById('cfgStationName').value = data.config.stationName || 'OZONE.FM';
        document.getElementById('cfgSourceMode').value = data.config.sourceMode || 'auto';
        document.getElementById('cfgMaxCapacity').value = data.config.maxListenersCapacity || 500;
        document.getElementById('cfgReturningMinAvgSec').value =
          Number.isFinite(Number(data.config.returningMinAvgSec)) ? Number(data.config.returningMinAvgSec) : 60;
        if (document.getElementById('cfgReturningSortBy')) {
          document.getElementById('cfgReturningSortBy').value = data.config.returningSortBy || 'total_time';
        }
        document.getElementById('cfgReturningExcludeBots').checked = data.config.returningExcludeBots !== false;
        document.getElementById('cfgRequireDashboardAuth').checked = data.config.requireDashboardAuth !== false;
        document.getElementById('cfgIgnoreTls').checked = data.config.ignoreTlsErrors !== false;
      }
      document.getElementById('testConnectionResultBox').style.display = 'none';
      settingsBackdrop.classList.remove('hidden');
    });

    const closeSettings = () => settingsBackdrop.classList.add('hidden');
    document.getElementById('closeSettingsModalBtn')?.addEventListener('click', closeSettings);
    document.getElementById('cancelSettingsBtn')?.addEventListener('click', closeSettings);

    document.getElementById('testConnectionBtn')?.addEventListener('click', async () => {
      const box = document.getElementById('testConnectionResultBox');
      box.style.display = 'block';
      box.style.background = 'var(--bg-canvas)';
      box.style.color = 'var(--text-secondary)';
      box.textContent = 'Testing connection to Icecast endpoint...';

      const payload = {
        baseUrl: document.getElementById('cfgBaseUrl').value,
        mount: document.getElementById('cfgMount').value,
        username: document.getElementById('cfgUsername').value,
        password: document.getElementById('cfgPassword').value,
        ignoreTlsErrors: document.getElementById('cfgIgnoreTls').checked,
      };

      const res = await fetch('/api/test-connection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (data.ok) {
        box.style.background = 'var(--accent-emerald-soft)';
        box.style.color = 'var(--accent-emerald)';
        box.textContent = `Connected in ${data.latencyMs}ms! Parsed ${data.listenerCount} active listeners (${data.format}) from ${data.endpointUsed}.`;
      } else {
        box.style.background = 'var(--accent-crimson-soft)';
        box.style.color = 'var(--accent-crimson)';
        box.textContent = `Connection failed (${data.latencyMs}ms): ${data.error}`;
      }
    });

    document.getElementById('settingsForm')?.addEventListener('submit', async e => {
      e.preventDefault();
      const minAvgRaw = parseInt(document.getElementById('cfgReturningMinAvgSec').value, 10);
      const payload = {
        baseUrl: document.getElementById('cfgBaseUrl').value,
        mount: document.getElementById('cfgMount').value,
        username: document.getElementById('cfgUsername').value,
        password: document.getElementById('cfgPassword').value,
        stationName: document.getElementById('cfgStationName').value,
        sourceMode: document.getElementById('cfgSourceMode').value,
        maxListenersCapacity: parseInt(document.getElementById('cfgMaxCapacity').value, 10) || 500,
        returningMinAvgSec: Number.isFinite(minAvgRaw) ? Math.max(0, minAvgRaw) : 60,
        returningSortBy: document.getElementById('cfgReturningSortBy')?.value || 'total_time',
        returningExcludeBots: document.getElementById('cfgReturningExcludeBots').checked,
        requireDashboardAuth: document.getElementById('cfgRequireDashboardAuth').checked,
        ignoreTlsErrors: document.getElementById('cfgIgnoreTls').checked,
      };
      await fetch('/api/config', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      closeSettings();
      showToast('Configuration saved');
      await fetchDashboard();
    });

    // External Insights REST API (/api/v1) Modal
    const apiBackdrop = document.getElementById('apiModalBackdrop');
    const apiKeyInput = document.getElementById('apiKeyInput');
    const apiCurlPreview = document.getElementById('apiCurlPreview');
    const apiLiveTestOutput = document.getElementById('apiLiveTestOutput');
    const apiEndpointsList = document.getElementById('apiEndpointsList');
    const apiEnabledToggle = document.getElementById('apiEnabledToggle');
    const apiEnabledLabel = document.getElementById('apiEnabledLabel');
    const apiKeyEnvBadge = document.getElementById('apiKeyEnvBadge');
    const regenerateApiKeyBtn = document.getElementById('regenerateApiKeyBtn');
    let currentApiKey = '';
    let apiKeyVisible = false;

    async function copyTextSafe(text) {
      if (navigator.clipboard && window.isSecureContext) {
        try {
          await navigator.clipboard.writeText(text);
          return true;
        } catch (_) {}
      }
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
      } catch (_) {
        return false;
      }
    }

    const API_V1_CATALOG = [
      { path: '/api/v1/summary?range=24h', label: 'All-in-One Digest', desc: 'Live count, track, 24h/7d listeners, connections, drop-ins/outs, rotation score, top recs, songs, countries & players' },
      { path: '/api/v1/live', label: 'Live Stream & Listeners', desc: 'Current track, bitrate, human/bot counts, and deduplicated active listeners with tags, geo & players' },
      { path: '/api/v1/overview?range=24h', label: 'Overview Intelligence', desc: 'Audience Volume & Flow pulse, period deltas, flowSeries, Promote vs. Cut songs/artists, dayparts & spins' },
      { path: '/api/v1/origin?range=7d', label: 'Origin & Markets', desc: 'Home vs. International TLH, stickiest/highest-bounce markets, regional clocks, top countries & cities' },
      { path: '/api/v1/players?range=7d', label: 'Granular Players', desc: 'Listening contexts, access channels, top players, device models, raw User-Agents, top IPs & Cloud/DC share' },
      { path: '/api/v1/detractors?range=24h&limit=20', label: 'Detractor Songs', desc: 'Tune-out song leaderboard, summary KPIs & ignored placeholder titles' },
      { path: '/api/v1/schedule?day=all', label: 'Time-of-Day Schedule', desc: '24-hour audience curve & dayparts (all, weekdays, weekend, mon..sun)' },
      { path: '/api/v1/history?range=24h', label: 'Time-Series History', desc: 'Listener count snapshots & track changes for Grafana or custom charts' },
      { path: '/api/v1/listeners/top?range=7d', label: 'Top Listeners & Retention', desc: 'Top 10 listener habits, Top returning listeners & 24h new listener retention' },
      { path: '/api/v1/listeners/<ip>', label: 'Listener Dossier', desc: 'Merged tag IPs, geo/ISP, live state & session history with joined_at / left_at timestamps', samplePath: '/api/v1/listeners/86.126.145.50' },
      { path: '/api/v1/bots?range=24h', label: 'Bots & Exclusion Rules', desc: 'Detected bots/rippers grouped by category & custom bot User-Agent rules' },
    ];

    function renderApiModalState() {
      const origin = window.location.origin;
      const shownKey = apiKeyVisible ? currentApiKey : (currentApiKey ? `${currentApiKey.slice(0, 7)}••••••••••••${currentApiKey.slice(-4)}` : '—');
      if (apiKeyInput) {
        apiKeyInput.type = apiKeyVisible ? 'text' : 'password';
        apiKeyInput.value = currentApiKey || '';
      }
      const visBtn = document.getElementById('toggleApiKeyVisBtn');
      if (visBtn) visBtn.textContent = apiKeyVisible ? 'Hide' : 'Show';

      if (apiCurlPreview) {
        apiCurlPreview.textContent = `curl -sS -H "X-API-Key: ${shownKey}" \\\n  "${origin}/api/v1/summary?range=24h"`;
      }

      if (apiEnabledLabel && apiEnabledToggle) {
        apiEnabledLabel.textContent = apiEnabledToggle.checked ? 'API Active' : 'API Disabled';
      }

      if (apiEndpointsList) {
        apiEndpointsList.innerHTML = API_V1_CATALOG.map((ep, idx) => `
          <div class="api-ep-row">
            <div class="api-ep-main">
              <div class="api-ep-top">
                <span class="api-method-badge mono">GET</span>
                <code class="api-ep-path mono">${escapeHtml(ep.path)}</code>
                <span class="api-ep-label">${escapeHtml(ep.label)}</span>
              </div>
              <div class="api-ep-desc">${escapeHtml(ep.desc)}</div>
            </div>
            <div class="api-ep-actions">
              <button type="button" class="btn api-sm-btn api-copy-ep-btn" data-ep-idx="${idx}" title="Copy full URL with ?apiKey= parameter">Copy URL</button>
            </div>
          </div>
        `).join('');

        apiEndpointsList.querySelectorAll('.api-copy-ep-btn').forEach(btn => {
          btn.addEventListener('click', async () => {
            const idx = Number(btn.getAttribute('data-ep-idx'));
            const ep = API_V1_CATALOG[idx];
            if (!ep) return;
            const targetPath = ep.samplePath || ep.path;
            const sep = targetPath.includes('?') ? '&' : '?';
            const fullUrl = `${window.location.origin}${targetPath}${currentApiKey ? `${sep}apiKey=${encodeURIComponent(currentApiKey)}` : ''}`;
            const ok = await copyTextSafe(fullUrl);
            showToast(ok ? `Copied ${ep.label} URL` : 'Copy failed — select manually');
          });
        });
      }
    }

    async function openApiModal() {
      if (!apiBackdrop) return;
      apiLiveTestOutput?.classList.add('hidden');
      apiKeyVisible = false;
      try {
        const res = await fetch('/api/config');
        const data = await res.json();
        if (data.ok && data.config) {
          currentApiKey = data.config.apiKey || '';
          if (apiEnabledToggle) apiEnabledToggle.checked = data.config.apiEnabled !== false;
          const pinnedByEnv = Boolean(data.apiKeyManagedByEnv);
          apiKeyEnvBadge?.classList.toggle('hidden', !pinnedByEnv);
          if (regenerateApiKeyBtn) regenerateApiKeyBtn.disabled = pinnedByEnv;
        }
      } catch (err) {
        console.error('Failed to load API config:', err);
      }
      renderApiModalState();
      apiBackdrop.classList.remove('hidden');
    }

    const closeApiModal = () => apiBackdrop?.classList.add('hidden');
    document.getElementById('openApiModalBtn')?.addEventListener('click', openApiModal);
    document.getElementById('closeApiModalBtn')?.addEventListener('click', closeApiModal);
    document.getElementById('closeApiModalFooterBtn')?.addEventListener('click', closeApiModal);
    apiBackdrop?.addEventListener('click', e => {
      if (e.target === apiBackdrop) closeApiModal();
    });

    document.getElementById('toggleApiKeyVisBtn')?.addEventListener('click', () => {
      apiKeyVisible = !apiKeyVisible;
      renderApiModalState();
    });

    document.getElementById('copyApiKeyBtn')?.addEventListener('click', async () => {
      if (!currentApiKey) return;
      const ok = await copyTextSafe(currentApiKey);
      showToast(ok ? 'API Key copied to clipboard' : 'Copy failed — click Show to copy manually');
    });

    document.getElementById('copyApiCurlBtn')?.addEventListener('click', async () => {
      const origin = window.location.origin;
      const cmd = `curl -sS -H "X-API-Key: ${currentApiKey}" "${origin}/api/v1/summary?range=24h"`;
      const ok = await copyTextSafe(cmd);
      showToast(ok ? 'curl command copied to clipboard' : 'Copy failed');
    });

    regenerateApiKeyBtn?.addEventListener('click', async () => {
      if (!confirm('Generate a brand-new API key? Any external tools using the old key will stop authenticating until updated.')) {
        return;
      }
      try {
        const res = await fetch('/api/config/regenerate-api-key', { method: 'POST' });
        const data = await res.json();
        if (!data.ok) {
          showToast(data.error || 'Could not rotate API key');
          return;
        }
        currentApiKey = data.apiKey;
        apiKeyVisible = true;
        renderApiModalState();
        showToast('New read-only API key generated');
      } catch (_) {
        showToast('Failed to rotate API key');
      }
    });

    apiEnabledToggle?.addEventListener('change', async () => {
      const nextEnabled = apiEnabledToggle.checked;
      renderApiModalState();
      try {
        const res = await fetch('/api/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ apiEnabled: nextEnabled }),
        });
        const data = await res.json();
        if (data.ok) {
          showToast(nextEnabled ? 'External Insights API enabled' : 'External Insights API disabled');
        }
      } catch (_) {
        showToast('Failed to update API status');
      }
    });

    document.getElementById('testApiSummaryBtn')?.addEventListener('click', async () => {
      if (!apiLiveTestOutput) return;
      apiLiveTestOutput.classList.remove('hidden');
      apiLiveTestOutput.textContent = 'Requesting GET /api/v1/summary?range=24h ...';
      try {
        const t0 = performance.now();
        const res = await fetch('/api/v1/summary?range=24h', {
          headers: currentApiKey ? { 'X-API-Key': currentApiKey } : {},
        });
        const ms = Math.round(performance.now() - t0);
        const json = await res.json();
        apiLiveTestOutput.textContent = `// HTTP ${res.status} (${ms}ms)\n${JSON.stringify(json, null, 2)}`;
      } catch (err) {
        apiLiveTestOutput.textContent = `Error: ${err.message}`;
      }
    });

    // Import XSL Modal
    const importBackdrop = document.getElementById('importModalBackdrop');
    const openImport = () => {
      document.getElementById('importErrorMsg').textContent = '';
      importBackdrop.classList.remove('hidden');
    };
    document.getElementById('openImportModalBtn')?.addEventListener('click', openImport);
    document.getElementById('pasteXslQuickBtn')?.addEventListener('click', openImport);
    document.getElementById('closeImportModalBtn')?.addEventListener('click', () => importBackdrop.classList.add('hidden'));
    document.getElementById('cancelImportBtn')?.addEventListener('click', () => importBackdrop.classList.add('hidden'));

    document.getElementById('loadSampleXslBtn')?.addEventListener('click', () => {
      document.getElementById('importPayloadTextarea').value = `<div class="roundbox">
  <div class="mounthead"><h3 class="mount">Mountpoint /listen</h3></div>
  <div class="mountcont">
    <table class="yellowkeys">
      <thead>
        <tr><th>IP</th><th>Sec. connected</th><th>User Agent</th><th>Action</th></tr>
      </thead>
      <tbody>
        <tr><td>86.120.140.22</td><td>4215</td><td>VLC/3.0.21 LibVLC/3.0.21</td><td><a href="killclient.xsl?mount=/listen&amp;id=901">Kick</a></td></tr>
        <tr><td>82.132.219.44</td><td>1980</td><td>AppleCoreMedia/1.0.0.21F90 (iPhone; U; CPU OS 17_5_1 like Mac OS X)</td><td><a href="killclient.xsl?mount=/listen&amp;id=902">Kick</a></td></tr>
        <tr><td>91.198.174.192</td><td>845</td><td>Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36</td><td><a href="killclient.xsl?mount=/listen&amp;id=903">Kick</a></td></tr>
        <tr><td>188.25.102.61</td><td>3110</td><td>foobar2000/2.1.5</td><td><a href="killclient.xsl?mount=/listen&amp;id=904">Kick</a></td></tr>
        <tr><td>212.58.244.23</td><td>5420</td><td>Sonos/79.1-53290 (ZP120)</td><td><a href="killclient.xsl?mount=/listen&amp;id=905">Kick</a></td></tr>
        <tr><td>145.239.88.14</td><td>612</td><td>TuneIn Radio/34.2 (Android 14; Pixel 8 Pro; ExoPlayerLib/2.19.1)</td><td><a href="killclient.xsl?mount=/listen&amp;id=906">Kick</a></td></tr>
      </tbody>
    </table>
  </div>
</div>`;
    });

    document.getElementById('submitImportBtn')?.addEventListener('click', async () => {
      const payload = document.getElementById('importPayloadTextarea').value;
      const errEl = document.getElementById('importErrorMsg');
      errEl.textContent = '';

      const res = await fetch('/api/import-snapshot', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ payload }),
      });
      const data = await res.json();
      if (!data.ok) {
        errEl.textContent = data.error || 'Import failed';
        return;
      }
      importBackdrop.classList.add('hidden');
      showToast(`Parsed ${data.importedCount} listeners from ${data.format.toUpperCase()} snapshot!`);
      await fetchDashboard();
    });

    // IP Dossier Modal Close
    const ipBackdrop = document.getElementById('ipModalBackdrop');
    document.getElementById('closeIpModalBtn')?.addEventListener('click', () => ipBackdrop.classList.add('hidden'));
    document.getElementById('closeIpModalFooterBtn')?.addEventListener('click', () => ipBackdrop.classList.add('hidden'));

    // Ignored / Downtime Stream Placeholders Modal
    const ignoredBackdrop = document.getElementById('ignoredTracksModalBackdrop');
    document.getElementById('manageIgnoredTracksBtn')?.addEventListener('click', openIgnoredTracksModal);
    document.getElementById('closeIgnoredTracksModalBtn')?.addEventListener('click', () => ignoredBackdrop?.classList.add('hidden'));
    document.getElementById('closeIgnoredTracksModalFooterBtn')?.addEventListener('click', () => ignoredBackdrop?.classList.add('hidden'));

    ignoredBackdrop?.addEventListener('click', (e) => {
      if (e.target === ignoredBackdrop) {
        ignoredBackdrop.classList.add('hidden');
      }
    });

    document.getElementById('addIgnoredTrackForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const trackInput = document.getElementById('newIgnoredTrackInput');
      const reasonInput = document.getElementById('newIgnoredReasonInput');
      const track = (trackInput?.value || '').trim();
      const reason = (reasonInput?.value || 'User excluded downtime / test placeholder').trim();
      if (!track) return;

      try {
        const res = await fetch('/api/detractor-songs/ignore', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ track, reason }),
        });
        const data = await res.json();
        if (data.ok) {
          showToast(`Excluded "${track}" from detractor statistics`);
          if (trackInput) trackInput.value = '';
          if (reasonInput) reasonInput.value = '';
          await openIgnoredTracksModal();
          await fetchDashboard();
        } else {
          showToast(data.error || 'Failed to exclude track', 'error');
        }
      } catch (err) {
        console.error('Error adding ignored track:', err);
        showToast('Error excluding track', 'error');
      }
    });

    document.querySelectorAll('#radarMetricTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        radarMetricMode = btn.getAttribute('data-radar-mode') || 'both';
        document.querySelectorAll('#radarMetricTabs .seg-btn').forEach(b => {
          b.classList.toggle('active', b === btn);
        });
        if (dashboardState?.timeOfDay) {
          renderTimeSlotsRadarChart(dashboardState.timeOfDay);
        }
      });
    });

    document.querySelectorAll('#radarTimeMetricTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        radarTimeMetricMode = btn.getAttribute('data-radar-time-mode') || 'both';
        document.querySelectorAll('#radarTimeMetricTabs .seg-btn').forEach(b => {
          b.classList.toggle('active', b === btn);
        });
        if (dashboardState?.timeOfDay) {
          renderListeningTimeRadarChart(dashboardState.timeOfDay);
        }
      });
    });

    document.querySelectorAll('#retentionScopeTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const scope = btn.getAttribute('data-retention-scope') || 'past_24h';
        currentRetentionScope = scope;
        document.querySelectorAll('#retentionScopeTabs .seg-btn').forEach(b => {
          b.classList.toggle('active', b === btn);
        });
        const badge = document.getElementById('retentionScopeBadge');
        if (badge) {
          const names = { past_24h: 'Past 24h', past_7d: 'Past 7d', all_time: 'All-Time' };
          badge.textContent = names[scope] || 'Past 24h';
          badge.className = `time-bound-badge ${scope === 'all_time' ? 'alltime' : (scope === 'past_7d' ? 'time-7d' : 'time-24h')}`;
        }
        const rangeMap = { past_24h: 1440, past_7d: 10080, all_time: 0 };
        try {
          const res = await fetch(`/api/listeners/retention?range=${rangeMap[scope] ?? 1440}`);
          if (res.ok) {
            const data = await res.json();
            if (data.retention) {
              renderListenerRetention(data.retention);
            }
          }
        } catch (err) {
          console.error('Error fetching listener retention:', err);
        }
      });
    });

    document.getElementById('retentionListenersList')?.addEventListener('click', e => {
      const btn = e.target.closest('.btn-dossier');
      if (btn) {
        const ip = btn.getAttribute('data-ip');
        if (ip) openIpInspector(ip);
      }
    });

    document.querySelectorAll('#habitScopeTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const scope = btn.getAttribute('data-habit-scope') || 'all_time';
        habitScopeMode = scope;
        localStorage.setItem('ozonecast_habit_scope', habitScopeMode);
        document.querySelectorAll('#habitScopeTabs .seg-btn').forEach(b => {
          b.classList.toggle('active', b === btn);
        });
        await fetchTopListenerHabits();
      });
    });

    document.getElementById('habitSortSelect')?.addEventListener('change', async e => {
      habitSortMode = e.target.value === 'sessions' ? 'sessions' : 'total_time';
      localStorage.setItem('ozonecast_habit_sort', habitSortMode);
      await fetchTopListenerHabits();
    });

    document.getElementById('topListenerHabitsList')?.addEventListener('click', e => {
      const btn = e.target.closest('[data-inspect-ip]');
      if (btn) {
        const ip = btn.getAttribute('data-inspect-ip');
        if (ip) openIpInspector(ip);
      }
    });

    document.querySelectorAll('#overviewRotationScopeTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const nextRange = Number(btn.getAttribute('data-ov-range')) === 10080 ? 10080 : 1440;
        overviewRotationRange = nextRange;
        localStorage.setItem('ozonecast_ov_rot_range', String(overviewRotationRange));
        document.querySelectorAll('#overviewRotationScopeTabs .seg-btn').forEach(b => {
          b.classList.toggle('active', b === btn);
        });
        await fetchOverviewRotation();
      });
    });

    document.querySelectorAll('#scorecardModeTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        scorecardGroupMode = btn.getAttribute('data-scorecard-mode') === 'artists' ? 'artists' : 'songs';
        localStorage.setItem('ozonecast_scorecard_mode', scorecardGroupMode);
        document.querySelectorAll('#scorecardModeTabs .seg-btn').forEach(b => {
          b.classList.toggle('active', b === btn);
        });
        if (dashboardState?.overviewRotation) {
          renderOverviewRotationCommandCenter(dashboardState.overviewRotation);
        }
      });
    });

    document.querySelectorAll('#originRotationScopeTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const raw = Number(btn.getAttribute('data-org-range'));
        originRotationRange = [0, 1440, 10080].includes(raw) ? raw : 10080;
        localStorage.setItem('ozonecast_origin_rot_range', String(originRotationRange));
        document.querySelectorAll('#originRotationScopeTabs .seg-btn').forEach(b => {
          b.classList.toggle('active', b === btn);
        });
        await fetchOriginRotation();
      });
    });

    document.querySelectorAll('#originMatrixModeTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        originMatrixMode = btn.getAttribute('data-org-matrix') === 'cities' ? 'cities' : 'countries';
        localStorage.setItem('ozonecast_origin_matrix_mode', originMatrixMode);
        document.querySelectorAll('#originMatrixModeTabs .seg-btn').forEach(b => {
          b.classList.toggle('active', b === btn);
        });
        if (dashboardState?.originRotation) {
          renderOriginRotationIntelligence(dashboardState.originRotation);
        }
      });
    });

    document.querySelectorAll('#playersIntelScopeTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', async () => {
        const raw = Number(btn.getAttribute('data-plr-range'));
        playersIntelRange = [0, 1440, 10080].includes(raw) ? raw : 10080;
        localStorage.setItem('ozonecast_players_intel_range', String(playersIntelRange));
        document.querySelectorAll('#playersIntelScopeTabs .seg-btn').forEach(b => {
          b.classList.toggle('active', b === btn);
        });
        await fetchPlayersIntelligence();
      });
    });

    document.querySelectorAll('#playersExplorerTabs .seg-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        const nextTab = btn.getAttribute('data-plr-tab');
        playersExplorerTab = ['players', 'devices', 'signatures'].includes(nextTab) ? nextTab : 'players';
        localStorage.setItem('ozonecast_players_tab', playersExplorerTab);
        document.querySelectorAll('#playersExplorerTabs .seg-btn').forEach(b => {
          b.classList.toggle('active', b === btn);
        });
        if (dashboardState?.playerIntelligence) {
          renderPlayersExplorer(dashboardState.playerIntelligence);
        }
      });
    });

    document.getElementById('playersExplorerSearch')?.addEventListener('input', e => {
      playersSearchQuery = e.target.value || '';
      if (dashboardState?.playerIntelligence) {
        renderPlayersExplorer(dashboardState.playerIntelligence);
      }
    });

    // Global Hide Bots in Graphs toggle (synced across Overview, Origin, Time Slots, Players)
    const globalBotCb = document.getElementById('globalExcludeBotsCheckbox');
    const globalBotWrap = document.getElementById('globalExcludeBotsWrap');
    if (globalBotCb) {
      globalBotCb.checked = graphsExcludeBots;
      if (globalBotWrap) globalBotWrap.classList.toggle('checked', graphsExcludeBots);
      globalBotCb.addEventListener('change', async () => {
        graphsExcludeBots = Boolean(globalBotCb.checked);
        localStorage.setItem('ozonecast_graphs_exclude_bots', graphsExcludeBots ? '1' : '0');
        if (globalBotWrap) globalBotWrap.classList.toggle('checked', graphsExcludeBots);
        showToast(graphsExcludeBots ? '🤖 Bots excluded from all graphs' : '🤖 Showing bots in graphs');
        await fetchDashboard();
      });
    }

    // 1-click Exclude as Bot / Restore Bot User-Agent / Inspect IP / Flag IP delegation on Players Explorer
    document.getElementById('playersExplorerPanel')?.addEventListener('click', async e => {
      const inspectBtn = e.target.closest('[data-inspect-ip]');
      if (inspectBtn) {
        const ip = inspectBtn.getAttribute('data-inspect-ip');
        if (ip) openIpInspector(ip);
        return;
      }

      const flagIpBtn = e.target.closest('[data-flag-bot-ip]');
      if (flagIpBtn) {
        const ip = flagIpBtn.getAttribute('data-flag-bot-ip');
        const source = flagIpBtn.getAttribute('data-flag-bot-source') || 'Players Explorer';
        if (!ip) return;
        flagIpBtn.disabled = true;
        try {
          const res = await fetch(`/api/ip/${encodeURIComponent(ip)}/bot`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              isBot: true,
              reason: `Flagged as Bot from Players IP/ISP drilldown (${source})`,
            }),
          });
          const data = await res.json();
          if (data.ok) {
            showToast(`🤖 Flagged IP ${ip} as Bot / Ripper`);
            await fetchDashboard();
          } else {
            flagIpBtn.disabled = false;
          }
        } catch (err) {
          console.error('Failed to flag IP as bot:', err);
          flagIpBtn.disabled = false;
        }
        return;
      }

      const excludeBtn = e.target.closest('[data-exclude-bot-pattern]');
      if (excludeBtn) {
        const pattern = excludeBtn.getAttribute('data-exclude-bot-pattern');
        const matchType = excludeBtn.getAttribute('data-exclude-bot-type') || 'exact';
        const label = excludeBtn.getAttribute('data-exclude-bot-label') || pattern;
        if (!pattern) return;
        excludeBtn.disabled = true;
        try {
          const res = await fetch('/api/bots/user-agents', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              pattern,
              matchType,
              label,
              reason: 'Flagged as Bot from Players Explorer',
            }),
          });
          const data = await res.json();
          if (data.ok) {
            showToast(`🚫 Excluded "${label}" as Bot from all graphs`);
            await fetchDashboard();
          } else {
            excludeBtn.disabled = false;
          }
        } catch (err) {
          console.error('Failed to exclude bot UA:', err);
          excludeBtn.disabled = false;
        }
        return;
      }

      const restoreBtn = e.target.closest('[data-restore-bot-pattern]');
      if (restoreBtn) {
        const pattern = restoreBtn.getAttribute('data-restore-bot-pattern');
        if (!pattern) return;
        restoreBtn.disabled = true;
        try {
          const res = await fetch('/api/bots/user-agents', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ pattern }),
          });
          const data = await res.json();
          if (data.ok) {
            showToast(`Restored "${pattern}" to graphs`);
            await fetchDashboard();
          } else {
            restoreBtn.disabled = false;
          }
        } catch (err) {
          console.error('Failed to restore bot UA:', err);
          restoreBtn.disabled = false;
        }
      }
    });

    window.addEventListener('resize', () => {
      if (dashboardState) {
        renderHistoryChart(dashboardState.history, dashboardState.trackChanges);
        renderTimeOfDayAndConnectedStats(dashboardState.timeOfDay, dashboardState.kpis);
      }
    });
  }

  const VIEW_META = {
    overview: {
      title: 'Overview',
      subtitle: 'Program Director rotation scorecard, actionable clock recommendations & spin impact',
    },
    listeners: {
      title: 'Listeners',
      subtitle: 'Connected Icecast clients, retention monitor, Top 5 returning & Top 10 habit summary',
    },
    origin: {
      title: 'Origin',
      subtitle: 'Geo-targeted rotation intelligence, broadcast clocks by region, market scorecard & live map',
    },
    schedule: {
      title: 'Time Slots',
      subtitle: '24-hour audience profile, dayparts, and 7-day listening schedule',
    },
    detractors: {
      title: 'Top & Flop',
      subtitle: 'Detractor songs, tune-out drop-off leaderboard, and placeholder exclusions',
    },
    players: {
      title: 'Players',
      subtitle: 'Granular listening contexts, apps, hardware models, OS builds & raw User-Agent telemetry',
    },
    directories: {
      title: 'Radio Directories',
      subtitle: 'OZONE.fm live status, listeners, likes, favorites & stream health across OnlineRadioBox, TuneIn, RadioExpert & more',
    },
    bots: {
      title: 'Bots & Probes',
      subtitle: 'Detected automated crawlers, stream rippers, and monitoring probes',
    },
  };

  function setActiveNavView(viewKey) {
    const key = VIEW_META[viewKey] ? viewKey : 'overview';
    activeNavKey = key;

    // Desktop sidebar rail items
    document.querySelectorAll('#sideNav .side-nav-item').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-nav') === key);
    });

    // Mobile bottom navigation items
    document.querySelectorAll('#mobileBottomNav .mobile-tab-item').forEach(btn => {
      btn.classList.toggle('active', btn.getAttribute('data-nav') === key);
    });

    // If active view is a secondary view (Top & Flop, Players, Directories, Bots), highlight "More" tab
    const moreViews = ['detractors', 'players', 'directories', 'bots'];
    document.getElementById('mobileMoreTabBtn')?.classList.toggle('active', moreViews.includes(key));

    // Nav workspace views
    document.querySelectorAll('.nav-view').forEach(view => {
      view.classList.toggle('active', view.getAttribute('data-view') === key);
    });

    const titleEl = document.getElementById('activeViewTitle');
    const subEl = document.getElementById('activeViewSubtitle');
    if (titleEl) titleEl.textContent = VIEW_META[key].title;
    if (subEl) subEl.textContent = VIEW_META[key].subtitle;

    try {
      localStorage.setItem('ozonecast_active_view', key);
    } catch (_) {}

    if (window.location.hash !== `#${key}`) {
      history.replaceState(null, '', `#${key}`);
    }

    // On mobile screens, smoothly scroll to top when changing views
    if (window.innerWidth <= 768) {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }

    if (key === 'directories') {
      loadDirectoriesStatus(false);
    }

    // Render the newly visible tab immediately from cached dashboardState
    if (dashboardState) {
      requestAnimationFrame(() => {
        renderActiveNavView(key);
        if (key === 'origin' && window.worldMapInstance?.resize) {
          window.worldMapInstance.resize();
        }
      });
    }
  }

  function setupNavigation() {
    // Desktop Nav Items
    document.querySelectorAll('#sideNav .side-nav-item').forEach(btn => {
      btn.addEventListener('click', () => {
        setActiveNavView(btn.getAttribute('data-nav'));
      });
    });

    // Mobile Bottom Nav Items
    document.querySelectorAll('#mobileBottomNav .mobile-tab-item[data-nav]').forEach(btn => {
      btn.addEventListener('click', () => {
        setActiveNavView(btn.getAttribute('data-nav'));
      });
    });

    // Mobile "More" Bottom Sheet Controls
    const moreBackdrop = document.getElementById('mobileMoreBackdrop');
    const moreBtn = document.getElementById('mobileMoreTabBtn');
    const closeSheetBtn = document.getElementById('closeMobileSheetBtn');

    function openMobileMoreSheet() {
      moreBackdrop?.classList.remove('hidden');
      moreBtn?.setAttribute('aria-expanded', 'true');
    }

    function closeMobileMoreSheet() {
      moreBackdrop?.classList.add('hidden');
      moreBtn?.setAttribute('aria-expanded', 'false');
    }

    moreBtn?.addEventListener('click', openMobileMoreSheet);
    closeSheetBtn?.addEventListener('click', closeMobileMoreSheet);
    moreBackdrop?.addEventListener('click', e => {
      if (e.target === moreBackdrop) closeMobileMoreSheet();
    });

    // More Sheet Navigation Items
    document.querySelectorAll('#mobileMoreSheet [data-nav]').forEach(btn => {
      btn.addEventListener('click', () => {
        closeMobileMoreSheet();
        setActiveNavView(btn.getAttribute('data-nav'));
      });
    });

    // More Sheet Settings, API & Import Actions
    document.getElementById('mobileSheetSettingsBtn')?.addEventListener('click', () => {
      closeMobileMoreSheet();
      document.getElementById('openSettingsModalBtn')?.click();
    });

    document.getElementById('mobileSheetApiBtn')?.addEventListener('click', () => {
      closeMobileMoreSheet();
      document.getElementById('openApiModalBtn')?.click();
    });

    document.getElementById('mobileSheetImportBtn')?.addEventListener('click', () => {
      closeMobileMoreSheet();
      document.getElementById('openImportModalBtn')?.click();
    });

    // Mobile Mini-Player Track Tap to Overview
    document.getElementById('mobilePlayerMeta')?.addEventListener('click', () => {
      setActiveNavView('overview');
    });

    // In-Page Navigation Jumps
    document.querySelectorAll('[data-nav-jump]').forEach(btn => {
      btn.addEventListener('click', () => {
        setActiveNavView(btn.getAttribute('data-nav-jump'));
      });
    });

    document.getElementById('sidebarManageIgnoredBtn')?.addEventListener('click', () => {
      document.getElementById('manageIgnoredTracksBtn')?.click();
    });

    window.addEventListener('hashchange', () => {
      const hashKey = (window.location.hash || '').replace(/^#/, '');
      if (VIEW_META[hashKey]) setActiveNavView(hashKey);
    });

    const hashInit = (window.location.hash || '').replace(/^#/, '');
    let savedView = 'overview';
    try {
      savedView = localStorage.getItem('ozonecast_active_view') || 'overview';
    } catch (_) {}
    setActiveNavView(VIEW_META[hashInit] ? hashInit : savedView);
  }

  function startVuAnimation() {
    const containers = document.querySelectorAll('#vuMeterBars, #mobileVuMeterBars, #topbarVuMeterBars');
    containers.forEach(c => c.classList.add('active'));
    if (vuAnimationTimer) clearInterval(vuAnimationTimer);
    vuAnimationTimer = setInterval(() => {
      document.querySelectorAll('#vuMeterBars .vu-bar, #mobileVuMeterBars .vu-bar, #topbarVuMeterBars .vu-bar').forEach(b => {
        const h = Math.floor(4 + Math.random() * 14);
        b.style.height = `${h}px`;
      });
    }, 130);
  }

  function stopVuAnimation() {
    if (vuAnimationTimer) clearInterval(vuAnimationTimer);
    document.querySelectorAll('#vuMeterBars, #mobileVuMeterBars, #topbarVuMeterBars').forEach(c => {
      c.classList.remove('active');
    });
    document.querySelectorAll('#vuMeterBars .vu-bar, #mobileVuMeterBars .vu-bar, #topbarVuMeterBars .vu-bar').forEach(b => {
      b.style.height = '4px';
    });
  }

  function downloadBlob(content, filename, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  function restartFrontendTimer(intervalSec = 10) {
    if (frontendPollTimer) clearInterval(frontendPollTimer);
    frontendPollTimer = setInterval(() => {
      fetchDashboard();
    }, Math.max(3, intervalSec) * 1000);
  }

  // =========================================================================
  // Radio Directories View (OnlineRadioBox, TuneIn, RadioExpert, Radio-Browser, Streema)
  // =========================================================================
  let directoriesState = null;
  let directoriesLoading = false;

  function formatDirDeltaPill(delta, unit = '') {
    if (delta === null || delta === undefined || delta === 0) return '';
    const sign = delta > 0 ? '+' : '';
    const cls = delta > 0 ? 'up' : 'down';
    return `<span class="dir-delta-pill ${cls}" title="Change since previous snapshot">${sign}${delta}${unit}</span>`;
  }

  function formatDirSyncAge(ts) {
    if (!ts) return 'Not synced yet';
    const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (diffSec < 60) return 'Synced just now';
    const diffMin = Math.round(diffSec / 60);
    if (diffMin < 60) return `Synced ${diffMin}m ago`;
    const diffHr = Math.round(diffMin / 60);
    return `Synced ${diffHr}h ago`;
  }

  function renderDirectoryCard(dir) {
    const m = dir.metrics || {};
    const d = dir.deltas || {};
    const det = dir.details || {};
    const ic = dir.icecast || {};

    const statusClassMap = {
      online: 'online',
      reachable: 'online',
      linked: 'linked',
      warning: 'warning',
      error: 'error',
      disabled: 'disabled',
    };
    const statusCls = statusClassMap[dir.status] || 'linked';

    // Build tailored metric tiles per directory
    let tilesHtml = '';
    if (dir.id === 'onlineradiobox') {
      tilesHtml = `
        <div class="dir-metric-tile">
          <div class="dir-metric-label">❤️ Likes</div>
          <div class="dir-metric-val">${m.likes !== null && m.likes !== undefined ? m.likes : '—'} ${formatDirDeltaPill(d.likes)}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🎧 Live on ORB</div>
          <div class="dir-metric-val">${m.listenersLive !== null && m.listenersLive !== undefined ? m.listenersLive : '—'} ${formatDirDeltaPill(d.listenersLive)}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">⭐ Rating</div>
          <div class="dir-metric-val">${m.rating !== null && m.rating !== undefined ? `${Number(m.rating).toFixed(1)} / 5` : '—'}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">💬 Reviews</div>
          <div class="dir-metric-val">${m.reviewsCount !== null && m.reviewsCount !== undefined ? m.reviewsCount : '—'} ${formatDirDeltaPill(d.reviewsCount)}</div>
        </div>
      `;
    } else if (dir.id === 'tunein') {
      tilesHtml = `
        <div class="dir-metric-tile">
          <div class="dir-metric-label">❤️ Favorites</div>
          <div class="dir-metric-val">${m.likes !== null && m.likes !== undefined ? m.likes : '—'} ${formatDirDeltaPill(d.likes)}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">📶 Reliability</div>
          <div class="dir-metric-val">${m.reliability !== null && m.reliability !== undefined ? `${m.reliability}%` : '—'}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🎵 Genre</div>
          <div class="dir-metric-val dir-metric-val-sm">${escapeHtml(det.genre || '—')}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🆔 Station ID</div>
          <div class="dir-metric-val dir-metric-val-mono">${escapeHtml(det.guideId || '—')}</div>
        </div>
      `;
    } else if (dir.id === 'radioexpert') {
      tilesHtml = `
        <div class="dir-metric-tile">
          <div class="dir-metric-label">👥 Unique Listeners (7d)</div>
          <div class="dir-metric-val">${m.listeners7d !== null && m.listeners7d !== undefined ? m.listeners7d : '—'} ${formatDirDeltaPill(d.listeners7d)}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🕒 Directory Updated</div>
          <div class="dir-metric-val dir-metric-val-sm">${escapeHtml(det.lastUpdatedLabel || '—')}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🎶 Track History</div>
          <div class="dir-metric-val">${Array.isArray(det.recentTracks) && det.recentTracks.length ? `${det.recentTracks.length} songs` : '—'}</div>
        </div>
      `;
    } else if (dir.id === 'radiobrowser') {
      const entriesLabel = det.totalEntries ? `${det.onlineEntries || 0} / ${det.totalEntries} OK` : '—';
      const trendVal = typeof det.clickTrend === 'number' ? (det.clickTrend > 0 ? `+${det.clickTrend}` : `${det.clickTrend}`) : '—';
      tilesHtml = `
        <div class="dir-metric-tile">
          <div class="dir-metric-label">👍 Votes</div>
          <div class="dir-metric-val">${m.likes !== null && m.likes !== undefined ? m.likes : '—'} ${formatDirDeltaPill(d.likes)}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🖱️ Clicks (30d)</div>
          <div class="dir-metric-val">${m.clicks30d !== null && m.clicks30d !== undefined ? m.clicks30d : '—'} ${formatDirDeltaPill(d.clicks30d)}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">📈 Click Trend</div>
          <div class="dir-metric-val">${escapeHtml(trendVal)}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🩺 Health Check</div>
          <div class="dir-metric-val dir-metric-val-sm">${escapeHtml(entriesLabel)}</div>
        </div>
      `;
    } else if (dir.id === 'mytuner') {
      tilesHtml = `
        <div class="dir-metric-tile">
          <div class="dir-metric-label">👍 Likes</div>
          <div class="dir-metric-val">${m.likes !== null && m.likes !== undefined ? m.likes : '—'} ${formatDirDeltaPill(d.likes)}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">⭐ Rating</div>
          <div class="dir-metric-val">${m.rating !== null && m.rating !== undefined ? `${Number(m.rating).toFixed(1)} / 5` : '—'}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🗳️ Votes</div>
          <div class="dir-metric-val">${m.reviewsCount !== null && m.reviewsCount !== undefined ? m.reviewsCount : '—'}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">👎 Dislikes</div>
          <div class="dir-metric-val">${det.dislikes !== null && det.dislikes !== undefined ? det.dislikes : 0}</div>
        </div>
      `;
    } else if (dir.id === 'radioromania') {
      tilesHtml = `
        <div class="dir-metric-tile">
          <div class="dir-metric-label">⭐ Rating</div>
          <div class="dir-metric-val">${m.rating !== null && m.rating !== undefined ? `${Number(m.rating).toFixed(1)} / 5` : '—'}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🗳️ Votes</div>
          <div class="dir-metric-val">${m.reviewsCount !== null && m.reviewsCount !== undefined ? m.reviewsCount : '—'} ${formatDirDeltaPill(d.reviewsCount)}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">📅 Sessions (7d)</div>
          <div class="dir-metric-val">${ic.sessions7d || 0}</div>
        </div>
      `;
    } else if (dir.id === 'liveonlineradio') {
      tilesHtml = `
        <div class="dir-metric-tile">
          <div class="dir-metric-label">👍 Likes</div>
          <div class="dir-metric-val">${m.likes !== null && m.likes !== undefined ? m.likes : 0} ${formatDirDeltaPill(d.likes)}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">👎 Dislikes</div>
          <div class="dir-metric-val">${det.dislikes !== null && det.dislikes !== undefined ? det.dislikes : 0}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">📅 Sessions (7d)</div>
          <div class="dir-metric-val">${ic.sessions7d || 0}</div>
        </div>
      `;
    } else if (dir.id === 'radiofm') {
      const playsFmt = det.playCount !== null && det.playCount !== undefined
        ? Number(det.playCount).toLocaleString()
        : '—';
      tilesHtml = `
        <div class="dir-metric-tile">
          <div class="dir-metric-label">❤️ Favorites</div>
          <div class="dir-metric-val">${m.likes !== null && m.likes !== undefined ? m.likes : '—'} ${formatDirDeltaPill(d.likes)}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">▶️ Total Plays</div>
          <div class="dir-metric-val">${playsFmt}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🎵 Genre</div>
          <div class="dir-metric-val dir-metric-val-sm">${escapeHtml(det.genre || '—')}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">📅 Sessions (7d)</div>
          <div class="dir-metric-val">${ic.sessions7d || 0}</div>
        </div>
      `;
    } else if (dir.id === 'fmbox' || dir.id === 'radioorgro') {
      tilesHtml = `
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🟢 Live (Icecast)</div>
          <div class="dir-metric-val">${ic.live || 0}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">📅 Sessions (7d)</div>
          <div class="dir-metric-val">${ic.sessions7d || 0}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">⏱️ Listen Time (7d)</div>
          <div class="dir-metric-val dir-metric-val-sm">${formatDurationHuman(ic.totalSeconds7d || 0)}</div>
        </div>
      `;
    } else {
      // Streema / Simple Radio
      tilesHtml = `
        <div class="dir-metric-tile">
          <div class="dir-metric-label">🟢 Live (Icecast)</div>
          <div class="dir-metric-val">${ic.live || 0}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">📅 Sessions (24h)</div>
          <div class="dir-metric-val">${ic.sessions24h || 0}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">👥 Unique (7d)</div>
          <div class="dir-metric-val">${ic.uniqueListeners7d || 0}</div>
        </div>
        <div class="dir-metric-tile">
          <div class="dir-metric-label">⏱️ Listen Time (7d)</div>
          <div class="dir-metric-val dir-metric-val-sm">${formatDurationHuman(ic.totalSeconds7d || 0)}</div>
        </div>
      `;
    }

    // Extra detail blocks
    let extraHtml = '';
    if (dir.isStaleFallback && dir.error) {
      extraHtml += `<div class="dir-alert warning">⚠️ Live refresh failed (${escapeHtml(dir.error)}) — showing last saved metrics.</div>`;
    } else if (dir.status === 'error' && dir.error) {
      extraHtml += `<div class="dir-alert error">✕ Could not reach directory: ${escapeHtml(dir.error)}</div>`;
    }
    if (det.statusNote) {
      extraHtml += `<div class="dir-alert warning">⚠️ Directory notice: ${escapeHtml(det.statusNote)}</div>`;
    }
    if (det.note) {
      extraHtml += `<div class="dir-note">${escapeHtml(det.note)}</div>`;
    }
    if (det.nowPlaying) {
      extraHtml += `
        <div class="dir-detail-row">
          <span class="dir-detail-key">Now Playing on Directory:</span>
          <span class="dir-detail-val">${escapeHtml(det.nowPlaying)}</span>
        </div>`;
    }
    if (det.streamUrl) {
      extraHtml += `
        <div class="dir-detail-row">
          <span class="dir-detail-key">Stream on File:</span>
          <code class="dir-detail-code">${escapeHtml(det.streamUrl)}${det.streamType ? ` (${escapeHtml(det.streamType)})` : ''}</code>
        </div>`;
    }
    if (det.slogan) {
      extraHtml += `
        <div class="dir-detail-row">
          <span class="dir-detail-key">Slogan:</span>
          <span class="dir-detail-val">${escapeHtml(det.slogan)}</span>
        </div>`;
    }

    // Expandable sub-lists (Reviews, Recent Tracks, Radio-Browser Entries)
    if (Array.isArray(det.reviews) && det.reviews.length > 0) {
      extraHtml += `
        <details class="dir-details-box">
          <summary>💬 Listener Reviews (${det.reviews.length})</summary>
          <div class="dir-reviews-list">
            ${det.reviews.map(r => `
              <div class="dir-review-item">
                <div class="dir-review-meta"><strong>${escapeHtml(r.author)}</strong>${r.date ? ` • <span>${escapeHtml(r.date)}</span>` : ''}</div>
                <div class="dir-review-body">“${escapeHtml(r.body)}”</div>
              </div>
            `).join('')}
          </div>
        </details>`;
    }

    if (Array.isArray(det.recentTracks) && det.recentTracks.length > 0) {
      extraHtml += `
        <details class="dir-details-box">
          <summary>🎵 Recent Tracks Logged by ${escapeHtml(dir.name)} (${det.recentTracks.length})</summary>
          <ul class="dir-tracks-list">
            ${det.recentTracks.map(t => `<li>${escapeHtml(t)}</li>`).join('')}
          </ul>
        </details>`;
    }

    if (Array.isArray(det.entries) && det.entries.length > 0) {
      extraHtml += `
        <details class="dir-details-box">
          <summary>🔗 Listed Stream Entries (${det.entries.length})</summary>
          <div class="dir-entries-list">
            ${det.entries.map(e => `
              <div class="dir-entry-item">
                <span class="dir-entry-status ${e.ok ? 'ok' : 'bad'}">${e.ok ? '● OK' : '✕ Fail'}</span>
                <strong>${escapeHtml(e.name)}</strong>
                <code>${escapeHtml(e.streamUrl)}</code>
                <span class="dir-entry-meta">${e.votes} votes • ${e.clicks} clicks</span>
              </div>
            `).join('')}
          </div>
        </details>`;
    }

    // Icecast attribution strip
    const icecastText = (ic.sessions7d || 0) > 0
      ? `<strong>${ic.sessions7d}</strong> sessions (${ic.uniqueListeners7d} unique • ${formatDurationHuman(ic.totalSeconds7d || 0)}) in past 7d${ic.live > 0 ? ` • <span class="dir-ic-live">${ic.live} live now</span>` : ''}`
      : 'No direct app User-Agent sessions in past 7d (web players appear as browser traffic)';

    const dirAccentMap = {
      onlineradiobox: '#f26522',
      tunein: '#14d8cc',
      radioexpert: '#e53935',
      mytuner: '#d32f2f',
      radioromania: '#2563eb',
      liveonlineradio: '#43a047',
      fmbox: '#ef6c00',
      radiofm: '#6366f1',
      radioorgro: '#ec4899',
      streema: '#0ea5e9',
      radiobrowser: '#06b6d4',
    };
    const accentColor = dirAccentMap[dir.id] || '#38bdf8';
    const logoSrc = `/logos/directories/${encodeURIComponent(dir.id)}.png`;

    return `
      <article class="dir-card ${statusCls}" style="--dir-accent: ${accentColor}">
        <div class="dir-card-head">
          <div class="dir-card-title-wrap">
            <div class="dir-card-logo-box">
              <img src="${logoSrc}" alt="${escapeHtml(dir.name)} logo" class="dir-card-logo-img" loading="lazy" onerror="this.style.display='none';this.nextElementSibling.style.display='inline'" />
              <span class="dir-card-icon-fallback" style="display:none">${dir.icon || '📻'}</span>
            </div>
            <div class="dir-card-title-text">
              <h3 class="dir-card-name">${escapeHtml(dir.name)}</h3>
              <div class="dir-card-host">${escapeHtml((dir.url || '').replace(/^https?:\/\//i, '').split('/')[0] || 'Not configured')}</div>
            </div>
          </div>
          <div class="dir-card-head-right">
            <span class="dir-status-pill ${statusCls}">${escapeHtml(dir.statusLabel || dir.status)}</span>
            ${dir.url ? `<a href="${escapeHtml(dir.url)}" target="_blank" rel="noopener noreferrer" class="dir-open-link" title="Open ${escapeHtml(dir.name)} listing">Open ↗</a>` : ''}
          </div>
        </div>

        <div class="dir-metrics-row">
          ${tilesHtml}
        </div>

        ${extraHtml ? `<div class="dir-extras">${extraHtml}</div>` : ''}

        <div class="dir-icecast-strip">
          <span class="dir-ic-label">📡 Your Icecast Logs:</span>
          <span class="dir-ic-val">${icecastText}</span>
        </div>
      </article>
    `;
  }

  function renderDirectoriesView(data) {
    if (!data) return;
    directoriesState = data;
    const sum = data.summary || {};

    const navBadge = document.getElementById('navDirsBadge');
    if (navBadge) {
      if ((sum.totalDirectories || 0) > 0) {
        navBadge.textContent = `${sum.onlineCount || 0}/${sum.totalDirectories}`;
        navBadge.classList.remove('hidden');
      } else {
        navBadge.classList.add('hidden');
      }
    }

    const onlineBadge = document.getElementById('dirOnlineBadge');
    if (onlineBadge) {
      onlineBadge.textContent = `${sum.onlineCount || 0} / ${sum.totalDirectories || 0} Active`;
    }
    const syncBadge = document.getElementById('dirLastSyncBadge');
    if (syncBadge) {
      syncBadge.textContent = formatDirSyncAge(data.fetchedAt);
    }

    // Populate URL inputs
    const urls = data.urls || {};
    const setVal = (id, v) => {
      const el = document.getElementById(id);
      if (el && document.activeElement !== el) el.value = v || '';
    };
    setVal('dirUrlOrb', urls.onlineradiobox);
    setVal('dirUrlTunein', urls.tunein);
    setVal('dirUrlRadioexpert', urls.radioexpert);
    setVal('dirUrlMytuner', urls.mytuner);
    setVal('dirUrlRadioromania', urls.radioromania);
    setVal('dirUrlLiveonlineradio', urls.liveonlineradio);
    setVal('dirUrlFmbox', urls.fmbox);
    setVal('dirUrlRadiofm', urls.radiofm);
    setVal('dirUrlRadioorgro', urls.radioorgro);
    setVal('dirUrlRadiobrowser', urls.radiobrowser);
    setVal('dirUrlStreema', urls.streema);

    // KPI Cards
    const likesEl = document.getElementById('dirKpiLikes');
    if (likesEl) {
      likesEl.innerHTML = `${sum.totalLikes ?? 0} ${formatDirDeltaPill(sum.totalLikesDelta)}`;
    }
    const audEl = document.getElementById('dirKpiAudience');
    if (audEl) {
      const parts = [];
      if (sum.radioExpert7d !== null && sum.radioExpert7d !== undefined) parts.push(`${sum.radioExpert7d} (7d)`);
      if ((sum.totalLiveReported || 0) > 0) parts.push(`${sum.totalLiveReported} live`);
      audEl.textContent = parts.length ? parts.join(' • ') : `${sum.totalLiveReported || 0} live`;
    }
    const audSub = document.getElementById('dirKpiAudienceSub');
    if (audSub) {
      audSub.textContent = `RadioExpert 7d unique${sum.rbClicks30d !== null && sum.rbClicks30d !== undefined ? ` • Radio-Browser ${sum.rbClicks30d} clicks (30d)` : ''}`;
    }

    const icEl = document.getElementById('dirKpiIcecast');
    if (icEl) {
      icEl.textContent = `${sum.totalIcecastSessions7d || 0} sessions`;
    }
    const icSub = document.getElementById('dirKpiIcecastSub');
    if (icSub) {
      icSub.textContent = `${formatDurationHuman(sum.totalIcecastSeconds7d || 0)} listening time (7d) • ${sum.totalIcecastLive || 0} live now`;
    }

    const healthEl = document.getElementById('dirKpiHealth');
    if (healthEl) {
      healthEl.textContent = `${sum.onlineCount || 0} / ${sum.totalDirectories || 0}`;
    }
    const healthSub = document.getElementById('dirKpiHealthSub');
    if (healthSub) {
      const warns = (data.directories || []).filter(d => d.status === 'warning' || d.status === 'error').length;
      healthSub.textContent = warns > 0
        ? `${warns} listing(s) need attention`
        : 'All configured listings verified & reachable';
    }

    const grid = document.getElementById('directoriesGrid');
    if (grid) {
      const dirs = (data.directories || []).filter(d => d.status !== 'disabled');
      if (dirs.length === 0) {
        grid.innerHTML = '<div class="empty-state">No radio directories configured. Click <strong>⚙️ Directory URLs</strong> to add your listings.</div>';
      } else {
        grid.innerHTML = dirs.map(renderDirectoryCard).join('');
      }
    }
  }

  async function loadDirectoriesStatus(forceRefresh = false) {
    if (directoriesLoading) return;
    if (!forceRefresh && directoriesState && (Date.now() - (directoriesState.fetchedAt || 0)) < 5 * 60 * 1000) {
      renderDirectoriesView(directoriesState);
      return;
    }

    directoriesLoading = true;
    const refreshBtn = document.getElementById('refreshDirectoriesBtn');
    const origText = refreshBtn ? refreshBtn.textContent : '';
    if (refreshBtn) {
      refreshBtn.disabled = true;
      refreshBtn.textContent = '⏳ Syncing...';
    }

    try {
      const resp = await fetch(`/api/directories${forceRefresh ? '?refresh=1' : ''}`);
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      const data = await resp.json();
      renderDirectoriesView(data);
      if (forceRefresh) {
        showToast('Radio directories synced', 'success');
      }
    } catch (err) {
      const grid = document.getElementById('directoriesGrid');
      if (grid && !directoriesState) {
        grid.innerHTML = `<div class="empty-state">Failed to load radio directories: ${escapeHtml(err.message)}</div>`;
      }
      if (forceRefresh) {
        showToast(`Directory sync failed: ${err.message}`, 'error');
      }
    } finally {
      directoriesLoading = false;
      if (refreshBtn) {
        refreshBtn.disabled = false;
        refreshBtn.textContent = origText || '🔄 Refresh Now';
      }
    }
  }

  function setupDirectoryControls() {
    const refreshBtn = document.getElementById('refreshDirectoriesBtn');
    const toggleCfgBtn = document.getElementById('toggleDirConfigBtn');
    const cfgPanel = document.getElementById('dirConfigPanel');
    const cancelBtn = document.getElementById('cancelDirConfigBtn');
    const resetBtn = document.getElementById('resetDirConfigBtn');
    const saveBtn = document.getElementById('saveDirConfigBtn');
    const statusEl = document.getElementById('dirConfigStatus');

    refreshBtn?.addEventListener('click', () => loadDirectoriesStatus(true));
    toggleCfgBtn?.addEventListener('click', () => {
      cfgPanel?.classList.toggle('hidden');
      if (statusEl) statusEl.textContent = '';
    });
    cancelBtn?.addEventListener('click', () => {
      cfgPanel?.classList.add('hidden');
    });
    resetBtn?.addEventListener('click', async () => {
      if (resetBtn) {
        resetBtn.disabled = true;
        resetBtn.textContent = 'Restoring...';
      }
      if (statusEl) statusEl.textContent = 'Restoring all default OZONE.fm directory URLs...';
      try {
        const resp = await fetch('/api/directories/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ urls: {} }),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        renderDirectoriesView(data);
        cfgPanel?.classList.add('hidden');
        showToast('Restored all default radio directories', 'success');
      } catch (err) {
        if (statusEl) statusEl.textContent = `Restore failed: ${err.message}`;
        showToast(`Failed to restore defaults: ${err.message}`, 'error');
      } finally {
        if (resetBtn) {
          resetBtn.disabled = false;
          resetBtn.textContent = '↩️ Restore Defaults';
        }
      }
    });
    saveBtn?.addEventListener('click', async () => {
      const urls = {
        onlineradiobox: document.getElementById('dirUrlOrb')?.value.trim() || '',
        tunein: document.getElementById('dirUrlTunein')?.value.trim() || '',
        radioexpert: document.getElementById('dirUrlRadioexpert')?.value.trim() || '',
        mytuner: document.getElementById('dirUrlMytuner')?.value.trim() || '',
        radioromania: document.getElementById('dirUrlRadioromania')?.value.trim() || '',
        liveonlineradio: document.getElementById('dirUrlLiveonlineradio')?.value.trim() || '',
        fmbox: document.getElementById('dirUrlFmbox')?.value.trim() || '',
        radiofm: document.getElementById('dirUrlRadiofm')?.value.trim() || '',
        radioorgro: document.getElementById('dirUrlRadioorgro')?.value.trim() || '',
        radiobrowser: document.getElementById('dirUrlRadiobrowser')?.value.trim() || '',
        streema: document.getElementById('dirUrlStreema')?.value.trim() || '',
      };
      if (saveBtn) {
        saveBtn.disabled = true;
        saveBtn.textContent = 'Saving...';
      }
      if (statusEl) statusEl.textContent = 'Saving and syncing directories...';
      try {
        const resp = await fetch('/api/directories/config', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ urls }),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        const data = await resp.json();
        renderDirectoriesView(data);
        cfgPanel?.classList.add('hidden');
        showToast('Directory URLs saved & synced', 'success');
      } catch (err) {
        if (statusEl) statusEl.textContent = `Save failed: ${err.message}`;
        showToast(`Failed to save directory URLs: ${err.message}`, 'error');
      } finally {
        if (saveBtn) {
          saveBtn.disabled = false;
          saveBtn.textContent = 'Save & Sync';
        }
      }
    });
  }

  async function fetchLiveQuick() {
    try {
      const resp = await fetch(`/api/live-quick?excludeBots=${graphsExcludeBots ? 1 : 0}`);
      if (!resp.ok) return;
      const data = await resp.json();
      // Only paint quick snapshot if full dashboard payload hasn't already arrived
      if (dashboardState && !dashboardState.quick) return;
      dashboardState = data;
      const statusBadge = document.getElementById('connectionStatusBadge');
      const statusText = document.getElementById('connectionStatusText');
      if (statusBadge && statusText && data.connection) {
        statusBadge.className = 'status-badge ' + (data.connection.status === 'connected' ? 'live' : 'sim');
        statusText.textContent = data.connection.status === 'connected'
          ? `LIVE • ${data.connection.baseUrl?.replace(/^https?:\/\//, '') || 'Icecast'}`
          : (data.connection.status || 'Connected');
      }
      renderLiveSidebar();
      if (activeNavKey === 'listeners') {
        const epEl = document.getElementById('tableEndpointLabel');
        if (epEl && data.connection?.endpointUrl) epEl.textContent = data.connection.endpointUrl;
        renderClientsTable();
      }
    } catch (_) {}
  }

  // Initialize
  setupNavigation();
  setupInteractions();
  setupDirectoryControls();
  fetchLiveQuick();
  fetchDashboard();
  restartFrontendTimer(10);
  // Preload directories quietly after initial render settles
  setTimeout(() => loadDirectoriesStatus(false), 4000);
})();
