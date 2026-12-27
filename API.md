# OzoneCast Studio — External Insights REST API (`v1`)

Read-only JSON REST API for pulling live and historical **OZONE.FM** telemetry, rotation intelligence, audience flow, geo markets, granular players, detractor songs, listener dossiers, and bot rules from external tools such as **Home Assistant**, **n8n**, **Grafana**, **Stream Deck**, custom scripts, or AI assistants.

---

## Base URL

Replace `<NAS-HOST>` with your Synology NAS IP/port (e.g. `http://192.168.1.50:3080`) or your reverse-proxy domain (e.g. `https://stats.ozone.fm`):

```text
https://<NAS-HOST>/api/v1
```

---

## Authentication

Every `/api/v1/*` request requires authentication (unless Dashboard Auth is disabled in Icecast Settings).

1. Open **OzoneCast Studio** and click the **`API`** button in the top bar (on mobile: **More → External Insights API**).
2. Click **Copy Key** to copy your auto-generated read-only API key (`oz_...`).

Pass the key using any of these 4 methods:

| Method | Example |
| --- | --- |
| **`X-API-Key` header** *(recommended)* | `X-API-Key: oz_your_key_here` |
| **Bearer token** | `Authorization: Bearer oz_your_key_here` |
| **Query parameter** *(for tools that don't support custom headers)* | `?apiKey=oz_your_key_here` (or `?api_key=...`) |
| **HTTP Basic Auth** | Your Icecast Admin username & password |

### Security & Read-Only Scope

- **Read-only (`GET` only):** An API key can **only** call `GET /api/v1/*`. It cannot read `/api/config` (Icecast credentials), change settings, or kick listeners.
- **Instant kill-switch & rotation:** You can disable the API or rotate (`Rotate`) the key anytime from the **`API`** modal. Rotating invalidates the previous key immediately.
- **CORS:** Enabled by default (`Access-Control-Allow-Origin: *`) so browser-based dashboards and widgets can query `/api/v1/*`.

### Optional Docker Environment Variables

You can optionally pin settings in `docker-compose.yml`:

```yaml
environment:
  - API_ENABLED=true          # Set false to disable /api/v1/*
  - API_KEY=oz_my_custom_key  # Optional: pin a fixed API key instead of auto-generating in SQLite
  - API_CORS_ORIGIN=*         # Optional: restrict CORS to a specific origin
```

---

## Common Query Parameters

| Parameter | Values | Default | Description |
| --- | --- | --- | --- |
| `range` | `1h`, `6h`, `12h`, `24h`, `7d`, `30d`, `all` (or integer minutes) | Varies per route | Time window to analyze |
| `excludeBots` | `1` / `true` or `0` / `false` | `1` | Exclude detected bots, flagged bot IPs, and custom bot User-Agent rules |
| `apiKey` | `oz_...` | — | Optional query-string API key alternative to headers |

All successful JSON responses include a standard envelope:

```json
{
  "ok": true,
  "apiVersion": "1",
  "generatedAt": "2026-12-10T22:50:00.000Z",
  "station": "OZONE.FM",
  "mount": "/listen",
  "sourceMode": "live"
}
```

---

## Endpoints

### 1. API Index & Live Docs
- **`GET /api/v1`** — Self-documenting JSON catalog of all routes, parameters, and full URLs.
- **`GET /api/v1/readme`** — Returns this full Markdown README directly from the running server.

---

### 2. All-in-One Executive Summary *(best for Home Assistant, n8n, Stream Deck, Bots)*
```text
GET /api/v1/summary?range=24h&excludeBots=1
```
- **`range`:** `24h` (default) or `7d`
- **Returns:**
  - `live`: `listeners`, `humanListeners`, `activeStreams`, `bots`, `currentTrack`, `bitrate`, `contentType`, `streamStatus`, `peak24h`, `peak7d`, `allTimePeak`
  - `volume`: `uniqueListeners`, `newListeners`, `returningListeners`, `connections`, `tlhHours`, `avgConnectionsPerListener`, `dropIns`, `dropOuts`, `earlyDropOuts`, `naturalDropOuts`, `stillListening`, `netFlow`, `deltas` (period-over-period % changes)
  - `rotation`: `healthScore`, `hookRatePct`, `newHookRatePct`, `medianStaySec`, `avgStaySec`, `returnRatePct`, `totalSpins`, `crowdBuilderSpins`, `heldSpins`, `tuneOutSpins`, `biggestGrowthLever`
  - `topRecommendations`: Top 3 dynamic programming recommendations
  - `topSongs`: `{ promote: [...], cut: [...] }`
  - `topCountries`: Top 5 countries by TLH
  - `topPlayers`: Top 5 players by TLH

---

### 3. Real-Time Live Stream & Active Listeners
```text
GET /api/v1/live?excludeBots=1
```
- **Returns:**
  - `lastPollAt`, `connectionStatus`
  - `stream`: `title`, `serverName`, `bitrate`, `samplerate`, `channels`, `contentType`, `genre`, `listenUrl`, `maxListeners`
  - `counts`: `activeListeners`, `humanListeners`, `humanStreams`, `botListeners`, `activeStreams`
  - `listeners[]`: deduplicated active listeners with `ip`, `tag`, `isBot`, `connectedSeconds`, `joinedAt` (ISO), `activeStreams`, `geo` (`countryCode`, `countryName`, `city`, `isp`), and `player` (`name`, `version`, `channel`, `category`, `device`, `os`, `context`, `rawUserAgent`)

---

### 4. Overview — Audience Volume, Flow & Rotation Intelligence
```text
GET /api/v1/overview?range=24h&excludeBots=1
```
- **`range`:** `24h` (default) or `7d`
- **Returns:**
  - `pulse`: Audience Volume & Flow totals, period-over-period `deltas`, and hourly (24h) or daily (7d) `flowSeries` (`dropIns`, `earlyDropOuts`, `naturalDropOuts`, `netFlow`)
  - `kpis`: Rotation health score, hook rate, median/avg stay, return rate, spin outcomes
  - `recommendations`: Up to 5 dynamic rotation actions
  - `scorecard`: `promoteSongs`, `cutSongs`, `promoteArtists`, `cutArtists`, `burnoutAlerts`
  - `dayparts`: 4 station broadcast clock blocks (Morning, Midday, Evening, Late Night)
  - `recentSpins`: Last 20 song spins with listener `startListeners`, `endListeners`, `peakListeners`, `netDelta`, `joins`, `drops`

---

### 5. Origin — Geo-Rotation & Market Intelligence
```text
GET /api/v1/origin?range=7d&excludeBots=1
```
- **`range`:** `24h`, `7d` (default), or `all`
- **Returns:** `kpis` (Home vs. International TLH, stickiest market, highest-bounce market, off-peak anchor), `recommendations`, `clockByRegion`, `markets` (top 12 countries with 24h sparkbar profiles), and `cities`.

---

### 6. Players — Granular Players, Devices & Raw User-Agents
```text
GET /api/v1/players?range=7d&excludeBots=1
```
- **`range`:** `24h`, `7d` (default), or `all`
- **Returns:** `kpis` (mobile/desktop/speaker & directory/direct TLH shares, stickiest/highest-bounce player), `recommendations`, `contexts`, `channels`, `players`, `devices`, `signatures` (raw User-Agent breakdown with `topIps` & `cloudSharePct`), and `customBotRules`.

---

### 7. Detractor Songs (Tune-Outs & Drop-Offs)
```text
GET /api/v1/detractors?range=24h&limit=20&excludeBots=1
```
- **`range`:** `24h` (default), `7d`, or `all`
- **`limit`:** `1`–`50` (default `20`)
- **Returns:** `summary`, `songs[]` (ranked tune-out songs), and `ignoredTracks[]`.

---

### 8. Time-of-Day Audience Schedule
```text
GET /api/v1/schedule?day=all&excludeBots=1
```
- **`day`:** `all` (default), `weekdays`, `weekend`, or `mon`, `tue`, `wed`, `thu`, `fri`, `sat`, `sun`
- **Returns:** 24-hour audience profile (`profile`) and daypart summaries.

---

### 9. Historical Listener Time-Series *(Grafana / Charting)*
```text
GET /api/v1/history?range=24h&excludeBots=1
```
- **`range`:** `1h`, `6h`, `12h`, `24h` (default), `7d`, `30d`, `all`
- **Returns:** `pointsCount`, `series[]` (timestamped listener counts), and `trackChanges[]`.

---

### 10. Top Listeners, Habits & Retention
```text
GET /api/v1/listeners/top?range=7d&sortBy=total_time&limit=10
```
- **`range`:** `24h`, `7d` (default), `30d`, or `all`
- **`sortBy`:** `total_time` (default) or `sessions`
- **`limit`:** `1`–`25` (default `10`)
- **Returns:** `habits` (Top listener habit summary), `returningListeners`, and `retention24h`.

---

### 11. Listener Dossier (by IP)
```text
GET /api/v1/listeners/86.126.145.50
```
- **Returns:** `ip`, `tag` (friendly name), `notes`, `linkedIps` (all IPs merged under the same tag), `geo` (country, city, ISP), `isLiveNow`, `activeConnectionsCount`, `summary` (cumulative stats), and `sessions[]` (each session with `joined_at`, `left_at`, `joinedAtIso`, `leftAtIso`, `duration_seconds`, `first_track`, `last_track`, `player`, `user_agent`).

---

### 12. Bots, Scrapers & Custom User-Agent Rules
```text
GET /api/v1/bots?range=24h
```
- **`range`:** `24h` (default) or `7d`
- **Returns:** `activeCount`, `totalCount`, `categories[]`, `bots[]`, and `customUserAgentRules[]`.

---

### 13. Radio Directories Status
```text
GET /api/v1/directories?refresh=0
```
- **`refresh`:** `1` to bypass the 15-minute cache and fetch live metrics immediately
- **Returns:** `summary` (total likes/favorites, live/7d directory audience, 7d Icecast directory sessions, online count) and `directories[]` (Online Radio Box, TuneIn, RadioExpert, Radio-Browser, Streema with metrics, deltas, reviews/tracks/stream entries, and Icecast attribution).

---

## Integration Examples

### `curl`
```bash
# Executive summary (24h)
curl -sS -H "X-API-Key: oz_YOUR_KEY" \
  "http://192.168.1.50:3080/api/v1/summary?range=24h" | jq .

# Current live track & human listener count
curl -sS -H "Authorization: Bearer oz_YOUR_KEY" \
  "http://192.168.1.50:3080/api/v1/live" | jq '{track: .stream.title, listeners: .counts.humanListeners}'
```

### Home Assistant (`configuration.yaml`)
```yaml
rest:
  - resource: "http://192.168.1.50:3080/api/v1/summary?range=24h"
    scan_interval: 30
    headers:
      X-API-Key: "oz_YOUR_KEY"
    sensor:
      - name: "OZONE.FM Live Listeners"
        value_template: "{{ value_json.live.listeners }}"
        unit_of_measurement: "listeners"
        icon: mdi:radio
        json_attributes_path: "$.live"
        json_attributes:
          - currentTrack
          - peak24h
          - bots
          - streamStatus
      - name: "OZONE.FM 24h Drop-Ins"
        value_template: "{{ value_json.volume.dropIns }}"
        icon: mdi:account-arrow-right
      - name: "OZONE.FM Rotation Health"
        value_template: "{{ value_json.rotation.healthScore }}"
        unit_of_measurement: "/100"
        icon: mdi:heart-pulse
```

### n8n (HTTP Request Node)
- **Method:** `GET`
- **URL:** `http://192.168.1.50:3080/api/v1/summary?range=24h`
- **Authentication:** Generic Credential Type → Header Auth
  - **Name:** `X-API-Key`
  - **Value:** `oz_YOUR_KEY`

### Python
```python
import requests

resp = requests.get(
    "http://192.168.1.50:3080/api/v1/summary",
    params={"range": "24h"},
    headers={"X-API-Key": "oz_YOUR_KEY"},
    timeout=10,
)
data = resp.json()
print(f"Now Playing: {data['live']['currentTrack']} ({data['live']['listeners']} live)")
print(f"24h Volume: {data['volume']['uniqueListeners']} listeners, {data['volume']['connections']} connections")
```

---

## Error Codes

| HTTP Status | Meaning |
| --- | --- |
| `200` | Success (`ok: true`) |
| `401` | Missing or invalid API key / Basic Auth credentials |
| `403` | External Insights API is toggled off (`apiEnabled: false`) |
| `405` | Non-`GET` method attempted on `/api/v1/*` (API is read-only) |
| `500` | Internal server error (`ok: false`, `error: "..."`) |
