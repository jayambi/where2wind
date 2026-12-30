/**
 * Precision Interactive Wind Compass (SVG + Pointer Events)
 * Supports direct manipulation of:
 *  - Wind direction (0..359 deg)
 *  - Direction deviation (±0..180 deg) via symmetric wing handles
 *  - Min wind speed ("von", km/h) via inner handle
 *  - Max wind speed ("bis", km/h) via outer tip handle
 */

const SVG_NS = 'http://www.w3.org/2000/svg';

const CARDINALS_DE = [
	'N', 'NNO', 'NO', 'ONO',
	'O', 'OSO', 'SO', 'SSO',
	'S', 'SSW', 'SW', 'WSW',
	'W', 'WNW', 'NW', 'NNW',
];

export function degToCardinal(deg) {
	const norm = ((Number(deg) % 360) + 360) % 360;
	return CARDINALS_DE[Math.round(norm / 22.5) % 16];
}

export function kmhToBeaufort(kmh) {
	const thresholds = [1, 5, 11, 19, 28, 38, 49, 61, 74, 88, 102, 117];
	for (let i = 0; i < thresholds.length; i++) {
		if (kmh <= thresholds[i]) return i;
	}
	return 12;
}

function el(tag, attrs = {}, parent = null) {
	const node = document.createElementNS(SVG_NS, tag);
	for (const [k, v] of Object.entries(attrs)) {
		node.setAttribute(k, String(v));
	}
	if (parent) parent.appendChild(node);
	return node;
}

function clamp(v, min, max) {
	return Math.min(max, Math.max(min, v));
}

function polarToXY(deg, r) {
	const rad = ((deg - 90) * Math.PI) / 180;
	return [r * Math.cos(rad), r * Math.sin(rad)];
}

function shortestAngleDiff(a, b) {
	let diff = ((a - b + 540) % 360) - 180;
	if (diff < -180) diff += 360;
	return diff;
}

export class WindCompass {
	constructor(container, {initialState = {}, onChange = () => {}, onCommit = () => {}} = {}) {
		this.container = container;
		this.onChange = onChange;
		this.onCommit = onCommit;

		this.R_INNER = 16;   // 0 km/h radius
		this.R_OUTER = 100;  // maxScale km/h radius
		this.maxScale = 80;

		this.state = {
			minSpeed: 5,
			maxSpeed: 30,
			direction: 270,
			deviation: 35,
			...initialState,
		};

		this.activeDrag = null; // 'max' | 'min' | 'dev' | 'dial'
		this._buildSvg();
		this._bindEvents();
		this.render();
	}

	_speedToR(speed) {
		const ratio = clamp(speed, 0, this.maxScale) / this.maxScale;
		return this.R_INNER + ratio * (this.R_OUTER - this.R_INNER);
	}

	_rToSpeed(r) {
		const ratio = clamp((r - this.R_INNER) / (this.R_OUTER - this.R_INNER), 0, 1);
		return Math.round(ratio * this.maxScale);
	}

