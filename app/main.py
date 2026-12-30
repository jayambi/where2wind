from contextlib import asynccontextmanager
from datetime import datetime, timedelta
from pathlib import Path

from fastapi import FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles

from app.wind import WindDataHandler as wdh

windData = wdh(debug=True)


@asynccontextmanager
async def lifespan(app: FastAPI):
    windData.start(refresh_interval=30)
    yield
    windData.stop()


app = FastAPI(lifespan=lifespan)

STATIC_DIR = Path(__file__).resolve().parent / "static"

app.mount("/static", StaticFiles(directory=STATIC_DIR), name="static")


@app.get("/")
def read_index():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/api/test")
def test_query(q: str = ""):

    windData._get_all_wind_data()
    wind_data = windData.get_wind_data(q)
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
    widndata = windData.get_wind_data_in_radius(
        requested_time, latitude, longitude, radius
    )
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
