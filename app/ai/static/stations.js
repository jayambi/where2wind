/**
 * SwissMetNet (MeteoSwiss OGD) Measuring Stations, History/Trend Chart
 * and Live Push-Notification Alarm Engine for where2wind /ai.
 */

import {degToCardinal} from './compass.js';
import {speedToColor} from './map.js';
import {
	addOrUpdateStationAlarm,
	appendAlarmLog,
	clearAlarmLog,
	getAlarmLog,
	getStationAlarms,
	markAlarmTriggered,
	removeStationAlarm,
	resetAlarmCooldown,
	toggleStationAlarm,
} from './storage.js';

const METRICS = {
	wind_kmh: {label: 'Windmittel', unit: 'km/h', short: 'Wind'},
	gust_kmh: {label: 'Böenspitzen', unit: 'km/h', short: 'Böen'},
	direction_deg: {label: 'Windrichtung', unit: '°', short: 'Richtung'},
	temp_c: {label: 'Temperatur', unit: '°C', short: 'Temp'},
	pressure_qnh_hpa: {label: 'Luftdruck QNH', unit: 'hPa', short: 'Druck'},
};

const CONDITIONS = {
	value_above: {label: 'Wert ≥ Schwelle (überschritten)', needsWindow: false, symbol: '≥'},
	value_below: {label: 'Wert ≤ Schwelle (unterschritten)', needsWindow: false, symbol: '≤'},
	change_abs: {label: 'Veränderung zu gross (|Δ| ≥ Schwelle)', needsWindow: true, symbol: '|Δ| ≥'},
	change_up: {label: 'Starker Anstieg (Δ ≥ +Schwelle)', needsWindow: true, symbol: 'Δ ≥ +'},
	change_down: {label: 'Starker Abfall (Δ ≤ -Schwelle)', needsWindow: true, symbol: 'Δ ≤ -'},
};

const WINDOWS = {
	'10m': '10 Min.',
	'30m': '30 Min.',
	'1h': '1 Std.',
	'3h': '3 Std.',
};

function escapeHtml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function fmtVal(val, unit = '', signed = false) {
	if (val == null || Number.isNaN(val)) return '—';
	const num = Number(val);
	const sign = signed && num > 0 ? '+' : '';
	return `${sign}${num.toFixed(unit === '°' ? 0 : 1)}${unit ? ` ${unit}` : ''}`;
}

function trendBadgeClass(state) {
	if (state === 'rising_strong' || state === 'rising') return 'trend-up';
	if (state === 'falling_strong' || state === 'falling') return 'trend-down';
	if (state === 'shift') return 'trend-shift';
	return 'trend-flat';
}

function playAlertChime() {
	try {
		const AudioCtx = window.AudioContext || window.webkitAudioContext;
		if (!AudioCtx) return;
		const ctx = new AudioCtx();
		const now = ctx.currentTime;
		const freqs = [660, 880, 1100];
		freqs.forEach((f, idx) => {
			const osc = ctx.createOscillator();
			const gain = ctx.createGain();
			osc.type = 'sine';
			osc.frequency.setValueAtTime(f, now + idx * 0.11);
			gain.gain.setValueAtTime(0.001, now + idx * 0.11);
			gain.gain.exponentialRampToValueAtTime(0.11, now + idx * 0.11 + 0.02);
			gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.11 + 0.22);
			osc.connect(gain);
			gain.connect(ctx.destination);
			osc.start(now + idx * 0.11);
			osc.stop(now + idx * 0.11 + 0.24);
		});
	} catch {
		// Ignore autoplay restrictions gracefully
	}
}

export class StationsManager {
	constructor({
		windMap,
		getRefCoords = () => ({lat: 46.8499, lon: 9.5329}),
		onToast = () => {},
		onOpenStationsTab = () => {},
		onEnsureStationsVisible = () => {},
		getSoundEnabled = () => true,
	}) {
		this.windMap = windMap;
		this.getRefCoords = getRefCoords;
		this.onToast = onToast;
		this.onOpenStationsTab = onOpenStationsTab;
		this.onEnsureStationsVisible = onEnsureStationsVisible;
		this.getSoundEnabled = getSoundEnabled;

		this.stations = [];
		this.selectedAbbr = null;
		this.selectedHistory = null;
		this.selectedHours = 24;
		this.selectedChartMetric = 'wind'; // 'wind' | 'temp' | 'pressure'
		this.sortMode = 'nearest'; // 'nearest' | 'windiest' | 'name'
		this.stationsLoaded = false;
		this.alarmPollInterval = null;
		this.lastStationEvalMap = new Map();

		this._cacheDom();
		this._bindEvents();
		this._updatePushPermissionUI();
		this._renderAlarmsSection();
		this._startAlarmPolling();
	}

