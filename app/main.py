from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from pathlib import Path

import numpy as np
from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.ai import register_ai_routes
from app.wind import WindDataHandler as wdh
from test.filter import (
    filter_data,  # Maybe we should change this to a class later? #TODO: Flo
)

windData = wdh(debug=True)


@asynccontextmanager
async def lifespan(app: FastAPI):
    windData.start(refresh_interval=30)
    yield
    windData.stop()


app = FastAPI(lifespan=lifespan)

STATIC_DIR = Path(__file__).resolve().parent / "static"

app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")
register_ai_routes(app, windData)


@app.get("/")
def read_index():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/test")
def test_query(q: str = ""):

    windData._get_all_wind_data()
    times = windData.get_available_times()
    return {
        "query": q,
        "message": f"Test-Antwort für '{q}'",
        "times": times,
    }


@app.get("/user/request")
def user_request(
    latitude: float | None = None,
    longitude: float | None = None,
    altitude: float | None = None,
    wind_speed_max: float | None = None,
    wind_speed_min: float | None = None,
    wind_direction: float | None = None,
    wind_direction_deviation: float | None = None,
    target_time: datetime | None = None,
    hour_offset: int | None = None,
    radius: float | None = None,
):
    current_time = datetime.now()
    if target_time is not None:
        raw_time = target_time
    else:
        raw_time = current_time + timedelta(
            hours=hour_offset if hour_offset is not None else 0
        )

    # Always floor to the next smaller full hour (e.g. 13:45 -> 13:00)
    requested_time = raw_time.replace(minute=0, second=0, microsecond=0)

    raw = windData.get_wind_data(requested_time)
    # i did none as fallback if there is no data :) just discard the request
    if raw is None or latitude is None or longitude is None or radius is None:
        points = []
    else:
        # Call filter_data with the given params from frontend, and dat is the cached from windDataHandler not grib path
        arr = filter_data(
            data_source=raw,
            center=np.array([latitude, longitude]),
            radius=radius,
            max_kmh=wind_speed_max if wind_speed_max is not None else 999.0,
            min_kmh=wind_speed_min if wind_speed_min is not None else 0.0,
            wind_dir=wind_direction if wind_direction is not None else 0.0,
            wind_dev=(
                wind_direction_deviation
                if wind_direction_deviation is not None
                else 180.0
            ),
        )
        points = [
            {
                "lon": float(lon),
                "lat": float(lat),
                "speed_kmh": round(float(speed), 1),
                "speed_ms": round(float(speed) / 3.6, 2),
                "direction_deg": round(float(direction), 1),
            }
            for lon, lat, speed, direction in arr
        ]

    return {
        "params": {
            "current_time": current_time,
            "target_time": target_time,
            "requested_time": requested_time,
            "latitude": latitude,
            "longitude": longitude,
            "wind_direction": wind_direction,
            "wind_direction_deviation": wind_direction_deviation,
            "wind_speed_min": wind_speed_min,
            "wind_speed_max": wind_speed_max,
            "radius": radius,
        },
        "data": points,
    }