	_buildSvg() {
		this.container.innerHTML = '';

		const svg = el('svg', {
			class: 'w2w-compass-svg',
			viewBox: '-136 -136 272 272',
			role: 'application',
			'aria-label': 'Interaktiver Windkompass',
		}, this.container);
		this.svg = svg;

		// Defs: radial & linear gradients + subtle glows
		const defs = el('defs', {}, svg);

		const sectorGrad = el('radialGradient', {
			id: 'w2w-sector-grad',
			cx: '0',
			cy: '0',
			r: String(this.R_OUTER),
			gradientUnits: 'userSpaceOnUse',
		}, defs);
		el('stop', {offset: '15%', 'stop-color': '#34d399', 'stop-opacity': '0.32'}, sectorGrad);
		el('stop', {offset: '55%', 'stop-color': '#38bdf8', 'stop-opacity': '0.38'}, sectorGrad);
		el('stop', {offset: '100%', 'stop-color': '#0ea5e9', 'stop-opacity': '0.52'}, sectorGrad);

		const dialGrad = el('radialGradient', {
			id: 'w2w-dial-bg',
			cx: '50%',
			cy: '42%',
			r: '60%',
		}, defs);
		el('stop', {offset: '0%', class: 'compass-dial-stop-inner'}, dialGrad);
		el('stop', {offset: '100%', class: 'compass-dial-stop-outer'}, dialGrad);

		const glow = el('filter', {
			id: 'w2w-glow',
			x: '-40%',
			y: '-40%',
			width: '180%',
			height: '180%',
		}, defs);
		el('feGaussianBlur', {stdDeviation: '2.4', result: 'blur'}, glow);
		const merge = el('feMerge', {}, glow);
		el('feMergeNode', {in: 'blur'}, merge);
		el('feMergeNode', {in: 'SourceGraphic'}, merge);

		// Outer precision bezel
		el('circle', {cx: 0, cy: 0, r: 128, class: 'compass-bezel-outer'}, svg);
		el('circle', {cx: 0, cy: 0, r: 108, fill: 'url(#w2w-dial-bg)', class: 'compass-dial'}, svg);

		// 72 Degree ticks on bezel
		const ticksGroup = el('g', {class: 'compass-ticks'}, svg);
		for (let deg = 0; deg < 360; deg += 5) {
			const isMajor = deg % 90 === 0;
			const isMid = deg % 45 === 0 && !isMajor;
			const isMedium = deg % 15 === 0 && !isMajor && !isMid;
			const r1 = 108;
			const r2 = isMajor ? 101 : isMid ? 102.5 : isMedium ? 104 : 105.5;
			const [x1, y1] = polarToXY(deg, r1);
			const [x2, y2] = polarToXY(deg, r2);
			el('line', {
				x1: x1.toFixed(2),
				y1: y1.toFixed(2),
				x2: x2.toFixed(2),
				y2: y2.toFixed(2),
				class: isMajor ? 'tick-major' : isMid ? 'tick-mid' : 'tick-minor',
			}, ticksGroup);
		}

		// Crosshairs (subtle N-S, E-W, NE-SW, NW-SE)
		const crossGroup = el('g', {class: 'compass-crosshairs'}, svg);
		for (const deg of [0, 45, 90, 135]) {
			const [x1, y1] = polarToXY(deg, this.R_INNER);
			const [x2, y2] = polarToXY(deg, this.R_OUTER);
			const [x3, y3] = polarToXY(deg + 180, this.R_INNER);
			const [x4, y4] = polarToXY(deg + 180, this.R_OUTER);
			const cls = deg % 90 === 0 ? 'cross-main' : 'cross-sub';
			el('line', {x1, y1, x2, y2, class: cls}, crossGroup);
			el('line', {x1: x3, y1: y3, x2: x4, y2: y4, class: cls}, crossGroup);
		}

		// Speed scale concentric rings (will be updated if maxScale changes)
		this.ringsGroup = el('g', {class: 'compass-rings'}, svg);
		this._renderScaleRings();

		// Cardinal & intercardinal labels
		const labelsGroup = el('g', {class: 'compass-labels'}, svg);
		const labelDefs = [
			{deg: 0, text: 'N', cls: 'cardinal cardinal-n', r: 118.5},
			{deg: 90, text: 'O', cls: 'cardinal', r: 118.5},
			{deg: 180, text: 'S', cls: 'cardinal', r: 118.5},
			{deg: 270, text: 'W', cls: 'cardinal', r: 118.5},
			{deg: 45, text: 'NO', cls: 'intercardinal', r: 118},
			{deg: 135, text: 'SO', cls: 'intercardinal', r: 118},
			{deg: 225, text: 'SW', cls: 'intercardinal', r: 118},
			{deg: 315, text: 'NW', cls: 'intercardinal', r: 118},
		];
		for (const item of labelDefs) {
			const [x, y] = polarToXY(item.deg, item.r);
			const t = el('text', {
				x: x.toFixed(2),
				y: (y + 3.6).toFixed(2),
				'text-anchor': 'middle',
				class: item.cls,
			}, labelsGroup);
			t.textContent = item.text;
		}

		// Dynamic wind window layer
		const windowLayer = el('g', {class: 'compass-window-layer'}, svg);
		this.sectorPath = el('path', {
			fill: 'url(#w2w-sector-grad)',
			'fill-rule': 'evenodd',
			class: 'compass-sector-fill',
		}, windowLayer);
		this.outerArcPath = el('path', {
			fill: 'none',
			class: 'compass-arc-max',
			filter: 'url(#w2w-glow)',
		}, windowLayer);
		this.innerArcPath = el('path', {
			fill: 'none',
			class: 'compass-arc-min',
		}, windowLayer);
		this.boundLeftLine = el('line', {class: 'compass-bound-ray'}, windowLayer);
		this.boundRightLine = el('line', {class: 'compass-bound-ray'}, windowLayer);

		// Center direction vector (shaft + active band highlight + arrowhead)
		this.centerRayBg = el('line', {class: 'compass-ray-bg'}, windowLayer);
		this.centerRayActive = el('line', {
			class: 'compass-ray-active',
			filter: 'url(#w2w-glow)',
		}, windowLayer);
		this.arrowHead = el('polygon', {
			class: 'compass-arrowhead',
			filter: 'url(#w2w-glow)',
		}, windowLayer);

		// Center pivot hub (shows live direction deg neatly)
		el('circle', {cx: 0, cy: 0, r: this.R_INNER, class: 'compass-hub'}, svg);
		this.hubText = el('text', {
			x: 0,
			y: 3.5,
			'text-anchor': 'middle',
			class: 'compass-hub-text',
		}, svg);

		// Interactive handles group (always on top)
		const handlesGroup = el('g', {class: 'compass-handles'}, svg);

		// Deviation wing handles (left & right)
		this.devLeftHandle = this._createHandle(handlesGroup, 'dev', 'handle-dev', 5.2, 'Abweichung (±°) ziehen');
		this.devRightHandle = this._createHandle(handlesGroup, 'dev', 'handle-dev', 5.2, 'Abweichung (±°) ziehen');

		// Min wind speed handle (inner)
		this.minHandle = this._createHandle(handlesGroup, 'min', 'handle-min', 5.8, 'Min. Wind (km/h) ziehen');

		// Max wind speed + direction handle (outer tip)
		this.maxHandle = this._createHandle(handlesGroup, 'max', 'handle-max', 7.2, 'Richtung & Max. Wind ziehen');
	}