	_cacheDom() {
		this.el = {
			stationsTabBadge: document.getElementById('stations-alarm-badge'),
			searchInput: document.getElementById('station-search-input'),
			sortSelect: document.getElementById('station-sort-select'),
			refreshListBtn: document.getElementById('refresh-stations-btn'),
			listContainer: document.getElementById('stations-list'),
			detailContainer: document.getElementById('station-detail-view'),
			backToListBtn: document.getElementById('station-back-btn'),

			detailTitle: document.getElementById('st-detail-name'),
			detailMeta: document.getElementById('st-detail-meta'),
			detailFlyBtn: document.getElementById('st-detail-fly-btn'),
			detailAlarmBtn: document.getElementById('st-detail-alarm-btn'),
			detailRefreshBtn: document.getElementById('st-detail-refresh-btn'),
			detailKpis: document.getElementById('st-detail-kpis'),
			detailHoursBtns: document.querySelectorAll('.st-hours-btn'),
			detailMetricBtns: document.querySelectorAll('.st-metric-btn'),
			chartWrap: document.getElementById('st-chart-wrap'),
			trendSummary: document.getElementById('st-trend-summary'),

			pushStatusBadge: document.getElementById('push-perm-badge'),
			enablePushBtn: document.getElementById('enable-push-btn'),
			testPushBtn: document.getElementById('test-push-btn'),
			checkAlarmsNowBtn: document.getElementById('check-alarms-now-btn'),
			addAlarmBtn: document.getElementById('add-alarm-btn'),
			alarmsList: document.getElementById('alarms-list'),
			alarmLogWrap: document.getElementById('alarm-log-wrap'),
			alarmLogList: document.getElementById('alarm-log-list'),
			clearAlarmLogBtn: document.getElementById('clear-alarm-log-btn'),

			// Alarm Modal
			modal: document.getElementById('alarm-modal'),
			modalTitle: document.getElementById('alarm-modal-title'),
			modalClose: document.getElementById('alarm-modal-close'),
			modalCancel: document.getElementById('alarm-modal-cancel'),
			modalForm: document.getElementById('alarm-modal-form'),
			modalId: document.getElementById('alarm-id'),
			modalStation: document.getElementById('alarm-station-select'),
			modalMetric: document.getElementById('alarm-metric-select'),
			modalCondition: document.getElementById('alarm-condition-select'),
			modalThreshold: document.getElementById('alarm-threshold-input'),
			modalThresholdUnit: document.getElementById('alarm-threshold-unit'),
			modalWindowRow: document.getElementById('alarm-window-row'),
			modalWindow: document.getElementById('alarm-window-select'),
			modalCooldown: document.getElementById('alarm-cooldown-input'),

			pushStack: document.getElementById('push-alert-stack'),
		};
	}

	_bindEvents() {
		this.el.searchInput.addEventListener('input', () => this._renderStationsList());
		this.el.sortSelect.addEventListener('change', () => {
			this.sortMode = this.el.sortSelect.value;
			this._renderStationsList();
		});
		this.el.refreshListBtn.addEventListener('click', () => this.loadStations({forceToast: true}));

		this.el.backToListBtn.addEventListener('click', () => {
			this.selectedAbbr = null;
			this.selectedHistory = null;
			this.el.detailContainer.hidden = true;
			this.el.listContainer.hidden = false;
			this._syncMapMarkers();
		});

		this.el.detailFlyBtn.addEventListener('click', () => {
			const st = this.selectedHistory?.station;
			if (!st) return;
			this.onEnsureStationsVisible();
			this.windMap.flyTo(st.latitude, st.longitude, 12);
		});

		this.el.detailAlarmBtn.addEventListener('click', () => {
			const st = this.selectedHistory?.station;
			this.openAlarmModal(st ? {stationAbbr: st.abbr, stationName: st.name} : {});
		});

		this.el.detailRefreshBtn.addEventListener('click', () => {
			if (this.selectedAbbr) {
				this.selectStation(this.selectedAbbr, {flyTo: false});
			}
		});

		this.el.detailHoursBtns.forEach((btn) => {
			btn.addEventListener('click', () => {
				this.selectedHours = Number(btn.dataset.hours) || 24;
				this.el.detailHoursBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
				if (this.selectedAbbr) {
					this.selectStation(this.selectedAbbr, {flyTo: false});
				}
			});
		});

		this.el.detailMetricBtns.forEach((btn) => {
			btn.addEventListener('click', () => {
				this.selectedChartMetric = btn.dataset.chartMetric || 'wind';
				this.el.detailMetricBtns.forEach((b) => b.classList.toggle('is-active', b === btn));
				this._renderChart();
			});
		});

		// Push Notifications & Alarms Controls
		this.el.enablePushBtn.addEventListener('click', () => this._requestPushPermission());
		this.el.testPushBtn.addEventListener('click', () => {
			this._deliverPushNotification({
				title: '🔔 where2wind Test-Alarm',
				body: 'Push-Benachrichtigungen für Messstationen funktionieren einwandfrei!',
				stationAbbr: this.selectedAbbr || 'CHU',
				severity: 'info',
			});
		});
		this.el.checkAlarmsNowBtn.addEventListener('click', () => this.evaluateAlarms({manual: true}));
		this.el.addAlarmBtn.addEventListener('click', () => {
			const st = this.selectedHistory?.station;
			this.openAlarmModal(st ? {stationAbbr: st.abbr, stationName: st.name} : {});
		});
		this.el.clearAlarmLogBtn.addEventListener('click', () => {
			clearAlarmLog();
			this._renderAlarmsSection();
		});

		// Alarm Modal Events
		const closeModal = () => {
			this.el.modal.hidden = true;
		};
		this.el.modalClose.addEventListener('click', closeModal);
		this.el.modalCancel.addEventListener('click', closeModal);
		this.el.modal.addEventListener('click', (e) => {
			if (e.target === this.el.modal) closeModal();
		});

		const syncModalFields = () => {
			const metric = METRICS[this.el.modalMetric.value] || METRICS.wind_kmh;
			this.el.modalThresholdUnit.textContent = metric.unit;
			const cond = CONDITIONS[this.el.modalCondition.value] || CONDITIONS.value_above;
			this.el.modalWindowRow.hidden = !cond.needsWindow;
		};
		this.el.modalMetric.addEventListener('change', syncModalFields);
		this.el.modalCondition.addEventListener('change', syncModalFields);

		this.el.modalForm.addEventListener('submit', async (e) => {
			e.preventDefault();
			const abbr = this.el.modalStation.value;
			const stObj = this.stations.find((s) => s.abbr === abbr);
			const {alarm} = addOrUpdateStationAlarm({
				id: this.el.modalId.value || undefined,
				stationAbbr: abbr,
				stationName: stObj ? stObj.name : abbr,
				metric: this.el.modalMetric.value,
				condition: this.el.modalCondition.value,
				threshold: Number(this.el.modalThreshold.value),
				window: this.el.modalWindow.value,
				cooldownMin: Number(this.el.modalCooldown.value) || 15,
				enabled: true,
			});
			closeModal();
			this._renderAlarmsSection();
			this._syncMapMarkers();
			if (this.selectedHistory?.station?.abbr === alarm.stationAbbr) {
				this._renderChart();
			}
			this.onToast(`🔔 Alarm für ${alarm.stationName} (${alarm.stationAbbr}) aktiv`);

			// Prompt push permission nicely if still default
			if ('Notification' in window && Notification.permission === 'default') {
				this._requestPushPermission();
			}
			await this.evaluateAlarms({manual: false});
		});
	}

