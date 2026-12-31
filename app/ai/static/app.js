/**
 * Main controller for where2wind /ai
 * Connects WindCompass, WindMap, LocalStorage history & homespots,
 * swisstopo geocoding, and FastAPI endpoints (/user/request, /ai/api/*).
 */

import {WindCompass, degToCardinal, kmhToBeaufort} from './compass.js';
import {WindMap, speedToColor} from './map.js';
import {StationsManager} from './stations.js';
import {
	WIND_COLOR_PRESETS,
	addOrUpdateHomespot,
	clearSearchHistory,
	getHomespots,
	getPrefs,
	getSearchHistory,
	getWindColorScale,
	isLocationHomespot,
	recordSearchHistory,
	removeHistoryItem,
	removeHomespot,
	resetWindColorScale,
	savePrefs,
	saveWindColorScale,
	searchSavedHistory,
} from './storage.js';

const PRESETS = {
	drone: {minSpeed: 0, maxSpeed: 22, direction: 270, deviation: 180},
	paragliding: {minSpeed: 5, maxSpeed: 25, direction: 270, deviation: 40},
	kite: {minSpeed: 18, maxSpeed: 48, direction: 225, deviation: 35},
	all: {minSpeed: 0, maxSpeed: 80, direction: 0, deviation: 180},
};

function escapeHtml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

