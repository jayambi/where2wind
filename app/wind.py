"""pull data from MeteoSwiss OGD (ICON-CH1)"""

import asyncio
import os
import re
from datetime import UTC, datetime
from zoneinfo import ZoneInfo

import numpy as np
import pandas as pd
from earthkit.data import config
from meteodatalab import ogd_api
from meteodatalab.operators import wind


class WindDataHandler:
    TIME_FORMAT = "%d.%m.%y-%H:%M"

    def __init__(
        self,
        cache_policy: str = "temporary",
        tz: str = "Europe/Zurich",
        debug: bool = False,
    ):
        os.environ["ECCODES_VERSION_CHECK_OFF"] = "1"
        config.set("cache-policy", cache_policy)
        # Dictionary mapping "DD.MM.YY-HH:00" (local time) -> {"speed": DataArray, "direction": DataArray}
        self.grid2_dict: dict[str, dict] = {}
        self.currently_saved_ref_time: datetime | None = None
        self.tz = ZoneInfo(tz)
        self.debug = debug
        self._update_task: asyncio.Task | None = None

    def start(self, refresh_interval: int = 30) -> None:
        """Start the periodic background refresh task (must be called inside a running event loop)."""
        if self._update_task is None or self._update_task.done():
            self._update_task = asyncio.create_task(
                self._update_routine(refresh_interval)
            )
            if self.debug:
                print(f"Started wind data update task (every {refresh_interval} min).")

    def stop(self) -> None:
        """Stop the periodic background refresh task."""
        if self._update_task is not None:
            self._update_task.cancel()
            self._update_task = None
            if self.debug:
                print("Stopped wind data update task.")

    def _get_latest_ref_time(self) -> datetime:
        """Query STAC metadata (without downloading GRIB files) for the latest complete ref_time (UTC)."""
        req = ogd_api.Request(
            collection="ogd-forecasting-icon-ch1",
            variable="U_10M",
            ref_time="latest",
            perturbed=False,
            lead_time="P0DT33H",
        )
        url = ogd_api.get_asset_urls(req)[0]
        match = re.search(r"-(\d{12})-", url)
        if not match:
            raise ValueError(f"Could not parse ref_time from asset URL: {url}")
        return datetime.strptime(match.group(1), "%Y%m%d%H%M").replace(tzinfo=UTC)

    def _get_all_wind_data(self) -> bool:
        """Fetch all wind data from the OGD API and update the cache if new data is available.

        Returns:
            bool: True if new data was fetched and cached, False otherwise.
        """
        try:
            times = [f"P0DT{h}H" for h in range(34)]  # 0h to 33h

            if self.debug:
                print("Checking latest wind data ref_time...", flush=True)

            # Check latest ref_time before downloading so we don't reload unchanged data
            latest_ref_time = self._get_latest_ref_time()
            if self.currently_saved_ref_time == latest_ref_time:
                if self.debug:
                    print("Wind data already up to date:", latest_ref_time, flush=True)
                return False

            if self.debug:
                print(
                    f"Downloading 34h wind data (ref_time={latest_ref_time})...",
                    flush=True,
                )

            # Request Construction for U and V wind components at 10 meters
            # be aware!! these are 34 lead times!!!!
            req_u = ogd_api.Request(
                collection="ogd-forecasting-icon-ch1",
                variable="U_10M",
                ref_time="latest",
                perturbed=False,
                lead_time=times,
            )
            req_v = ogd_api.Request(
                collection="ogd-forecasting-icon-ch1",
                variable="V_10M",
                ref_time="latest",
                perturbed=False,
                lead_time=times,
            )

            # Fetch the wind data from the OGD API
            u = ogd_api.get_from_ogd(req_u)
            v = ogd_api.get_from_ogd(req_v)

            speed = wind.speed(u, v)
            direction = (wind.direction(u, v) + 180) % 360

            if self.debug:
                print("Fetched U component:", u, flush=True)
                print("Fetched V component:", v, flush=True)
                print("Calculated wind speed:", speed, flush=True)
                print("Calculated wind direction:", direction, flush=True)

            new_dict: dict[str, dict] = {}
            for i in range(speed.sizes["lead_time"]):
                s = speed.isel(lead_time=i).squeeze()
                d = direction.isel(lead_time=i).squeeze()

                # valid_time in ICON-CH1 is UTC -> convert to local timezone (default Europe/Zurich)
                vt_utc = pd.Timestamp(s.valid_time.item(), tz="UTC")
                key = vt_utc.tz_convert(self.tz).strftime(self.TIME_FORMAT)

                new_dict[key] = {
                    "speed": s,
                    "direction": d,
                }

            # Atomic swap so concurrent requests never see a cleared/partial dict
            self.grid2_dict = new_dict
            self.currently_saved_ref_time = latest_ref_time
            if self.debug:
                print(
                    f"Wind data ready: {len(self.grid2_dict)} hours cached (ref_time={latest_ref_time})",
                    flush=True,
                )
            return True

        except Exception as e:  # noqa: BLE001
            if self.debug:
                print("Error fetching wind data:", e, flush=True)
            return False

    async def _update_routine(
        self, refresh_interval: int = 30, retry_interval: int = 1
    ) -> None:
        """Internal routine to periodically update wind data in a worker thread."""
        try:
            while True:
                await asyncio.to_thread(self._get_all_wind_data)
                if not self.grid2_dict:
                    if self.debug:
                        print(
                            f"No wind data loaded yet, retrying in {retry_interval} min...",
                            flush=True,
                        )
                    await asyncio.sleep(retry_interval * 60)
                else:
                    await asyncio.sleep(
                        refresh_interval * 60
                    )  # Convert minutes to seconds
        except asyncio.CancelledError:
            if self.debug:
                print("Wind data update routine cancelled.", flush=True)
            raise

    def get_available_times(self) -> list[str]:
        """Return all cached timestamp keys (e.g. '28.12.26-17:00'). -> set with TIME_FORMAT"""

        return list(self.grid2_dict.keys())

    def get_wind_data(self, time_query: str | datetime) -> dict | None:
        """Query cached wind data by timestamp string ('DD.MM.YY-HH:00') or datetime -> it gets round down to the nearest full hour :)

        Args:
            time_query (str | datetime): The timestamp to query.

        Returns:
            dict | None: The cached wind data for the given timestamp, or None if not found.
        """

        if isinstance(time_query, datetime):
            if time_query.tzinfo is not None:
                time_query = time_query.astimezone(self.tz)
            # Round down to full hour since ICON-CH1 is hourly
            key = time_query.replace(minute=0, second=0, microsecond=0).strftime(
                self.TIME_FORMAT
            )
            if self.debug:
                print("Querying wind data with key:", key)
        else:
            key = time_query.strip()

        result = self.grid2_dict.get(key)
        if self.debug:
            print("Retrieved wind data:", result)
        return result

    # more or less for fun :) not used
    def get_wind_data_in_radius(
        self,
        time_query: str | datetime,
        lat: float,
        lon: float,
        radius_m: float,
    ) -> list[dict] | None:
        """Return all grid points within radius_m around (lat, lon) for the given timestamp.

        Args:
            time_query (str | datetime): Timestamp ('DD.MM.YY-HH:00') or datetime.
            lat (float): Center latitude in decimal degrees (WGS84).
            lon (float): Center longitude in decimal degrees (WGS84).
            radius_m (float): Search radius in meters.

        Returns:
            list[dict] | None: JSON-serializable list of points sorted by distance,
            or None if no data is cached for time_query.
        """
        data = self.get_wind_data(time_query)
        if data is None:
            return None

        speed = data["speed"]
        direction = data["direction"]

        lats = speed.lat.values
        lons = speed.lon.values

        # Fast bounding-box pre-filter before exact Haversine calculation
        lat_margin = radius_m / 111000.0
        lon_margin = radius_m / (111000.0 * max(np.cos(np.radians(lat)), 1e-6))
        bbox_mask = (
            (lats >= lat - lat_margin)
            & (lats <= lat + lat_margin)
            & (lons >= lon - lon_margin)
            & (lons <= lon + lon_margin)
        )
        bbox_idx = np.flatnonzero(bbox_mask)
        if bbox_idx.size == 0:
            return []

        # Exact Haversine distance in meters
        earth_radius_m = 6371000.0
        lat1 = np.radians(lat)
        lon1 = np.radians(lon)
        lat2 = np.radians(lats[bbox_idx])
        lon2 = np.radians(lons[bbox_idx])

        dlat = lat2 - lat1
        dlon = lon2 - lon1
        a = (
            np.sin(dlat / 2.0) ** 2
            + np.cos(lat1) * np.cos(lat2) * np.sin(dlon / 2.0) ** 2
        )
        distances_m = 2.0 * earth_radius_m * np.arcsin(np.sqrt(a))

        in_radius = distances_m <= radius_m
        selected_idx = bbox_idx[in_radius]
        selected_dist = distances_m[in_radius]

        order = np.argsort(selected_dist)
        selected_idx = selected_idx[order]
        selected_dist = selected_dist[order]

        speed_vals = speed.values[selected_idx]
        dir_vals = direction.values[selected_idx]
        lat_vals = lats[selected_idx]
        lon_vals = lons[selected_idx]

        return [
            {
                "lat": float(la),
                "lon": float(lo),
                "distance_m": round(float(dist), 1),
                "speed_ms": round(float(sp), 2),
                "speed_kmh": round(float(sp) * 3.6, 1),
                "direction_deg": round(float(di), 1),
            }
            for la, lo, dist, sp, di in zip(
                lat_vals, lon_vals, selected_dist, speed_vals, dir_vals
            )
        ]
