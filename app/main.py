from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.ai import register_ai_routes
from app.wind import WindDataHandler as wdh
from test.filter import (
    filter_data,  # Maybe we should change this to a class later? #TODO: Flo
)
from app.search import WindFilter
from app.wind import WindDataHandler

windData = WindDataHandler(debug=True)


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
    latitude: float | None = 46.84986,
    longitude: float | None = 9.53287,
    altitude: float | None = None,
    wind_speed_max: float | None = 60,
    wind_speed_min: float | None = 0,
    wind_direction: float | None = 0,
    wind_direction_deviation: float | None = 180,
    target_time: datetime | None = None,
    hour_offset: int | None = 0,
    radius: float | None = 10000,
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
    requested_data = windData.get_wind_data(requested_time)

    if requested_data is None:
        widndata = []
    else:
        windFilter = WindFilter(
            requested_data,
            [latitude, longitude],
            radius,
            wind_speed_max,
            wind_speed_min,
            wind_direction,
            wind_direction_deviation,
        )
        widndata = windFilter.apply()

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
        "data": widndata,
    }