	_createHandle(parent, type, cls, radius, titleText) {
		const g = el('g', {class: `compass-handle ${cls}`, 'data-handle': type}, parent);
		const title = el('title', {}, g);
		title.textContent = titleText;
		// Generous invisible hit area for effortless touch/mouse dragging
		el('circle', {cx: 0, cy: 0, r: 14, class: 'handle-hit'}, g);
		el('circle', {cx: 0, cy: 0, r: radius + 2.6, class: 'handle-halo'}, g);
		el('circle', {cx: 0, cy: 0, r: radius, class: 'handle-core'}, g);
		return g;
	}

	_renderScaleRings() {
		this.ringsGroup.innerHTML = '';
		const step = this.maxScale <= 80 ? 20 : 30;
		for (let spd = step; spd <= this.maxScale; spd += step) {
			const r = this._speedToR(spd);
			el('circle', {
				cx: 0,
				cy: 0,
				r: r.toFixed(2),
				class: spd === this.maxScale ? 'speed-ring speed-ring-outer' : 'speed-ring',
			}, this.ringsGroup);

			// Place ring speed label subtly along ~22 deg (NNE)
			const [lx, ly] = polarToXY(22, r);
			const lbl = el('text', {
				x: (lx + 1).toFixed(2),
				y: (ly + 2.5).toFixed(2),
				'text-anchor': 'middle',
				class: 'speed-ring-label',
			}, this.ringsGroup);
			lbl.textContent = String(spd);
		}
	}

	_getPointerPolar(e) {
		const rect = this.svg.getBoundingClientRect();
		const cx = rect.left + rect.width / 2;
		const cy = rect.top + rect.height / 2;
		const dx = e.clientX - cx;
		const dy = e.clientY - cy;
		const scale = 272 / rect.width;
		const r = Math.hypot(dx, dy) * scale;
		const deg = ((Math.atan2(dy, dx) * 180) / Math.PI + 90 + 360) % 360;
		return {deg, r};
	}

	_bindEvents() {
		this.svg.addEventListener('pointerdown', (e) => {
			const handleEl = e.target.closest?.('[data-handle]');
			const handleType = handleEl ? handleEl.getAttribute('data-handle') : 'dial';

			this.activeDrag = handleType;
			this.svg.classList.add('is-dragging');
			this.svg.setPointerCapture(e.pointerId);
			this._applyPointer(e);
		});

		this.svg.addEventListener('pointermove', (e) => {
			if (!this.activeDrag) return;
			this._applyPointer(e);
		});

		const finishDrag = () => {
			if (!this.activeDrag) return;
			this.activeDrag = null;
			this.svg.classList.remove('is-dragging');
			this.onCommit({...this.state});
		};

		this.svg.addEventListener('pointerup', finishDrag);
		this.svg.addEventListener('pointercancel', finishDrag);

		// Scroll wheel: adjust deviation (or Shift+wheel for direction)
		this.svg.addEventListener('wheel', (e) => {
			e.preventDefault();
			const step = e.deltaY < 0 ? 5 : -5;
			if (e.shiftKey) {
				this.state.direction = (this.state.direction + step + 360) % 360;
			} else {
				this.state.deviation = clamp(this.state.deviation + step, 0, 180);
			}
			this.render();
			this.onChange({...this.state});
			this.onCommit({...this.state});
		}, {passive: false});
	}

