"""FastAPI routes and static asset mounting for the /ai frontend."""

from __future__ import annotations

from datetime import datetime
from pathlib import Path

from fastapi import APIRouter, FastAPI, HTTPException, Query
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.ai.paragliding import ParaglidingService
from app.ai.service import AIWindService
from app.ai.stations import StationService
from app.wind import WindDataHandler

AI_STATIC_DIR = Path(__file__).resolve().parent / "static"


class HomespotQuery(BaseModel):
    id: str
    latitude: float
    longitude: float
    radius: float = Field(default=10000.0, gt=0)
    wind_speed_min: float = Field(default=0.0, ge=0)
    wind_speed_max: float = Field(default=30.0, ge=0)
    wind_direction: float = Field(default=270.0)
    wind_direction_deviation: float = Field(default=45.0, ge=0, le=180)


class HomespotsSummaryRequest(BaseModel):
    target_time: datetime | None = None
    preview_hours: int = Field(default=12, ge=1, le=24)
    spots: list[HomespotQuery] = Field(default_factory=list, max_length=30)


class StationAlarmsEvalRequest(BaseModel):
    stations: list[str] = Field(default_factory=list, max_length=15)


def register_ai_routes(app: FastAPI, wind_data: WindDataHandler) -> None:
    """Mount the isolated /ai frontend and its read-only helper endpoints."""
    service = AIWindService(wind_data)
    station_service = StationService()
    paragliding_service = ParaglidingService(wind_data, station_service)
    router = APIRouter(prefix="/ai", tags=["ai-frontend"])

    @router.get("")
    @router.get("/")
    def read_ai_index() -> FileResponse:
        return FileResponse(AI_STATIC_DIR / "index.html")

    @router.get("/api/status")
    def get_ai_status() -> dict:
        return service.get_status()

    @router.post("/api/homespots/summary")
    def get_homespots_summary(payload: HomespotsSummaryRequest) -> dict:
        return service.summarize_homespots(
            spots=[s.model_dump() for s in payload.spots],
            target_time=payload.target_time,
            preview_hours=payload.preview_hours,
        )

    @router.get("/api/stations")
    async def list_stations(
        lat: float | None = None,
        lon: float | None = None,
        q: str | None = None,
    ) -> dict:
        try:
            return await station_service.list_stations(lat=lat, lon=lon, query=q)
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail=f"MeteoSwiss Messstationen nicht erreichbar: {exc}",
            ) from exc

    @router.get("/api/stations/{abbr}/history")
    async def get_station_history(
        abbr: str,
        hours: int = Query(default=24, ge=1, le=72),
    ) -> dict:
        try:
            data = await station_service.get_station_history(abbr=abbr, hours=hours)
        except Exception as exc:
            raise HTTPException(
                status_code=502,
                detail=f"Messdaten für {abbr.upper()} konnten nicht geladen werden: {exc}",
            ) from exc
        if data is None:
            raise HTTPException(
                status_code=404, detail=f"Messstation '{abbr.upper()}' nicht gefunden."
            )
        return data

    @router.post("/api/stations/alarms/evaluate")
    async def evaluate_station_alarms(payload: StationAlarmsEvalRequest) -> dict:
        return await station_service.evaluate_stations_batch(payload.stations)

    @router.get("/api/paragliding/sites")
    async def list_paragliding_sites() -> dict:
        return await paragliding_service.list_sites()

    @router.get("/api/paragliding/wind")
    async def get_paragliding_site_wind(
        lat: float,
        lon: float,
        target_time: datetime | None = None,
        orientation: str | None = None,
        site_type: str = "takeoff",
    ) -> dict:
        return await paragliding_service.get_site_wind_briefing(
            lat=lat,
            lon=lon,
            target_time=target_time,
            orientation_raw=orientation,
            site_type=site_type,
        )

    app.mount("/ai/static", StaticFiles(directory=AI_STATIC_DIR), name="ai-static")
    app.include_router(router)
