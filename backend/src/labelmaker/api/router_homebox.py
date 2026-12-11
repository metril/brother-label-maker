"""HomeBox proxy routes + integration settings (task 3.2).

The browser never talks to HomeBox directly: the hb_ API key lives only in
this process (config.homebox_api_key), and HomeBox has no reason to allow
this app's origin via CORS. So every read the frontend needs is proxied
1:1 here through the HomeBoxClient, with the client's error
taxonomy mapped onto our HTTP surface:

- integration unconfigured           -> 503 (deps.get_homebox's hint)
- entity/asset genuinely absent      -> 404
- HomeBox rejected a write payload   -> 422
- HomeBox unreachable / 5xx / bad key / pre-0.26 server -> 502, with the
  client's own actionable message as the detail (these are deployment
  problems, not browser-user problems -- a gateway error is honest).

GET /api/homebox/status is the one route that answers 200 regardless, so
the frontend can decide whether to show HomeBox UI at all without a
try/except dance.

Writes (opt-in): bulk item creation, photo upload, and the tag/entity-type
pickers they need are all gated on the `homebox_writes_enabled` setting
(403 {"detail": "homebox writes disabled"} otherwise) and sit behind the
same auth gate as every other /api route.

Settings: `qr_base_url` (db settings table, key "homebox_qr_base_url") is
the base URL embedded in label QR codes -- following HomeBox's own URL
scheme (base/item/{uuid}, base/a/{assetId}) but NEVER HomeBox's own
fragile base-URL resolution chain (research doc: Hostname setting ->
X-Forwarded-Host -> Referer -> fallback, easily wrong behind a proxy).
When unset it falls back to the settings overlay's EFFECTIVE homebox_url
(task 4.5: env value, or a DB override set from the Settings page), which
is right whenever the app reaches HomeBox by its public URL; deployments
that reach HomeBox by an internal address set this to the public one so
printed QR codes still resolve for phones.
"""

from __future__ import annotations

import re
from collections.abc import Awaitable
from datetime import UTC, datetime
from typing import Annotated

from fastapi import APIRouter, Depends, Form, Query, Request, UploadFile
from pydantic import BaseModel, Field, StringConstraints, field_validator

from labelmaker.api.deps import DbDep, HomeBoxDep, SettingsDep
from labelmaker.api.errors import ApiError, err
from labelmaker.api.router_images import _read_capped
from labelmaker.api.schemas import HomeboxStatusOut
from labelmaker.homebox import (
    Entity,
    EntityPage,
    EntitySummary,
    HomeBoxError,
    HomeBoxNotFoundError,
    HomeBoxValidationError,
    HomeBoxVersionError,
    PathSegment,
    TreeItem,
)

router = APIRouter(tags=["homebox"])

QR_BASE_URL_KEY = "homebox_qr_base_url"

# Errors of the proxied read routes (see `_proxy`, `get_homebox`).
_PROXY_ERRORS = err(404, 422, 502, 503)
# Write-gated routes additionally 403 when homebox_writes_enabled is off.
_WRITE_ERRORS = err(403, 404, 422, 502, 503)


async def _proxy[T](call: Awaitable[T]) -> T:
    """Shared error mapping for every proxied HomeBox call.

    - HomeBoxNotFoundError -> 404 (the entity/asset genuinely isn't there).
    - HomeBoxValidationError (write payload rejected) -> 422.
    - Any other HomeBoxError (auth, version, unavailable) -> 502: the app
      is fine, the HomeBox side of the bridge is not.
    - ValueError -> 502 too: whatever answered at the HomeBox URL replied with
      non-JSON (json.JSONDecodeError) or a non-HomeBox shape
      (pydantic.ValidationError subclasses ValueError) -- e.g. an SSO
      proxy's login page or a typo'd host serving HTML. Without this, the
      client's model_validate(resp.json()) would surface as a 500.
    """
    try:
        return await call
    except HomeBoxNotFoundError as exc:
        raise ApiError(404, "not_found", str(exc)) from exc
    except HomeBoxValidationError as exc:
        raise ApiError(422, "invalid_homebox_request", str(exc)) from exc
    except HomeBoxError as exc:
        raise ApiError(502, "homebox_unavailable", str(exc)) from exc
    except ValueError as exc:
        raise ApiError(
            502,
            "homebox_unavailable",
            f"HomeBox returned a response this app could not parse: {exc}",
        ) from exc


