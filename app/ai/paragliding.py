"""Swiss Paragliding Takeoffs & Landings (OSM Overpass) + Wind evaluation service."""

from __future__ import annotations

import asyncio
import json
import logging
import math
import re
import time
import urllib.parse
import urllib.request
from datetime import datetime
from typing import Any

import numpy as np

from app.ai.stations import StationService
from app.wind import WindDataHandler

logger = logging.getLogger(__name__)

OVERPASS_URLS = (
    "https://overpass-api.de/api/interpreter",
    "https://overpass.kumi.systems/api/interpreter",
)

# Switzerland bounding box (S, W, N, E)
CH_BBOX = (45.80, 5.90, 47.85, 10.55)
EARTH_RADIUS_M = 6_371_000.0

OVERPASS_QUERY = f"""
[out:json][timeout:20];
(
  nwr["free_flying:site"~"takeoff|landing|both"]({CH_BBOX[0]},{CH_BBOX[1]},{CH_BBOX[2]},{CH_BBOX[3]});
  nwr["free_flying:takeoff"="yes"]({CH_BBOX[0]},{CH_BBOX[1]},{CH_BBOX[2]},{CH_BBOX[3]});
  nwr["free_flying:landing"="yes"]({CH_BBOX[0]},{CH_BBOX[1]},{CH_BBOX[2]},{CH_BBOX[3]});
  nwr["free_flying:site_orientation"]({CH_BBOX[0]},{CH_BBOX[1]},{CH_BBOX[2]},{CH_BBOX[3]});
);
out center;
""".strip()

CARDINAL_TO_DEG: dict[str, float] = {
    "N": 0.0,
    "NNE": 22.5,
    "NNO": 22.5,
    "NE": 45.0,
    "NO": 45.0,
    "ENE": 67.5,
    "ONO": 67.5,
    "E": 90.0,
    "O": 90.0,
    "ESE": 112.5,
    "OSO": 112.5,
    "SE": 135.0,
    "SO": 135.0,
    "SSE": 157.5,
    "SSO": 157.5,
    "S": 180.0,
    "SSW": 202.5,
    "SW": 225.0,
    "SWW": 247.5,
    "WSW": 247.5,
    "W": 270.0,
    "WNW": 292.5,
    "NW": 315.0,
    "NNW": 337.5,
}

# Curated Swiss fallback sites in case Overpass API is temporarily unreachable
FALLBACK_SITES: list[dict[str, Any]] = [
    {
        "id": "fallback-brambrueesch",
        "name": "Brambrüesch Startplatz",
        "site_type": "takeoff",
        "latitude": 46.8172,
        "longitude": 9.5125,
        "altitude_m": 1590.0,
        "orientation_raw": "N, NE, NW",
        "orientation_degs": [0.0, 45.0, 315.0],
        "operator": "Gleitschirmclub Chur",
        "description": "Klassischer Hausberg-Startplatz oberhalb von Chur.",
        "website": "",
    },
    {
        "id": "fallback-chur-lp",
        "name": "Landeplatz Chur (Obere Au)",
        "site_type": "landing",
        "latitude": 46.8548,
        "longitude": 9.5112,
        "altitude_m": 565.0,
        "orientation_raw": "",
        "orientation_degs": [],
        "operator": "Gleitschirmclub Chur",
        "description": "Offizieller Tal-Landeplatz in Chur.",
        "website": "",
    },
    {
        "id": "fallback-fiesch",
        "name": "Kühboden / Fiescheralp",
        "site_type": "takeoff",
        "latitude": 46.4163,
        "longitude": 8.1066,
        "altitude_m": 2212.0,
        "orientation_raw": "S, SE, SW",
        "orientation_degs": [135.0, 180.0, 225.0],
        "operator": "Flugschule Fiesch",
        "description": "Top XC-Startplatz im Goms (Wallis).",
        "website": "",
    },
    {
        "id": "fallback-fiesch-lp",
        "name": "Landeplatz Fiesch",
        "site_type": "landing",
        "latitude": 46.4015,
        "longitude": 8.1333,
        "altitude_m": 1049.0,
        "orientation_raw": "",
        "orientation_degs": [],
        "operator": "Flugschule Fiesch",
        "description": "Grosser Landeplatz im Tal bei Fiesch.",
        "website": "",
    },
    {
        "id": "fallback-niesen",
        "name": "Startplatz Niesen",
        "site_type": "takeoff",
        "latitude": 46.6458,
        "longitude": 7.6525,
        "altitude_m": 2340.0,
        "orientation_raw": "SE, S, SW",
        "orientation_degs": [135.0, 180.0, 225.0],
        "operator": "Berner Oberland",
        "description": "Aussichtsreicher Alpiner Startplatz am Thunersee.",
        "website": "",
    },
    {
        "id": "fallback-interlaken-lp",
        "name": "Landeplatz Höhematte (Interlaken)",
        "site_type": "landing",
        "latitude": 46.6856,
        "longitude": 7.8588,
        "altitude_m": 568.0,
        "orientation_raw": "",
        "orientation_degs": [],
        "operator": "Interlaken",
        "description": "Bekannter zentraler Landeplatz im Herzen von Interlaken.",
        "website": "",
    },
    {
        "id": "fallback-crap-sogn-gion",
        "name": "Crap Sogn Gion Süd",
        "site_type": "takeoff",
        "latitude": 46.8355,
        "longitude": 9.2165,
        "altitude_m": 2200.0,
        "orientation_raw": "S, SE, SW",
        "orientation_degs": [135.0, 180.0, 225.0],
        "operator": "Flims / Laax",
        "description": "Beliebter Startplatz oberhalb von Flims/Laax.",
        "website": "",
    },
    {
        "id": "fallback-flims-lp",
        "name": "Landeplatz Flims Waldhaus",
        "site_type": "landing",
        "latitude": 46.8266,
        "longitude": 9.2869,
        "altitude_m": 1080.0,
        "orientation_raw": "",
        "orientation_degs": [],
        "operator": "Flims / Laax",
        "description": "Landeplatz bei Flims.",
        "website": "",
    },
]


