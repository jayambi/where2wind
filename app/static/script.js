import {LeafletMap, TileLayer, Circle, CircleMarker, LayerGroup} from 'leaflet';

const map = new LeafletMap('map').setView([46.8, 8.2], 8);
new TileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
	maxZoom: 19,
	attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
}).addTo(map);

const resultsLayer = new LayerGroup().addTo(map);
const selectionLayer = new LayerGroup().addTo(map);

function speedToColor(kmh) {
	if (kmh < 10) return '#2ecc71';
	if (kmh < 25) return '#f39c12';
	return '#e74c3c';
}

function renderWindPoints(response) {
	resultsLayer.clearLayers();

	const {latitude: lat, longitude: lon, radius: radiusM} = response.params ?? {};
	const points = response.data ?? [];

	let searchCircle = null;
	if (lat != null && lon != null && radiusM != null) {
		searchCircle = new Circle([lat, lon], {
			radius: radiusM,
			color: '#3388ff',
			weight: 2,
			fillOpacity: 0.1,
		}).addTo(resultsLayer);
	}

	for (const p of points) {
		const color = speedToColor(p.speed_kmh);
		new CircleMarker([p.lat, p.lon], {
			radius: 8,
			color,
			fillColor: color,
			fillOpacity: 0.8,
		})
			.bindPopup(
				`<b>${p.speed_kmh} km/h</b> (${p.speed_ms} m/s)<br>` +
				`Richtung: ${p.direction_deg}°<br>` +
				(p.distance_m != null ? `Distanz: ${p.distance_m} m<br>` : '') +
				`<small>${p.lat.toFixed(4)}, ${p.lon.toFixed(4)}</small>`
			)
			.addTo(resultsLayer);
	}

	if (searchCircle) {
		map.fitBounds(searchCircle.getBounds(), {padding: [20, 20]});
	} else if (points.length > 0) {
		map.setView([points[0].lat, points[0].lon], 12);
	}
}


const form = document.getElementById('search-form');
const latitude = document.getElementById('latitude');
const longitude = document.getElementById('longitude');
const altitude = document.getElementById('altitude');
const windSpeedMax = document.getElementById('wind-speed-max');
const windSpeedMin = document.getElementById('wind-speed-min');
const windDirection = document.getElementById('wind-direction');
const windDirectionDeviation = document.getElementById('wind-direction-deviation');
const targetTime = document.getElementById('target-time');
const radius = document.getElementById('radius');
const result = document.getElementById('result');

