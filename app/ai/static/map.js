/**
 * Leaflet Map Manager for where2wind /ai
 * - Swiss & global base maps (Swisstopo Grau/Farbe/SWISSIMAGE, Carto Dark, OSM)
 * - Official BAZL / Skyguide Drone & Airspace overlays (WMTS + WMS)
 * - Live BAZL Drone Restriction Zone Inspector via geo.admin.ch Identify API
 * - Directional Wind Vector Arrows + Canvas fallback for dense results
 * - Homespot pins & interactive search radius preview
 */

import {degToCardinal, kmhToBeaufort} from './compass.js';

export function speedToColor(kmh) {
	if (kmh < 10) return '#34d399';
	if (kmh < 20) return '#38bdf8';
	if (kmh < 32) return '#fbbf24';
	if (kmh < 45) return '#fb7185';
	return '#c084fc';
}

export function speedToLabel(kmh) {
	if (kmh < 10) return 'Schwach';
	if (kmh < 20) return 'Mässig';
	if (kmh < 32) return 'Frisch';
	if (kmh < 45) return 'Stark';
	return 'Stürmisch';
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
	} = {}) {
		this.onMapPick = onMapPick;
		this.onHomespotClick = onHomespotClick;
		this.onSavePointAsHomespot = onSavePointAsHomespot;
		this.onStationClick = onStationClick;
		this.inspectMode = false;
		this.overlayOpacity = initialOpacity;
		this.stationsVisible = false;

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