def _parse_elevation(raw: str | None) -> float | None:
    if not raw:
        return None
    match = re.search(r"-?\d+(?:[.,]\d+)?", raw)
    if not match:
        return None
    try:
        return round(float(match.group(0).replace(",", ".")), 0)
    except ValueError:
        return None


def _expand_deg_range(start_deg: float, end_deg: float) -> list[float]:
    span = (end_deg - start_deg) % 360.0
    if span == 0.0:
        return [start_deg % 360.0]
    steps = max(1, round(span / 22.5))
    return [
        round((start_deg + (i * span) / steps) % 360.0, 1) for i in range(steps + 1)
    ]


def parse_orientation_degrees(raw: str | None) -> list[float]:
    """Parse OSM free_flying:site_orientation / direction strings into degree values."""
    if not raw:
        return []
    text = raw.strip().upper()
    if not text:
        return []

    degrees: list[float] = []
    # Split on comma, semicolon, slash, or space (keep hyphen for ranges like S-SW or 160-210)
    tokens = [t.strip() for t in re.split(r"[,;/\s]+", text) if t.strip()]

    for tok in tokens:
        if "-" in tok and not tok.startswith("-"):
            parts = [p.strip() for p in tok.split("-", 1)]
            if len(parts) == 2:
                d1 = _token_to_deg(parts[0])
                d2 = _token_to_deg(parts[1])
                if d1 is not None and d2 is not None:
                    degrees.extend(_expand_deg_range(d1, d2))
                    continue
        single = _token_to_deg(tok)
        if single is not None:
            degrees.append(single)

    # Deduplicate preserving order
    unique: list[float] = []
    for d in degrees:
        norm = round(d % 360.0, 1)
        if all(abs(((norm - u + 180.0) % 360.0) - 180.0) > 5.0 for u in unique):
            unique.append(norm)
    return unique


def _token_to_deg(token: str) -> float | None:
    cleaned = token.replace("°", "").strip()
    if cleaned in CARDINAL_TO_DEG:
        return CARDINAL_TO_DEG[cleaned]
    try:
        val = float(cleaned)
        if 0.0 <= val <= 360.0:
            return val % 360.0
    except ValueError:
        pass
    return None


def _classify_site_type(tags: dict[str, str]) -> str:
    ff_site = (tags.get("free_flying:site") or "").strip().lower()
    is_to = ff_site == "takeoff" or tags.get("free_flying:takeoff") == "yes"
    is_lz = ff_site == "landing" or tags.get("free_flying:landing") == "yes"
    if ff_site == "both" or (is_to and is_lz):
        return "both"
    if is_lz:
        return "landing"
    if is_to or tags.get("free_flying:site_orientation"):
        return "takeoff"
    name_low = (tags.get("name") or "").lower()
    if "landeplatz" in name_low or "atterrissage" in name_low or "landing" in name_low:
        return "landing"
    return "takeoff"


