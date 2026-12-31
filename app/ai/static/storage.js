/**
 * LocalStorage persistence for:
 *  - Searched location history (searchable, deduplicated, timestamped)
 *  - Homespots / Favorites (ordered, customizable wind criteria)
 *  - UI preferences (theme, active map layers, opacity)
 */

const KEYS = {
	HISTORY: 'w2w_ai_search_history_v1',
	HOMESPOTS: 'w2w_ai_homespots_v1',
	PREFS: 'w2w_ai_prefs_v1',
	ALARMS: 'w2w_ai_station_alarms_v1',
	ALARM_LOG: 'w2w_ai_station_alarm_log_v1',
};

const MAX_HISTORY = 40;

const DEFAULT_HOMESPOTS = [
	{
		id: 'spot-silvaplana',
		name: 'Silvaplana (Maloja)',
		region: 'Engadin, GR',
		latitude: 46.4564,
		longitude: 9.7975,
		radius: 10000,
		wind_speed_min: 12,
		wind_speed_max: 45,
		wind_direction: 225,
		wind_direction_deviation: 45,
		tag: 'Kite / Wing',
	},
	{
		id: 'spot-chur',
		name: 'Chur / Brambrüesch',
		region: 'Graubünden, GR',
		latitude: 46.8499,
		longitude: 9.5329,
		radius: 12000,
		wind_speed_min: 5,
		wind_speed_max: 28,
		wind_direction: 315,
		wind_direction_deviation: 60,
		tag: 'Gleitschirm',
	},
	{
		id: 'spot-walensee',
		name: 'Walensee (Murg)',
		region: 'St. Gallen, SG',
		latitude: 47.1162,
		longitude: 9.2175,
		radius: 10000,
		wind_speed_min: 10,
		wind_speed_max: 38,
		wind_direction: 270,
		wind_direction_deviation: 45,
		tag: 'Wind / Foil',
	},
	{
		id: 'spot-urnersee',
		name: 'Urnersee (Flüelen)',
		region: 'Uri, UR',
		latitude: 46.9022,
		longitude: 8.6242,
		radius: 10000,
		wind_speed_min: 12,
		wind_speed_max: 40,
		wind_direction: 180,
		wind_direction_deviation: 45,
		tag: 'Föhn / Thermik',
	},
	{
		id: 'spot-interlaken',
		name: 'Interlaken / Harder',
		region: 'Berner Oberland, BE',
		latitude: 46.6863,
		longitude: 7.8632,
		radius: 12000,
		wind_speed_min: 0,
		wind_speed_max: 22,
		wind_direction: 270,
		wind_direction_deviation: 90,
		tag: 'Gleitschirm / Drohne',
	},
];

function safeRead(key, fallback) {
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return fallback;
		return JSON.parse(raw);
	} catch {
		return fallback;
	}
}

function safeWrite(key, value) {
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch {
		// Ignore quota errors gracefully
	}
}

