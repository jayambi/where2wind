"""MeteoSwiss OGD SwissMetNet (SMN) station live values, history & trend analytics."""

from __future__ import annotations

import asyncio
import csv
import io
import logging
import math
import time
import urllib.request
from datetime import UTC, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

logger = logging.getLogger(__name__)

META_STATIONS_URL = (
    "https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/ogd-smn_meta_stations.csv"
)
LIVE_ALL_STATIONS_URL = (
    "https://data.geo.admin.ch/ch.meteoschweiz.messwerte-aktuell/VQHA80.csv"
)
STATION_NOW_URL = (
    "https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/{code}/ogd-smn_{code}_t_now.csv"
)
STATION_RECENT_URL = "https://data.geo.admin.ch/ch.meteoschweiz.ogd-smn/{code}/ogd-smn_{code}_t_recent.csv"

LOCAL_TZ = ZoneInfo("Europe/Zurich")
EARTH_RADIUS_M = 6_371_000.0


def _to_float(value: str | None) -> float | None:
    if value is None:
        return None
    cleaned = value.strip()
    if not cleaned or cleaned == "-":
        return None
    try:
        num = float(cleaned)
        return None if math.isnan(num) or math.isinf(num) else num
    except ValueError:
        return None


def _haversine_km(lat1: float, lon1: float, lat2: float, lon2: float) -> float:
    rlat1, rlon1 = math.radians(lat1), math.radians(lon1)
    rlat2, rlon2 = math.radians(lat2), math.radians(lon2)
    a = (
        math.sin((rlat2 - rlat1) / 2.0) ** 2
        + math.cos(rlat1) * math.cos(rlat2) * math.sin((rlon2 - rlon1) / 2.0) ** 2
    )
    return 2.0 * (EARTH_RADIUS_M / 1000.0) * math.asin(min(1.0, math.sqrt(a)))


def _shortest_angle_delta(current_deg: float, past_deg: float) -> float:
    diff = ((current_deg - past_deg + 540.0) % 360.0) - 180.0
    return round(diff, 1)


def _fetch_bytes(
    url: str, timeout: float = 12.0, byte_range: str | None = None
) -> bytes:
    headers = {"User-Agent": "where2wind-ai/1.0"}
    if byte_range:
        headers["Range"] = byte_range
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return resp.read()


