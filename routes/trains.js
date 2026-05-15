const express = require('express');
const axios = require('axios');
const NodeCache = require('node-cache');

const router = express.Router();
const cache = new NodeCache({ stdTTL: 120 }); // 2 min cache

const RAILRADAR_BASE = 'https://api.railradar.in/api/v1';

function railRadarHeaders() {
  return { 'x-api-key': process.env.RAIL_API_KEY, 'Accept': 'application/json' };
}

// ── Parse delay from RailRadar's "HH:MM" or "On Time" format ────────────────
function parseDelayMinutes(delayDisplay) {
  if (!delayDisplay || delayDisplay === 'On Time' || delayDisplay === '') return 0;
  const match = delayDisplay.match(/^(\d{1,2}):(\d{2})$/);
  if (match) return parseInt(match[1], 10) * 60 + parseInt(match[2], 10);
  const mins = parseInt(delayDisplay, 10);
  return isNaN(mins) ? 0 : mins;
}

// ── Add delay minutes to an HH:mm string ────────────────────────────────────
function addMinutesToTime(hhmm, delayMins) {
  if (!hhmm || delayMins === 0) return hhmm;
  const [h, m] = hhmm.split(':').map(Number);
  const total = h * 60 + m + delayMins;
  const pad = (n) => String(n).padStart(2, '0');
  return `${pad(Math.floor(total / 60) % 24)}:${pad(total % 60)}`;
}

// ── Determine halt duration in minutes between arrival and departure ──────────
function haltMinutes(arrival, departure) {
  if (!arrival || !departure) return 0;
  const [ah, am] = arrival.split(':').map(Number);
  const [dh, dm] = departure.split(':').map(Number);
  let diff = (dh * 60 + dm) - (ah * 60 + am);
  if (diff < 0) diff += 24 * 60; // overnight wrap
  return diff;
}

// ── Normalize a RailRadar live-board train entry ─────────────────────────────
function normalizeRailRadar(entry, stationCode) {
  const { train, platform, schedule, live, status } = entry;

  const scheduledArrival = schedule.arrival || schedule.departure;
  const delayMins = parseDelayMinutes(live?.arrivalDelayDisplay);
  const actualArrival = addMinutesToTime(scheduledArrival, delayMins);

  // Passing = halt ≤ 2 min OR train source/dest is this station (terminal)
  const halt = haltMinutes(schedule.arrival, schedule.departure);
  const isPassing = halt <= 2;

  // Direction: if this station is the source → departing (DN), else arriving (UP)
  const isSource = train.sourceStationCode === stationCode.toUpperCase();
  const direction = isSource ? 'DN' : 'UP';

  return {
    train_number: train.number,
    train_name: train.name,
    train_type: train.type,
    scheduled_arrival: scheduledArrival,
    actual_arrival: actualArrival,
    scheduled_departure: schedule.departure,
    delay_minutes: delayMins,
    platform: platform || '?',
    type: isPassing ? 'passing' : 'stopping',
    direction,
    is_cancelled: status?.isCancelled || false,
    has_arrived: status?.hasArrived || false,
    has_departed: status?.hasDeparted || false,
    source_station: train.sourceStationCode,
    destination_station: train.destinationStationCode,
  };
}

// ── Demo data (used only if API call fails) ──────────────────────────────────
function getDemoTrains() {
  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const hhmm = (d) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const add = (mins) => hhmm(new Date(now.getTime() + mins * 60000));

  return [
    { train_number: '12311', train_name: 'Kalka Mail',      scheduled_arrival: add(-1),  actual_arrival: add(-1),  delay_minutes: 0, platform: '2', type: 'passing',  direction: 'UP', is_cancelled: false, has_arrived: false, has_departed: false },
    { train_number: '19037', train_name: 'Avadh Express',   scheduled_arrival: add(10),  actual_arrival: add(10),  delay_minutes: 0, platform: '1', type: 'stopping', direction: 'UP', is_cancelled: false, has_arrived: false, has_departed: false },
    { train_number: '12276', train_name: 'New Delhi Exp',   scheduled_arrival: add(24),  actual_arrival: add(24),  delay_minutes: 0, platform: '3', type: 'stopping', direction: 'DN', is_cancelled: false, has_arrived: false, has_departed: false },
    { train_number: '14853', train_name: 'Marudhar Express',scheduled_arrival: add(42),  actual_arrival: add(45),  delay_minutes: 3, platform: '1', type: 'stopping', direction: 'UP', is_cancelled: false, has_arrived: false, has_departed: false },
    { train_number: '22454', train_name: 'Rajdhani Express',scheduled_arrival: add(65),  actual_arrival: add(65),  delay_minutes: 0, platform: '2', type: 'passing',  direction: 'DN', is_cancelled: false, has_arrived: false, has_departed: false },
    { train_number: '15015', train_name: 'Gorakhpur Exp',   scheduled_arrival: add(90),  actual_arrival: add(95),  delay_minutes: 5, platform: '3', type: 'stopping', direction: 'UP', is_cancelled: false, has_arrived: false, has_departed: false },
  ];
}

// ── GET /api/trains/search/:query ─────────────────────────────────────────────
// NOTE: must be defined BEFORE /:stationCode to avoid being swallowed by that route
router.get('/search/:query', async (req, res) => {
  const { query } = req.params;
  const apiKey = process.env.RAIL_API_KEY;

  if (!apiKey || apiKey === 'your_api_key_here') {
    return res.status(503).json({ error: 'No API key configured' });
  }

  try {
    const { data } = await axios.get(`${RAILRADAR_BASE}/search/stations`, {
      params: { query },
      headers: railRadarHeaders(),
      timeout: 8000,
    });
    const stations = (data.data?.stations || []).map((s) => ({
      code: s.code,
      name: s.name,
    }));
    return res.json({ stations });
  } catch (err) {
    console.error('[search] RailRadar error:', err.message);
    return res.status(500).json({ error: 'Search failed', message: err.message });
  }
});

// ── GET /api/trains/:stationCode ──────────────────────────────────────────────
router.get('/:stationCode', async (req, res) => {
  const { stationCode } = req.params;
  const code = stationCode.toUpperCase();
  const cacheKey = `trains_${code}`;
  const apiKey = process.env.RAIL_API_KEY;

  const cached = cache.get(cacheKey);
  if (cached) return res.json({ ...cached, fromCache: true });

  if (!apiKey || apiKey === 'your_api_key_here') {
    const trains = getDemoTrains();
    const payload = { trains, source: 'demo', fetchedAt: new Date().toISOString() };
    cache.set(cacheKey, payload);
    return res.json(payload);
  }

  try {
    const { data } = await axios.get(`${RAILRADAR_BASE}/stations/${code}/live`, {
      params: { hours: 4 },
      headers: railRadarHeaders(),
      timeout: 10000,
    });

    if (!data.success) throw new Error(data.error?.message || 'API returned failure');

    const raw = data.data?.trains || [];
    const trains = raw
      .filter((t) => !t.status?.isCancelled)
      .map((t) => normalizeRailRadar(t, code));

    const payload = { trains, source: 'railradar', fetchedAt: new Date().toISOString() };
    cache.set(cacheKey, payload);
    return res.json(payload);
  } catch (err) {
    console.error('[trains] RailRadar API error:', err.message);
    // Fall back to demo data so the app keeps working
    const trains = getDemoTrains();
    return res.json({ trains, source: 'demo_fallback', fetchedAt: new Date().toISOString(), error: err.message });
  }
});

module.exports = router;
