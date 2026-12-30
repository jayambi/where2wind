"""FastAPI routes and static asset mounting for the /ai frontend."""

from __future__ import annotations

from datetime import datetime
from pathlib import Path

from fastapi import APIRouter, FastAPI
from fastapi.responses import FileResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from app.ai.service import AIWindService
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


def register_ai_routes(app: FastAPI, wind_data: WindDataHandler) -> None:
    """Mount the isolated /ai frontend and its read-only helper endpoints."""
    service = AIWindService(wind_data)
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

    app.mount("/ai/static", StaticFiles(directory=AI_STATIC_DIR), name="ai-static")
    app.include_router(router)