@router.get(
    "/homebox/status",
    response_model=HomeboxStatusOut,
    summary="Get HomeBox integration status",
    responses=err(500),
)
async def homebox_status(settings: SettingsDep) -> dict:
    """Always 200 -- the frontend's show-or-hide signal for HomeBox UI.

    Beyond reachability this also runs the client's generation probe, so a
    pre-v0.26 HomeBox reports as reachable-but-unhealthy with the upgrade
    instructions in `error` (plan risk #4) instead of looking healthy here
    and then 502ing on every browse call.

    Reads the settings overlay's EFFECTIVE homebox_url/homebox_api_key
    (task 4.5), not AppConfig directly, so a DB-stored override is
    reflected here immediately, same as `app.state.homebox` itself.
    """
    effective = settings.effective()
    if not (effective.homebox_url and effective.homebox_api_key):
        return {
            "configured": False,
            "reachable": None,
            "healthy": None,
            "version": None,
            "error": None,
        }
    from labelmaker.homebox import HomeBoxClient  # narrow import for monkeypatching in tests

    version: str | None = None
    try:
        # A fresh short-timeout client rather than app.state's: a hung
        # HomeBox shouldn't hold this endpoint for the full default timeout.
        probe_client = HomeBoxClient(effective.homebox_url, effective.homebox_api_key, timeout=5.0)
        try:
            status = await probe_client.status()
            version = status.build.version or None
            await probe_client.probe()
        finally:
            await probe_client.close()
    except HomeBoxVersionError as exc:
        # Server answers but speaks the pre-merge API generation.
        return {
            "configured": True,
            "reachable": True,
            "healthy": False,
            "version": version,
            "error": str(exc),
        }
    except HomeBoxError as exc:
        return {
            "configured": True,
            "reachable": False,
            "healthy": None,
            "version": None,
            "error": str(exc),
        }
    except Exception as exc:  # noqa: B902 -- non-JSON / non-HomeBox response shape
        # Whatever answered at the HomeBox URL is not a HomeBox API (SSO login
        # page, default vhost, ...). This endpoint's contract is "always
        # 200"; a 500 here would read as "the app is broken" instead of
        # "HomeBox is misconfigured".
        return {
            "configured": True,
            "reachable": False,
            "healthy": None,
            "version": None,
            "error": f"HomeBox URL answered, but not with a HomeBox API response: {exc}",
        }
    return {
        "configured": True,
        "reachable": True,
        "healthy": status.health,
        "version": version,
        "error": None,
    }


# The homebox.client models parse HomeBox's camelCase via validation_alias
# only, so FastAPI's response serialization AND the OpenAPI schema are
# snake_case by construction -- no response_model_by_alias juggling needed
# (see _ApiModel's docstring).
@router.get(
    "/homebox/entities",
    response_model=EntityPage,
    summary="List HomeBox entities",
    responses=_PROXY_ERRORS,
)
async def list_entities(
    homebox: HomeBoxDep,
    q: str | None = None,
    page: int = Query(1, ge=1),
    page_size: int = Query(50, ge=1, le=200),
    parent_id: str | None = None,
) -> EntityPage:
    return await _proxy(
        homebox.list_entities(
            q=q,
            page=page,
            page_size=page_size,
            parent_ids=[parent_id] if parent_id else None,
        )
    )


@router.get(
    "/homebox/entities/tree",
    response_model=list[TreeItem],
    summary="Get the HomeBox location tree",
    responses=_PROXY_ERRORS,
)
async def entities_tree(homebox: HomeBoxDep, with_items: bool = False) -> list[TreeItem]:
    """Locations as a nested tree; `with_items=true` includes items too."""
    return await _proxy(homebox.get_tree(with_items=with_items))


@router.get(
    "/homebox/entities/{entity_id}",
    response_model=Entity,
    summary="Get a HomeBox entity",
    responses=_PROXY_ERRORS,
)
async def get_entity(homebox: HomeBoxDep, entity_id: str) -> Entity:
    """One entity with its children."""
    return await _proxy(homebox.get_entity(entity_id))


@router.get(
    "/homebox/entities/{entity_id}/path",
    response_model=list[PathSegment],
    summary="Get an entity's location path",
    responses=_PROXY_ERRORS,
)
async def get_entity_path(homebox: HomeBoxDep, entity_id: str) -> list[PathSegment]:
    """Ancestors from the root down to the entity."""
    return await _proxy(homebox.get_path(entity_id))


@router.get(
    "/homebox/assets/{asset_id}",
    response_model=list[EntitySummary],
    summary="Find entities by asset id",
    responses=_PROXY_ERRORS,
)
async def find_by_asset_id(homebox: HomeBoxDep, asset_id: str) -> list[EntitySummary]:
    """Zero, one, or many matches -- asset ids are not unique; the caller
    replicates HomeBox's own disambiguation on the length."""
    return await _proxy(homebox.find_by_asset_id(asset_id))


# -- writes (opt-in via the homebox_writes_enabled setting) ---------------

MAX_PHOTO_BYTES = 12 * 1024 * 1024
_MAX_BULK_NAMES = 100
_HEIC_BRANDS = {b"heic", b"heix", b"hevc", b"hevx", b"heim", b"heis"}
_HEIF_BRANDS = {b"mif1", b"msf1", b"heif"}