// Populate 24h hourly dropdown (current full hour + next 33 hours)
function populateTimeDropdown() {
	const pad = (n) => String(n).padStart(2, '0');
	const start = new Date();
	start.setMinutes(0, 0, 0);

	targetTime.innerHTML = '';
	for (let h = 0; h <= 33; h++) {
		const d = new Date(start.getTime() + h * 60 * 60 * 1000);
		const isoValue = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:00`;
		const label = `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${String(d.getFullYear()).slice(-2)} – ${pad(d.getHours())}:00`;

		const opt = document.createElement('option');
		opt.value = isoValue;
		opt.textContent = label;
		targetTime.appendChild(opt);
	}
}
populateTimeDropdown();

// --- Click on map to pick latitude & longitude ---
function updateSelectionMarker() {
	selectionLayer.clearLayers();
	const lat = parseFloat(latitude.value);
	const lon = parseFloat(longitude.value);
	if (Number.isNaN(lat) || Number.isNaN(lon)) return;

	new CircleMarker([lat, lon], {
		radius: 6,
		color: '#1e293b',
		fillColor: '#3388ff',
		fillOpacity: 1,
		weight: 2,
	}).addTo(selectionLayer);

	const r = parseFloat(radius.value);
	if (!Number.isNaN(r) && r > 0) {
		new Circle([lat, lon], {
			radius: r,
			color: '#3388ff',
			weight: 1.5,
			dashArray: '4 4',
			fillOpacity: 0.05,
		}).addTo(selectionLayer);
	}
}

map.on('click', (e) => {
	latitude.value = e.latlng.lat.toFixed(5);
	longitude.value = e.latlng.lng.toFixed(5);
	updateSelectionMarker();
});

latitude.addEventListener('input', updateSelectionMarker);
longitude.addEventListener('input', updateSelectionMarker);
radius.addEventListener('input', updateSelectionMarker);

// --- Interactive Wind Compass ---
const compassSvg = document.getElementById('wind-compass');
const compassSector = document.getElementById('compass-sector');
const compassArrow = document.getElementById('compass-arrow');
const compassHead = document.getElementById('compass-head');
const compassLabel = document.getElementById('compass-label');

const COMPASS_RADIUS = 85;
const MAX_COMPASS_SPEED_KMH = 80;

function polarToXY(deg, r) {
	const rad = ((deg - 90) * Math.PI) / 180;
	return [r * Math.cos(rad), r * Math.sin(rad)];
}

function updateCompass() {
	const dir = ((Number(windDirection.value) || 0) % 360 + 360) % 360;
	const dev = Math.max(0, Math.min(180, Number(windDirectionDeviation.value) || 0));
	const speed = Math.max(0, Number(windSpeedMax.value) || 0);
	const arrowLen = Math.max(12, Math.min(COMPASS_RADIUS, (speed / MAX_COMPASS_SPEED_KMH) * COMPASS_RADIUS));

	// Draw deviation sector
	if (dev >= 180) {
		compassSector.setAttribute('d', `M 0 ${-arrowLen} A ${arrowLen} ${arrowLen} 0 1 1 0 ${arrowLen} A ${arrowLen} ${arrowLen} 0 1 1 0 ${-arrowLen} Z`);
	} else if (dev > 0) {
		const [x1, y1] = polarToXY(dir - dev, arrowLen);
		const [x2, y2] = polarToXY(dir + dev, arrowLen);
		const largeArc = dev * 2 > 180 ? 1 : 0;
		compassSector.setAttribute('d', `M 0 0 L ${x1} ${y1} A ${arrowLen} ${arrowLen} 0 ${largeArc} 1 ${x2} ${y2} Z`);
	} else {
		compassSector.setAttribute('d', '');
	}

	// Draw arrow line & head
	const [tipX, tipY] = polarToXY(dir, arrowLen);
	const [shaftX, shaftY] = polarToXY(dir, Math.max(0, arrowLen - 8));
	const [leftX, leftY] = polarToXY(dir - 15, Math.max(0, arrowLen - 11));
	const [rightX, rightY] = polarToXY(dir + 15, Math.max(0, arrowLen - 11));

	compassArrow.setAttribute('x2', shaftX);
	compassArrow.setAttribute('y2', shaftY);
	compassHead.setAttribute('points', `${tipX},${tipY} ${leftX},${leftY} ${rightX},${rightY}`);

	compassLabel.textContent = `${Math.round(dir)}° ± ${Math.round(dev)}° | ${Math.round(speed)} km/h`;
}

function setCompassFromPointer(e) {
	const rect = compassSvg.getBoundingClientRect();
	const cx = rect.left + rect.width / 2;
	const cy = rect.top + rect.height / 2;
	const dx = e.clientX - cx;
	const dy = e.clientY - cy;

	// Angle: 0° = North (up), clockwise
	const deg = (Math.atan2(dy, dx) * 180) / Math.PI + 90;
	const normalizedDeg = Math.round(((deg % 360) + 360) % 360) % 360;

	// Distance from center -> wind speed (0..60 km/h)
	const scale = 200 / rect.width;
	const distSvg = Math.min(COMPASS_RADIUS, Math.hypot(dx, dy) * scale);
	const speedKmh = Math.round((distSvg / COMPASS_RADIUS) * MAX_COMPASS_SPEED_KMH);

	windDirection.value = normalizedDeg;
	windSpeedMax.value = speedKmh;
	updateCompass();
}

let isDraggingCompass = false;
compassSvg.addEventListener('pointerdown', (e) => {
	isDraggingCompass = true;
	compassSvg.setPointerCapture(e.pointerId);
	setCompassFromPointer(e);
});
compassSvg.addEventListener('pointermove', (e) => {
	if (isDraggingCompass) setCompassFromPointer(e);
});
compassSvg.addEventListener('pointerup', () => {
	isDraggingCompass = false;
});

windDirection.addEventListener('input', updateCompass);
windDirectionDeviation.addEventListener('input', updateCompass);
windSpeedMax.addEventListener('input', updateCompass);
updateCompass();

// user request button pressed
form.addEventListener('submit', async (e) => {
	e.preventDefault();

	const params = new URLSearchParams();
	const fields = {
		latitude: latitude.value,
		longitude: longitude.value,
		altitude: altitude.value,
		wind_speed_max: windSpeedMax.value,
		wind_speed_min: windSpeedMin.value,
		wind_direction: windDirection.value,
		wind_direction_deviation: windDirectionDeviation.value,
		target_time: targetTime.value,
		radius: radius.value,
	};

	for (const [key, value] of Object.entries(fields)) {
		if (value.trim() !== '') {
			params.set(key, value.trim());
		}
	}

	const res = await fetch(`/user/request?${params.toString()}`);
	const data = await res.json();
	result.textContent = JSON.stringify(data, null, 2);
	renderWindPoints(data);
});

const loadWindDataButton = document.getElementById('load-wind-data');
loadWindDataButton.addEventListener('click', async () => {
	const res = await fetch('/api/test?q=');
	const data = await res.json();
	document.getElementById('wind-data-result').textContent = JSON.stringify(data, null, 2);
});