export function generateId(prefix = 'id') {
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

// --- Search History ---

export function getSearchHistory() {
	const items = safeRead(KEYS.HISTORY, []);
	return Array.isArray(items) ? items : [];
}

export function recordSearchHistory(entry) {
	const history = getSearchHistory();
	const lat = Number(entry.latitude);
	const lon = Number(entry.longitude);
	if (Number.isNaN(lat) || Number.isNaN(lon)) return history;

	// Deduplicate by close coordinates (~400m) OR identical normalized name
	const normName = (entry.name || '').trim().toLowerCase();
	const existingIdx = history.findIndex((item) => {
		const sameName = normName && item.name.trim().toLowerCase() === normName;
		const nearCoords =
			Math.abs(item.latitude - lat) < 0.004 &&
			Math.abs(item.longitude - lon) < 0.004;
		return sameName || nearCoords;
	});

	const prev = existingIdx >= 0 ? history[existingIdx] : null;
	if (existingIdx >= 0) {
		history.splice(existingIdx, 1);
	}

	const newRecord = {
		id: prev?.id || generateId('hist'),
		name: (entry.name || `${lat.toFixed(4)}, ${lon.toFixed(4)}`).trim(),
		region: entry.region || prev?.region || '',
		latitude: Number(lat.toFixed(5)),
		longitude: Number(lon.toFixed(5)),
		radius: Number(entry.radius) || 10000,
		wind_speed_min: Number(entry.wind_speed_min) || 0,
		wind_speed_max: Number(entry.wind_speed_max) || 30,
		wind_direction: Number(entry.wind_direction) || 270,
		wind_direction_deviation: Number(entry.wind_direction_deviation) ?? 35,
		lastMatchCount: entry.lastMatchCount ?? prev?.lastMatchCount ?? null,
		searchCount: (prev?.searchCount || 0) + 1,
		lastSearchedAt: new Date().toISOString(),
	};

	history.unshift(newRecord);
	const trimmed = history.slice(0, MAX_HISTORY);
	safeWrite(KEYS.HISTORY, trimmed);
	return trimmed;
}

export function searchSavedHistory(query) {
	const history = getSearchHistory();
	const q = (query || '').trim().toLowerCase();
	if (!q) return history;

	const tokens = q.split(/\s+/).filter(Boolean);
	return history.filter((item) => {
		const haystack = `${item.name} ${item.region || ''} ${item.latitude.toFixed(3)} ${item.longitude.toFixed(3)}`.toLowerCase();
		return tokens.every((tok) => haystack.includes(tok));
	});
}

export function removeHistoryItem(id) {
	const next = getSearchHistory().filter((item) => item.id !== id);
	safeWrite(KEYS.HISTORY, next);
	return next;
}

export function clearSearchHistory() {
	safeWrite(KEYS.HISTORY, []);
	return [];
}

// --- Homespots (Favorites) ---

export function getHomespots() {
	const stored = safeRead(KEYS.HOMESPOTS, null);
	if (stored === null) {
		safeWrite(KEYS.HOMESPOTS, DEFAULT_HOMESPOTS);
		return [...DEFAULT_HOMESPOTS];
	}
	return Array.isArray(stored) ? stored : [];
}

export function saveHomespots(spots) {
	safeWrite(KEYS.HOMESPOTS, spots);
	return spots;
}

export function addOrUpdateHomespot(spot) {
	const spots = getHomespots();
	const idx = spots.findIndex((s) => s.id === spot.id);
	const normalized = {
		id: spot.id || generateId('spot'),
		name: (spot.name || 'Mein Homespot').trim(),
		region: (spot.region || '').trim(),
		latitude: Number(Number(spot.latitude).toFixed(5)),
		longitude: Number(Number(spot.longitude).toFixed(5)),
		radius: Math.max(500, Number(spot.radius) || 10000),
		wind_speed_min: Math.max(0, Number(spot.wind_speed_min) || 0),
		wind_speed_max: Math.max(0, Number(spot.wind_speed_max) || 30),
		wind_direction: ((Number(spot.wind_direction) || 0) % 360 + 360) % 360,
		wind_direction_deviation: Math.max(0, Math.min(180, Number(spot.wind_direction_deviation) ?? 35)),
		tag: (spot.tag || 'Spot').trim(),
	};

	if (idx >= 0) {
		spots[idx] = normalized;
	} else {
		spots.unshift(normalized);
	}
	safeWrite(KEYS.HOMESPOTS, spots);
	return {spots, spot: normalized};
}

export function removeHomespot(id) {
	const next = getHomespots().filter((s) => s.id !== id);
	safeWrite(KEYS.HOMESPOTS, next);
	return next;
}

export function isLocationHomespot(lat, lon) {
	const spots = getHomespots();
	return spots.find(
		(s) => Math.abs(s.latitude - lat) < 0.005 && Math.abs(s.longitude - lon) < 0.005
	) || null;
}

// --- Station Alarms & Trigger Log ---

export function getStationAlarms() {
	const items = safeRead(KEYS.ALARMS, []);
	return Array.isArray(items) ? items : [];
}

export function addOrUpdateStationAlarm(alarm) {
	const alarms = getStationAlarms();
	const idx = alarms.findIndex((a) => a.id === alarm.id);
	const normalized = {
		id: alarm.id || generateId('alarm'),
		stationAbbr: String(alarm.stationAbbr || '').trim().toUpperCase(),
		stationName: String(alarm.stationName || alarm.stationAbbr || '').trim(),
		metric: alarm.metric || 'wind_kmh',
		condition: alarm.condition || 'value_above', // value_above | value_below | change_abs | change_up | change_down
		threshold: Number(alarm.threshold),
		window: alarm.window || '1h', // 10m | 30m | 1h | 3h
		cooldownMin: Math.max(1, Number(alarm.cooldownMin) || 15),
		enabled: alarm.enabled !== false,
		lastTriggeredAt: alarm.lastTriggeredAt || null,
		lastTriggerText: alarm.lastTriggerText || null,
		createdAt: alarm.createdAt || new Date().toISOString(),
	};

	if (idx >= 0) {
		alarms[idx] = normalized;
	} else {
		alarms.unshift(normalized);
	}
	safeWrite(KEYS.ALARMS, alarms);
	return {alarms, alarm: normalized};
}

export function toggleStationAlarm(id) {
	const alarms = getStationAlarms().map((a) =>
		a.id === id ? {...a, enabled: !a.enabled} : a
	);
	safeWrite(KEYS.ALARMS, alarms);
	return alarms;
}

export function markAlarmTriggered(id, triggerText) {
	const nowIso = new Date().toISOString();
	const alarms = getStationAlarms().map((a) =>
		a.id === id ? {...a, lastTriggeredAt: nowIso, lastTriggerText: triggerText} : a
	);
	safeWrite(KEYS.ALARMS, alarms);
	return alarms;
}

export function resetAlarmCooldown(id) {
	const alarms = getStationAlarms().map((a) =>
		a.id === id ? {...a, lastTriggeredAt: null} : a
	);
	safeWrite(KEYS.ALARMS, alarms);
	return alarms;
}

export function removeStationAlarm(id) {
	const next = getStationAlarms().filter((a) => a.id !== id);
	safeWrite(KEYS.ALARMS, next);
	return next;
}

export function getAlarmLog() {
	const items = safeRead(KEYS.ALARM_LOG, []);
	return Array.isArray(items) ? items : [];
}

export function appendAlarmLog(entry) {
	const log = getAlarmLog();
	log.unshift({
		id: generateId('log'),
		triggeredAt: new Date().toISOString(),
		...entry,
	});
	const trimmed = log.slice(0, 30);
	safeWrite(KEYS.ALARM_LOG, trimmed);
	return trimmed;
}

export function clearAlarmLog() {
	safeWrite(KEYS.ALARM_LOG, []);
	return [];
}

// --- Preferences ---

export function getPrefs() {
	return {
		theme: 'dark',
		baseLayer: 'swisstopo-gray',
		overlays: {
			drone: false,
			icao: false,
			glider: false,
			airfields: false,
			obstacles: false,
		},
		overlayOpacity: 0.72,
		homespotsCollapsed: false,
		showStations: false,
		alarmSound: true,
		...safeRead(KEYS.PREFS, {}),
	};
}

export function savePrefs(partial) {
	const merged = {...getPrefs(), ...partial};
	safeWrite(KEYS.PREFS, merged);
	return merged;
}
