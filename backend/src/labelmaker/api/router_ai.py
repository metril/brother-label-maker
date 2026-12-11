"""AI-assisted item details (vision model -> editable suggestion).

`POST /ai/describe` sends 1-4 photos to the configured provider and returns
an `ItemSuggestion`; it writes nothing to HomeBox. `GET /ai/models` and
`POST /ai/test` serve the Settings page using the saved key/URL. Provider
failures map to: auth/connection/other -> 502 (never 401, which the
frontend reads as "session expired"), rate limit -> 429, refusal -> 422.
"""

from __future__ import annotations

from typing import Annotated

from fastapi import APIRouter, Form, Query, Request, UploadFile
from pydantic import BaseModel

from labelmaker.ai.describe import describe_photos
from labelmaker.ai.errors import AIError
from labelmaker.ai.providers.base import PROVIDERS, get_provider
from labelmaker.ai.schema import DEFAULT_AI_PROMPT, ItemSuggestion
from labelmaker.api.deps import HomeBoxDep, SettingsDep
from labelmaker.api.errors import ApiError, err
from labelmaker.api.router_homebox import MAX_PHOTO_BYTES, _proxy, _sniff_image
from labelmaker.api.router_images import _read_capped

router = APIRouter(prefix="/ai", tags=["ai"])

MAX_PHOTOS = 4

_STATUS = {
    "auth": (502, "ai_auth_error"),
    "rate_limit": (429, "ai_rate_limited"),
    "connection": (502, "ai_unreachable"),
    "refusal": (422, "ai_refused"),
    "invalid_response": (502, "ai_invalid_response"),
    "other": (502, "ai_error"),
}


def _to_api_error(exc: AIError) -> ApiError:
    status, code = _STATUS[exc.kind]
    return ApiError(status, code, exc.message)


class ModelsOut(BaseModel):
    provider: str
    models: list[str]


class AiTestOut(BaseModel):
    ok: bool
    model_count: int
    message: str


@router.post(
    "/describe",
    response_model=ItemSuggestion,
    summary="Suggest item details from photos",
    responses={**err(409, 413, 415, 422, 429, 502, 503)},
)
async def describe(
    request: Request,
    settings: SettingsDep,
    homebox: HomeBoxDep,
    files: list[UploadFile],
    entity_id: Annotated[str | None, Form(max_length=100)] = None,
) -> ItemSuggestion:
    """Uploads 1-4 photos (jpeg/png/webp/heic/heif); existing HomeBox tags
    are the only tags the model may pick. Pass `entity_id` to give the model
    the item's current values as context. Nothing is saved."""
    eff = settings.effective()
    if not eff.ai_enabled:
        raise ApiError(409, "ai_disabled", "AI assistance is turned off in Settings")
    if not 1 <= len(files) <= MAX_PHOTOS:
        raise ApiError(422, "validation_error", f"send between 1 and {MAX_PHOTOS} photos")
    photos: list[bytes] = []
    for file in files:
        raw = await _read_capped(
            request, file, max_bytes=MAX_PHOTO_BYTES * MAX_PHOTOS, status_code=413
        )
        if len(raw) > MAX_PHOTO_BYTES:
            raise ApiError(413, "payload_too_large", "photo exceeds the upload size cap")
        if _sniff_image(raw[:16]) is None:
            raise ApiError(
                415,
                "unsupported_media_type",
                "unsupported image type (allowed: jpeg, png, webp, heic, heif)",
            )
        photos.append(raw)
    try:
        provider = get_provider(eff, require_model=True)
    except AIError as exc:
        raise _to_api_error(exc) from exc
    tags = [(t.id, t.name) for t in await _proxy(homebox.list_tags())]
    current: dict[str, str] | None = None
    if entity_id:
        entity = await _proxy(homebox.get_entity(entity_id))
        current = {
            "name": entity.name,
            "description": entity.description,
            "manufacturer": entity.manufacturer,
            "model_number": entity.model_number,
        }
    try:
        return await describe_photos(provider, photos, tags, current, eff.ai_prompt)
    except AIError as exc:
        raise _to_api_error(exc) from exc
    except ValueError as exc:
        raise ApiError(422, "validation_error", str(exc)) from exc


class DefaultPromptOut(BaseModel):
    prompt: str


@router.get(
    "/default-prompt",
    response_model=DefaultPromptOut,
    summary="Built-in AI prompt",
    responses=err(401),
)
async def default_prompt() -> DefaultPromptOut:
    """The instruction text used when no custom prompt is saved."""
    return DefaultPromptOut(prompt=DEFAULT_AI_PROMPT)


@router.get(
    "/models",
    response_model=ModelsOut,
    summary="List a provider's models",
    responses=err(422, 429, 502),
)
async def list_models(
    settings: SettingsDep,
    provider: Annotated[str | None, Query(description="Defaults to the saved provider")] = None,
) -> ModelsOut:
    """Uses the saved key/URL for that provider (save them first)."""
    eff = settings.effective()
    name = provider or eff.ai_provider
    if name not in PROVIDERS:
        raise ApiError(422, "validation_error", f"provider must be one of {', '.join(PROVIDERS)}")
    try:
        models = await get_provider(eff, name).list_models()
    except AIError as exc:
        raise _to_api_error(exc) from exc
    return ModelsOut(provider=name, models=models)


@router.post(
    "/test",
    response_model=AiTestOut,
    summary="Test the AI provider connection",
    responses=err(422, 429, 502),
)
async def test_connection(settings: SettingsDep) -> AiTestOut:
    """Lists the saved provider's models to prove the key/URL work."""
    eff = settings.effective()
    try:
        models = await get_provider(eff).list_models()
    except AIError as exc:
        raise _to_api_error(exc) from exc
    return AiTestOut(ok=True, model_count=len(models), message=f"Connected ({len(models)} models)")