	async loadStations({forceToast = false} = {}) {
		try {
			const {lat, lon} = this.getRefCoords();
			const params = new URLSearchParams();
			if (!Number.isNaN(lat) && !Number.isNaN(lon)) {
				params.set('lat', String(lat));
				params.set('lon', String(lon));
			}
			const res = await fetch(`/ai/api/stations?${params.toString()}`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = await res.json();
			this.stations = data.stations || [];
			this.stationsLoaded = true;
			this._populateStationSelect();
			this._renderStationsList();
			this._syncMapMarkers();
			if (forceToast) {
				this.onToast(`${this.stations.length} MeteoSwiss Stationen aktualisiert`);
			}
		} catch {
			if (forceToast) {
				this.onToast('Messstationen konnten nicht geladen werden');
			}
		}
	}

	_populateStationSelect() {
		const sorted = [...this.stations].sort((a, b) => a.name.localeCompare(b.name, 'de'));
		this.el.modalStation.innerHTML = sorted
			.map(
				(s) =>
					`<option value="${escapeHtml(s.abbr)}">${escapeHtml(s.name)} (${escapeHtml(s.abbr)}, ${escapeHtml(s.canton)} · ${s.altitude_m != null ? `${Math.round(s.altitude_m)}m` : ''})</option>`
			)
			.join('');
	}

	_getActiveAlarmCodes() {
		return new Set(
			getStationAlarms()
				.filter((a) => a.enabled)
				.map((a) => a.stationAbbr)
		);
	}

	_syncMapMarkers() {
		if (!this.stationsLoaded) return;
		this.windMap.renderStationMarkers(
			this.stations,
			this._getActiveAlarmCodes(),
			this.selectedAbbr
		);
	}

	refreshColors() {
		this._syncMapMarkers();
		if (this.stationsLoaded) {
			this._renderStationsList();
		}
		if (this.selectedHistory) {
			this._renderStationDetail();
		}
	}

	_renderStationsList() {
		if (!this.stationsLoaded) {
			this.el.listContainer.innerHTML =
				'<div class="empty-state">Lade MeteoSwiss Messstationen…</div>';
			return;
		}

		const q = (this.el.searchInput.value || '').trim().toLowerCase();
		let items = this.stations.filter((s) => {
			if (!q) return true;
			return `${s.abbr} ${s.name} ${s.canton}`.toLowerCase().includes(q);
		});

		if (this.sortMode === 'windiest') {
			items = [...items].sort(
				(a, b) => (b.current?.wind_kmh ?? -1) - (a.current?.wind_kmh ?? -1)
			);
		} else if (this.sortMode === 'name') {
			items = [...items].sort((a, b) => a.name.localeCompare(b.name, 'de'));
		} else {
			items = [...items].sort((a, b) => (a.distance_km ?? 9999) - (b.distance_km ?? 9999));
		}

		const alarmCodes = this._getActiveAlarmCodes();
		const shown = items.slice(0, 60);

		if (shown.length === 0) {
			this.el.listContainer.innerHTML = `<div class="empty-state">Keine Messstation gefunden für «${escapeHtml(q)}».</div>`;
			return;
		}

		this.el.listContainer.innerHTML = shown
			.map((s) => {
				const cur = s.current;
				const wind = cur?.wind_kmh;
				const gust = cur?.gust_kmh;
				const dir = cur?.direction_deg;
				const color = wind != null ? speedToColor(wind) : '#64748b';
				const hasAlarm = alarmCodes.has(s.abbr);

				return `
					<div class="station-row" data-abbr="${escapeHtml(s.abbr)}">
						<div class="station-row-left">
							<div class="station-row-title">
								<span class="st-code-badge">${escapeHtml(s.abbr)}</span>
								<strong>${escapeHtml(s.name)}</strong>
								${hasAlarm ? '<span class="st-alarm-dot" title="Aktiver Alarm">🔔</span>' : ''}
							</div>
							<div class="station-row-sub">
								${escapeHtml(s.canton)} · ${s.altitude_m != null ? `${Math.round(s.altitude_m)} m` : '—'}
								${s.distance_km != null ? ` · ${s.distance_km} km` : ''}
								${cur?.temp_c != null ? ` · ${cur.temp_c}°C` : ''}
							</div>
						</div>
						<div class="station-row-right">
							<div class="st-live-speed" style="color:${color}">
								${wind != null ? `${wind} <small>km/h</small>` : '—'}
							</div>
							<div class="st-live-sub">
								${gust != null ? `Böen ${gust}` : ''}
								${dir != null ? ` · ${Math.round(dir)}° ${degToCardinal(dir)}` : ''}
							</div>
						</div>
					</div>
				`;
			})
			.join('');

		this.el.listContainer.querySelectorAll('.station-row').forEach((row) => {
			row.addEventListener('click', () => {
				this.selectStation(row.dataset.abbr, {flyTo: true});
			});
		});
	}

	async selectStation(abbr, {flyTo = true, openTab = false} = {}) {
		const code = String(abbr || '').trim().toUpperCase();
		if (!code) return;
		this.selectedAbbr = code;
		if (openTab) {
			this.onOpenStationsTab();
		}

		this.el.listContainer.hidden = true;
		this.el.detailContainer.hidden = false;
		this.el.detailTitle.textContent = `${code} lädt…`;
		this.el.detailMeta.textContent = '10-Minuten-Messwerte & Trend werden geladen…';
		this.el.detailKpis.innerHTML = '';
		this.el.chartWrap.innerHTML = '<div class="empty-state">Lade Verlauf…</div>';
		this.el.trendSummary.innerHTML = '';
		this._syncMapMarkers();

		try {
			const res = await fetch(`/ai/api/stations/${encodeURIComponent(code)}/history?hours=${this.selectedHours}`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = await res.json();
			this.selectedHistory = data;
			this._renderStationDetail();
			if (flyTo && data.station) {
				this.windMap.flyTo(data.station.latitude, data.station.longitude, 11);
			}
		} catch {
			this.el.detailMeta.textContent = 'Messdaten konnten nicht geladen werden.';
			this.el.chartWrap.innerHTML = '<div class="empty-state">Fehler beim Laden der Stationsdaten.</div>';
		}
	}

	_renderStationDetail() {
		const data = this.selectedHistory;
		if (!data) return;
		const {station, latest, trends} = data;

		this.el.detailTitle.textContent = `${station.name} (${station.abbr})`;
		const altStr = station.altitude_m != null ? `${Math.round(station.altitude_m)} m ü. M.` : '';
		const timeStr = latest?.time_local ? `Stand ${latest.time_local}` : 'Keine aktuellen Werte';
		this.el.detailMeta.textContent = [station.canton, altStr, station.exposition, timeStr]
			.filter(Boolean)
			.join(' · ');

		const wT = trends?.wind_kmh || {};
		const gT = trends?.gust_kmh || {};
		const dT = trends?.direction_deg || {};
		const tT = trends?.temp_c || {};
		const pT = trends?.pressure_qnh_hpa || {};

		const windColor = latest?.wind_kmh != null ? speedToColor(latest.wind_kmh) : 'var(--text-primary)';
		const gustColor = latest?.gust_kmh != null ? speedToColor(latest.gust_kmh) : 'var(--text-primary)';

		this.el.detailKpis.innerHTML = `
			<div class="st-kpi-card">
				<span class="st-kpi-lbl">Windmittel</span>
				<strong class="st-kpi-val" style="color:${windColor}">${fmtVal(latest?.wind_kmh, 'km/h')}</strong>
				<span class="st-trend-pill ${trendBadgeClass(wT.state)}" title="${escapeHtml(wT.label || '')}">
					${wT.arrow || '•'} ${fmtVal(wT.delta_1h, 'km/h', true)} <small>/1h</small>
				</span>
			</div>
			<div class="st-kpi-card">
				<span class="st-kpi-lbl">Böenspitze</span>
				<strong class="st-kpi-val" style="color:${gustColor}">${fmtVal(latest?.gust_kmh, 'km/h')}</strong>
				<span class="st-trend-pill ${trendBadgeClass(gT.state)}" title="${escapeHtml(gT.label || '')}">
					${gT.arrow || '•'} ${fmtVal(gT.delta_1h, 'km/h', true)} <small>/1h</small>
				</span>
			</div>
			<div class="st-kpi-card">
				<span class="st-kpi-lbl">Windrichtung</span>
				<strong class="st-kpi-val">
					${latest?.direction_deg != null ? `${Math.round(latest.direction_deg)}° ${degToCardinal(latest.direction_deg)}` : '—'}
				</strong>
				<span class="st-trend-pill ${trendBadgeClass(dT.state)}">
					${dT.arrow || '•'} ${fmtVal(dT.delta_1h, '°', true)} <small>/1h</small>
				</span>
			</div>
			<div class="st-kpi-card">
				<span class="st-kpi-lbl">Temp & QNH</span>
				<strong class="st-kpi-val">
					${latest?.temp_c != null ? `${latest.temp_c}°C` : '—'} · ${latest?.pressure_qnh_hpa != null ? `${Math.round(latest.pressure_qnh_hpa)}` : '—'} <small>hPa</small>
				</strong>
				<span class="st-trend-pill ${trendBadgeClass(pT.state)}">
					${pT.arrow || '•'} ${fmtVal(pT.delta_3h, 'hPa', true)} <small>/3h</small>
				</span>
			</div>
		`;

		// Multi-window Trend Breakdown
		const peakTxt = trends?.peak_gust
			? `Max. Böe (${data.hours}h): <strong>${trends.peak_gust.gust_kmh} km/h</strong> (${trends.peak_gust.time_local})`
			: '';
		const windStats = wT.stats
			? `Ø ${wT.stats.avg} · Min ${wT.stats.min} · Max ${wT.stats.max} km/h`
			: '';
		const slopeTxt = wT.slope_per_hour != null
			? `${wT.slope_per_hour > 0 ? '+' : ''}${wT.slope_per_hour.toFixed(1)} km/h pro Std.`
			: '—';

		this.el.trendSummary.innerHTML = `
			<div class="trend-box-head">
				<span class="section-label">Entwicklung & Trend</span>
				<span class="mono-muted">Steigung (3h): ${slopeTxt}</span>
			</div>
			<div class="trend-table">
				<div class="trend-row header">
					<span>Grösse</span><span>Δ 1h</span><span>Δ 3h</span><span>Δ 6h</span>
				</div>
				<div class="trend-row">
					<span>Wind (km/h)</span>
					<span class="${wT.delta_1h > 2 ? 'txt-up' : wT.delta_1h < -2 ? 'txt-down' : ''}">${fmtVal(wT.delta_1h, '', true)}</span>
					<span class="${wT.delta_3h > 3 ? 'txt-up' : wT.delta_3h < -3 ? 'txt-down' : ''}">${fmtVal(wT.delta_3h, '', true)}</span>
					<span>${fmtVal(wT.delta_6h, '', true)}</span>
				</div>
				<div class="trend-row">
					<span>Böen (km/h)</span>
					<span class="${gT.delta_1h > 4 ? 'txt-up' : gT.delta_1h < -4 ? 'txt-down' : ''}">${fmtVal(gT.delta_1h, '', true)}</span>
					<span class="${gT.delta_3h > 5 ? 'txt-up' : gT.delta_3h < -5 ? 'txt-down' : ''}">${fmtVal(gT.delta_3h, '', true)}</span>
					<span>${fmtVal(gT.delta_6h, '', true)}</span>
				</div>
				<div class="trend-row">
					<span>Richtung (°)</span>
					<span>${fmtVal(dT.delta_1h, '°', true)}</span>
					<span>${fmtVal(dT.delta_3h, '°', true)}</span>
					<span>${fmtVal(dT.delta_6h, '°', true)}</span>
				</div>
				<div class="trend-row">
					<span>Temp (°C)</span>
					<span>${fmtVal(tT.delta_1h, '', true)}</span>
					<span>${fmtVal(tT.delta_3h, '', true)}</span>
					<span>${fmtVal(tT.delta_6h, '', true)}</span>
				</div>
				<div class="trend-row">
					<span>Druck (hPa)</span>
					<span>${fmtVal(pT.delta_1h, '', true)}</span>
					<span class="${pT.delta_3h > 1 ? 'txt-up' : pT.delta_3h < -1 ? 'txt-down' : ''}">${fmtVal(pT.delta_3h, '', true)}</span>
					<span>${fmtVal(pT.delta_6h, '', true)}</span>
				</div>
			</div>
			<div class="trend-foot">
				<span>${peakTxt}</span>
				<span class="mono-muted">${windStats}</span>
			</div>
		`;

		this._renderChart();
	}

	_renderChart() {
		const data = this.selectedHistory;
		const series = data?.series || [];
		if (series.length < 2) {
			this.el.chartWrap.innerHTML = '<div class="empty-state">Zu wenig Verlaufsdaten für Diagramm.</div>';
			return;
		}

		const mode = this.selectedChartMetric; // 'wind' | 'temp' | 'pressure'
		const primaryKey = mode === 'wind' ? 'wind_kmh' : mode === 'temp' ? 'temp_c' : 'pressure_qnh_hpa';
		const secondaryKey = mode === 'wind' ? 'gust_kmh' : null;
		const unit = mode === 'wind' ? 'km/h' : mode === 'temp' ? '°C' : 'hPa';
		const primaryColor = mode === 'wind' ? '#38bdf8' : mode === 'temp' ? '#fb7185' : '#a78bfa';

		const values = [];
		for (const p of series) {
			if (p[primaryKey] != null) values.push(p[primaryKey]);
			if (secondaryKey && p[secondaryKey] != null) values.push(p[secondaryKey]);
		}
		if (values.length === 0) {
			this.el.chartWrap.innerHTML = `<div class="empty-state">Keine Messwerte für ${unit} vorhanden.</div>`;
			return;
		}

		// Include active value-alarm thresholds on this station/metric so they show cleanly on the chart
		const activeThresholdAlarms = getStationAlarms().filter(
			(a) =>
				a.enabled &&
				a.stationAbbr === data.station.abbr &&
				(a.condition === 'value_above' || a.condition === 'value_below') &&
				(a.metric === primaryKey || (secondaryKey && a.metric === secondaryKey))
		);
		for (const al of activeThresholdAlarms) {
			values.push(al.threshold);
		}

		let minV = Math.min(...values);
		let maxV = Math.max(...values);
		if (mode === 'wind') minV = 0;
		if (maxV - minV < 2) {
			maxV += 1;
			minV = mode === 'wind' ? 0 : minV - 1;
		}
		const padTop = (maxV - minV) * 0.12;
		maxV += padTop;
		if (mode !== 'wind') minV -= padTop * 0.6;

		const W = 320;
		const H = 154;
		const padL = 34;
		const padR = 10;
		const padT = 10;
		const padB = 22;
		const plotW = W - padL - padR;
		const plotH = H - padT - padB;

		const xAt = (i) => padL + (i / (series.length - 1)) * plotW;
		const yAt = (v) => padT + (1 - (v - minV) / (maxV - minV)) * plotH;

		const buildLinePath = (key) => {
			let d = '';
			let open = false;
			series.forEach((p, idx) => {
				const v = p[key];
				if (v == null) {
					open = false;
					return;
				}
				const x = xAt(idx).toFixed(1);
				const y = yAt(v).toFixed(1);
				d += `${open ? 'L' : 'M'}${x},${y} `;
				open = true;
			});
			return d.trim();
		};

		const primaryPath = buildLinePath(primaryKey);
		const secondaryPath = secondaryKey ? buildLinePath(secondaryKey) : '';

		// Area path for primary series
		const validIdx = series
			.map((p, idx) => ({idx, v: p[primaryKey]}))
			.filter((x) => x.v != null);
		let areaPath = '';
		if (validIdx.length >= 2) {
			const firstX = xAt(validIdx[0].idx).toFixed(1);
			const lastX = xAt(validIdx[validIdx.length - 1].idx).toFixed(1);
			const baseY = (padT + plotH).toFixed(1);
			areaPath = `${primaryPath} L${lastX},${baseY} L${firstX},${baseY} Z`;
		}

		// Grid horizontal ticks (4 levels)
		const gridLines = [];
		for (let step = 0; step <= 3; step++) {
			const v = minV + ((maxV - minV) * step) / 3;
			const y = yAt(v).toFixed(1);
			gridLines.push(
				`<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="chart-grid-line"/>` +
				`<text x="${padL - 5}" y="${Number(y) + 3}" text-anchor="end" class="chart-axis-lbl">${Math.round(v)}</text>`
			);
		}

		// X-axis time ticks (4 labels)
		const xLabels = [];
		const tickCount = 4;
		for (let t = 0; t < tickCount; t++) {
			const idx = Math.round((t * (series.length - 1)) / (tickCount - 1));
			const pt = series[idx];
			const x = xAt(idx).toFixed(1);
			xLabels.push(
				`<text x="${x}" y="${H - 5}" text-anchor="${t === 0 ? 'start' : t === tickCount - 1 ? 'end' : 'middle'}" class="chart-axis-lbl">${escapeHtml(pt.hour_label)}</text>`
			);
		}

		// Alarm threshold reference lines
		const alarmLines = activeThresholdAlarms
			.map((al) => {
				const y = yAt(al.threshold).toFixed(1);
				return `
					<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" class="chart-alarm-line"/>
					<text x="${W - padR - 2}" y="${Number(y) - 3}" text-anchor="end" class="chart-alarm-lbl">🔔 ${al.threshold} ${unit}</text>
				`;
			})
			.join('');

		const legendHtml = mode === 'wind'
			? `<div class="chart-legend"><span><i style="background:${primaryColor}"></i>Windmittel</span><span><i class="dashed" style="background:#fbbf24"></i>Böen</span><span id="st-chart-hover" class="chart-hover-readout">Maus über Verlauf bewegen</span></div>`
			: `<div class="chart-legend"><span><i style="background:${primaryColor}"></i>${mode === 'temp' ? 'Temperatur (°C)' : 'Luftdruck QNH (hPa)'}</span><span id="st-chart-hover" class="chart-hover-readout">Maus über Verlauf bewegen</span></div>`;

		this.el.chartWrap.innerHTML = `
			${legendHtml}
			<svg id="st-history-svg" class="st-history-svg" viewBox="0 0 ${W} ${H}">
				<defs>
					<linearGradient id="st-area-grad" x1="0" y1="0" x2="0" y2="1">
						<stop offset="0%" stop-color="${primaryColor}" stop-opacity="0.32"/>
						<stop offset="100%" stop-color="${primaryColor}" stop-opacity="0.02"/>
					</linearGradient>
				</defs>
				${gridLines.join('')}
				${xLabels.join('')}
				${areaPath ? `<path d="${areaPath}" fill="url(#st-area-grad)"/>` : ''}
				${secondaryPath ? `<path d="${secondaryPath}" fill="none" stroke="#fbbf24" stroke-width="1.5" stroke-dasharray="3.5 2.5"/>` : ''}
				${primaryPath ? `<path d="${primaryPath}" fill="none" stroke="${primaryColor}" stroke-width="2.1" stroke-linejoin="round" stroke-linecap="round"/>` : ''}
				${alarmLines}
				<line id="st-crosshair" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" class="chart-crosshair" opacity="0"/>
				<circle id="st-hover-dot" cx="0" cy="0" r="3.6" fill="${primaryColor}" stroke="#0b1220" stroke-width="1.5" opacity="0"/>
				<rect id="st-hover-rect" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="transparent" style="cursor:crosshair"/>
			</svg>
		`;

		const hoverRect = document.getElementById('st-hover-rect');
		const crosshair = document.getElementById('st-crosshair');
		const dot = document.getElementById('st-hover-dot');
		const readout = document.getElementById('st-chart-hover');

		const updateHover = (e) => {
			const rect = hoverRect.getBoundingClientRect();
			const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
			const idx = Math.round(ratio * (series.length - 1));
			const pt = series[idx];
			if (!pt) return;

			const cx = xAt(idx);
			crosshair.setAttribute('x1', cx.toFixed(1));
			crosshair.setAttribute('x2', cx.toFixed(1));
			crosshair.setAttribute('opacity', '1');

			const val = pt[primaryKey];
			if (val != null) {
				dot.setAttribute('cx', cx.toFixed(1));
				dot.setAttribute('cy', yAt(val).toFixed(1));
				dot.setAttribute('opacity', '1');
			} else {
				dot.setAttribute('opacity', '0');
			}

			if (mode === 'wind') {
				const dirTxt = pt.direction_deg != null ? ` · ${Math.round(pt.direction_deg)}° ${degToCardinal(pt.direction_deg)}` : '';
				const gustTxt = pt.gust_kmh != null ? ` / Böen ${pt.gust_kmh}` : '';
				readout.textContent = `${pt.time_local}: ${pt.wind_kmh ?? '—'}${gustTxt} km/h${dirTxt}`;
			} else {
				readout.textContent = `${pt.time_local}: ${fmtVal(val, unit)}`;
			}
		};

		hoverRect.addEventListener('pointermove', updateHover);
		hoverRect.addEventListener('pointerdown', updateHover);
		hoverRect.addEventListener('pointerleave', () => {
			crosshair.setAttribute('opacity', '0');
			dot.setAttribute('opacity', '0');
			readout.textContent = 'Maus über Verlauf bewegen';
		});
	}

	// =========================================================================
	// Alarm Engine & Push Notifications
	// =========================================================================

	openAlarmModal(prefill = {}) {
		if (!this.stationsLoaded) {
			this.loadStations();
		}
		this.el.modalTitle.textContent = prefill.id ? 'Stations-Alarm bearbeiten' : 'Neuen Stations-Alarm erstellen';
		this.el.modalId.value = prefill.id || '';
		if (prefill.stationAbbr) {
			this.el.modalStation.value = prefill.stationAbbr;
		}
		this.el.modalMetric.value = prefill.metric || 'wind_kmh';
		this.el.modalCondition.value = prefill.condition || 'value_above';
		this.el.modalThreshold.value = prefill.threshold ?? 25;
		this.el.modalWindow.value = prefill.window || '1h';
		this.el.modalCooldown.value = prefill.cooldownMin ?? 15;

		const metric = METRICS[this.el.modalMetric.value] || METRICS.wind_kmh;
		this.el.modalThresholdUnit.textContent = metric.unit;
		const cond = CONDITIONS[this.el.modalCondition.value] || CONDITIONS.value_above;
		this.el.modalWindowRow.hidden = !cond.needsWindow;

		this.el.modal.hidden = false;
		this.el.modalThreshold.focus();
	}

	async _requestPushPermission() {
		if (!('Notification' in window)) {
			this._updatePushPermissionUI();
			this.onToast('Browser unterstützt keine OS-Push-API – In-App-Popups sind aktiv');
			return;
		}
		try {
			const perm = await Notification.requestPermission();
			this._updatePushPermissionUI();
			if (perm === 'granted') {
				this.onToast('✓ Push-Benachrichtigungen aktiviert');
			} else {
				this.onToast('OS-Push blockiert – In-App-Push-Popups bleiben aktiv');
			}
		} catch {
			this._updatePushPermissionUI();
		}
	}

	_updatePushPermissionUI() {
		if (!('Notification' in window)) {
			this.el.pushStatusBadge.textContent = 'Nur In-App';
			this.el.pushStatusBadge.className = 'micro-pill';
			this.el.enablePushBtn.hidden = true;
			return;
		}
		const perm = Notification.permission;
		if (perm === 'granted') {
			this.el.pushStatusBadge.textContent = 'Push aktiv';
			this.el.pushStatusBadge.className = 'micro-pill ok';
			this.el.enablePushBtn.hidden = true;
		} else if (perm === 'denied') {
			this.el.pushStatusBadge.textContent = 'OS blockiert (In-App aktiv)';
			this.el.pushStatusBadge.className = 'micro-pill warn';
			this.el.enablePushBtn.hidden = true;
		} else {
			this.el.pushStatusBadge.textContent = 'Push nicht freigegeben';
			this.el.pushStatusBadge.className = 'micro-pill';
			this.el.enablePushBtn.hidden = false;
		}
	}

	_startAlarmPolling() {
		if (this.alarmPollInterval) clearInterval(this.alarmPollInterval);
		// Evaluate active alarms every 60 seconds
		this.alarmPollInterval = setInterval(() => {
			this.evaluateAlarms({manual: false});
		}, 60_000);
		// Run an initial check shortly after startup if alarms exist
		setTimeout(() => {
			if (getStationAlarms().some((a) => a.enabled)) {
				this.evaluateAlarms({manual: false});
			}
		}, 2500);
	}

	async evaluateAlarms({manual = false} = {}) {
		const alarms = getStationAlarms().filter((a) => a.enabled);
		if (alarms.length === 0) {
			if (manual) this.onToast('Keine aktiven Alarme konfiguriert');
			return;
		}

		const uniqueCodes = [...new Set(alarms.map((a) => a.stationAbbr))];
		try {
			const res = await fetch('/ai/api/stations/alarms/evaluate', {
				method: 'POST',
				headers: {'Content-Type': 'application/json'},
				body: JSON.stringify({stations: uniqueCodes}),
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const payload = await res.json();
			const stationsMap = payload.stations || {};

			let triggeredCount = 0;
			const nowMs = Date.now();

			for (const alarm of alarms) {
				const stData = stationsMap[alarm.stationAbbr];
				if (!stData || !stData.latest) continue;
				this.lastStationEvalMap.set(alarm.stationAbbr, stData);

				const check = this._checkAlarmCondition(alarm, stData);
				if (!check.triggered) continue;

				// Cooldown check (manual check still respects cooldown unless reset)
				if (alarm.lastTriggeredAt) {
					const elapsedMin = (nowMs - new Date(alarm.lastTriggeredAt).getTime()) / 60_000;
					if (elapsedMin < (alarm.cooldownMin || 15)) {
						continue;
					}
				}

				triggeredCount++;
				markAlarmTriggered(alarm.id, check.summary);
				appendAlarmLog({
					alarmId: alarm.id,
					stationAbbr: alarm.stationAbbr,
					stationName: stData.station?.name || alarm.stationName,
					summary: check.summary,
					detail: check.detail,
				});

				this._deliverPushNotification({
					title: `🚨 Alarm: ${stData.station?.name || alarm.stationAbbr} (${alarm.stationAbbr})`,
					body: `${check.summary} — ${check.detail}`,
					stationAbbr: alarm.stationAbbr,
					severity: 'alarm',
				});
			}

			this._renderAlarmsSection();
			if (manual) {
				this.onToast(
					triggeredCount > 0
						? `🚨 ${triggeredCount} Alarm${triggeredCount > 1 ? 'e' : ''} ausgelöst!`
						: `✓ ${alarms.length} Alarm${alarms.length > 1 ? 'e' : ''} geprüft – keine Auslösung`
				);
			}
		} catch {
			if (manual) this.onToast('Alarmprüfung fehlgeschlagen');
		}
	}

	_checkAlarmCondition(alarm, stData) {
		const metricDef = METRICS[alarm.metric] || METRICS.wind_kmh;
		const latestVal = stData.latest?.[alarm.metric];
		const trendObj = stData.trends?.[alarm.metric];
		const deltaKey = `delta_${alarm.window || '1h'}`;
		const deltaVal = trendObj?.[deltaKey];
		const threshold = Number(alarm.threshold);
		const winLbl = WINDOWS[alarm.window] || alarm.window || '1h';

		if (alarm.condition === 'value_above') {
			if (latestVal != null && latestVal >= threshold) {
				return {
					triggered: true,
					summary: `${metricDef.label}: ${fmtVal(latestVal, metricDef.unit)} (≥ ${threshold} ${metricDef.unit})`,
					detail: `Stand ${stData.latest.time_local || ''}`,
				};
			}
		} else if (alarm.condition === 'value_below') {
			if (latestVal != null && latestVal <= threshold) {
				return {
					triggered: true,
					summary: `${metricDef.label}: ${fmtVal(latestVal, metricDef.unit)} (≤ ${threshold} ${metricDef.unit})`,
					detail: `Stand ${stData.latest.time_local || ''}`,
				};
			}
		} else if (alarm.condition === 'change_abs') {
			if (deltaVal != null && Math.abs(deltaVal) >= threshold) {
				return {
					triggered: true,
					summary: `${metricDef.label} Veränderung ${fmtVal(deltaVal, metricDef.unit, true)} in ${winLbl}`,
					detail: `Aktuell ${fmtVal(latestVal, metricDef.unit)} (Grenze ±${threshold})`,
				};
			}
		} else if (alarm.condition === 'change_up') {
			if (deltaVal != null && deltaVal >= threshold) {
				return {
					triggered: true,
					summary: `${metricDef.label} Anstieg ${fmtVal(deltaVal, metricDef.unit, true)} in ${winLbl}`,
					detail: `Aktuell ${fmtVal(latestVal, metricDef.unit)} (Grenze +${threshold})`,
				};
			}
		} else if (alarm.condition === 'change_down') {
			if (deltaVal != null && deltaVal <= -threshold) {
				return {
					triggered: true,
					summary: `${metricDef.label} Abfall ${fmtVal(deltaVal, metricDef.unit, true)} in ${winLbl}`,
					detail: `Aktuell ${fmtVal(latestVal, metricDef.unit)} (Grenze -${threshold})`,
				};
			}
		}

		return {triggered: false};
	}

	_deliverPushNotification({title, body, stationAbbr, severity = 'alarm'}) {
		if (this.getSoundEnabled()) {
			playAlertChime();
		}

		// 1. Native Browser Desktop Push Notification (if permitted)
		if ('Notification' in window && Notification.permission === 'granted') {
			try {
				const notif = new Notification(title, {
					body,
					tag: `w2w-alarm-${stationAbbr}-${Date.now()}`,
					silent: false,
				});
				notif.onclick = () => {
					window.focus();
					if (stationAbbr) {
						this.selectStation(stationAbbr, {flyTo: true, openTab: true});
					}
					notif.close();
				};
			} catch {
				// Fallback to in-app popup below
			}
		}

		// 2. Always show sleek visible In-App Push Popup Banner
		const card = document.createElement('div');
		card.className = `push-alert-card severity-${severity}`;
		card.innerHTML = `
			<div class="push-alert-head">
				<strong>${escapeHtml(title)}</strong>
				<button type="button" class="hs-mini-btn js-dismiss" aria-label="Schliessen">✕</button>
			</div>
			<p class="push-alert-body">${escapeHtml(body)}</p>
			<div class="push-alert-actions">
				${stationAbbr ? `<button type="button" class="mini-pill-btn js-open-st">Station ${escapeHtml(stationAbbr)} öffnen</button>` : ''}
			</div>
		`;

		const dismiss = () => {
			card.classList.add('is-leaving');
			setTimeout(() => card.remove(), 220);
		};
		card.querySelector('.js-dismiss')?.addEventListener('click', dismiss);
		card.querySelector('.js-open-st')?.addEventListener('click', () => {
			this.selectStation(stationAbbr, {flyTo: true, openTab: true});
			dismiss();
		});

		this.el.pushStack.prepend(card);
		setTimeout(dismiss, 14_000);
	}

	_renderAlarmsSection() {
		const alarms = getStationAlarms();
		const activeCount = alarms.filter((a) => a.enabled).length;
		this.el.stationsTabBadge.textContent = String(activeCount);
		this.el.stationsTabBadge.hidden = activeCount === 0;

		if (alarms.length === 0) {
			this.el.alarmsList.innerHTML =
				'<div class="empty-state compact">Noch keine Stations-Alarme. Erstelle einen Alarm für Schwellenwerte oder starke Veränderungen (Trend-Sprung).</div>';
		} else {
			this.el.alarmsList.innerHTML = alarms
				.map((al) => {
					const m = METRICS[al.metric] || METRICS.wind_kmh;
					const c = CONDITIONS[al.condition] || CONDITIONS.value_above;
					const winStr = c.needsWindow ? ` / ${WINDOWS[al.window] || al.window}` : '';
					const lastStr = al.lastTriggerText
						? `<div class="alarm-last-hit">Zuletzt: ${escapeHtml(al.lastTriggerText)}</div>`
						: '';

					return `
						<div class="alarm-card ${al.enabled ? 'is-enabled' : 'is-paused'}" data-alarm-id="${escapeHtml(al.id)}">
							<div class="alarm-card-top">
								<button type="button" class="alarm-station-link js-alarm-open">
									<span class="st-code-badge">${escapeHtml(al.stationAbbr)}</span>
									<strong>${escapeHtml(al.stationName)}</strong>
								</button>
								<div class="alarm-card-btns">
									<button type="button" class="hs-mini-btn js-alarm-toggle" title="${al.enabled ? 'Pausieren' : 'Aktivieren'}">${al.enabled ? '🔔' : '🔕'}</button>
									${al.lastTriggeredAt ? '<button type="button" class="hs-mini-btn js-alarm-reset" title="Cooldown zurücksetzen">↺</button>' : ''}
									<button type="button" class="hs-mini-btn js-alarm-edit" title="Bearbeiten">✎</button>
									<button type="button" class="hs-mini-btn del js-alarm-del" title="Löschen">✕</button>
								</div>
							</div>
							<div class="alarm-rule-line">
								${escapeHtml(m.label)} <strong>${c.symbol} ${al.threshold} ${m.unit}${winStr}</strong>
							</div>
							${lastStr}
						</div>
					`;
				})
				.join('');

			this.el.alarmsList.querySelectorAll('.alarm-card').forEach((card) => {
				const alarm = alarms.find((a) => a.id === card.dataset.alarmId);
				if (!alarm) return;

				card.querySelector('.js-alarm-open')?.addEventListener('click', () => {
					this.selectStation(alarm.stationAbbr, {flyTo: true});
				});
				card.querySelector('.js-alarm-toggle')?.addEventListener('click', () => {
					toggleStationAlarm(alarm.id);
					this._renderAlarmsSection();
					this._syncMapMarkers();
					if (this.selectedHistory?.station?.abbr === alarm.stationAbbr) this._renderChart();
				});
				card.querySelector('.js-alarm-reset')?.addEventListener('click', () => {
					resetAlarmCooldown(alarm.id);
					this._renderAlarmsSection();
					this.onToast('Alarm-Cooldown zurückgesetzt');
				});
				card.querySelector('.js-alarm-edit')?.addEventListener('click', () => {
					this.openAlarmModal(alarm);
				});
				card.querySelector('.js-alarm-del')?.addEventListener('click', () => {
					removeStationAlarm(alarm.id);
					this._renderAlarmsSection();
					this._syncMapMarkers();
					if (this.selectedHistory?.station?.abbr === alarm.stationAbbr) this._renderChart();
				});
			});
		}

		// Trigger Log
		const log = getAlarmLog();
		this.el.alarmLogWrap.hidden = log.length === 0;
		this.el.alarmLogList.innerHTML = log
			.slice(0, 6)
			.map((item) => {
				const dt = new Date(item.triggeredAt);
				const timeTxt = dt.toLocaleTimeString('de-CH', {hour: '2-digit', minute: '2-digit'});
				return `
					<div class="alarm-log-row">
						<span class="mono-muted">${timeTxt}</span>
						<span><strong>${escapeHtml(item.stationAbbr)}</strong> ${escapeHtml(item.summary)}</span>
					</div>
				`;
			})
			.join('');
	}
}