function stripHtmlTags(str) {
	return String(str ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
}

function formatRelativeTime(iso) {
	if (!iso) return '';
	const diffSec = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
	if (diffSec < 60) return 'gerade eben';
	if (diffSec < 3600) return `vor ${Math.floor(diffSec / 60)} Min.`;
	if (diffSec < 86400) return `vor ${Math.floor(diffSec / 3600)} Std.`;
	return `vor ${Math.floor(diffSec / 86400)} Tg.`;
}

function parseIconTimeKeyToIso(key) {
	// Converts "DD.MM.YY-HH:MM" -> "20YY-MM-DDTHH:MM"
	const match = /^(\d{2})\.(\d{2})\.(\d{2})-(\d{2}):(\d{2})$/.exec(key);
	if (!match) return null;
	const [, dd, mm, yy, hh, mi] = match;
	return `20${yy}-${mm}-${dd}T${hh}:${mi}`;
}

class Where2WindApp {
	constructor() {
		this.prefs = getPrefs();
		this.selectedName = 'Chur (GR)';
		this.selectedRegion = 'Graubünden';
		this.activeHomespotId = null;
		this.homespotSummaries = new Map();
		this.lastWindResponse = null;
		this.paraglidingSites = [];
		this.paraglidingLoaded = false;
		this.dataReady = false;
		this.statusPollTimer = null;
		this.geocodeDebounce = null;
		this.toastTimer = null;

		this._cacheDom();
		this._applyTheme(this.prefs.theme);
		this._initMap();
		this._initStationsManager();
		this._initCompass();
		this._populateFallbackTimes();
		this._bindUIEvents();
		this._syncLayerControlsFromPrefs();
		this._renderWindLegend();
		this._updateSelectionPreview();
		this._renderHistoryList();
		this._renderHomespotsStrip();

		// Initial data status check + homespot live fetch
		this._pollBackendStatus();
	}

	_cacheDom() {
		this.el = {
			dock: document.getElementById('control-dock'),
			mobileToggle: document.getElementById('mobile-dock-toggle'),
			mobileBackdrop: document.getElementById('mobile-backdrop'),
			statusPill: document.getElementById('data-status-pill'),
			statusText: document.getElementById('data-status-text'),
			colorScaleBtn: document.getElementById('color-scale-btn'),
			legendCustomizeBtn: document.getElementById('legend-customize-btn'),
			windLegendBar: document.getElementById('wind-legend-bar'),
			themeToggle: document.getElementById('theme-toggle'),

			locationSearch: document.getElementById('location-search'),
			searchDropdown: document.getElementById('search-dropdown'),
			locateMeBtn: document.getElementById('locate-me-btn'),

			tabBtns: document.querySelectorAll('.dock-tab'),
			tabFilter: document.getElementById('tab-filter'),
			tabStations: document.getElementById('tab-stations'),
			tabHistory: document.getElementById('tab-history'),
			historyCountBadge: document.getElementById('history-count-badge'),

			form: document.getElementById('wind-form'),
			selectedLocName: document.getElementById('selected-location-name'),
			inputLat: document.getElementById('input-lat'),
			inputLon: document.getElementById('input-lon'),
			saveHomespotBtn: document.getElementById('save-homespot-btn'),

			compassMount: document.getElementById('compass-mount'),
			compassLiveBadge: document.getElementById('compass-live-badge'),
			inputWindMin: document.getElementById('input-wind-min'),
			inputWindMax: document.getElementById('input-wind-max'),
			inputWindDir: document.getElementById('input-wind-dir'),
			inputWindDev: document.getElementById('input-wind-dev'),
			windRangeMs: document.getElementById('wind-range-ms'),
			windRangeBft: document.getElementById('wind-range-bft'),
			windSectorSpan: document.getElementById('wind-sector-span'),
			presetChips: document.querySelectorAll('.preset-chip'),

			radiusRange: document.getElementById('input-radius-range'),
			radiusKmLabel: document.getElementById('radius-km-label'),
			radiusMLabel: document.getElementById('radius-m-label'),
			targetTimeSelect: document.getElementById('select-target-time'),
			timePrevBtn: document.getElementById('time-prev-btn'),
			timeNowBtn: document.getElementById('time-now-btn'),
			timeNextBtn: document.getElementById('time-next-btn'),
			submitBtn: document.getElementById('search-submit-btn'),

			resultsPanel: document.getElementById('results-panel'),
			resultsCount: document.getElementById('results-count'),
			resultsMeta: document.getElementById('results-meta'),
			resultsSpeedPill: document.getElementById('results-speed-pill'),
			resultsTopList: document.getElementById('results-top-list'),

			historyFilterInput: document.getElementById('history-filter-input'),
			historySummaryLabel: document.getElementById('history-summary-label'),
			clearHistoryBtn: document.getElementById('clear-history-btn'),
			historyList: document.getElementById('history-list'),

			airspaceChips: document.querySelectorAll('.airspace-chip[data-overlay]'),
			paraglidingMapChip: document.getElementById('paragliding-map-chip'),
			takeoffsLayerCheck: document.getElementById('takeoffs-layer-check'),
			landingsLayerCheck: document.getElementById('landings-layer-check'),
			stationsMapChip: document.getElementById('stations-map-chip'),
			stationsLayerCheck: document.getElementById('stations-layer-check'),
			droneInspectBtn: document.getElementById('drone-inspect-btn'),
			layersToggle: document.getElementById('layers-drawer-toggle'),
			layersPopover: document.getElementById('layers-popover'),
			basemapOptions: document.querySelectorAll('.basemap-option[data-basemap]'),
			overlayChecks: document.querySelectorAll('input[data-overlay-check]'),
			opacityRange: document.getElementById('overlay-opacity-range'),
			opacityLabel: document.getElementById('overlay-opacity-label'),

			homespotsDock: document.getElementById('homespots-dock'),
			homespotsCount: document.getElementById('homespots-count'),
			homespotsTimeHint: document.getElementById('homespots-time-hint'),
			homespotsOnlyMatches: document.getElementById('homespots-only-matches'),
			addCurrentHomespotBtn: document.getElementById('add-current-homespot-btn'),
			refreshHomespotsBtn: document.getElementById('refresh-homespots-btn'),
			homespotsScrollLeft: document.getElementById('homespots-scroll-left'),
			homespotsScrollRight: document.getElementById('homespots-scroll-right'),
			homespotsCollapseBtn: document.getElementById('homespots-collapse-btn'),
			homespotsStrip: document.getElementById('homespots-strip'),

			modal: document.getElementById('homespot-modal'),
			modalTitle: document.getElementById('homespot-modal-title'),
			modalClose: document.getElementById('homespot-modal-close'),
			modalCancel: document.getElementById('modal-cancel-btn'),
			modalForm: document.getElementById('homespot-modal-form'),
			modalId: document.getElementById('modal-spot-id'),
			modalName: document.getElementById('modal-spot-name'),
			modalRegion: document.getElementById('modal-spot-region'),
			modalTag: document.getElementById('modal-spot-tag'),
			modalLat: document.getElementById('modal-spot-lat'),
			modalLon: document.getElementById('modal-spot-lon'),
			modalMin: document.getElementById('modal-spot-min'),
			modalMax: document.getElementById('modal-spot-max'),
			modalRadius: document.getElementById('modal-spot-radius'),
			modalDir: document.getElementById('modal-spot-dir'),
			modalDev: document.getElementById('modal-spot-dev'),

			colorModal: document.getElementById('color-scale-modal'),
			colorModalClose: document.getElementById('color-modal-close'),
			colorModalDone: document.getElementById('color-modal-done'),
			colorScalePreview: document.getElementById('color-scale-preview'),
			colorStopsList: document.getElementById('color-stops-list'),
			colorPresetBtns: document.querySelectorAll('.js-color-preset'),
			addColorStopBtn: document.getElementById('add-color-stop-btn'),
			resetColorScaleBtn: document.getElementById('reset-color-scale-btn'),

			toast: document.getElementById('toast'),
		};
	}

	_initMap() {
		this.windMap = new WindMap('map', {
			initialBase: this.prefs.baseLayer,
			initialOverlays: this.prefs.overlays,
			initialOpacity: this.prefs.overlayOpacity,
			onMapPick: (lat, lon) => {
				this.activeHomespotId = null;
				this.selectedName = `Kartenpunkt (${lat.toFixed(3)}, ${lon.toFixed(3)})`;
				this.selectedRegion = '';
				this.el.inputLat.value = lat.toFixed(5);
				this.el.inputLon.value = lon.toFixed(5);
				this.el.selectedLocName.textContent = this.selectedName;
				this._updateSelectionPreview();
				this._renderHomespotsStrip();
				this._showToast('Standort auf Karte gewählt');
			},
			onHomespotClick: (spot) => {
				this._selectHomespot(spot);
			},
			onStationClick: (station) => {
				this.stationsManager?.selectStation(station.abbr, {flyTo: false, openTab: true});
			},
			onParaglidingSiteClick: (site) => {
				this.windMap.openParaglidingSitePopup(site, {
					targetTime: this.el.targetTimeSelect.value || null,
					onApplyToCompass: (s, briefing) => {
						const prefDir = briefing?.orientation_degs?.[0]
							?? briefing?.icon?.current?.direction_deg
							?? 270;
						this.activeHomespotId = null;
						this._applyLocation(
							{
								name: s.name,
								region: s.altitude_m != null ? `${Math.round(s.altitude_m)} m` : 'Gleitschirm',
								latitude: s.latitude,
								longitude: s.longitude,
								radius: 10000,
								wind_speed_min: 5,
								wind_speed_max: 25,
								wind_direction: Math.round(prefDir),
								wind_direction_deviation: 45,
							},
							{restoreWind: true, runSearch: true}
						);
						this._showToast(`Kompass auf «${s.name}» ausgerichtet`);
					},
					onSaveAsHomespot: (s, briefing) => {
						const prefDir = briefing?.orientation_degs?.[0]
							?? briefing?.icon?.current?.direction_deg
							?? 270;
						this._openHomespotModal({
							name: s.name,
							region: s.altitude_m != null ? `${Math.round(s.altitude_m)} m ü. M.` : (s.operator || ''),
							tag: s.site_type === 'landing' ? 'Landeplatz' : 'Gleitschirm Start',
							latitude: s.latitude,
							longitude: s.longitude,
							radius: 10000,
							wind_speed_min: 5,
							wind_speed_max: 25,
							wind_direction: Math.round(prefDir),
							wind_direction_deviation: 45,
						});
					},
					onOpenStation: (abbr) => {
						this.stationsManager?.selectStation(abbr, {flyTo: true, openTab: true});
					},
				});
			},
			onSavePointAsHomespot: (point) => {
				const state = this.compass.getState();
				this._openHomespotModal({
					name: `Spot ${point.lat.toFixed(3)}, ${point.lon.toFixed(3)}`,
					region: `${point.speed_kmh} km/h · ${Math.round(point.direction_deg)}°`,
					latitude: point.lat,
					longitude: point.lon,
					radius: Number(this.el.radiusRange.value) || 10000,
					wind_speed_min: state.minSpeed,
					wind_speed_max: state.maxSpeed,
					wind_direction: Math.round(point.direction_deg),
					wind_direction_deviation: state.deviation,
					tag: 'Windspot',
				});
			},
		});
	}

	_initStationsManager() {
		this.stationsManager = new StationsManager({
			windMap: this.windMap,
			getRefCoords: () => ({
				lat: parseFloat(this.el.inputLat.value),
				lon: parseFloat(this.el.inputLon.value),
			}),
			onToast: (msg) => this._showToast(msg),
			onOpenStationsTab: () => {
				document.getElementById('tab-btn-stations')?.click();
				this.el.dock.classList.add('is-mobile-open');
				this.el.mobileBackdrop.hidden = false;
			},
			onEnsureStationsVisible: () => {
				this.prefs = savePrefs({showStations: true});
				this.windMap.setStationsVisible(true);
				this._syncLayerControlsFromPrefs();
			},
			getSoundEnabled: () => this.prefs.alarmSound !== false,
		});

		if (this.prefs.showStations) {
			this.windMap.setStationsVisible(true);
			this.stationsManager.loadStations();
		}
		if (this.prefs.showTakeoffs || this.prefs.showLandings) {
			this.windMap.setParaglidingVisible({
				takeoffs: this.prefs.showTakeoffs,
				landings: this.prefs.showLandings,
			});
			this._loadParaglidingSites();
		}
	}

	_initCompass() {
		this.compass = new WindCompass(this.el.compassMount, {
			initialState: {
				minSpeed: Number(this.el.inputWindMin.value),
				maxSpeed: Number(this.el.inputWindMax.value),
				direction: Number(this.el.inputWindDir.value),
				deviation: Number(this.el.inputWindDev.value),
			},
			onChange: (state) => {
				this._syncInputsFromCompass(state);
			},
		});
		this._syncInputsFromCompass(this.compass.getState());
	}

	_syncInputsFromCompass(state) {
		this.el.inputWindMin.value = state.minSpeed;
		this.el.inputWindMax.value = state.maxSpeed;
		this.el.inputWindDir.value = state.direction;
		this.el.inputWindDev.value = state.deviation;

		const cardinal = degToCardinal(state.direction);
		this.el.compassLiveBadge.textContent = `${state.direction}° ${cardinal} · ±${state.deviation}°`;

		const minMs = (state.minSpeed / 3.6).toFixed(1);
		const maxMs = (state.maxSpeed / 3.6).toFixed(1);
		this.el.windRangeMs.textContent = `${minMs} – ${maxMs} m/s`;
		this.el.windRangeBft.textContent = `${kmhToBeaufort(state.minSpeed)} – ${kmhToBeaufort(state.maxSpeed)} Bft`;

		if (state.deviation >= 180) {
			this.el.windSectorSpan.textContent = '360° (alle)';
		} else {
			const low = (state.direction - state.deviation + 360) % 360;
			const high = (state.direction + state.deviation) % 360;
			this.el.windSectorSpan.textContent = `${low}° – ${high}°`;
		}
	}

	_bindUIEvents() {
		// Theme toggle
		this.el.themeToggle.addEventListener('click', () => {
			const next = this.prefs.theme === 'dark' ? 'light' : 'dark';
			this.prefs = savePrefs({theme: next});
			this._applyTheme(next);
		});

		// Wind Speed Color Scale Customizer Modal
		const openColorModal = () => {
			this.el.layersPopover.hidden = true;
			this._renderColorScaleEditor();
			this.el.colorModal.hidden = false;
		};
		const closeColorModal = () => {
			this.el.colorModal.hidden = true;
		};
		this.el.colorScaleBtn.addEventListener('click', openColorModal);
		this.el.legendCustomizeBtn.addEventListener('click', openColorModal);
		this.el.colorModalClose.addEventListener('click', closeColorModal);
		this.el.colorModalDone.addEventListener('click', closeColorModal);
		this.el.colorModal.addEventListener('click', (e) => {
			if (e.target === this.el.colorModal) closeColorModal();
		});

		this.el.colorPresetBtns.forEach((btn) => {
			btn.addEventListener('click', () => {
				const preset = WIND_COLOR_PRESETS[btn.dataset.colorPreset];
				if (!preset) return;
				saveWindColorScale(preset);
				this._renderColorScaleEditor();
				this._onWindColorScaleUpdated();
				this._showToast(`Farbschema «${btn.textContent.trim()}» aktiv`);
			});
		});

		this.el.addColorStopBtn.addEventListener('click', () => {
			const current = getWindColorScale().map((s) => ({...s}));
			if (current.length >= 7) {
				this._showToast('Maximal 7 Farbstufen möglich');
				return;
			}
			const last = current[current.length - 1];
			current.push({
				fromKmh: Math.min(200, last.fromKmh + 12),
				color: '#ef4444',
				label: `Ab ${last.fromKmh + 12} km/h`,
			});
			saveWindColorScale(current);
			this._renderColorScaleEditor();
			this._onWindColorScaleUpdated();
		});

		this.el.resetColorScaleBtn.addEventListener('click', () => {
			resetWindColorScale();
			this._renderColorScaleEditor();
			this._onWindColorScaleUpdated();
			this._showToast('Standard-Windfarben wiederhergestellt');
		});

		// Mobile dock drawer
		const closeMobileDock = () => {
			this.el.dock.classList.remove('is-mobile-open');
			this.el.mobileBackdrop.hidden = true;
		};
		this.el.mobileToggle.addEventListener('click', () => {
			const open = !this.el.dock.classList.contains('is-mobile-open');
			this.el.dock.classList.toggle('is-mobile-open', open);
			this.el.mobileBackdrop.hidden = !open;
		});
		this.el.mobileBackdrop.addEventListener('click', closeMobileDock);

		// Dock tabs (Kompass vs Stationen vs Verlauf)
		this.el.tabBtns.forEach((btn) => {
			btn.addEventListener('click', () => {
				const target = btn.dataset.tab;
				this.el.tabBtns.forEach((b) => {
					const active = b.dataset.tab === target;
					b.classList.toggle('is-active', active);
					b.setAttribute('aria-selected', String(active));
				});
				this.el.tabFilter.hidden = target !== 'filter';
				this.el.tabStations.hidden = target !== 'stations';
				this.el.tabHistory.hidden = target !== 'history';
				if (target === 'stations' && !this.stationsManager.stationsLoaded) {
					this.stationsManager.loadStations();
				}
				if (target === 'history') {
					this._renderHistoryList();
					this.el.historyFilterInput.focus();
				}
			});
		});

		// Numeric wind inputs -> Compass
		const syncFromInputs = () => {
			this.compass.setState({
				minSpeed: Number(this.el.inputWindMin.value),
				maxSpeed: Number(this.el.inputWindMax.value),
				direction: Number(this.el.inputWindDir.value),
				deviation: Number(this.el.inputWindDev.value),
			});
		};
		[this.el.inputWindMin, this.el.inputWindMax, this.el.inputWindDir, this.el.inputWindDev].forEach((inp) => {
			inp.addEventListener('input', syncFromInputs);
		});

		// Sport Presets
		this.el.presetChips.forEach((chip) => {
			chip.addEventListener('click', () => {
				const preset = PRESETS[chip.dataset.preset];
				if (!preset) return;
				this.compass.setState(preset);
				this._showToast(`Preset «${chip.textContent.trim()}» angewendet`);
			});
		});

		// Coordinates & Radius live preview
		const onCoordOrRadiusInput = () => {
			const r = Number(this.el.radiusRange.value) || 10000;
			this.el.radiusKmLabel.textContent = `${(r / 1000).toFixed(1)} km`;
			this.el.radiusMLabel.textContent = String(r);
			this._updateSelectionPreview();
		};
		this.el.inputLat.addEventListener('input', onCoordOrRadiusInput);
		this.el.inputLon.addEventListener('input', onCoordOrRadiusInput);
		this.el.radiusRange.addEventListener('input', onCoordOrRadiusInput);

		// Forecast time navigation
		this.el.timePrevBtn.addEventListener('click', () => this._stepTime(-1));
		this.el.timeNextBtn.addEventListener('click', () => this._stepTime(1));
		this.el.timeNowBtn.addEventListener('click', () => {
			this.el.targetTimeSelect.selectedIndex = 0;
			this._refreshHomespotsSummary();
			this._runWindSearch({fitView: false, saveToHistory: false});
		});
		this.el.targetTimeSelect.addEventListener('change', () => {
			this._refreshHomespotsSummary();
			if (this.dataReady) {
				this._runWindSearch({fitView: false, saveToHistory: false});
			}
		});

		// Main wind search submit
		this.el.form.addEventListener('submit', (e) => {
			e.preventDefault();
			this._runWindSearch({fitView: true, saveToHistory: true});
		});

		// Save current location as Homespot
		this.el.saveHomespotBtn.addEventListener('click', () => this._openCurrentAsHomespotModal());
		this.el.addCurrentHomespotBtn.addEventListener('click', () => this._openCurrentAsHomespotModal());

		// Unified Location Search Bar (Saved History + Swisstopo Geocoding)
		this.el.locationSearch.addEventListener('focus', () => {
			this._handleLocationSearchInput(this.el.locationSearch.value);
		});
		this.el.locationSearch.addEventListener('input', () => {
			this._handleLocationSearchInput(this.el.locationSearch.value);
		});
		document.addEventListener('click', (e) => {
			if (!e.target.closest('.search-box-wrap')) {
				this.el.searchDropdown.hidden = true;
			}
			if (!e.target.closest('.top-right-controls')) {
				this.el.layersPopover.hidden = true;
			}
		});

		// GPS Locate Me
		this.el.locateMeBtn.addEventListener('click', () => {
			if (!navigator.geolocation) {
				this._showToast('Geolocation wird vom Browser nicht unterstützt');
				return;
			}
			this._showToast('Standort wird ermittelt…');
			navigator.geolocation.getCurrentPosition(
				(pos) => {
					const {latitude, longitude} = pos.coords;
					this._applyLocation({
						name: 'Mein Standort',
						region: 'GPS',
						latitude,
						longitude,
					}, {runSearch: true});
				},
				() => this._showToast('Standortzugriff abgelehnt oder nicht verfügbar'),
				{enableHighAccuracy: true, timeout: 8000}
			);
		});

		// History Tab Filter & Clear
		this.el.historyFilterInput.addEventListener('input', () => {
			this._renderHistoryList();
		});
		this.el.clearHistoryBtn.addEventListener('click', () => {
			clearSearchHistory();
			this._renderHistoryList();
			this._showToast('Suchverlauf geleert');
		});

		// Top-Right Airspace & Map Controls
		this.el.layersToggle.addEventListener('click', (e) => {
			e.stopPropagation();
			this.el.layersPopover.hidden = !this.el.layersPopover.hidden;
		});

		this.el.airspaceChips.forEach((chip) => {
			chip.addEventListener('click', () => {
				const key = chip.dataset.overlay;
				const next = !this.prefs.overlays[key];
				this._setOverlayEnabled(key, next);
			});
		});

		const setStationsVisible = (visible) => {
			this.prefs = savePrefs({showStations: Boolean(visible)});
			this.windMap.setStationsVisible(Boolean(visible));
			this._syncLayerControlsFromPrefs();
			if (visible && !this.stationsManager.stationsLoaded) {
				this.stationsManager.loadStations();
			}
		};
		this.el.stationsMapChip.addEventListener('click', () => {
			setStationsVisible(!this.prefs.showStations);
		});
		this.el.stationsLayerCheck.addEventListener('change', () => {
			setStationsVisible(this.el.stationsLayerCheck.checked);
		});

		const setParaglidingLayers = ({takeoffs, landings}) => {
			const nextTakeoffs = takeoffs !== undefined ? Boolean(takeoffs) : Boolean(this.prefs.showTakeoffs);
			const nextLandings = landings !== undefined ? Boolean(landings) : Boolean(this.prefs.showLandings);
			this.prefs = savePrefs({showTakeoffs: nextTakeoffs, showLandings: nextLandings});
			this.windMap.setParaglidingVisible({takeoffs: nextTakeoffs, landings: nextLandings});
			this._syncLayerControlsFromPrefs();
			if ((nextTakeoffs || nextLandings) && !this.paraglidingLoaded) {
				this._loadParaglidingSites({notify: true});
			}
		};
		this.el.paraglidingMapChip.addEventListener('click', () => {
			const anyActive = Boolean(this.prefs.showTakeoffs || this.prefs.showLandings);
			setParaglidingLayers({takeoffs: !anyActive, landings: !anyActive});
		});
		this.el.takeoffsLayerCheck.addEventListener('change', () => {
			setParaglidingLayers({takeoffs: this.el.takeoffsLayerCheck.checked});
		});
		this.el.landingsLayerCheck.addEventListener('change', () => {
			setParaglidingLayers({landings: this.el.landingsLayerCheck.checked});
		});

		this.el.overlayChecks.forEach((chk) => {
			chk.addEventListener('change', () => {
				this._setOverlayEnabled(chk.dataset.overlayCheck, chk.checked);
			});
		});

		this.el.basemapOptions.forEach((btn) => {
			btn.addEventListener('click', () => {
				const key = btn.dataset.basemap;
				this.windMap.setBaseLayer(key);
				this.prefs = savePrefs({baseLayer: key});
				this._syncLayerControlsFromPrefs();
			});
		});

		this.el.opacityRange.addEventListener('input', () => {
			const val = Number(this.el.opacityRange.value) / 100;
			this.el.opacityLabel.textContent = `${this.el.opacityRange.value}%`;
			this.windMap.setOverlayOpacity(val);
			this.prefs = savePrefs({overlayOpacity: val});
		});

		this.el.droneInspectBtn.addEventListener('click', () => {
			const next = !this.windMap.inspectMode;
			this.windMap.setInspectMode(next);
			this.el.droneInspectBtn.classList.toggle('is-active', next);
			if (next) {
				if (!this.prefs.overlays.drone) {
					this._setOverlayEnabled('drone', true);
				}
				this._showToast('Zonen-Inspektor aktiv: Klicke auf die Karte für BAZL-Infos');
			} else {
				this._showToast('Zonen-Inspektor beendet');
			}
		});

		// Homespots Dock Controls
		this.el.homespotsOnlyMatches.addEventListener('change', () => this._renderHomespotsStrip());
		this.el.refreshHomespotsBtn.addEventListener('click', () => this._refreshHomespotsSummary());

		this.el.homespotsScrollLeft.addEventListener('click', () => {
			this.el.homespotsStrip.scrollBy({left: -280, behavior: 'smooth'});
		});
		this.el.homespotsScrollRight.addEventListener('click', () => {
			this.el.homespotsStrip.scrollBy({left: 280, behavior: 'smooth'});
		});
		// Convert vertical mouse wheel into smooth horizontal scroll inside the Homespots strip
		this.el.homespotsStrip.addEventListener('wheel', (e) => {
			if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
				e.preventDefault();
				this.el.homespotsStrip.scrollLeft += e.deltaY;
			}
		}, {passive: false});

		this.el.homespotsCollapseBtn.addEventListener('click', () => {
			const collapsed = !this.el.homespotsDock.classList.contains('is-collapsed');
			this.el.homespotsDock.classList.toggle('is-collapsed', collapsed);
			this.prefs = savePrefs({homespotsCollapsed: collapsed});
		});
		if (this.prefs.homespotsCollapsed) {
			this.el.homespotsDock.classList.add('is-collapsed');
		}

		// Homespot Modal
		const closeModal = () => {
			this.el.modal.hidden = true;
		};
		this.el.modalClose.addEventListener('click', closeModal);
		this.el.modalCancel.addEventListener('click', closeModal);
		this.el.modal.addEventListener('click', (e) => {
			if (e.target === this.el.modal) closeModal();
		});
		this.el.modalForm.addEventListener('submit', (e) => {
			e.preventDefault();
			const {spot} = addOrUpdateHomespot({
				id: this.el.modalId.value || undefined,
				name: this.el.modalName.value,
				region: this.el.modalRegion.value,
				tag: this.el.modalTag.value,
				latitude: Number(this.el.modalLat.value),
				longitude: Number(this.el.modalLon.value),
				wind_speed_min: Number(this.el.modalMin.value),
				wind_speed_max: Number(this.el.modalMax.value),
				radius: Number(this.el.modalRadius.value),
				wind_direction: Number(this.el.modalDir.value),
				wind_direction_deviation: Number(this.el.modalDev.value),
			});
			closeModal();
			this.activeHomespotId = spot.id;
			this._updateSelectionPreview();
			this._renderHomespotsStrip();
			this._refreshHomespotsSummary();
			this._showToast(`★ Homespot «${spot.name}» gespeichert`);
		});
	}

	_applyTheme(theme) {
		document.documentElement.setAttribute('data-theme', theme === 'light' ? 'light' : 'dark');
	}

	_setOverlayEnabled(key, enabled) {
		const overlays = {...this.prefs.overlays, [key]: Boolean(enabled)};
		this.prefs = savePrefs({overlays});
		this.windMap.setOverlay(key, Boolean(enabled));
		this._syncLayerControlsFromPrefs();
	}

	_syncLayerControlsFromPrefs() {
		this.el.basemapOptions.forEach((btn) => {
			btn.classList.toggle('is-active', btn.dataset.basemap === this.prefs.baseLayer);
		});
		this.el.airspaceChips.forEach((chip) => {
			chip.classList.toggle('is-active', Boolean(this.prefs.overlays[chip.dataset.overlay]));
		});
		this.el.overlayChecks.forEach((chk) => {
			chk.checked = Boolean(this.prefs.overlays[chk.dataset.overlayCheck]);
		});
		this.el.stationsMapChip.classList.toggle('is-active', Boolean(this.prefs.showStations));
		this.el.stationsLayerCheck.checked = Boolean(this.prefs.showStations);
		const pgActive = Boolean(this.prefs.showTakeoffs || this.prefs.showLandings);
		this.el.paraglidingMapChip.classList.toggle('is-active', pgActive);
		this.el.takeoffsLayerCheck.checked = Boolean(this.prefs.showTakeoffs);
		this.el.landingsLayerCheck.checked = Boolean(this.prefs.showLandings);
		const pct = Math.round((this.prefs.overlayOpacity ?? 0.72) * 100);
		this.el.opacityRange.value = String(pct);
		this.el.opacityLabel.textContent = `${pct}%`;
	}

	_populateFallbackTimes() {
		const pad = (n) => String(n).padStart(2, '0');
		const start = new Date();
		start.setMinutes(0, 0, 0);
		this.el.targetTimeSelect.innerHTML = '';

		for (let h = 0; h <= 33; h++) {
			const d = new Date(start.getTime() + h * 3600 * 1000);
			const iso = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`;
			const label = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${String(d.getFullYear()).slice(-2)} · ${pad(d.getHours())}:00`;
			const opt = document.createElement('option');
			opt.value = iso;
			opt.textContent = h === 0 ? `${label} (Jetzt)` : label;
			this.el.targetTimeSelect.appendChild(opt);
		}
	}

	_populateAvailableTimes(keys) {
		if (!Array.isArray(keys) || keys.length === 0) return;
		const previousVal = this.el.targetTimeSelect.value;
		this.el.targetTimeSelect.innerHTML = '';

		const now = new Date();
		now.setMinutes(0, 0, 0);
		const pad = (n) => String(n).padStart(2, '0');
		const nowIso = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:00`;

		let defaultIndex = 0;
		keys.forEach((key, idx) => {
			const iso = parseIconTimeKeyToIso(key);
			if (!iso) return;
			const opt = document.createElement('option');
			opt.value = iso;
			const pretty = key.replace('-', ' · ');
			opt.textContent = iso === nowIso ? `${pretty} (Jetzt)` : pretty;
			if (iso === nowIso) defaultIndex = idx;
			this.el.targetTimeSelect.appendChild(opt);
		});

		const hasPrev = [...this.el.targetTimeSelect.options].some((o) => o.value === previousVal);
		if (hasPrev) {
			this.el.targetTimeSelect.value = previousVal;
		} else {
			this.el.targetTimeSelect.selectedIndex = defaultIndex;
		}
	}

	_stepTime(delta) {
		const sel = this.el.targetTimeSelect;
		const nextIdx = Math.max(0, Math.min(sel.options.length - 1, sel.selectedIndex + delta));
		if (nextIdx !== sel.selectedIndex) {
			sel.selectedIndex = nextIdx;
			this._refreshHomespotsSummary();
			this._runWindSearch({fitView: false, saveToHistory: false});
		}
	}

	async _loadParaglidingSites({notify = false} = {}) {
		try {
			if (notify) this._showToast('Lade Schweizer Start- & Landeplätze…');
			const res = await fetch('/ai/api/paragliding/sites');
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = await res.json();
			this.paraglidingSites = data.sites || [];
			this.paraglidingLoaded = true;
			this.windMap.renderParaglidingSites(this.paraglidingSites);
			if (notify) {
				this._showToast(`🪂 ${data.takeoff_count} Start- & ${data.landing_count} Landeplätze geladen`);
			}
		} catch {
			if (notify) this._showToast('Start- & Landeplätze konnten nicht geladen werden');
		}
	}

	async _pollBackendStatus() {
		try {
			const res = await fetch('/ai/api/status');
			const status = await res.json();

			if (status.ready) {
				this.dataReady = true;
				this.el.statusPill.className = 'status-pill is-ready';
				this.el.statusText.textContent = `ICON-CH1 · ${status.count}h bereit`;
				this._populateAvailableTimes(status.available_times);
				this._refreshHomespotsSummary();
				// Automatically run initial search once wind data is ready
				this._runWindSearch({fitView: false, saveToHistory: false});
				if (this.statusPollTimer) {
					clearTimeout(this.statusPollTimer);
					this.statusPollTimer = null;
				}
			} else {
				this.dataReady = false;
				this.el.statusPill.className = 'status-pill is-loading';
				this.el.statusText.textContent = 'ICON-CH1 wird geladen…';
				this._renderHomespotsStrip();
				this.statusPollTimer = setTimeout(() => this._pollBackendStatus(), 4000);
			}
		} catch {
			this.el.statusPill.className = 'status-pill is-error';
			this.el.statusText.textContent = 'Backend offline';
			this.statusPollTimer = setTimeout(() => this._pollBackendStatus(), 8000);
		}
	}

	_updateSelectionPreview() {
		const lat = parseFloat(this.el.inputLat.value);
		const lon = parseFloat(this.el.inputLon.value);
		const radius = parseFloat(this.el.radiusRange.value) || 10000;

		this.windMap.updateSelection(lat, lon, radius);

		const existingSpot = !Number.isNaN(lat) && !Number.isNaN(lon)
			? isLocationHomespot(lat, lon)
			: null;
		this.el.saveHomespotBtn.classList.toggle('is-starred', Boolean(existingSpot));
		this.el.saveHomespotBtn.querySelector('.star-glyph').textContent = existingSpot ? '★' : '☆';
	}

	_applyLocation(loc, {restoreWind = false, runSearch = true} = {}) {
		this.selectedName = loc.name || `${loc.latitude.toFixed(4)}, ${loc.longitude.toFixed(4)}`;
		this.selectedRegion = loc.region || '';
		this.el.selectedLocName.textContent = this.selectedName;
		this.el.inputLat.value = Number(loc.latitude).toFixed(5);
		this.el.inputLon.value = Number(loc.longitude).toFixed(5);

		if (loc.radius != null) {
			const clampedR = Math.max(1000, Math.min(50000, Number(loc.radius)));
			this.el.radiusRange.value = String(clampedR);
			this.el.radiusKmLabel.textContent = `${(clampedR / 1000).toFixed(1)} km`;
			this.el.radiusMLabel.textContent = String(clampedR);
		}

		if (restoreWind) {
			this.compass.setState({
				minSpeed: loc.wind_speed_min ?? 0,
				maxSpeed: loc.wind_speed_max ?? 30,
				direction: loc.wind_direction ?? 270,
				deviation: loc.wind_direction_deviation ?? 35,
			});
		}

		this._updateSelectionPreview();
		this.windMap.flyTo(Number(loc.latitude), Number(loc.longitude), 11);

		if (runSearch) {
			this._runWindSearch({fitView: true, saveToHistory: true});
		}
	}

	async _runWindSearch({fitView = true, saveToHistory = true} = {}) {
		const lat = parseFloat(this.el.inputLat.value);
		const lon = parseFloat(this.el.inputLon.value);
		if (Number.isNaN(lat) || Number.isNaN(lon)) {
			this._showToast('Bitte zuerst einen Ort oder Koordinaten wählen');
			return;
		}

		const state = this.compass.getState();
		const radius = Number(this.el.radiusRange.value) || 10000;
		const targetTime = this.el.targetTimeSelect.value;

		// Work around test/filter.py wrap-around edge case where wind_dev == 180 produces lower == upper
		const effectiveDev = state.deviation >= 180 ? 179.9 : state.deviation;
		const params = new URLSearchParams({
			latitude: String(lat),
			longitude: String(lon),
			wind_speed_min: String(state.minSpeed),
			wind_speed_max: String(state.maxSpeed),
			wind_direction: String(state.direction),
			wind_direction_deviation: String(effectiveDev),
			radius: String(radius),
		});
		if (targetTime) {
			params.set('target_time', targetTime);
		}

		this.el.submitBtn.classList.add('is-loading');
		try {
			const res = await fetch(`/user/request?${params.toString()}`);
			const data = await res.json();
			this.lastWindResponse = data;
			this.windMap.renderWindResults(data, {fitView});
			this._renderResultsSummary(data);

			if (saveToHistory) {
				recordSearchHistory({
					name: this.selectedName,
					region: this.selectedRegion,
					latitude: lat,
					longitude: lon,
					radius,
					wind_speed_min: state.minSpeed,
					wind_speed_max: state.maxSpeed,
					wind_direction: state.direction,
					wind_direction_deviation: state.deviation,
					lastMatchCount: (data.data || []).length,
				});
				this._renderHistoryList();
			}
		} catch {
			this._showToast('Windabfrage fehlgeschlagen');
		} finally {
			this.el.submitBtn.classList.remove('is-loading');
		}
	}

	_renderResultsSummary(response) {
		const points = response.data || [];
		this.el.resultsPanel.hidden = false;
		this.el.resultsCount.textContent = `${points.length} Treffer`;

		if (points.length === 0) {
			this.el.resultsMeta.textContent = this.dataReady
				? ' · Filter evtl. erweitern'
				: ' · Winddaten laden noch';
			this.el.resultsSpeedPill.textContent = '—';
			this.el.resultsTopList.innerHTML = '';
			return;
		}

		const speeds = points.map((p) => p.speed_kmh);
		const avg = (speeds.reduce((a, b) => a + b, 0) / speeds.length).toFixed(1);
		const min = Math.min(...speeds).toFixed(1);
		const max = Math.max(...speeds).toFixed(1);
		this.el.resultsMeta.textContent = ` · Ø ${avg} km/h`;
		this.el.resultsSpeedPill.textContent = `${min}–${max} km/h`;

		// Sort top 8 representative points (highest speed first)
		const top = [...points].sort((a, b) => b.speed_kmh - a.speed_kmh).slice(0, 8);
		this.el.resultsTopList.innerHTML = top.map((p) => {
			const color = speedToColor(p.speed_kmh);
			return `
				<button type="button" class="result-row" data-lat="${p.lat}" data-lon="${p.lon}">
					<span class="result-speed" style="color:${color}">${p.speed_kmh} km/h</span>
					<span class="mono-muted">${Math.round(p.direction_deg)}° ${degToCardinal(p.direction_deg)}</span>
					<span class="mono-muted">${p.lat.toFixed(3)}, ${p.lon.toFixed(3)}</span>
				</button>
			`;
		}).join('');

		this.el.resultsTopList.querySelectorAll('.result-row').forEach((row) => {
			row.addEventListener('click', () => {
				this.windMap.flyTo(Number(row.dataset.lat), Number(row.dataset.lon), 13);
			});
		});
	}

	// --- Unified Location Search (LocalStorage History + Swisstopo SearchServer) ---

	_handleLocationSearchInput(rawQuery) {
		const query = (rawQuery || '').trim();
		const historyMatches = searchSavedHistory(query).slice(0, 5);

		this._renderSearchDropdown(historyMatches, [], query.length >= 2);

		if (this.geocodeDebounce) clearTimeout(this.geocodeDebounce);
		if (query.length < 2) return;

		this.geocodeDebounce = setTimeout(async () => {
			try {
				const url = `https://api3.geo.admin.ch/rest/services/api/SearchServer?searchText=${encodeURIComponent(query)}&type=locations&sr=4326&limit=6`;
				const res = await fetch(url);
				const json = await res.json();
				const places = (json.results || []).map((r) => {
					const a = r.attrs || {};
					return {
						name: stripHtmlTags(a.label || a.detail || query),
						region: a.origin === 'gg25' ? 'Gemeinde CH' : 'Ort CH',
						latitude: Number(a.lat),
						longitude: Number(a.lon),
					};
				}).filter((p) => !Number.isNaN(p.latitude) && !Number.isNaN(p.longitude));

				this._renderSearchDropdown(searchSavedHistory(query).slice(0, 5), places, false);
			} catch {
				this._renderSearchDropdown(searchSavedHistory(query).slice(0, 5), [], false);
			}
		}, 220);
	}

	_renderSearchDropdown(historyMatches, geoMatches, isSearchingGeo) {
		const dd = this.el.searchDropdown;
		if (historyMatches.length === 0 && geoMatches.length === 0 && !isSearchingGeo) {
			dd.hidden = true;
			return;
		}

		let html = '';

		if (historyMatches.length > 0) {
			html += '<div class="dropdown-group-label">Bereits gesucht (Verlauf)</div>';
			html += historyMatches.map((h, idx) => `
				<button type="button" class="dropdown-item" data-kind="history" data-idx="${idx}">
					<div class="dropdown-item-main">
						<div class="dropdown-item-name">${escapeHtml(h.name)}</div>
						<div class="dropdown-item-sub">${h.wind_speed_min}–${h.wind_speed_max} km/h · ${h.wind_direction}° ±${h.wind_direction_deviation}°</div>
					</div>
					<span class="dropdown-tag hist">${formatRelativeTime(h.lastSearchedAt)}</span>
				</button>
			`).join('');
		}

		if (geoMatches.length > 0) {
			html += '<div class="dropdown-group-label">Schweiz Orte (swisstopo)</div>';
			html += geoMatches.map((g, idx) => `
				<button type="button" class="dropdown-item" data-kind="geo" data-idx="${idx}">
					<div class="dropdown-item-main">
						<div class="dropdown-item-name">${escapeHtml(g.name)}</div>
						<div class="dropdown-item-sub">${g.latitude.toFixed(4)}, ${g.longitude.toFixed(4)}</div>
					</div>
					<span class="dropdown-tag">${escapeHtml(g.region)}</span>
				</button>
			`).join('');
		} else if (isSearchingGeo) {
			html += '<div class="dropdown-empty">Suche Orte in der Schweiz…</div>';
		}

		dd.innerHTML = html;
		dd.hidden = false;

		dd.querySelectorAll('.dropdown-item').forEach((item) => {
			item.addEventListener('click', () => {
				const kind = item.dataset.kind;
				const idx = Number(item.dataset.idx);
				dd.hidden = true;
				this.el.locationSearch.value = '';
				this.activeHomespotId = null;

				if (kind === 'history') {
					const rec = historyMatches[idx];
					if (rec) this._applyLocation(rec, {restoreWind: true, runSearch: true});
				} else {
					const place = geoMatches[idx];
					if (place) this._applyLocation(place, {restoreWind: false, runSearch: true});
				}
			});
		});
	}

	// --- History Tab (Searchable LocalStorage List) ---

	_renderHistoryList() {
		const all = getSearchHistory();
		this.el.historyCountBadge.textContent = String(all.length);

		const filterQ = this.el.historyFilterInput.value || '';
		const items = searchSavedHistory(filterQ);

		this.el.historySummaryLabel.textContent = filterQ.trim()
			? `${items.length} von ${all.length} Einträgen`
			: `${all.length} gespeicherte Orte (LocalStorage)`;

		if (items.length === 0) {
			this.el.historyList.innerHTML = `
				<div class="empty-state">
					${all.length === 0
						? 'Noch keine Suchen gespeichert. Starte eine Windabfrage, um Locations automatisch zu merken.'
						: `Keine gesuchte Location passt zu «${escapeHtml(filterQ)}».`}
				</div>
			`;
			return;
		}

		this.el.historyList.innerHTML = items.map((item) => `
			<div class="history-card" data-id="${escapeHtml(item.id)}">
				<div class="history-card-top">
					<div>
						<div class="history-name">${escapeHtml(item.name)}</div>
						<div class="history-meta">${item.latitude.toFixed(4)}, ${item.longitude.toFixed(4)} · ${formatRelativeTime(item.lastSearchedAt)}</div>
					</div>
					<div class="history-actions">
						<button type="button" class="hs-mini-btn js-hist-star" title="Als Homespot speichern">★</button>
						<button type="button" class="hs-mini-btn del js-hist-del" title="Aus Verlauf entfernen">✕</button>
					</div>
				</div>
				<div class="history-pills">
					<span class="micro-pill">${item.wind_speed_min}–${item.wind_speed_max} km/h</span>
					<span class="micro-pill">${item.wind_direction}° ±${item.wind_direction_deviation}°</span>
					<span class="micro-pill">${(item.radius / 1000).toFixed(0)} km</span>
					${item.lastMatchCount != null ? `<span class="micro-pill ${item.lastMatchCount > 0 ? 'ok' : ''}">${item.lastMatchCount} Treffer</span>` : ''}
				</div>
			</div>
		`).join('');

		this.el.historyList.querySelectorAll('.history-card').forEach((card) => {
			const record = items.find((i) => i.id === card.dataset.id);
			if (!record) return;

			card.addEventListener('click', (e) => {
				if (e.target.closest('button')) return;
				this.activeHomespotId = null;
				// Switch back to Filter tab and load location + saved wind settings
				document.getElementById('tab-btn-filter').click();
				this._applyLocation(record, {restoreWind: true, runSearch: true});
			});

			card.querySelector('.js-hist-star')?.addEventListener('click', (e) => {
				e.stopPropagation();
				this._openHomespotModal(record);
			});

			card.querySelector('.js-hist-del')?.addEventListener('click', (e) => {
				e.stopPropagation();
				removeHistoryItem(record.id);
				this._renderHistoryList();
			});
		});
	}

	// --- Scrollable Homespots Overview Bar ---

	async _refreshHomespotsSummary() {
		const spots = getHomespots();
		if (spots.length === 0) {
			this.homespotSummaries.clear();
			this._renderHomespotsStrip();
			return;
		}

		try {
			const targetTime = this.el.targetTimeSelect.value || null;
			const res = await fetch('/ai/api/homespots/summary', {
				method: 'POST',
				headers: {'Content-Type': 'application/json'},
				body: JSON.stringify({
					target_time: targetTime,
					preview_hours: 10,
					spots: spots.map((s) => ({
						id: s.id,
						latitude: s.latitude,
						longitude: s.longitude,
						radius: s.radius,
						wind_speed_min: s.wind_speed_min,
						wind_speed_max: s.wind_speed_max,
						wind_direction: s.wind_direction,
						wind_direction_deviation: s.wind_direction_deviation,
					})),
				}),
			});
			const data = await res.json();
			this.homespotSummaries = new Map((data.summaries || []).map((s) => [s.id, s]));
			this.el.homespotsTimeHint.textContent = data.requested_key
				? `· ${data.requested_key.replace('-', ' ')}`
				: '';
			this._renderHomespotsStrip();
		} catch {
			this._renderHomespotsStrip();
		}
	}

	_renderHomespotsStrip() {
		const allSpots = getHomespots();
		this.el.homespotsCount.textContent = String(allSpots.length);

		const onlyMatches = this.el.homespotsOnlyMatches.checked;
		const visibleSpots = onlyMatches
			? allSpots.filter((s) => {
				const sum = this.homespotSummaries.get(s.id);
				return sum && sum.match_count > 0;
			})
			: allSpots;

		this.windMap.renderHomespotPins(allSpots, this.homespotSummaries, this.activeHomespotId);

		if (visibleSpots.length === 0) {
			this.el.homespotsStrip.innerHTML = `
				<div class="empty-state" style="width:100%; padding:14px;">
					${allSpots.length === 0
						? 'Noch keine Homespots gesetzt. Klicke auf «+ Aktueller Ort» oder ★ bei einer Location.'
						: 'Kein Homespot erfüllt aktuell die Filterkriterien.'}
				</div>
			`;
			return;
		}

		this.el.homespotsStrip.innerHTML = visibleSpots.map((spot) => {
			const sum = this.homespotSummaries.get(spot.id);
			const status = sum?.status || (this.dataReady ? 'none' : 'loading');
			const cur = sum?.current;
			const isActive = spot.id === this.activeHomespotId;

			let badgeHtml = '<span class="hs-match-badge none">Lädt…</span>';
			if (status === 'perfect') {
				badgeHtml = `<span class="hs-match-badge perfect">✓ ${sum.match_count} Treffer</span>`;
			} else if (status === 'partial') {
				badgeHtml = `<span class="hs-match-badge partial">~ ${sum.match_count} Treffer</span>`;
			} else if (status === 'none') {
				badgeHtml = '<span class="hs-match-badge none">0 Treffer</span>';
			}

			const arrowColor = cur ? speedToColor(cur.speed_kmh) : '#64748b';
			const speedDisplay = cur ? `${cur.speed_kmh} <small>km/h</small>` : '— <small>km/h</small>';
			const dirDisplay = cur ? `${Math.round(cur.direction_deg)}° ${degToCardinal(cur.direction_deg)}` : 'Warte auf Daten';

			const sparkHours = sum?.hourly_preview || [];
			const maxSpark = Math.max(30, ...sparkHours.map((h) => h.speed_kmh));
			const sparkHtml = sparkHours.length > 0
				? sparkHours.map((h, i) => {
					const pct = Math.max(14, Math.min(100, Math.round((h.speed_kmh / maxSpark) * 100)));
					const showLbl = i === 0 || i % 3 === 0;
					return `
						<div class="spark-col" title="${h.hour}: ${h.speed_kmh} km/h · ${Math.round(h.direction_deg)}° ${degToCardinal(h.direction_deg)}${h.matches ? ' (Match!)' : ''}">
							<div class="spark-bar ${h.matches ? 'matches' : ''}" style="height:${pct}%"></div>
							<span class="spark-lbl">${showLbl ? h.hour.slice(0, 2) : ''}</span>
						</div>
					`;
				}).join('')
				: '<span class="mono-muted" style="font-size:10px;">Stundenverlauf wird geladen…</span>';

			return `
				<article class="homespot-card status-${status} ${isActive ? 'is-active' : ''}" data-spot-id="${escapeHtml(spot.id)}" role="listitem">
					<div class="hs-top">
						<div style="min-width:0">
							<div class="hs-name">${escapeHtml(spot.name)}</div>
							<div class="hs-region">${escapeHtml(spot.region || spot.tag || `${spot.latitude.toFixed(2)}, ${spot.longitude.toFixed(2)}`)}</div>
						</div>
						<div class="hs-card-btns">
							<button type="button" class="hs-mini-btn js-hs-edit" title="Bearbeiten">✎</button>
							<button type="button" class="hs-mini-btn del js-hs-del" title="Entfernen">✕</button>
						</div>
					</div>
					<div class="hs-telemetry">
						<div class="hs-wind-now">
							<div class="hs-arrow-badge">
								<svg width="16" height="16" viewBox="-12 -12 24 24" style="transform: rotate(${cur ? cur.direction_deg : 0}deg)">
									<path d="M 0 -8 L 5 6 L 0 2.8 L -5 6 Z" fill="${arrowColor}" />
								</svg>
							</div>
							<div>
								<div class="hs-speed-val">${speedDisplay}</div>
								<div class="hs-dir-val">${dirDisplay}</div>
							</div>
						</div>
						${badgeHtml}
					</div>
					<div class="hs-criteria">
						Ziel: ${spot.wind_speed_min}–${spot.wind_speed_max} km/h · ${spot.wind_direction}° ±${spot.wind_direction_deviation}° · ${(spot.radius / 1000).toFixed(0)} km
					</div>
					<div class="hs-sparkline">${sparkHtml}</div>
				</article>
			`;
		}).join('');

		this.el.homespotsStrip.querySelectorAll('.homespot-card').forEach((card) => {
			const spot = allSpots.find((s) => s.id === card.dataset.spotId);
			if (!spot) return;

			card.addEventListener('click', (e) => {
				if (e.target.closest('button')) return;
				this._selectHomespot(spot);
			});

			card.querySelector('.js-hs-edit')?.addEventListener('click', (e) => {
				e.stopPropagation();
				this._openHomespotModal(spot);
			});

			card.querySelector('.js-hs-del')?.addEventListener('click', (e) => {
				e.stopPropagation();
				removeHomespot(spot.id);
				if (this.activeHomespotId === spot.id) this.activeHomespotId = null;
				this._updateSelectionPreview();
				this._renderHomespotsStrip();
				this._showToast(`Homespot «${spot.name}» entfernt`);
			});
		});
	}

	_selectHomespot(spot) {
		this.activeHomespotId = spot.id;
		this._applyLocation(spot, {restoreWind: true, runSearch: true});
		this._renderHomespotsStrip();
	}

	_openCurrentAsHomespotModal() {
		const lat = parseFloat(this.el.inputLat.value);
		const lon = parseFloat(this.el.inputLon.value);
		const state = this.compass.getState();
		const existing = !Number.isNaN(lat) && !Number.isNaN(lon) ? isLocationHomespot(lat, lon) : null;

		this._openHomespotModal(existing || {
			name: this.selectedName,
			region: this.selectedRegion,
			tag: 'Favorit',
			latitude: Number.isNaN(lat) ? 46.8499 : lat,
			longitude: Number.isNaN(lon) ? 9.5329 : lon,
			radius: Number(this.el.radiusRange.value) || 10000,
			wind_speed_min: state.minSpeed,
			wind_speed_max: state.maxSpeed,
			wind_direction: state.direction,
			wind_direction_deviation: state.deviation,
		});
	}

	_openHomespotModal(spot) {
		this.el.modalTitle.textContent = spot.id ? 'Homespot bearbeiten' : 'Neuen Homespot speichern';
		this.el.modalId.value = spot.id || '';
		this.el.modalName.value = spot.name || '';
		this.el.modalRegion.value = spot.region || '';
		this.el.modalTag.value = spot.tag || '';
		this.el.modalLat.value = Number(spot.latitude).toFixed(5);
		this.el.modalLon.value = Number(spot.longitude).toFixed(5);
		this.el.modalMin.value = spot.wind_speed_min ?? 0;
		this.el.modalMax.value = spot.wind_speed_max ?? 30;
		this.el.modalRadius.value = spot.radius ?? 10000;
		this.el.modalDir.value = spot.wind_direction ?? 270;
		this.el.modalDev.value = spot.wind_direction_deviation ?? 35;
		this.el.modal.hidden = false;
		this.el.modalName.focus();
	}

	_showToast(message) {
		this.el.toast.textContent = message;
		this.el.toast.hidden = false;
		if (this.toastTimer) clearTimeout(this.toastTimer);
		this.toastTimer = setTimeout(() => {
			this.el.toast.hidden = true;
		}, 2600);
	}

	// --- Wind Speed Color Scale Legend & Live Editor ---

	_renderWindLegend() {
		const scale = getWindColorScale();
		this.el.windLegendBar.innerHTML = scale
			.map((stop, idx) => {
				const next = scale[idx + 1];
				const rangeTxt = idx === 0 && next
					? `<${next.fromKmh}`
					: next
						? `${stop.fromKmh}–${next.fromKmh}`
						: `${stop.fromKmh}+ km/h`;
				return `<span title="${escapeHtml(stop.label)}"><i style="background:${escapeHtml(stop.color)}"></i>${rangeTxt}</span>`;
			})
			.join('');
	}

	_onWindColorScaleUpdated() {
		this._renderWindLegend();
		if (this.lastWindResponse) {
			this.windMap.renderWindResults(this.lastWindResponse, {fitView: false});
			this._renderResultsSummary(this.lastWindResponse);
		}
		this._renderHomespotsStrip();
		this.stationsManager?.refreshColors();
	}

	_renderColorScalePreview(scale) {
		this.el.colorScalePreview.innerHTML = scale
			.map((stop, idx) => {
				const next = scale[idx + 1];
				const label = next ? `${stop.fromKmh}–${next.fromKmh}` : `${stop.fromKmh}+`;
				return `<div class="color-preview-seg" style="background:${escapeHtml(stop.color)}" title="${escapeHtml(stop.label)} (${label} km/h)">${label}</div>`;
			})
			.join('');
	}

	_renderColorScaleEditor() {
		const scale = getWindColorScale();
		this._renderColorScalePreview(scale);
		this.el.addColorStopBtn.disabled = scale.length >= 7;

		this.el.colorStopsList.innerHTML = scale
			.map(
				(stop, idx) => `
				<div class="color-stop-row" data-stop-idx="${idx}">
					<input type="color" class="color-swatch-input js-stop-color" value="${escapeHtml(stop.color)}" title="Farbe wählen">
					<label class="color-kmh-field" title="Startwert in km/h">
						<span>ab</span>
						<input type="number" class="js-stop-kmh" min="${idx === 0 ? 0 : 1}" max="200" step="1" value="${stop.fromKmh}" ${idx === 0 ? 'disabled' : ''}>
						<span>km/h</span>
					</label>
					<input type="text" class="color-label-input js-stop-label" value="${escapeHtml(stop.label)}" maxlength="24" placeholder="Bezeichnung">
					<button type="button" class="hs-mini-btn del js-stop-del" title="Stufe entfernen" ${idx === 0 || scale.length <= 2 ? 'disabled style="opacity:0.25;pointer-events:none;"' : ''}>✕</button>
				</div>
			`
			)
			.join('');

		const readDraftFromRows = () => {
			const rows = [...this.el.colorStopsList.querySelectorAll('.color-stop-row')];
			return rows.map((row, idx) => ({
				color: row.querySelector('.js-stop-color').value,
				fromKmh: idx === 0 ? 0 : Number(row.querySelector('.js-stop-kmh').value),
				label: row.querySelector('.js-stop-label').value,
			}));
		};

		this.el.colorStopsList.querySelectorAll('.color-stop-row').forEach((row) => {
			const idx = Number(row.dataset.stopIdx);
			const colorInp = row.querySelector('.js-stop-color');
			const kmhInp = row.querySelector('.js-stop-kmh');
			const labelInp = row.querySelector('.js-stop-label');
			const delBtn = row.querySelector('.js-stop-del');

			colorInp.addEventListener('input', () => {
				const saved = saveWindColorScale(readDraftFromRows());
				this._renderColorScalePreview(saved);
				this._onWindColorScaleUpdated();
			});

			kmhInp.addEventListener('input', () => {
				const val = Number(kmhInp.value);
				if (!Number.isFinite(val) || val < 1) return;
				const saved = saveWindColorScale(readDraftFromRows());
				this._renderColorScalePreview(saved);
				this._onWindColorScaleUpdated();
			});
			kmhInp.addEventListener('change', () => {
				saveWindColorScale(readDraftFromRows());
				this._renderColorScaleEditor();
				this._onWindColorScaleUpdated();
			});

			labelInp.addEventListener('change', () => {
				saveWindColorScale(readDraftFromRows());
				this._onWindColorScaleUpdated();
			});

			delBtn.addEventListener('click', () => {
				const draft = readDraftFromRows();
				if (draft.length <= 2 || idx === 0) return;
				draft.splice(idx, 1);
				saveWindColorScale(draft);
				this._renderColorScaleEditor();
				this._onWindColorScaleUpdated();
			});
		});
	}
}

window.addEventListener('DOMContentLoaded', () => {
	new Where2WindApp();
});
