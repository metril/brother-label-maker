"""Phase 4: AI and the Capture-only Homebox routes are gone; whatsit's routes are not."""

from __future__ import annotations

import base64
import shutil

import anyio
import pytest
from test_api_auth import _OIDC_CONFIGURED, _complete_login, idp_mock

from labelmaker.db.database import _MIGRATIONS_DIR, Database

__all__ = ["idp_mock"]

_AI_KEYS = [
    "cfg.ai_enabled",
    "cfg.ai_provider",
    "cfg.ai_model",
    "cfg.ai_prompt",
    "cfg.anthropic_api_key",
    "cfg.openai_api_key",
    "cfg.gemini_api_key",
    "cfg.openai_compat_api_key",
    "cfg.ollama_url",
    "cfg.openai_compat_base_url",
]

_STATES = {"queued", "printing", "done", "failed", "canceled"}
_LABEL = {
    "type": "text",
    "tape": {"width_mm": 24, "family": "tze"},
    "params": {"lines": ["HELLO"]},
}


async def test_0005_drops_ai_rows_keeps_others(tmp_path):
    old = tmp_path / "old_migrations"
    old.mkdir()
    for path in _MIGRATIONS_DIR.glob("000[1-4]_*.sql"):
        shutil.copy(path, old / path.name)
    db_path = tmp_path / "t.db"
    async with await Database.open(db_path, migrations_dir=old) as db:
        for key in _AI_KEYS:
            await db.set_setting(key, "secret")
        await db.set_setting("cfg.homebox_url", "http://hb.example.com")
        await db.set_setting("homebox_qr_base_url", "http://qr.example.com")
    async with await Database.open(db_path) as db:
        rows = await db.all_settings()
    assert not set(_AI_KEYS) & set(rows)
    assert rows["cfg.homebox_url"] == "http://hb.example.com"
    assert rows["homebox_qr_base_url"] == "http://qr.example.com"


@pytest.mark.parametrize(
    ("method", "path"),
    [
        ("POST", "/api/v1/ai/describe"),
        ("GET", "/api/v1/ai/models"),
        ("POST", "/api/v1/ai/test"),
        ("GET", "/api/v1/ai/default-prompt"),
        ("PUT", "/api/v1/homebox/entities/x"),
        ("POST", "/api/v1/homebox/entities/x/attachments"),
    ],
)
async def test_retired_routes_404(client, method, path):
    resp = await client.request(method, path, json={})
    assert resp.status_code in (404, 405)


async def test_settings_rejects_ai_fields(client):
    resp = await client.put("/api/v1/settings", json={"ai_enabled": True})
    assert resp.status_code == 422


async def test_settings_list_has_no_ai(client):
    keys = {row["key"] for row in (await client.get("/api/v1/settings")).json()["settings"]}
    banned = ("ai_", "anthropic", "openai", "gemini", "ollama")
    assert not [k for k in keys if k.startswith(banned)]


async def test_openapi_has_no_ai_tag(client):
    spec = (await client.get("/openapi.json")).json()
    assert "ai" not in {t["name"] for t in spec.get("tags", [])}
    assert not [p for p in spec["paths"] if "/ai/" in p]


@_OIDC_CONFIGURED
async def test_whatsit_contract_unchanged(client, idp_mock):
    await _complete_login(client, idp_mock)
    created = await client.post("/api/v1/api-keys", json={"name": "w", "scope": "write"})
    key = created.json()["key"]
    assert key.startswith("lm_")
    client.cookies.clear()
    h = {"Authorization": f"Bearer {key}"}

    types = await client.get("/api/v1/label-types", headers=h)
    assert types.status_code == 200
    assert types.json()
    assert all(isinstance(t["type"], str) for t in types.json())
    tapes = await client.get("/api/v1/tapes", headers=h)
    assert tapes.status_code == 200
    assert tapes.json()
    for t in tapes.json():
        assert isinstance(t["nominal_mm"], (int, float))
        assert isinstance(t["family"], str)
    prev = await client.post(
        "/api/v1/render/preview", json={"definition": _LABEL, "scale": 2}, headers=h
    )
    assert prev.status_code == 200
    assert isinstance(base64.b64decode(prev.json()["png_b64"], validate=True), bytes)
    for w in prev.json().get("warnings", []):
        assert all(isinstance(w[k], str) for k in ("code", "severity", "message"))
    sent = await client.post("/api/v1/print", json={"labels": [_LABEL]}, headers=h)
    assert sent.status_code == 202
    job_id = sent.json()["job_id"]
    assert isinstance(job_id, str) and job_id
    for _ in range(250):
        job = await client.get(f"/api/v1/print/jobs/{job_id}", headers=h)
        assert job.status_code == 200
        assert job.json()["status"] in _STATES
        if job.json()["status"] in ("done", "failed", "canceled"):
            break
        await anyio.sleep(0.02)
    assert job.json()["status"] == "done"
    bad = await client.post(
        "/api/v1/render/preview",
        json={"definition": {**_LABEL, "type": "no_such_type"}, "scale": 2},
        headers=h,
    )
    assert bad.status_code == 422
    err = bad.json()["error"]
    assert err["code"] == "invalid_design"
    assert isinstance(err["message"], str)