class StationService:
    """Fetches and caches MeteoSwiss SwissMetNet live values, history, and trends."""

    META_TTL_SEC = 6 * 3600
    LIVE_TTL_SEC = 60
    HISTORY_TTL_SEC = 60

    def __init__(self) -> None:
        self._meta_cache: dict[str, dict[str, Any]] = {}
        self._meta_fetched_at: float = 0.0

        self._live_cache: dict[str, dict[str, Any]] = {}
        self._live_fetched_at: float = 0.0

        # Cache per (abbr_upper, hours) -> (fetched_at, payload)
        self._history_cache: dict[tuple[str, int], tuple[float, dict[str, Any]]] = {}

    def _load_station_metadata_sync(self) -> dict[str, dict[str, Any]]:
        now = time.monotonic()
        if self._meta_cache and (now - self._meta_fetched_at) < self.META_TTL_SEC:
            return self._meta_cache

        raw = _fetch_bytes(META_STATIONS_URL)
        text = raw.decode("cp1252", errors="replace")
        reader = csv.DictReader(io.StringIO(text), delimiter=";")

        stations: dict[str, dict[str, Any]] = {}
        for row in reader:
            abbr = (row.get("station_abbr") or "").strip().upper()
            lat = _to_float(row.get("station_coordinates_wgs84_lat"))
            lon = _to_float(row.get("station_coordinates_wgs84_lon"))
            if not abbr or lat is None or lon is None:
                continue

            stations[abbr] = {
                "abbr": abbr,
                "name": (row.get("station_name") or abbr).strip(),
                "canton": (row.get("station_canton") or "").strip(),
                "altitude_m": _to_float(row.get("station_height_masl")),
                "latitude": round(lat, 5),
                "longitude": round(lon, 5),
                "exposition": (row.get("station_exposition_de") or "").strip(),
                "url": (row.get("station_url_de") or "").strip(),
            }

        if stations:
            self._meta_cache = stations
            self._meta_fetched_at = now
        return self._meta_cache

    def _load_live_snapshot_sync(self) -> dict[str, dict[str, Any]]:
        now = time.monotonic()
        if self._live_cache and (now - self._live_fetched_at) < self.LIVE_TTL_SEC:
            return self._live_cache

        raw = _fetch_bytes(LIVE_ALL_STATIONS_URL)
        text = raw.decode("utf-8", errors="replace")
        reader = csv.DictReader(io.StringIO(text), delimiter=";")

        snapshot: dict[str, dict[str, Any]] = {}
        for row in reader:
            abbr = (row.get("Station/Location") or "").strip().upper()
            if not abbr:
                continue

            date_raw = (row.get("Date") or "").strip()
            ts_utc: datetime | None = None
            ts_local_str: str | None = None
            ts_iso: str | None = None
            if len(date_raw) == 12:
                try:
                    ts_utc = datetime.strptime(date_raw, "%Y%m%d%H%M").replace(
                        tzinfo=UTC
                    )
                    ts_local = ts_utc.astimezone(LOCAL_TZ)
                    ts_local_str = ts_local.strftime("%d.%m.%Y %H:%M")
                    ts_iso = ts_local.isoformat()
                except ValueError:
                    pass

            wind_kmh = _to_float(row.get("fu3010z0"))
            gust_kmh = _to_float(row.get("fu3010z1"))
            dir_deg = _to_float(row.get("dkl010z0"))

            # Fallback to tower wind sensors on stations that report tower wind
            if wind_kmh is None:
                wind_kmh = _to_float(row.get("fu3towz0"))
            if gust_kmh is None:
                gust_kmh = _to_float(row.get("fu3towz1"))
            if dir_deg is None:
                dir_deg = _to_float(row.get("dv1towz0"))

            temp_c = _to_float(row.get("tre200s0"))
            if temp_c is None:
                temp_c = _to_float(row.get("ta1tows0"))

            humidity_pct = _to_float(row.get("ure200s0"))
            if humidity_pct is None:
                humidity_pct = _to_float(row.get("uretows0"))

            pressure_qnh = _to_float(row.get("pp0qnhs0"))
            if pressure_qnh is None:
                pressure_qnh = _to_float(row.get("pp0qffs0"))
            if pressure_qnh is None:
                pressure_qnh = _to_float(row.get("prestas0"))

            snapshot[abbr] = {
                "timestamp": ts_iso,
                "time_local": ts_local_str,
                "wind_kmh": round(wind_kmh, 1) if wind_kmh is not None else None,
                "wind_ms": round(wind_kmh / 3.6, 2) if wind_kmh is not None else None,
                "gust_kmh": round(gust_kmh, 1) if gust_kmh is not None else None,
                "direction_deg": round(dir_deg, 1) if dir_deg is not None else None,
                "temp_c": round(temp_c, 1) if temp_c is not None else None,
                "humidity_pct": round(humidity_pct, 1)
                if humidity_pct is not None
                else None,
                "pressure_qnh_hpa": round(pressure_qnh, 1)
                if pressure_qnh is not None
                else None,
                "precip_mm": _to_float(row.get("rre150z0")),
            }

        if snapshot:
            self._live_cache = snapshot
            self._live_fetched_at = now
        return self._live_cache

    def list_stations_sync(
        self,
        lat: float | None = None,
        lon: float | None = None,
        query: str | None = None,
    ) -> dict[str, Any]:
        meta = self._load_station_metadata_sync()
        live = self._load_live_snapshot_sync()

        q = (query or "").strip().lower()
        results: list[dict[str, Any]] = []

        for abbr, info in meta.items():
            if q:
                haystack = f"{abbr} {info['name']} {info['canton']}".lower()
                if q not in haystack:
                    continue

            cur = live.get(abbr)
            entry: dict[str, Any] = {
                **info,
                "current": cur,
                "has_wind": bool(cur and cur.get("wind_kmh") is not None),
            }
            if lat is not None and lon is not None:
                entry["distance_km"] = round(
                    _haversine_km(lat, lon, info["latitude"], info["longitude"]), 1
                )
            results.append(entry)

        if lat is not None and lon is not None:
            results.sort(key=lambda s: s.get("distance_km", 99999.0))
        else:
            results.sort(key=lambda s: s["name"])

        return {
            "count": len(results),
            "updated_at": datetime.now(LOCAL_TZ).isoformat(),
            "stations": results,
        }

    def _parse_smn_rows(
        self, fieldnames: list[str], lines: list[str]
    ) -> list[dict[str, Any]]:
        reader = csv.DictReader(lines, fieldnames=fieldnames, delimiter=";")
        parsed: list[dict[str, Any]] = []

        for row in reader:
            ts_raw = (row.get("reference_timestamp") or "").strip()
            if not ts_raw or ts_raw == "reference_timestamp":
                continue
            try:
                ts_utc = datetime.strptime(ts_raw, "%d.%m.%Y %H:%M").replace(tzinfo=UTC)
            except ValueError:
                continue

            ts_local = ts_utc.astimezone(LOCAL_TZ)

            wind_kmh = _to_float(row.get("fu3010z0"))
            if wind_kmh is None:
                wind_ms_raw = _to_float(row.get("fkl010z0"))
                if wind_ms_raw is not None:
                    wind_kmh = wind_ms_raw * 3.6
            if wind_kmh is None:
                wind_kmh = _to_float(row.get("fu3towz0"))

            gust_kmh = _to_float(row.get("fu3010z1"))
            if gust_kmh is None:
                gust_ms_raw = _to_float(row.get("fkl010z1"))
                if gust_ms_raw is not None:
                    gust_kmh = gust_ms_raw * 3.6
            if gust_kmh is None:
                gust_kmh = _to_float(row.get("fu3towz1"))

            dir_deg = _to_float(row.get("dkl010z0"))
            if dir_deg is None:
                dir_deg = _to_float(row.get("dv1towz0"))

            temp_c = _to_float(row.get("tre200s0"))
            if temp_c is None:
                temp_c = _to_float(row.get("ta1tows0"))

            humidity_pct = _to_float(row.get("ure200s0"))
            if humidity_pct is None:
                humidity_pct = _to_float(row.get("uretows0"))

            pressure_qnh = _to_float(row.get("pp0qnhs0"))
            if pressure_qnh is None:
                pressure_qnh = _to_float(row.get("pp0qffs0"))
            if pressure_qnh is None:
                pressure_qnh = _to_float(row.get("prestas0"))

            parsed.append(
                {
                    "_ts_utc": ts_utc,
                    "timestamp": ts_local.isoformat(),
                    "time_local": ts_local.strftime("%d.%m. %H:%M"),
                    "hour_label": ts_local.strftime("%H:%M"),
                    "wind_kmh": round(wind_kmh, 1) if wind_kmh is not None else None,
                    "wind_ms": round(wind_kmh / 3.6, 2)
                    if wind_kmh is not None
                    else None,
                    "gust_kmh": round(gust_kmh, 1) if gust_kmh is not None else None,
                    "direction_deg": round(dir_deg, 1) if dir_deg is not None else None,
                    "temp_c": round(temp_c, 1) if temp_c is not None else None,
                    "humidity_pct": round(humidity_pct, 1)
                    if humidity_pct is not None
                    else None,
                    "pressure_qnh_hpa": round(pressure_qnh, 1)
                    if pressure_qnh is not None
                    else None,
                    "precip_mm": _to_float(row.get("rre150z0")),
                }
            )
        return parsed

    @staticmethod
    def _value_at_offset(
        points: list[dict[str, Any]],
        field: str,
        latest_ts: datetime,
        minutes_ago: int,
        tolerance_min: int = 25,
    ) -> float | None:
        target = latest_ts - timedelta(minutes=minutes_ago)
        best_val: float | None = None
        best_diff = float("inf")
        for p in points:
            val = p.get(field)
            if val is None:
                continue
            diff = abs((p["_ts_utc"] - target).total_seconds()) / 60.0
            if diff <= tolerance_min and diff < best_diff:
                best_diff = diff
                best_val = float(val)
        return best_val

    @staticmethod
    def _linear_slope_per_hour(
        points: list[dict[str, Any]], field: str, window_hours: float = 3.0
    ) -> float | None:
        if not points:
            return None
        latest_ts = points[-1]["_ts_utc"]
        cutoff = latest_ts - timedelta(hours=window_hours)
        xs: list[float] = []
        ys: list[float] = []
        for p in points:
            val = p.get(field)
            if val is None or p["_ts_utc"] < cutoff:
                continue
            xs.append((p["_ts_utc"] - cutoff).total_seconds() / 3600.0)
            ys.append(float(val))
        if len(xs) < 3:
            return None
        mean_x = sum(xs) / len(xs)
        mean_y = sum(ys) / len(ys)
        denom = sum((x - mean_x) ** 2 for x in xs)
        if denom < 1e-9:
            return 0.0
        slope = sum((x - mean_x) * (y - mean_y) for x, y in zip(xs, ys)) / denom
        return round(slope, 2)

    @staticmethod
    def _classify_trend(
        delta: float | None,
        mild_threshold: float,
        strong_threshold: float,
        unit: str,
        window_label: str = "1h",
    ) -> dict[str, Any]:
        if delta is None:
            return {"state": "unknown", "arrow": "•", "label": "Keine Trenddaten"}
        if delta >= strong_threshold:
            return {
                "state": "rising_strong",
                "arrow": "▲",
                "label": f"Stark steigend (+{delta:.1f} {unit} / {window_label})",
            }
        if delta >= mild_threshold:
            return {
                "state": "rising",
                "arrow": "↗",
                "label": f"Steigend (+{delta:.1f} {unit} / {window_label})",
            }
        if delta <= -strong_threshold:
            return {
                "state": "falling_strong",
                "arrow": "▼",
                "label": f"Stark fallend ({delta:.1f} {unit} / {window_label})",
            }
        if delta <= -mild_threshold:
            return {
                "state": "falling",
                "arrow": "↘",
                "label": f"Fallend ({delta:.1f} {unit} / {window_label})",
            }
        sign = "+" if delta > 0 else ""
        return {
            "state": "stable",
            "arrow": "→",
            "label": f"Stabil ({sign}{delta:.1f} {unit} / {window_label})",
        }

    def _compute_trends(self, points: list[dict[str, Any]]) -> dict[str, Any]:
        if not points:
            return {}

        latest = points[-1]
        latest_ts: datetime = latest["_ts_utc"]

        def metric_deltas(
            field: str,
            mild_1h: float,
            strong_1h: float,
            unit: str,
            is_angle: bool = False,
            primary_window: str = "1h",
        ) -> dict[str, Any]:
            cur = latest.get(field)
            windows = {
                "10m": 10,
                "30m": 30,
                "1h": 60,
                "3h": 180,
                "6h": 360,
            }
            deltas: dict[str, float | None] = {}
            for key, mins in windows.items():
                past = self._value_at_offset(
                    points,
                    field,
                    latest_ts,
                    mins,
                    tolerance_min=8 if mins == 10 else 25,
                )
                if cur is None or past is None:
                    deltas[f"delta_{key}"] = None
                elif is_angle:
                    deltas[f"delta_{key}"] = _shortest_angle_delta(
                        float(cur), float(past)
                    )
                else:
                    deltas[f"delta_{key}"] = round(float(cur) - past, 1)

            primary_delta = deltas.get(f"delta_{primary_window}")
            if primary_delta is None:
                primary_delta = deltas.get("delta_30m")

            classification = (
                {
                    "state": "shift"
                    if primary_delta is not None and abs(primary_delta) >= mild_1h
                    else "stable",
                    "arrow": "↻"
                    if primary_delta is not None and primary_delta > mild_1h
                    else "↺"
                    if primary_delta is not None and primary_delta < -mild_1h
                    else "→",
                    "label": (
                        f"Drehend ({'+' if primary_delta > 0 else ''}{primary_delta:.0f}° / {primary_window})"
                        if primary_delta is not None and abs(primary_delta) >= mild_1h
                        else f"Richtung stabil ({primary_window})"
                    ),
                }
                if is_angle
                else self._classify_trend(
                    primary_delta, mild_1h, strong_1h, unit, primary_window
                )
            )

            vals = [float(p[field]) for p in points if p.get(field) is not None]
            stats = (
                {
                    "min": round(min(vals), 1),
                    "max": round(max(vals), 1),
                    "avg": round(sum(vals) / len(vals), 1),
                }
                if vals and not is_angle
                else None
            )

            return {
                "current": cur,
                **deltas,
                "slope_per_hour": (
                    None if is_angle else self._linear_slope_per_hour(points, field)
                ),
                **classification,
                "stats": stats,
            }

        # Peak gust info in window
        gust_points = [p for p in points if p.get("gust_kmh") is not None]
        peak_gust = (
            max(gust_points, key=lambda p: float(p["gust_kmh"]))
            if gust_points
            else None
        )

        return {
            "wind_kmh": metric_deltas(
                "wind_kmh", 3.0, 8.0, "km/h", primary_window="1h"
            ),
            "gust_kmh": metric_deltas(
                "gust_kmh", 5.0, 12.0, "km/h", primary_window="1h"
            ),
            "direction_deg": metric_deltas(
                "direction_deg", 25.0, 60.0, "°", is_angle=True, primary_window="1h"
            ),
            "temp_c": metric_deltas("temp_c", 0.8, 2.0, "°C", primary_window="1h"),
            "pressure_qnh_hpa": metric_deltas(
                "pressure_qnh_hpa", 0.8, 2.5, "hPa", primary_window="3h"
            ),
            "peak_gust": {
                "gust_kmh": peak_gust["gust_kmh"],
                "time_local": peak_gust["time_local"],
            }
            if peak_gust
            else None,
        }

    def get_station_history_sync(
        self, abbr: str, hours: int = 24
    ) -> dict[str, Any] | None:
        code_upper = abbr.strip().upper()
        code_lower = code_upper.lower()
        hours = max(1, min(72, int(hours)))

        cache_key = (code_upper, hours)
        now_mono = time.monotonic()
        cached = self._history_cache.get(cache_key)
        if cached and (now_mono - cached[0]) < self.HISTORY_TTL_SEC:
            return cached[1]

        meta_map = self._load_station_metadata_sync()
        station_meta = meta_map.get(code_upper)
        if station_meta is None:
            return None

        # 1. Fetch today's 10-min CSV (small, fast)
        now_bytes = _fetch_bytes(STATION_NOW_URL.format(code=code_lower))
        now_lines = now_bytes.decode("utf-8", errors="replace").splitlines()
        if not now_lines:
            return None
        header_cols = [c.strip() for c in now_lines[0].split(";")]
        points = self._parse_smn_rows(header_cols, now_lines[1:])

        # 2. If we need more history than today's file covers, fetch tail bytes of _t_recent.csv
        now_utc = datetime.now(UTC)
        cutoff_utc = now_utc - timedelta(hours=hours)
        earliest_in_now = points[0]["_ts_utc"] if points else now_utc

        if earliest_in_now > cutoff_utc:
            try:
                # ~130 bytes/row * 6 rows/h * (hours + 12h margin)
                tail_bytes = max(49_152, (hours + 16) * 6 * 180)
                recent_raw = _fetch_bytes(
                    STATION_RECENT_URL.format(code=code_lower),
                    byte_range=f"bytes=-{tail_bytes}",
                )
                recent_lines = recent_raw.decode("utf-8", errors="replace").splitlines()
                # Drop first line because a byte-range slice usually starts mid-line
                if len(recent_lines) > 1:
                    recent_points = self._parse_smn_rows(header_cols, recent_lines[1:])
                    points = recent_points + points
            except (OSError, ValueError) as exc:
                # Fall back cleanly to today's data if recent file is unavailable
                logger.debug("Could not fetch recent CSV for %s: %s", code_upper, exc)

        # Deduplicate by timestamp, sort chronologically, filter to requested window (+6h extra for 6h delta)
        dedup: dict[datetime, dict[str, Any]] = {}
        for p in points:
            dedup[p["_ts_utc"]] = p

        all_sorted = [dedup[k] for k in sorted(dedup.keys())]
        if all_sorted:
            latest_ts = all_sorted[-1]["_ts_utc"]
            window_cutoff = latest_ts - timedelta(hours=hours)
            trend_cutoff = latest_ts - timedelta(hours=max(hours, 8))
            trend_points = [p for p in all_sorted if p["_ts_utc"] >= trend_cutoff]
            visible_points = [p for p in all_sorted if p["_ts_utc"] >= window_cutoff]
        else:
            trend_points = []
            visible_points = []

        trends = self._compute_trends(trend_points)

        clean_series = [
            {k: v for k, v in p.items() if k != "_ts_utc"} for p in visible_points
        ]
        latest = clean_series[-1] if clean_series else None

        result = {
            "station": station_meta,
            "hours": hours,
            "count": len(clean_series),
            "latest": latest,
            "trends": trends,
            "series": clean_series,
        }
        self._history_cache[cache_key] = (now_mono, result)
        return result

    async def list_stations(
        self,
        lat: float | None = None,
        lon: float | None = None,
        query: str | None = None,
    ) -> dict[str, Any]:
        return await asyncio.to_thread(self.list_stations_sync, lat, lon, query)

    async def get_station_history(
        self, abbr: str, hours: int = 24
    ) -> dict[str, Any] | None:
        return await asyncio.to_thread(self.get_station_history_sync, abbr, hours)

    async def evaluate_stations_batch(self, abbrs: list[str]) -> dict[str, Any]:
        unique_codes = list(
            dict.fromkeys(a.strip().upper() for a in abbrs if a.strip())
        )[:15]

        async def _safe_fetch(code: str) -> tuple[str, dict[str, Any] | None]:
            try:
                data = await self.get_station_history(code, hours=6)
                return code, data
            except (OSError, ValueError) as exc:
                logger.debug("Could not evaluate station %s: %s", code, exc)
                return code, None

        pairs = await asyncio.gather(*(_safe_fetch(c) for c in unique_codes))
        stations_out: dict[str, Any] = {}
        for code, data in pairs:
            if data is None:
                continue
            stations_out[code] = {
                "station": data["station"],
                "latest": data["latest"],
                "trends": data["trends"],
            }
        return {
            "checked_at": datetime.now(LOCAL_TZ).isoformat(),
            "stations": stations_out,
        }