class ParaglidingService:
    """Provides Swiss paragliding takeoff/landing sites and site-specific wind briefings."""

    CACHE_TTL_SEC = 12 * 3600

    def __init__(
        self,
        wind_data: WindDataHandler,
        station_service: StationService,
    ) -> None:
        self._wind_data = wind_data
        self._station_service = station_service
        self._sites_cache: list[dict[str, Any]] = []
        self._sites_fetched_at: float = 0.0
        self._source: str = "fallback"

    def _fetch_overpass_sync(self) -> list[dict[str, Any]]:
        now = time.monotonic()
        if self._sites_cache and (now - self._sites_fetched_at) < self.CACHE_TTL_SEC:
            return self._sites_cache

        payload = urllib.parse.urlencode({"data": OVERPASS_QUERY}).encode("utf-8")
        raw_json: dict[str, Any] | None = None

        for url in OVERPASS_URLS:
            try:
                req = urllib.request.Request(
                    url,
                    data=payload,
                    headers={
                        "User-Agent": "where2wind-ai/1.0",
                        "Accept": "application/json",
                        "Content-Type": "application/x-www-form-urlencoded",
                    },
                    method="POST",
                )
                with urllib.request.urlopen(req, timeout=22.0) as resp:
                    raw_json = json.loads(resp.read().decode("utf-8"))
                break
            except (OSError, ValueError) as exc:
                logger.debug("Overpass endpoint %s failed: %s", url, exc)

        if raw_json is None:
            if not self._sites_cache:
                self._sites_cache = list(FALLBACK_SITES)
                self._source = "fallback"
            return self._sites_cache

        elements = raw_json.get("elements") or []
        sites: list[dict[str, Any]] = []
        seen_coords: set[tuple[int, int, str]] = set()

        for el in elements:
            lat = el.get("lat")
            lon = el.get("lon")
            if lat is None or lon is None:
                center = el.get("center") or {}
                lat = center.get("lat")
                lon = center.get("lon")
            if lat is None or lon is None:
                continue

            tags = el.get("tags") or {}
            site_type = _classify_site_type(tags)

            # Deduplicate nearly identical points (~80m) of same site type
            key = (round(float(lat) * 1200), round(float(lon) * 1200), site_type)
            if key in seen_coords:
                continue
            seen_coords.add(key)

            raw_name = (
                tags.get("name")
                or tags.get("official_name")
                or tags.get("alt_name")
                or ("Landeplatz" if site_type == "landing" else "Startplatz")
            ).strip()

            ori_raw = (
                tags.get("free_flying:site_orientation")
                or tags.get("free_flying:direction")
                or tags.get("direction")
                or ""
            ).strip()
            ori_degs = parse_orientation_degrees(ori_raw)

            sites.append(
                {
                    "id": f"osm-{el.get('type', 'n')}-{el.get('id')}",
                    "name": raw_name,
                    "site_type": site_type,
                    "latitude": round(float(lat), 5),
                    "longitude": round(float(lon), 5),
                    "altitude_m": _parse_elevation(tags.get("ele")),
                    "orientation_raw": ori_raw,
                    "orientation_degs": ori_degs,
                    "operator": (tags.get("operator") or "").strip(),
                    "description": (
                        tags.get("description") or tags.get("note") or ""
                    ).strip(),
                    "website": (
                        tags.get("website") or tags.get("operator:website") or ""
                    ).strip(),
                    "official": tags.get("free_flying:official") == "yes",
                }
            )

        if sites:
            self._sites_cache = sites
            self._sites_fetched_at = now
            self._source = "openstreetmap"
        elif not self._sites_cache:
            self._sites_cache = list(FALLBACK_SITES)
            self._source = "fallback"

        return self._sites_cache

    async def list_sites(self) -> dict[str, Any]:
        sites = await asyncio.to_thread(self._fetch_overpass_sync)
        takeoff_count = sum(1 for s in sites if s["site_type"] in ("takeoff", "both"))
        landing_count = sum(1 for s in sites if s["site_type"] in ("landing", "both"))
        return {
            "source": self._source,
            "count": len(sites),
            "takeoff_count": takeoff_count,
            "landing_count": landing_count,
            "sites": sites,
        }

    def _icon_wind_at_point_sync(
        self,
        lat: float,
        lon: float,
        target_time: datetime | None = None,
    ) -> dict[str, Any]:
        available = self._wind_data.get_available_times()
        if not available:
            return {"ready": False, "selected_index": 0, "current": None, "hourly": []}

        if target_time is None:
            now_local = datetime.now(self._wind_data.tz).replace(
                minute=0, second=0, microsecond=0
            )
            key = now_local.strftime(self._wind_data.TIME_FORMAT)
            requested_key = key if key in available else available[0]
        else:
            dt = (
                target_time.astimezone(self._wind_data.tz)
                if target_time.tzinfo is not None
                else target_time
            )
            key = dt.replace(minute=0, second=0, microsecond=0).strftime(
                self._wind_data.TIME_FORMAT
            )
            requested_key = key if key in available else available[0]

        raw = self._wind_data.get_wind_data(requested_key)
        if raw is None:
            return {"ready": False, "selected_index": 0, "current": None, "hourly": []}

        speed = raw["speed"].squeeze()
        lats = np.radians(speed.lat.values)
        lons = np.radians(speed.lon.values)
        lat0 = math.radians(lat)
        lon0 = math.radians(lon)

        a = (
            np.sin((lats - lat0) / 2.0) ** 2
            + math.cos(lat0) * np.cos(lats) * np.sin((lons - lon0) / 2.0) ** 2
        )
        distances = 2.0 * EARTH_RADIUS_M * np.arcsin(np.sqrt(np.clip(a, 0.0, 1.0)))
        nearest_idx = int(np.argmin(distances))
        dist_m = round(float(distances[nearest_idx]), 0)

        cur_ms = float(speed.values[nearest_idx])
        cur_kmh = round(cur_ms * 3.6, 1)
        cur_dir = round(
            float((raw["direction"].squeeze().values[nearest_idx] + 180.0) % 360.0), 1
        )

        # Return all available forecast hours so the user can inspect any time interactively
        hourly: list[dict[str, Any]] = []
        selected_index = 0
        for k in available:
            h_raw = self._wind_data.get_wind_data(k)
            if h_raw is None:
                continue
            h_ms = float(h_raw["speed"].squeeze().values[nearest_idx])
            h_kmh = round(h_ms * 3.6, 1)
            h_dir = round(
                float(
                    (h_raw["direction"].squeeze().values[nearest_idx] + 180.0) % 360.0
                ),
                1,
            )
            if k == requested_key:
                selected_index = len(hourly)
            hourly.append(
                {
                    "key": k,
                    "label": k.replace("-", " · "),
                    "hour": k.split("-")[-1] if "-" in k else k,
                    "speed_kmh": h_kmh,
                    "speed_ms": round(h_ms, 2),
                    "direction_deg": h_dir,
                }
            )

        return {
            "ready": True,
            "requested_key": requested_key,
            "selected_index": selected_index,
            "current": {
                "speed_kmh": cur_kmh,
                "speed_ms": round(cur_ms, 2),
                "direction_deg": cur_dir,
                "grid_distance_m": dist_m,
            },
            "hourly": hourly,
        }

    async def get_site_wind_briefing(
        self,
        lat: float,
        lon: float,
        target_time: datetime | None = None,
        orientation_raw: str | None = None,
        site_type: str = "takeoff",
    ) -> dict[str, Any]:
        del site_type  # Pure factual wind values, no flyability judgment
        icon_task = asyncio.to_thread(
            self._icon_wind_at_point_sync, lat, lon, target_time
        )
        stations_task = self._station_service.list_stations(lat=lat, lon=lon)

        icon_res, stations_res = await asyncio.gather(
            icon_task, stations_task, return_exceptions=True
        )

        if isinstance(icon_res, Exception):
            icon_res = {
                "ready": False,
                "selected_index": 0,
                "current": None,
                "hourly": [],
            }

        nearest_station: dict[str, Any] | None = None
        if not isinstance(stations_res, Exception):
            for st in stations_res.get("stations") or []:
                if st.get("has_wind"):
                    nearest_station = {
                        "abbr": st["abbr"],
                        "name": st["name"],
                        "canton": st["canton"],
                        "altitude_m": st["altitude_m"],
                        "distance_km": st.get("distance_km"),
                        "current": st.get("current"),
                    }
                    break

        ori_degs = parse_orientation_degrees(orientation_raw)

        return {
            "icon": icon_res,
            "nearest_station": nearest_station,
            "orientation_degs": ori_degs,
        }