	_applyPointer(e) {
		const {deg, r} = this._getPointerPolar(e);
		const roundedDeg = Math.round(deg) % 360;
		const speed = this._rToSpeed(r);

		if (this.activeDrag === 'max' || this.activeDrag === 'dial') {
			this.state.direction = roundedDeg;
			this.state.maxSpeed = clamp(speed, 0, this.maxScale);
			if (this.state.minSpeed > this.state.maxSpeed) {
				this.state.minSpeed = this.state.maxSpeed;
			}
		} else if (this.activeDrag === 'min') {
			this.state.minSpeed = clamp(speed, 0, this.state.maxSpeed);
		} else if (this.activeDrag === 'dev') {
			const diff = Math.abs(shortestAngleDiff(deg, this.state.direction));
			this.state.deviation = clamp(Math.round(diff), 0, 180);
		}

		this.render();
		this.onChange({...this.state});
	}

	setState(partial, {silent = false} = {}) {
		const next = {...this.state, ...partial};
		next.direction = ((Math.round(Number(next.direction) || 0) % 360) + 360) % 360;
		next.deviation = clamp(Math.round(Number(next.deviation) || 0), 0, 180);
		next.minSpeed = Math.max(0, Math.round(Number(next.minSpeed) || 0));
		next.maxSpeed = Math.max(next.minSpeed, Math.round(Number(next.maxSpeed) || 0));

		const desiredScale = next.maxSpeed > 80 ? 120 : 80;
		if (desiredScale !== this.maxScale) {
			this.maxScale = desiredScale;
			this._renderScaleRings();
		}

		this.state = next;
		this.render();
		if (!silent) {
			this.onChange({...this.state});
		}
	}

	getState() {
		return {...this.state};
	}