def _require_writes(settings: SettingsDep) -> None:
    if not settings.effective().homebox_writes_enabled:
        raise ApiError(403, "writes_disabled", "homebox writes disabled")


_WritesGate = [Depends(_require_writes)]


class NamedRef(BaseModel):
    id: str
    name: str


_Id = Annotated[str, Field(max_length=100)]
_Name = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=255)]


class BulkCreateRequest(BaseModel):
    parent_id: str = Field(min_length=1, max_length=100)
    entity_type_id: str | None = Field(None, max_length=100)
    tag_ids: list[_Id] = Field(default_factory=list, max_length=50)
    description: str | None = Field(None, max_length=1000)
    quantity: int | None = Field(None, ge=0, le=1_000_000)
    manufacturer: str | None = Field(None, max_length=255)
    model_number: str | None = Field(None, max_length=255)
    names: list[_Name] = Field(min_length=1, max_length=_MAX_BULK_NAMES)


class BulkCreatedEntity(BaseModel):
    id: str
    name: str
    asset_id: str


class BulkRowResult(BaseModel):
    index: int
    ok: bool
    entity: BulkCreatedEntity | None = None
    error: str | None = None


class BulkCreateResponse(BaseModel):
    results: list[BulkRowResult]


class AttachmentResponse(BaseModel):
    entity_id: str
    attachment_id: str | None
    primary: bool


def _sniff_image(head: bytes) -> tuple[str, str] | None:
    """(extension, content type) from magic bytes -- the client-declared
    Content-Type is never trusted."""
    if head.startswith(b"\xff\xd8\xff"):
        return "jpg", "image/jpeg"
    if head.startswith(b"\x89PNG\r\n\x1a\n"):
        return "png", "image/png"
    if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
        return "webp", "image/webp"
    if head[4:8] == b"ftyp":
        brand = head[8:12]
        if brand in _HEIC_BRANDS:
            return "heic", "image/heic"
        if brand in _HEIF_BRANDS:
            return "heif", "image/heif"
    return None


@router.post(
    "/homebox/entities/bulk",
    dependencies=_WritesGate,
    response_model=BulkCreateResponse,
    summary="Bulk-create HomeBox entities",
    responses=_WRITE_ERRORS,
)
async def bulk_create_entities(body: BulkCreateRequest, homebox: HomeBoxDep) -> BulkCreateResponse:
    """Sequential (so HomeBox assigns asset ids in name order); a row HomeBox
    rejects is reported and the rest still run, but an auth/version/
    unavailable error aborts the whole batch (502)."""
    results: list[BulkRowResult] = []
    for index, name in enumerate(body.names):
        try:
            entity = await homebox.create_entity(
                name,
                parent_id=body.parent_id,
                entity_type_id=body.entity_type_id,
                tag_ids=body.tag_ids,
                description=body.description,
                quantity=body.quantity,
                manufacturer=body.manufacturer or None,
                model_number=body.model_number or None,
            )
        except (HomeBoxValidationError, HomeBoxNotFoundError, ValueError) as exc:
            results.append(BulkRowResult(index=index, ok=False, error=str(exc)))
            continue
        except HomeBoxError as exc:
            # Auth/version/unavailable would fail every remaining row too:
            # abort with the same 502 _proxy gives them.
            raise ApiError(502, "homebox_unavailable", str(exc)) from exc
        results.append(
            BulkRowResult(
                index=index,
                ok=True,
                entity=BulkCreatedEntity(id=entity.id, name=entity.name, asset_id=entity.asset_id),
            )
        )
    return BulkCreateResponse(results=results)


class EntityUpdateRequest(BaseModel):
    """Partial update: only fields sent are changed (the client merges them
    into the entity's current state, since HomeBox's PUT replaces fully)."""

    name: _Name | None = None
    description: str | None = Field(None, max_length=1000)
    manufacturer: str | None = Field(None, max_length=255)
    model_number: str | None = Field(None, max_length=255)
    notes: str | None = Field(None, max_length=5000)
    quantity: int | None = Field(None, ge=0, le=1_000_000)
    tag_ids: list[_Id] | None = Field(None, max_length=50)


@router.put(
    "/homebox/entities/{entity_id}",
    dependencies=_WritesGate,
    response_model=Entity,
    summary="Update a HomeBox entity",
    responses=_WRITE_ERRORS,
)
async def update_entity(homebox: HomeBoxDep, entity_id: str, body: EntityUpdateRequest) -> Entity:
    """Change the sent fields of an existing entity; the rest is preserved."""
    return await _proxy(homebox.update_entity(entity_id, body.model_dump(exclude_unset=True)))


