"""Read-only wind summary service for the /ai frontend (homespots & status)."""

from __future__ import annotations

from datetime import datetime
from typing import Any

import numpy as np

from app.wind import WindDataHandler


class AIWindService:
    """Provides lightweight read-only status and batch homespot summaries."""

    EARTH_RADIUS_M = 6_371_000.0

    def __init__(self, wind_data: WindDataHandler) -> None:
        self._wind_data = wind_data

    def get_status(self) -> dict[str, Any]:
        times = self._wind_data.get_available_times()
        ref_time = self._wind_data.currently_saved_ref_time
        return {
            "ready": len(times) > 0,
            "count": len(times),
            "ref_time": ref_time.isoformat() if ref_time is not None else None,
            "available_times": times,
        }

    def _resolve_time_key(self, target_time: datetime | None) -> str | None:
        available = self._wind_data.get_available_times()
        if not available:
            return None

        if target_time is None:
            now_local = datetime.now(self._wind_data.tz).replace(
                minute=0, second=0, microsecond=0
            )
            candidate = now_local.strftime(self._wind_data.TIME_FORMAT)
            return candidate if candidate in available else available[0]

        if target_time.tzinfo is not None:
            local_dt = target_time.astimezone(self._wind_data.tz)
        else:
            local_dt = target_time
        candidate = local_dt.replace(minute=0, second=0, microsecond=0).strftime(
            self._wind_data.TIME_FORMAT
        )
        return candidate if candidate in available else None

    @staticmethod
    def _matches_wind(
        speed_kmh: float,
        direction_deg: float,
        min_kmh: float,
        max_kmh: float,
        wind_dir: float,
        wind_dev: float,
    ) -> bool:
        if not (min_kmh <= speed_kmh <= max_kmh):
            return False
        if wind_dev >= 180.0:
            return True
        upper = (wind_dir + wind_dev) % 360.0
        lower = (wind_dir - wind_dev) % 360.0
        if lower <= upper:
            return lower <= direction_deg <= upper
        return direction_deg >= lower or direction_deg <= upper

    def _distances_from_center(
        self, raw: dict[str, Any], lat: float, lon: float
    ) -> np.ndarray:
        speed = raw["speed"].squeeze()
        lats = np.radians(speed.lat.values)
        lons = np.radians(speed.lon.values)
        lat0 = np.radians(lat)
        lon0 = np.radians(lon)

        a = (
            np.sin((lats - lat0) / 2.0) ** 2
            + np.cos(lat0) * np.cos(lats) * np.sin((lons - lon0) / 2.0) ** 2
        )
        return 2.0 * self.EARTH_RADIUS_M * np.arcsin(np.sqrt(np.clip(a, 0.0, 1.0)))

    def summarize_homespots(
        self,
        spots: list[dict[str, Any]],
        target_time: datetime | None = None,
        preview_hours: int = 12,
    ) -> dict[str, Any]:
        available = self._wind_data.get_available_times()
        if not available:
            return {
                "ready": False,
                "requested_key": None,
                "summaries": [
                    {
                        "id": s["id"],
                        "status": "loading",
                        "current": None,
                        "match_count": 0,
                        "total_in_radius": 0,
                        "match_ratio": 0.0,
                        "avg_match_speed_kmh": None,
                        "hourly_preview": [],
                    }
                    for s in spots
                ],
            }

        requested_key = self._resolve_time_key(target_time)
        raw = (
            self._wind_data.get_wind_data(requested_key)
            if requested_key is not None
            else None
        )

        # Determine slice of upcoming hours for sparkline preview
        if requested_key in available:
            start_idx = available.index(requested_key)
        else:
            start_idx = 0
        preview_keys = available[start_idx : start_idx + max(1, min(preview_hours, 24))]

        summaries: list[dict[str, Any]] = []
        for spot in spots:
            lat = float(spot["latitude"])
            lon = float(spot["longitude"])
            radius = max(100.0, float(spot.get("radius", 10000.0)))
            min_kmh = max(0.0, float(spot.get("wind_speed_min", 0.0)))
            max_kmh = max(min_kmh, float(spot.get("wind_speed_max", 30.0)))
            wind_dir = float(spot.get("wind_direction", 270.0)) % 360.0
            wind_dev = max(
                0.0, min(180.0, float(spot.get("wind_direction_deviation", 45.0)))
            )

            if raw is None:
                summaries.append(
                    {
                        "id": spot["id"],
                        "status": "no_data",
                        "current": None,
                        "match_count": 0,
                        "total_in_radius": 0,
                        "match_ratio": 0.0,
                        "avg_match_speed_kmh": None,
                        "hourly_preview": [],
                    }
                )
                continue

            distances = self._distances_from_center(raw, lat, lon)
            nearest_idx = int(np.argmin(distances))
            nearest_dist_m = float(distances[nearest_idx])

            sp_ms_arr = raw["speed"].squeeze().values
            sp_kmh_arr = sp_ms_arr * 3.6
            dir_arr = (raw["direction"].squeeze().values + 180.0) % 360.0

            cur_speed_ms = float(sp_ms_arr[nearest_idx])
            cur_speed_kmh = cur_speed_ms * 3.6
            cur_dir_deg = float(dir_arr[nearest_idx])
            cur_matches = self._matches_wind(
                cur_speed_kmh, cur_dir_deg, min_kmh, max_kmh, wind_dir, wind_dev
            )

            area_mask = distances <= radius
            speed_mask = (sp_kmh_arr >= min_kmh) & (sp_kmh_arr <= max_kmh)
            if wind_dev >= 180.0:
                dir_mask = np.ones_like(dir_arr, dtype=bool)
            else:
                upper = (wind_dir + wind_dev) % 360.0
                lower = (wind_dir - wind_dev) % 360.0
                if lower <= upper:
                    dir_mask = (dir_arr >= lower) & (dir_arr <= upper)
                else:
                    dir_mask = (dir_arr >= lower) | (dir_arr <= upper)

            combined_mask = area_mask & speed_mask & dir_mask
            matched_speeds = sp_kmh_arr[combined_mask]

            match_count = int(np.count_nonzero(combined_mask))
            total_in_radius = int(np.count_nonzero(area_mask))
            match_ratio = (
                round(match_count / total_in_radius, 3) if total_in_radius > 0 else 0.0
            )
            avg_match_speed = (
                round(float(np.mean(matched_speeds)), 1) if match_count > 0 else None
            )

            if match_count > 0 and (cur_matches or match_ratio >= 0.25):
                status = "perfect"
            elif match_count > 0:
                status = "partial"
            else:
                status = "none"

            hourly_preview: list[dict[str, Any]] = []
            for key in preview_keys:
                hour_raw = self._wind_data.get_wind_data(key)
                if hour_raw is None:
                    continue
                h_speed_kmh = (
                    float(hour_raw["speed"].squeeze().values[nearest_idx]) * 3.6
                )
                h_dir_deg = float(
                    (hour_raw["direction"].squeeze().values[nearest_idx] + 180.0)
                    % 360.0
                )
                hour_label = key.split("-")[-1] if "-" in key else key
                hourly_preview.append(
                    {
                        "key": key,
                        "hour": hour_label,
                        "speed_kmh": round(h_speed_kmh, 1),
                        "direction_deg": round(h_dir_deg, 1),
                        "matches": self._matches_wind(
                            h_speed_kmh,
                            h_dir_deg,
                            min_kmh,
                            max_kmh,
                            wind_dir,
                            wind_dev,
                        ),
                    }
                )

            summaries.append(
                {
                    "id": spot["id"],
                    "status": status,
                    "current": {
                        "speed_kmh": round(cur_speed_kmh, 1),
                        "speed_ms": round(cur_speed_ms, 2),
                        "direction_deg": round(cur_dir_deg, 1),
                        "distance_m": round(nearest_dist_m, 0),
                        "matches": cur_matches,
                    },
                    "match_count": match_count,
                    "total_in_radius": total_in_radius,
                    "match_ratio": match_ratio,
                    "avg_match_speed_kmh": avg_match_speed,
                    "hourly_preview": hourly_preview,
                }
            )

        return {
            "ready": True,
            "requested_key": requested_key,
            "summaries": summaries,
        }