	render() {
		const {minSpeed, maxSpeed, direction, deviation} = this.state;
		const rMin = this._speedToR(minSpeed);
		const rMax = this._speedToR(maxSpeed);
		const rMid = (rMin + rMax) / 2;

		// 1. Annular sector path (ring slice between rMin and rMax from dir-dev to dir+dev)
		if (deviation >= 180) {
			// Full 360° ring (evenodd cutout when rMin > R_INNER)
			const outerCircle = `M 0 ${-rMax} A ${rMax} ${rMax} 0 1 1 0 ${rMax} A ${rMax} ${rMax} 0 1 1 0 ${-rMax} Z`;
			const innerCircle = `M 0 ${-rMin} A ${rMin} ${rMin} 0 1 0 0 ${rMin} A ${rMin} ${rMin} 0 1 0 0 ${-rMin} Z`;
			this.sectorPath.setAttribute('d', `${outerCircle} ${innerCircle}`);
			this.outerArcPath.setAttribute('d', outerCircle);
			this.innerArcPath.setAttribute('d', minSpeed > 0 ? innerCircle : '');
			this.boundLeftLine.setAttribute('opacity', '0');
			this.boundRightLine.setAttribute('opacity', '0');
		} else if (deviation > 0) {
			const a1 = direction - deviation;
			const a2 = direction + deviation;
			const largeArc = deviation * 2 > 180 ? 1 : 0;

			const [ox1, oy1] = polarToXY(a1, rMax);
			const [ox2, oy2] = polarToXY(a2, rMax);
			const [ix2, iy2] = polarToXY(a2, rMin);
			const [ix1, iy1] = polarToXY(a1, rMin);

			const d = [
				`M ${ox1.toFixed(2)} ${oy1.toFixed(2)}`,
				`A ${rMax.toFixed(2)} ${rMax.toFixed(2)} 0 ${largeArc} 1 ${ox2.toFixed(2)} ${oy2.toFixed(2)}`,
				`L ${ix2.toFixed(2)} ${iy2.toFixed(2)}`,
				`A ${rMin.toFixed(2)} ${rMin.toFixed(2)} 0 ${largeArc} 0 ${ix1.toFixed(2)} ${iy1.toFixed(2)}`,
				'Z',
			].join(' ');
			this.sectorPath.setAttribute('d', d);

			this.outerArcPath.setAttribute(
				'd',
				`M ${ox1.toFixed(2)} ${oy1.toFixed(2)} A ${rMax.toFixed(2)} ${rMax.toFixed(2)} 0 ${largeArc} 1 ${ox2.toFixed(2)} ${oy2.toFixed(2)}`
			);
			this.innerArcPath.setAttribute(
				'd',
				minSpeed > 0
					? `M ${ix1.toFixed(2)} ${iy1.toFixed(2)} A ${rMin.toFixed(2)} ${rMin.toFixed(2)} 0 ${largeArc} 1 ${ix2.toFixed(2)} ${iy2.toFixed(2)}`
					: ''
			);

			// Deviation boundary rays
			this.boundLeftLine.setAttribute('opacity', '1');
			this.boundLeftLine.setAttribute('x1', ix1.toFixed(2));
			this.boundLeftLine.setAttribute('y1', iy1.toFixed(2));
			this.boundLeftLine.setAttribute('x2', ox1.toFixed(2));
			this.boundLeftLine.setAttribute('y2', oy1.toFixed(2));

			this.boundRightLine.setAttribute('opacity', '1');
			this.boundRightLine.setAttribute('x1', ix2.toFixed(2));
			this.boundRightLine.setAttribute('y1', iy2.toFixed(2));
			this.boundRightLine.setAttribute('x2', ox2.toFixed(2));
			this.boundRightLine.setAttribute('y2', oy2.toFixed(2));
		} else {
			this.sectorPath.setAttribute('d', '');
			this.outerArcPath.setAttribute('d', '');
			this.innerArcPath.setAttribute('d', '');
			this.boundLeftLine.setAttribute('opacity', '0');
			this.boundRightLine.setAttribute('opacity', '0');
		}

		// 2. Central wind direction ray + active speed segment + arrowhead
		const [hubX, hubY] = polarToXY(direction, this.R_INNER);
		const [minX, minY] = polarToXY(direction, rMin);
		const [maxX, maxY] = polarToXY(direction, rMax);

		this.centerRayBg.setAttribute('x1', hubX.toFixed(2));
		this.centerRayBg.setAttribute('y1', hubY.toFixed(2));
		this.centerRayBg.setAttribute('x2', minX.toFixed(2));
		this.centerRayBg.setAttribute('y2', minY.toFixed(2));

		this.centerRayActive.setAttribute('x1', minX.toFixed(2));
		this.centerRayActive.setAttribute('y1', minY.toFixed(2));
		this.centerRayActive.setAttribute('x2', maxX.toFixed(2));
		this.centerRayActive.setAttribute('y2', maxY.toFixed(2));

		// Directional chevron arrow just outside the max handle tip
		const tipR = Math.min(this.R_OUTER + 6, rMax + 9);
		const baseR = Math.max(this.R_INNER + 2, rMax + 2);
		const [tipX, tipY] = polarToXY(direction, tipR);
		const [lX, lY] = polarToXY(direction - 5, baseR);
		const [rX, rY] = polarToXY(direction + 5, baseR);
		this.arrowHead.setAttribute(
			'points',
			`${tipX.toFixed(2)},${tipY.toFixed(2)} ${lX.toFixed(2)},${lY.toFixed(2)} ${rX.toFixed(2)},${rY.toFixed(2)}`
		);

		// 3. Position interactive handles cleanly (avoid exact overlap when min==max or dev==0/180)
		const visualMinR = rMax - rMin < 10 ? Math.max(this.R_INNER, rMin - 4) : rMin;
		const [hMaxX, hMaxY] = polarToXY(direction, rMax);
		const [hMinX, hMinY] = polarToXY(direction, visualMinR);

		this.maxHandle.setAttribute('transform', `translate(${hMaxX.toFixed(2)}, ${hMaxY.toFixed(2)})`);
		this.minHandle.setAttribute('transform', `translate(${hMinX.toFixed(2)}, ${hMinY.toFixed(2)})`);

		const wingR = Math.max(this.R_INNER + 16, rMid);
		const wingDev = deviation === 0 ? 10 : deviation >= 180 ? 172 : deviation;
		const [dlX, dlY] = polarToXY(direction - wingDev, wingR);
		const [drX, drY] = polarToXY(direction + wingDev, wingR);

		this.devLeftHandle.setAttribute('transform', `translate(${dlX.toFixed(2)}, ${dlY.toFixed(2)})`);
		this.devRightHandle.setAttribute('transform', `translate(${drX.toFixed(2)}, ${drY.toFixed(2)})`);

		// 4. Center hub telemetry
		this.hubText.textContent = `${direction}°`;
	}
}