@router.post(
    "/homebox/entities/{entity_id}/attachments",
    dependencies=_WritesGate,
    response_model=AttachmentResponse,
    summary="Upload an entity photo",
    responses={**_WRITE_ERRORS, **err(413, 415)},
)
async def upload_entity_photo(
    request: Request,
    homebox: HomeBoxDep,
    entity_id: str,
    file: UploadFile,
    primary: Annotated[bool, Form()] = False,
) -> AttachmentResponse:
    raw = await _read_capped(request, file, max_bytes=MAX_PHOTO_BYTES, status_code=413)
    sniffed = _sniff_image(raw[:16])
    if sniffed is None:
        raise ApiError(
            415,
            "unsupported_media_type",
            "unsupported image type (allowed: jpeg, png, webp, heic, heif)",
        )
    ext, content_type = sniffed
    entity = await _proxy(homebox.get_entity(entity_id))
    stem = re.sub(r"[^A-Za-z0-9._-]", "_", entity.asset_id or entity.id)
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    filename = f"{stem}-{stamp}.{ext}"
    updated = await _proxy(
        homebox.add_attachment(entity_id, filename, raw, content_type, primary=primary)
    )
    attachment_id = next((a.id for a in updated.attachments if a.title == filename), None)
    return AttachmentResponse(entity_id=entity_id, attachment_id=attachment_id, primary=primary)


@router.get(
    "/homebox/tags",
    dependencies=_WritesGate,
    response_model=list[NamedRef],
    summary="List HomeBox tags",
    responses=_WRITE_ERRORS,
)
async def list_tags(homebox: HomeBoxDep) -> list[NamedRef]:
    """Tags available when creating entities (requires writes enabled)."""
    return [NamedRef(id=t.id, name=t.name) for t in await _proxy(homebox.list_tags())]


@router.get(
    "/homebox/entity-types",
    dependencies=_WritesGate,
    response_model=list[NamedRef],
    summary="List HomeBox entity types",
    responses=_WRITE_ERRORS,
)
async def list_entity_types(homebox: HomeBoxDep) -> list[NamedRef]:
    """Entity types available when creating entities (requires writes enabled)."""
    return [NamedRef(id=t.id, name=t.name) for t in await _proxy(homebox.list_entity_types())]


class HomeBoxSettings(BaseModel):
    qr_base_url: str | None = Field(description="Stored override, null if unset")
    effective_qr_base_url: str | None = Field(
        description="Override, else the configured HomeBox URL, else null"
    )


class HomeBoxSettingsUpdate(BaseModel):
    # None clears the override (fall back to config.homebox_url). The
    # max_length is a Field(...) bound (not validator-only) so it reaches
    # the schema and a settings form can pre-empt it (handoff §8).
    qr_base_url: str | None = Field(None, max_length=255)

    @field_validator("qr_base_url")
    @classmethod
    def _http_url_no_trailing_slash(cls, value: str | None) -> str | None:
        if value is None:
            return None
        value = value.strip().rstrip("/")
        if not value.startswith(("http://", "https://")) or value in ("http://", "https://"):
            raise ValueError("qr_base_url must be an http(s) URL, e.g. https://homebox.example.com")
        if any(ch.isspace() for ch in value):
            # Embedded whitespace would be baked verbatim into printed QR
            # payloads and break every scan.
            raise ValueError("qr_base_url must not contain whitespace")
        return value


async def _settings_response(db: DbDep, settings: SettingsDep) -> HomeBoxSettings:
    stored = await db.get_setting(QR_BASE_URL_KEY)
    # task 4.5: falls back to the settings overlay's EFFECTIVE homebox_url
    # (override or env), not AppConfig directly -- an operator who
    # overrides homebox_url from the Settings page gets a matching QR
    # fallback without also having to set qr_base_url.
    effective = settings.effective()
    fallback = effective.homebox_url.rstrip("/") if effective.homebox_url else None
    return HomeBoxSettings(
        qr_base_url=stored,
        effective_qr_base_url=stored or fallback,
    )


@router.get(
    "/homebox/settings",
    response_model=HomeBoxSettings,
    summary="Get HomeBox QR settings",
    responses=err(500),
)
async def get_homebox_settings(db: DbDep, settings: SettingsDep) -> HomeBoxSettings:
    """The stored and effective base URL encoded into QR codes."""
    return await _settings_response(db, settings)


@router.put(
    "/homebox/settings",
    response_model=HomeBoxSettings,
    summary="Update HomeBox QR settings",
    responses=err(422),
)
async def put_homebox_settings(
    body: HomeBoxSettingsUpdate, db: DbDep, settings: SettingsDep
) -> HomeBoxSettings:
    await db.set_setting(QR_BASE_URL_KEY, body.qr_base_url)
    return await _settings_response(db, settings)
