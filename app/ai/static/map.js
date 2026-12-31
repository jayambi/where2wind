/**
 * Leaflet Map Manager for where2wind /ai
 * - Swiss & global base maps (Swisstopo Grau/Farbe/SWISSIMAGE, Carto Dark, OSM)
 * - Official BAZL / Skyguide Drone & Airspace overlays (WMTS + WMS)
 * - Live BAZL Drone Restriction Zone Inspector via geo.admin.ch Identify API
 * - Directional Wind Vector Arrows + Canvas fallback for dense results
 * - Homespot pins & interactive search radius preview
 */

import {degToCardinal, kmhToBeaufort} from './compass.js';
import {getWindColorScale} from './storage.js';

function resolveSpeedStop(kmh) {
	const scale = getWindColorScale();
	const val = Number(kmh);
	if (Number.isNaN(val)) return scale[0];
	for (let i = scale.length - 1; i >= 0; i--) {
		if (val >= scale[i].fromKmh) return scale[i];
	}
	return scale[0];
}

export function speedToColor(kmh) {
	return resolveSpeedStop(kmh).color;
}

export function speedToLabel(kmh) {
	return resolveSpeedStop(kmh).label;
}

function escapeHtml(str) {
	return String(str ?? '')
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

export class WindMap {
	constructor(containerId, {
		initialBase = 'swisstopo-gray',
		initialOverlays = {},
		initialOpacity = 0.72,
		onMapPick = () => {},
		onHomespotClick = () => {},
		onSavePointAsHomespot = () => {},
		onStationClick = () => {},
		onParaglidingSiteClick = () => {},
	} = {}) {
		this.onMapPick = onMapPick;
		this.onHomespotClick = onHomespotClick;
		this.onSavePointAsHomespot = onSavePointAsHomespot;
		this.onStationClick = onStationClick;
		this.onParaglidingSiteClick = onParaglidingSiteClick;
		this.inspectMode = false;
		this.overlayOpacity = initialOpacity;
		this.stationsVisible = false;
		this.takeoffsVisible = false;
		this.landingsVisible = false;

		this.map = L.map(containerId, {
			center: [46.8182, 8.2275],
			zoom: 8,
			zoomControl: false,
			preferCanvas: true,
		});

		L.control.zoom({position: 'bottomright'}).addTo(this.map);
		L.control.scale({position: 'bottomright', imperial: false, maxWidth: 130}).addTo(this.map);

		this._initBaseLayers();
		this._initAviationOverlays();

		this.activeBaseKey = null;
		this.setBaseLayer(initialBase);

		for (const [key, enabled] of Object.entries(initialOverlays)) {
			if (enabled) this.setOverlay(key, true);
		}

		// Dedicated operational layers
		this.selectionLayer = L.layerGroup().addTo(this.map);
		this.resultsLayer = L.layerGroup().addTo(this.map);
		this.homespotsLayer = L.layerGroup().addTo(this.map);
		this.stationsLayer = L.layerGroup();
		this.takeoffsLayer = L.layerGroup();
		this.landingsLayer = L.layerGroup();
		this.canvasRenderer = L.canvas({padding: 0.5});

		this._bindMapEvents();
	}

	_initBaseLayers() {
		this.baseLayers = {
			'swisstopo-gray': L.tileLayer(
				'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-grau/default/current/3857/{z}/{x}/{y}.jpeg',
				{
					minZoom: 6,
					maxZoom: 18,
					attribution: '&copy; <a href="https://www.swisstopo.admin.ch" target="_blank" rel="noopener">swisstopo</a>',
				}
			),
			'swisstopo-color': L.tileLayer(
				'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.pixelkarte-farbe/default/current/3857/{z}/{x}/{y}.jpeg',
				{
					minZoom: 6,
					maxZoom: 18,
					attribution: '&copy; <a href="https://www.swisstopo.admin.ch" target="_blank" rel="noopener">swisstopo</a>',
				}
			),
			swissimage: L.tileLayer(
				'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/{z}/{x}/{y}.jpeg',
				{
					minZoom: 6,
					maxZoom: 19,
					attribution: '&copy; <a href="https://www.swisstopo.admin.ch" target="_blank" rel="noopener">swisstopo SWISSIMAGE</a>',
				}
			),
			'carto-dark': L.tileLayer(
				'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
				{
					maxZoom: 19,
					subdomains: 'abcd',
					attribution: '&copy; OpenStreetMap &copy; CARTO',
				}
			),
			osm: L.tileLayer(
				'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
				{
					maxZoom: 19,
					attribution: '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener">OpenStreetMap</a>',
				}
			),
		};
	}

	_initAviationOverlays() {
		this.overlays = {
			drone: L.tileLayer(
				'https://wmts.geo.admin.ch/1.0.0/ch.bazl.einschraenkungen-drohnen/default/current/3857/{z}/{x}/{y}.png',
				{
					minZoom: 6,
					maxZoom: 18,
					opacity: this.overlayOpacity,
					zIndex: 310,
					attribution: '&copy; <a href="https://www.bazl.admin.ch" target="_blank" rel="noopener">BAZL Drohnenkarte</a>',
				}
			),
			icao: L.tileLayer(
				'https://wmts.geo.admin.ch/1.0.0/ch.bazl.luftfahrtkarten-icao/default/current/3857/{z}/{x}/{y}.png',
				{
					minZoom: 6,
					maxZoom: 18,
					opacity: this.overlayOpacity,
					zIndex: 300,
					attribution: '&copy; <a href="https://www.bazl.admin.ch" target="_blank" rel="noopener">BAZL / Skyguide ICAO</a>',
				}
			),
			glider: L.tileLayer(
				'https://wmts.geo.admin.ch/1.0.0/ch.bazl.segelflugkarte/default/current/3857/{z}/{x}/{y}.png',
				{
					minZoom: 6,
					maxZoom: 18,
					opacity: this.overlayOpacity,
					zIndex: 302,
					attribution: '&copy; <a href="https://www.bazl.admin.ch" target="_blank" rel="noopener">BAZL Segelflugkarte</a>',
				}
			),
			airfields: L.tileLayer(
				'https://wmts.geo.admin.ch/1.0.0/ch.bazl.flugplaetze-heliports/default/current/3857/{z}/{x}/{y}.png',
				{
					minZoom: 6,
					maxZoom: 18,
					opacity: Math.min(1, this.overlayOpacity + 0.15),
					zIndex: 315,
					attribution: '&copy; BAZL Flugplätze',
				}
			),
			obstacles: L.tileLayer.wms('https://wms.geo.admin.ch/', {
				layers: 'ch.bazl.luftfahrthindernis',
				format: 'image/png',
				transparent: true,
				version: '1.3.0',
				opacity: Math.min(1, this.overlayOpacity + 0.15),
				zIndex: 318,
				attribution: '&copy; BAZL Luftfahrthindernisse',
			}),
		};
	}

	_bindMapEvents() {
		this.map.on('click', (e) => {
			if (this.inspectMode) {
				this.inspectDroneZone(e.latlng.lat, e.latlng.lng);
				return;
			}
			this.onMapPick(e.latlng.lat, e.latlng.lng);
		});

		// Right-click anywhere to inspect BAZL drone restrictions at that coordinate
		this.map.on('contextmenu', (e) => {
			this.inspectDroneZone(e.latlng.lat, e.latlng.lng);
		});
	}

	setBaseLayer(key) {
		if (!this.baseLayers[key]) return;
		if (this.activeBaseKey && this.baseLayers[this.activeBaseKey]) {
			this.map.removeLayer(this.baseLayers[this.activeBaseKey]);
		}
		this.baseLayers[key].addTo(this.map);
		this.activeBaseKey = key;
	}

	setOverlay(key, enabled) {
		const layer = this.overlays[key];
		if (!layer) return;
		if (enabled) {
			if (!this.map.hasLayer(layer)) {
				layer.addTo(this.map);
			}
		} else if (this.map.hasLayer(layer)) {
			this.map.removeLayer(layer);
		}
	}

	setOverlayOpacity(value) {
		this.overlayOpacity = Math.max(0.15, Math.min(1, Number(value) || 0.72));
		for (const [key, layer] of Object.entries(this.overlays)) {
			const boost = key === 'airfields' || key === 'obstacles' ? 0.15 : 0;
			layer.setOpacity(Math.min(1, this.overlayOpacity + boost));
		}
	}

	setInspectMode(enabled) {
		this.inspectMode = Boolean(enabled);
		this.map.getContainer().classList.toggle('cursor-inspect', this.inspectMode);
	}

	flyTo(lat, lon, zoom = 11) {
		this.map.flyTo([lat, lon], zoom, {duration: 0.75});
	}

	updateSelection(lat, lon, radiusM) {
		this.selectionLayer.clearLayers();
		if (Number.isNaN(lat) || Number.isNaN(lon)) return;

		if (!Number.isNaN(radiusM) && radiusM > 0) {
			L.circle([lat, lon], {
				radius: radiusM,
				color: '#38bdf8',
				weight: 2,
				dashArray: '6 6',
				fillColor: '#38bdf8',
				fillOpacity: 0.07,
				interactive: false,
			}).addTo(this.selectionLayer);
		}

		const centerIcon = L.divIcon({
			className: 'w2w-center-pin',
			html: '<span class="center-pin-ring"></span><span class="center-pin-dot"></span>',
			iconSize: [22, 22],
			iconAnchor: [11, 11],
		});
		L.marker([lat, lon], {icon: centerIcon, interactive: false, zIndexOffset: 500}).addTo(this.selectionLayer);
	}

	renderWindResults(response, {fitView = true} = {}) {
		this.resultsLayer.clearLayers();

		const {latitude: lat, longitude: lon, radius: radiusM} = response.params ?? {};
		const points = response.data ?? [];

		let searchCircle = null;
		if (lat != null && lon != null && radiusM != null) {
			searchCircle = L.circle([lat, lon], {
				radius: radiusM,
				color: '#38bdf8',
				weight: 2,
				fillColor: '#0ea5e9',
				fillOpacity: 0.06,
				interactive: false,
			}).addTo(this.resultsLayer);
		}

		const denseMode = points.length > 320;
		const arrowStride = denseMode ? Math.ceil(points.length / 220) : 1;

		points.forEach((p, idx) => {
			const color = speedToColor(p.speed_kmh);
			const cardinal = degToCardinal(p.direction_deg);
			const bft = kmhToBeaufort(p.speed_kmh);

			const buildPopup = () => {
				const div = document.createElement('div');
				div.className = 'w2w-popup';
				div.innerHTML = `
					<div class="popup-head">
						<span class="popup-speed" style="color:${color}">${p.speed_kmh} <small>km/h</small></span>
						<span class="popup-badge">${speedToLabel(p.speed_kmh)} · ${bft} Bft</span>
					</div>
					<div class="popup-grid">
						<div><span>m/s</span><strong>${p.speed_ms}</strong></div>
						<div><span>Richtung</span><strong>${Math.round(p.direction_deg)}° (${cardinal})</strong></div>
					</div>
					<div class="popup-coords">${p.lat.toFixed(4)}° N, ${p.lon.toFixed(4)}° E</div>
					<div class="popup-actions">
						<button type="button" class="popup-btn js-save-spot">★ Als Homespot</button>
						<button type="button" class="popup-btn secondary js-check-drone">🛸 Drohnenzone</button>
					</div>
				`;
				div.querySelector('.js-save-spot')?.addEventListener('click', () => {
					this.onSavePointAsHomespot(p);
				});
				div.querySelector('.js-check-drone')?.addEventListener('click', () => {
					this.inspectDroneZone(p.lat, p.lon);
				});
				return div;
			};

			if (!denseMode || idx % arrowStride === 0) {
				const size = denseMode ? 22 : 26;
				const icon = L.divIcon({
					className: 'w2w-wind-arrow-icon',
					html: `
						<svg width="${size}" height="${size}" viewBox="-14 -14 28 28" style="transform: rotate(${p.direction_deg}deg)">
							<circle cx="0" cy="0" r="10.5" fill="rgba(15,23,42,0.58)" stroke="${color}" stroke-width="1.35"/>
							<path d="M 0 -7.5 L 4.6 4.8 L 0 2.2 L -4.6 4.8 Z" fill="${color}" />
						</svg>
					`,
					iconSize: [size, size],
					iconAnchor: [size / 2, size / 2],
				});
				L.marker([p.lat, p.lon], {icon})
					.bindPopup(buildPopup, {className: 'w2w-leaflet-popup', maxWidth: 260})
					.addTo(this.resultsLayer);
			} else {
				L.circleMarker([p.lat, p.lon], {
					renderer: this.canvasRenderer,
					radius: 4.5,
					color,
					fillColor: color,
					fillOpacity: 0.75,
					weight: 1,
				})
					.bindPopup(buildPopup, {className: 'w2w-leaflet-popup', maxWidth: 260})
					.addTo(this.resultsLayer);
			}
		});

		if (fitView) {
			if (searchCircle) {
				this.map.fitBounds(searchCircle.getBounds(), {
					paddingTopLeft: [390, 70],
					paddingBottomRight: [40, 190],
					maxZoom: 13,
				});
			} else if (points.length > 0) {
				this.map.setView([points[0].lat, points[0].lon], 12);
			}
		}
	}

	renderHomespotPins(spots, summaryMap = new Map(), activeSpotId = null) {
		this.homespotsLayer.clearLayers();
		for (const spot of spots) {
			const summary = summaryMap.get(spot.id);
			const status = summary?.status || 'idle';
			const speedTxt = summary?.current ? `${Math.round(summary.current.speed_kmh)}` : '★';
			const isActive = spot.id === activeSpotId;

			const icon = L.divIcon({
				className: 'w2w-homespot-pin-wrap',
				html: `
					<div class="w2w-homespot-pin status-${status} ${isActive ? 'is-active' : ''}" title="${escapeHtml(spot.name)}">
						<span class="pin-star">★</span>
						<span class="pin-val">${escapeHtml(speedTxt)}</span>
					</div>
				`,
				iconSize: [52, 26],
				iconAnchor: [26, 13],
			});

			const marker = L.marker([spot.latitude, spot.longitude], {
				icon,
				zIndexOffset: isActive ? 900 : 650,
			});
			marker.on('click', () => this.onHomespotClick(spot));
			marker.addTo(this.homespotsLayer);
		}
	}

	setStationsVisible(visible) {
		this.stationsVisible = Boolean(visible);
		if (this.stationsVisible) {
			if (!this.map.hasLayer(this.stationsLayer)) {
				this.stationsLayer.addTo(this.map);
			}
		} else if (this.map.hasLayer(this.stationsLayer)) {
			this.map.removeLayer(this.stationsLayer);
		}
	}

	renderStationMarkers(stations, alarmCodes = new Set(), activeAbbr = null) {
		this.stationsLayer.clearLayers();
		for (const st of stations) {
			const cur = st.current;
			const wind = cur?.wind_kmh;
			const dir = cur?.direction_deg;
			const color = wind != null ? speedToColor(wind) : '#94a3b8';
			const speedText = wind != null ? `${Math.round(wind)}` : '—';
			const hasAlarm = alarmCodes.has(st.abbr);
			const isActive = st.abbr === activeAbbr;

			const arrowHtml = dir != null
				? `<svg class="st-pin-arrow" width="11" height="11" viewBox="-10 -10 20 20" style="transform: rotate(${dir}deg)"><path d="M 0 -7 L 4.5 5.5 L 0 2.5 L -4.5 5.5 Z" fill="${color}"/></svg>`
				: '';

			const icon = L.divIcon({
				className: 'w2w-station-pin-wrap',
				html: `
					<div class="w2w-station-pin ${isActive ? 'is-active' : ''} ${hasAlarm ? 'has-alarm' : ''}" title="${escapeHtml(st.name)} (${escapeHtml(st.abbr)}) · ${wind != null ? `${wind} km/h` : 'Keine Winddaten'}">
						${arrowHtml}
						<span class="st-pin-code">${escapeHtml(st.abbr)}</span>
						<span class="st-pin-spd" style="color:${color}">${speedText}</span>
						${hasAlarm ? '<span class="st-pin-bell" aria-label="Alarm aktiv">🔔</span>' : ''}
					</div>
				`,
				iconSize: [74, 24],
				iconAnchor: [37, 12],
			});

			const marker = L.marker([st.latitude, st.longitude], {
				icon,
				zIndexOffset: isActive ? 950 : hasAlarm ? 800 : 600,
			});
			marker.on('click', () => this.onStationClick(st));
			marker.addTo(this.stationsLayer);
		}
	}

	setParaglidingVisible({takeoffs, landings}) {
		if (takeoffs !== undefined) {
			this.takeoffsVisible = Boolean(takeoffs);
			if (this.takeoffsVisible) {
				if (!this.map.hasLayer(this.takeoffsLayer)) this.takeoffsLayer.addTo(this.map);
			} else if (this.map.hasLayer(this.takeoffsLayer)) {
				this.map.removeLayer(this.takeoffsLayer);
			}
		}
		if (landings !== undefined) {
			this.landingsVisible = Boolean(landings);
			if (this.landingsVisible) {
				if (!this.map.hasLayer(this.landingsLayer)) this.landingsLayer.addTo(this.map);
			} else if (this.map.hasLayer(this.landingsLayer)) {
				this.map.removeLayer(this.landingsLayer);
			}
		}
	}

	renderParaglidingSites(sites) {
		this.takeoffsLayer.clearLayers();
		this.landingsLayer.clearLayers();

		for (const site of sites) {
			const isLanding = site.site_type === 'landing';
			const isBoth = site.site_type === 'both';
			const altTxt = site.altitude_m != null ? ` · ${Math.round(site.altitude_m)}m` : '';
			const oriTxt = site.orientation_raw ? ` (${site.orientation_raw})` : '';
			const title = `${site.name}${altTxt}${oriTxt}`;

			const pinClass = isLanding ? 'pg-landing' : isBoth ? 'pg-both' : 'pg-takeoff';
			const svgGlyph = isLanding
				? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="8"/><circle cx="12" cy="12" r="2.5" fill="currentColor"/></svg>'
				: '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.3"><path d="M3 12c3-5 15-5 18 0"/><path d="M6 11l6 9 6-9"/></svg>';

			const icon = L.divIcon({
				className: 'w2w-pg-pin-wrap',
				html: `<div class="w2w-pg-pin ${pinClass}" title="${escapeHtml(title)}">${svgGlyph}</div>`,
				iconSize: [24, 24],
				iconAnchor: [12, 12],
			});

			const marker = L.marker([site.latitude, site.longitude], {
				icon,
				zIndexOffset: isLanding ? 520 : 560,
			});
			marker.on('click', () => this.onParaglidingSiteClick(site));

			if (isLanding) {
				marker.addTo(this.landingsLayer);
			} else if (isBoth) {
				marker.addTo(this.takeoffsLayer);
				// Also show if only landings layer is active
				const lzMarker = L.marker([site.latitude, site.longitude], {icon, zIndexOffset: 540});
				lzMarker.on('click', () => this.onParaglidingSiteClick(site));
				lzMarker.addTo(this.landingsLayer);
			} else {
				marker.addTo(this.takeoffsLayer);
			}
		}
	}

	openParaglidingSitePopup(site, {
		targetTime = null,
		onApplyToCompass = () => {},
		onSaveAsHomespot = () => {},
		onOpenStation = () => {},
	} = {}) {
		const isLanding = site.site_type === 'landing';
		const isBoth = site.site_type === 'both';
		const typeLabel = isLanding ? '🎯 Landeplatz' : isBoth ? '🪂 Start- & Landeplatz' : '🪂 Startplatz';
		const typeClass = isLanding ? 'lz' : 'to';
		const altStr = site.altitude_m != null ? `${Math.round(site.altitude_m)} m ü. M.` : '';
		const oriStr = site.orientation_raw ? `Startrichtung: ${escapeHtml(site.orientation_raw)}` : '';

		const popup = L.popup({className: 'w2w-leaflet-popup', maxWidth: 335})
			.setLatLng([site.latitude, site.longitude])
			.setContent(`
				<div class="w2w-popup pg-popup">
					<div class="pg-popup-top">
						<span class="pg-type-badge ${typeClass}">${typeLabel}</span>
						${altStr ? `<span class="mono-muted">${altStr}</span>` : ''}
					</div>
					<div class="pg-popup-title">${escapeHtml(site.name)}</div>
					${oriStr ? `<div class="pg-popup-ori">${oriStr}</div>` : ''}
					<div class="popup-loading">Windwerte & nächste Messstation werden geladen…</div>
				</div>
			`)
			.openOn(this.map);

		const params = new URLSearchParams({
			lat: String(site.latitude),
			lon: String(site.longitude),
			site_type: site.site_type || 'takeoff',
		});
		if (targetTime) params.set('target_time', targetTime);
		if (site.orientation_raw) params.set('orientation', site.orientation_raw);

		fetch(`/ai/api/paragliding/wind?${params.toString()}`)
			.then((res) => {
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				return res.json();
			})
			.then((briefing) => {
				const hourly = briefing.icon?.hourly || [];
				const st = briefing.nearest_station;
				let selectedIdx = Math.max(
					0,
					Math.min(hourly.length - 1, briefing.icon?.selected_index ?? 0)
				);

				const wrap = document.createElement('div');
				wrap.className = 'w2w-popup pg-popup';

				const maxH = Math.max(30, ...hourly.map((h) => h.speed_kmh));

				const iconBoxHtml = hourly.length > 0
					? `
						<div class="pg-wind-box">
							<div class="pg-time-bar">
								<span class="pg-wind-label">ICON-CH1 Wind</span>
								<div class="pg-time-controls">
									<button type="button" class="pg-step-btn js-pg-prev" title="1 Stunde zurück">‹</button>
									<select class="pg-time-select js-pg-time-select" aria-label="Prognosezeit wählen">
										${hourly.map((h, i) => `<option value="${i}" ${i === selectedIdx ? 'selected' : ''}>${escapeHtml(h.label || h.key)}</option>`).join('')}
									</select>
									<button type="button" class="pg-step-btn js-pg-next" title="1 Stunde vor">›</button>
								</div>
							</div>
							<div class="pg-wind-row js-pg-wind-display"></div>
							<div class="pg-sparkline js-pg-sparkline">
								${hourly.map((h, i) => {
									const pct = Math.max(16, Math.min(100, Math.round((h.speed_kmh / maxH) * 100)));
									const hCol = speedToColor(h.speed_kmh);
									const showLbl = i === 0 || i % 6 === 0 || i === hourly.length - 1;
									return `
										<button type="button" class="pg-spark-col js-pg-bar ${i === selectedIdx ? 'is-selected' : ''}" data-idx="${i}" title="${escapeHtml(h.label || h.hour)}: ${h.speed_kmh} km/h · ${Math.round(h.direction_deg)}° ${degToCardinal(h.direction_deg)}">
											<span class="pg-spark-bar" style="height:${pct}%;background:${hCol}"></span>
											<span class="pg-spark-lbl">${showLbl ? escapeHtml(h.hour.slice(0, 2)) : ''}</span>
										</button>
									`;
								}).join('')}
							</div>
						</div>
					`
					: '<div class="pg-section-empty">ICON-CH1 Modellwind noch nicht geladen.</div>';

				let stationHtml = '';
				if (st && st.current) {
					const sc = st.current;
					const sCol = sc.wind_kmh != null ? speedToColor(sc.wind_kmh) : '#94a3b8';
					const gCol = sc.gust_kmh != null ? speedToColor(sc.gust_kmh) : '#94a3b8';
					stationHtml = `
						<button type="button" class="pg-station-box js-pg-station">
							<div class="pg-station-head">
								<span>📡 Nächste Messstation: <strong>${escapeHtml(st.name)} (${escapeHtml(st.abbr)})</strong></span>
								<span class="mono-muted">${st.distance_km} km · ${st.altitude_m != null ? `${Math.round(st.altitude_m)}m` : ''}</span>
							</div>
							<div class="pg-station-vals">
								<span style="color:${sCol}"><strong>${sc.wind_kmh ?? '—'}</strong> km/h</span>
								${sc.gust_kmh != null ? `<span style="color:${gCol}">Böen <strong>${sc.gust_kmh}</strong></span>` : ''}
								${sc.direction_deg != null ? `<span>${Math.round(sc.direction_deg)}° ${degToCardinal(sc.direction_deg)}</span>` : ''}
								${sc.temp_c != null ? `<span>${sc.temp_c}°C</span>` : ''}
							</div>
						</button>
					`;
				}

				const metaDetails = [
					site.operator ? `Verein/Betreiber: ${escapeHtml(site.operator)}` : '',
					site.description ? escapeHtml(site.description.slice(0, 140)) : '',
				].filter(Boolean).join(' · ');

				const websiteHtml = site.website && /^https?:\/\//i.test(site.website)
					? `<a class="pg-site-link" href="${escapeHtml(site.website)}" target="_blank" rel="noopener">↗ Fluggebiet-Info</a>`
					: '';

				wrap.innerHTML = `
					<div class="pg-popup-top">
						<span class="pg-type-badge ${typeClass}">${typeLabel}</span>
						${altStr ? `<span class="mono-muted">${altStr}</span>` : ''}
					</div>
					<div class="pg-popup-title">${escapeHtml(site.name)}</div>
					${oriStr ? `<div class="pg-popup-ori">${oriStr}</div>` : ''}
					${iconBoxHtml}
					${stationHtml}
					${metaDetails ? `<div class="pg-meta-desc">${metaDetails}</div>` : ''}
					${websiteHtml}
					<div class="popup-actions">
						<button type="button" class="popup-btn js-pg-compass">🧭 Im Kompass</button>
						<button type="button" class="popup-btn secondary js-pg-homespot">★ Homespot</button>
						<button type="button" class="popup-btn secondary js-pg-drone">🛸 Zone</button>
					</div>
				`;

				const displayEl = wrap.querySelector('.js-pg-wind-display');
				const timeSelect = wrap.querySelector('.js-pg-time-select');
				const prevBtn = wrap.querySelector('.js-pg-prev');
				const nextBtn = wrap.querySelector('.js-pg-next');
				const barBtns = wrap.querySelectorAll('.js-pg-bar');

				const renderSelectedHour = (idx) => {
					if (!hourly.length || !displayEl) return;
					selectedIdx = Math.max(0, Math.min(hourly.length - 1, idx));
					const h = hourly[selectedIdx];
					const col = speedToColor(h.speed_kmh);
					const bft = kmhToBeaufort(h.speed_kmh);
					const card = degToCardinal(h.direction_deg);

					displayEl.innerHTML = `
						<div class="pg-wind-speed" style="color:${col}">${h.speed_kmh} <small>km/h</small></div>
						<div class="pg-wind-meta">
							<span class="pg-dir-pill">
								<svg width="13" height="13" viewBox="-10 -10 20 20" style="transform: rotate(${h.direction_deg}deg)"><path d="M 0 -7 L 4.5 5.5 L 0 2.5 L -4.5 5.5 Z" fill="${col}"/></svg>
								${Math.round(h.direction_deg)}° ${card}
							</span>
							<span class="mono-muted">${h.speed_ms} m/s · ${bft} Bft</span>
						</div>
					`;

					if (timeSelect) timeSelect.value = String(selectedIdx);
					if (prevBtn) prevBtn.disabled = selectedIdx <= 0;
					if (nextBtn) nextBtn.disabled = selectedIdx >= hourly.length - 1;
					barBtns.forEach((b) => {
						b.classList.toggle('is-selected', Number(b.dataset.idx) === selectedIdx);
					});
				};

				if (hourly.length > 0) {
					renderSelectedHour(selectedIdx);
					timeSelect?.addEventListener('change', () => renderSelectedHour(Number(timeSelect.value)));
					prevBtn?.addEventListener('click', () => renderSelectedHour(selectedIdx - 1));
					nextBtn?.addEventListener('click', () => renderSelectedHour(selectedIdx + 1));
					barBtns.forEach((b) => {
						b.addEventListener('click', () => renderSelectedHour(Number(b.dataset.idx)));
					});
				}

				wrap.querySelector('.js-pg-station')?.addEventListener('click', () => {
					if (st?.abbr) onOpenStation(st.abbr);
				});
				wrap.querySelector('.js-pg-compass')?.addEventListener('click', () => {
					onApplyToCompass(site, briefing);
				});
				wrap.querySelector('.js-pg-homespot')?.addEventListener('click', () => {
					onSaveAsHomespot(site, briefing);
				});
				wrap.querySelector('.js-pg-drone')?.addEventListener('click', () => {
					this.inspectDroneZone(site.latitude, site.longitude);
				});

				popup.setContent(wrap);
			})
			.catch(() => {
				popup.setContent(`
					<div class="w2w-popup pg-popup">
						<div class="pg-popup-title">${escapeHtml(site.name)}</div>
						<p class="drone-desc">Windwerte konnten momentan nicht geladen werden.</p>
					</div>
				`);
			});
	}

	async inspectDroneZone(lat, lon) {
		const popup = L.popup({className: 'w2w-leaflet-popup', maxWidth: 320})
			.setLatLng([lat, lon])
			.setContent('<div class="w2w-popup"><div class="popup-loading">BAZL Drohnenzone wird geprüft…</div></div>')
			.openOn(this.map);

		try {
			const bounds = this.map.getBounds();
			const size = this.map.getSize();
			const params = new URLSearchParams({
				geometryType: 'esriGeometryPoint',
				geometry: `${lon},${lat}`,
				imageDisplay: `${size.x},${size.y},96`,
				mapExtent: `${bounds.getWest()},${bounds.getSouth()},${bounds.getEast()},${bounds.getNorth()}`,
				tolerance: '6',
				layers: 'all:ch.bazl.einschraenkungen-drohnen',
				sr: '4326',
				lang: 'de',
				returnGeometry: 'false',
			});

			const res = await fetch(`https://api3.geo.admin.ch/rest/services/api/MapServer/identify?${params}`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const json = await res.json();
			const results = json.results || [];

			if (results.length === 0) {
				popup.setContent(`
					<div class="w2w-popup drone-popup">
						<div class="drone-status ok">✓ Keine BAZL-Sperrzone erkannt</div>
						<p class="drone-desc">An diesem Punkt (${lat.toFixed(4)}, ${lon.toFixed(4)}) liegt keine kartierte UAS-Einschränkung vor. Allgemeine Regeln der Open Category (max. 120 m AGL, Sichtkontakt) gelten weiterhin.</p>
					</div>
				`);
				return;
			}

			const blocks = results.slice(0, 3).map((r) => {
				const a = r.attributes || {};
				const title = escapeHtml(a.zone_name_de || a.zone_name_en || 'UAS-Zone');
				const restriction = escapeHtml(a.zone_restriction_de || a.zone_restriction_en || 'Einschränkung vorhanden');
				const message = escapeHtml(a.zone_message_de || '');
				return `
					<div class="drone-zone-item">
						<strong>${title}</strong>
						<p>${restriction}</p>
						${message ? `<small>${message}</small>` : ''}
					</div>
				`;
			}).join('');

			popup.setContent(`
				<div class="w2w-popup drone-popup">
					<div class="drone-status warn">⚠ ${results.length} BAZL Drohnen-Einschränkung${results.length > 1 ? 'en' : ''}</div>
					${blocks}
				</div>
			`);
		} catch {
			popup.setContent(`
				<div class="w2w-popup drone-popup">
					<div class="drone-status warn">Abfrage nicht verfügbar</div>
					<p class="drone-desc">Die BAZL-Abfrage konnte momentan nicht geladen werden.</p>
				</div>
			`);
		}
	}
}
