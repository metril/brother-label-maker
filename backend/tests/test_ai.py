"""AI vision providers (respx-mocked HTTP), image prep, and the /ai routes."""

from __future__ import annotations

import contextlib
import io
import json
import re
from unittest import mock as umock

import httpx
import httpx2
import pytest
import respx
from PIL import Image

from labelmaker.ai.errors import AIError
from labelmaker.ai.image import MAX_SIDE, prepare_image
from labelmaker.ai.providers.base import get_provider
from labelmaker.ai.schema import ItemSuggestion
from labelmaker.settings_overlay import SettingsOverrides


@contextlib.contextmanager
def mock_router():
    """respx router that also serves the provider SDKs: anthropic/openai/
    google-genai run on `httpx2`, which respx can't patch, so its transport
    is bridged into the (httpx) router."""

    async def handle(self, request):
        hreq = httpx.Request(
            request.method, str(request.url), headers=request.headers.raw,
            content=await request.aread(),
        )  # fmt: skip
        try:
            hresp = await router.async_handler(hreq)
        except httpx.ConnectError as exc:
            raise httpx2.ConnectError(str(exc), request=request) from exc
        return httpx2.Response(
            hresp.status_code, headers=hresp.headers.raw, content=hresp.content, request=request
        )

    with respx.mock(assert_all_called=False) as router:
        with umock.patch.object(httpx2.AsyncHTTPTransport, "handle_async_request", handle):
            yield router


SUGGESTION = {
    "name": "Cordless drill",
    "description": "A yellow drill.",
    "manufacturer": "DeWalt",
    "model_number": "DCD771",
    "tag_ids": ["t1", "bogus"],
    "quantity": 1,
    "notes": "",
}
IMG = b"\xff\xd8\xff\xe0" + b"\x00" * 16


def _jpeg(size=(40, 30)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", size, "red").save(buf, "JPEG")
    return buf.getvalue()


def _settings(**kw):
    from labelmaker.settings_overlay import EffectiveSettings

    base = dict(
        printer_mode="mock", printer_bridge_address=None, printer_bridge_cert=None,
        printer_init_strategy="classic", printer_bit_order="msb_first", printer_flip_pins=False,
        els_enabled=False, els_tape_mm=24.0, homebox_url=None, homebox_api_key=None,
        homebox_writes_enabled=False, auth_mode="none", oidc_issuer=None, oidc_client_id=None,
        oidc_client_secret=None, oidc_scopes="openid", session_max_age_s=3600,
        session_cookie_secure=False, cors_origins=[], keep_printer_awake=False,
        keep_awake_interval_min=5, ai_enabled=True, ai_provider=None, ai_model="m",
        anthropic_api_key="k", openai_api_key="k", gemini_api_key="k",
        openai_compat_api_key=None, ollama_url="http://ollama.test",
        openai_compat_base_url="http://compat.test/v1", ai_prompt=None,
    )  # fmt: skip
    base.update(kw)
    return EffectiveSettings(**base)


# --- per-provider mocks: (name, describe route setup, models route setup, error url) ---


def _openai_completion(content: str) -> dict:
    return {
        "id": "c", "object": "chat.completion", "created": 1, "model": "m",
        "choices": [{"index": 0, "finish_reason": "stop",
                     "message": {"role": "assistant", "content": content}}],
    }  # fmt: skip


def _mock(provider: str, mock: respx.MockRouter, status: int = 200) -> respx.Route:
    """Mock the describe call for `provider`; returns the route."""
    if provider == "anthropic":
        body = {
            "id": "m", "type": "message", "role": "assistant", "model": "m",
            "content": [{"type": "text", "text": json.dumps(SUGGESTION)}],
            "stop_reason": "end_turn", "usage": {"input_tokens": 1, "output_tokens": 1},
        }  # fmt: skip
        err = {"type": "error", "error": {"type": "authentication_error", "message": "x"}}
        return mock.post("https://api.anthropic.com/v1/messages").mock(
            return_value=httpx.Response(status, json=body if status == 200 else err)
        )
    if provider == "openai":
        url = "https://api.openai.com/v1/chat/completions"
        body = _openai_completion(json.dumps(SUGGESTION))
    elif provider == "openai_compat":
        url = "http://compat.test/v1/chat/completions"
        body = _openai_completion(json.dumps(SUGGESTION))
    elif provider == "ollama":
        url = "http://ollama.test/api/chat"
        body = {"message": {"role": "assistant", "content": json.dumps(SUGGESTION)}}
    else:  # gemini
        url = re.compile(
            r"https://generativelanguage\.googleapis\.com/v1(beta)?/models/m:generateContent"
        )
        body = {"candidates": [{"content": {"parts": [{"text": json.dumps(SUGGESTION)}]}}]}
    return mock.post(url).mock(
        return_value=httpx.Response(
            status, json=body if status == 200 else {"error": {"message": "x"}}
        )
    )


def _mock_models(provider: str, mock: respx.MockRouter) -> None:
    if provider == "anthropic":
        mock.get("https://api.anthropic.com/v1/models").mock(
            return_value=httpx.Response(200, json={
                "data": [{"id": "claude-a", "type": "model", "display_name": "A",
                          "created_at": "2025-01-01T00:00:00Z"}],
                "has_more": False, "first_id": "claude-a", "last_id": "claude-a"})
        )  # fmt: skip
    elif provider in ("openai", "openai_compat"):
        url = (
            "https://api.openai.com/v1/models"
            if provider == "openai"
            else "http://compat.test/v1/models"
        )
        mock.get(url).mock(return_value=httpx.Response(200, json={"object": "list", "data": [
            {"id": "b-model", "object": "model", "created": 1, "owned_by": "x"},
            {"id": "a-model", "object": "model", "created": 1, "owned_by": "x"}]}))  # fmt: skip
    elif provider == "ollama":
        mock.get("http://ollama.test/api/tags").mock(
            return_value=httpx.Response(
                200, json={"models": [{"name": "b-model"}, {"name": "a-model"}]}
            )
        )
    else:
        mock.get(url__regex=r"https://generativelanguage\.googleapis\.com/v1(beta)?/models.*").mock(
            return_value=httpx.Response(200, json={"models": [
                {"name": "models/b-model", "supportedGenerationMethods": ["generateContent"]},
                {"name": "models/embed", "supportedGenerationMethods": ["embedContent"]},
                {"name": "models/a-model", "supportedGenerationMethods": ["generateContent"]}]}))  # fmt: skip  # noqa: E501


PROVIDER_NAMES = ["anthropic", "openai", "gemini", "ollama", "openai_compat"]
EXPECTED_MODELS = {
    "anthropic": ["claude-a"],
    "openai": ["a-model", "b-model"],
    "gemini": ["a-model", "b-model"],
    "ollama": ["a-model", "b-model"],
    "openai_compat": ["a-model", "b-model"],
}


@pytest.mark.parametrize("name", PROVIDER_NAMES)
async def test_provider_describe_good_suggestion(name):
    with mock_router() as mock:
        _mock(name, mock)
        provider = get_provider(_settings(ai_provider=name))
        result = await provider.describe([_jpeg()], "prompt")
    assert isinstance(result, ItemSuggestion)
    assert result.name == "Cordless drill"
    assert result.model_number == "DCD771"


@pytest.mark.parametrize("name", PROVIDER_NAMES)
async def test_provider_list_models(name):
    with mock_router() as mock:
        _mock_models(name, mock)
        models = await get_provider(_settings(ai_provider=name)).list_models()
    assert models == EXPECTED_MODELS[name]


@pytest.mark.parametrize(
    ("name", "status", "kind"),
    [(n, s, k) for n in PROVIDER_NAMES for s, k in ((401, "auth"), (429, "rate_limit"))],
)
async def test_provider_errors_are_mapped(name, status, kind):
    with mock_router() as mock:
        _mock(name, mock, status=status)
        provider = get_provider(_settings(ai_provider=name))
        with pytest.raises(AIError) as ei:
            await provider.describe([_jpeg()], "prompt")
    assert ei.value.kind == kind


@pytest.mark.parametrize("name", PROVIDER_NAMES)
async def test_provider_connection_error(name):
    with mock_router() as mock:
        mock.route().mock(side_effect=httpx.ConnectError("down"))
        provider = get_provider(_settings(ai_provider=name))
        with pytest.raises(AIError) as ei:
            await provider.describe([_jpeg()], "prompt")
    assert ei.value.kind == "connection"


async def test_anthropic_refusal():
    body = {
        "id": "m", "type": "message", "role": "assistant", "model": "m", "content": [],
        "stop_reason": "refusal", "usage": {"input_tokens": 1, "output_tokens": 0},
    }  # fmt: skip
    with mock_router() as mock:
        route = mock.post("https://api.anthropic.com/v1/messages").mock(
            return_value=httpx.Response(200, json=body)
        )
        with pytest.raises(AIError) as ei:
            await get_provider(_settings(ai_provider="anthropic")).describe([_jpeg()], "p")
    assert ei.value.kind == "refusal"
    sent = json.loads(route.calls.last.request.content)
    assert sent["output_config"]["effort"] == "low"
    assert sent["max_tokens"] == 4000
    assert "thinking" not in sent
    headers = route.calls.last.request.headers
    assert "k" in (headers.get("x-api-key") or headers.get("authorization", ""))


async def test_openai_compat_falls_back_to_json_object():
    with mock_router() as mock:
        route = mock.post("http://compat.test/v1/chat/completions").mock(
            side_effect=[
                httpx.Response(400, json={"error": {"message": "json_schema unsupported"}}),
                httpx.Response(200, json=_openai_completion("not json")),
                httpx.Response(200, json=_openai_completion(json.dumps(SUGGESTION))),
            ]
        )
        result = await get_provider(_settings(ai_provider="openai_compat")).describe([_jpeg()], "p")
    assert result.name == "Cordless drill"
    kinds = [json.loads(c.request.content)["response_format"]["type"] for c in route.calls]
    assert kinds == ["json_schema", "json_object", "json_object"]


async def test_openai_compat_gives_up_after_one_retry():
    with mock_router() as mock:
        mock.post("http://compat.test/v1/chat/completions").mock(
            side_effect=[
                httpx.Response(400, json={"error": {"message": "x"}}),
                httpx.Response(200, json=_openai_completion("nope")),
                httpx.Response(200, json=_openai_completion("nope")),
            ]
        )
        with pytest.raises(AIError) as ei:
            await get_provider(_settings(ai_provider="openai_compat")).describe([_jpeg()], "p")
    assert ei.value.kind == "invalid_response"


def test_get_provider_requires_keys_and_model():
    with pytest.raises(AIError) as ei:
        get_provider(_settings(ai_provider="openai", openai_api_key=None))
    assert ei.value.kind == "auth"
    with pytest.raises(AIError):
        get_provider(_settings(ai_provider="ollama", ai_model=None), require_model=True)


def test_prepare_image_shrinks_and_converts_heic():
    from pillow_heif import from_pillow

    big = Image.new("RGB", (3200, 2000), "blue")
    heic = io.BytesIO()
    from_pillow(big).save(heic)
    out = prepare_image(heic.getvalue())
    img = Image.open(io.BytesIO(out))
    assert img.format == "JPEG"
    assert max(img.size) == MAX_SIDE
    with pytest.raises(ValueError):
        prepare_image(b"garbage")


def test_prepare_image_applies_exif_rotation():
    img = Image.new("RGB", (200, 100), "green")
    exif = img.getexif()
    exif[0x0112] = 6  # rotate 90 CW
    buf = io.BytesIO()
    img.save(buf, "JPEG", exif=exif)
    out = Image.open(io.BytesIO(prepare_image(buf.getvalue())))
    assert out.size == (100, 200)


def test_settings_secrets_and_urls_validate():
    assert SettingsOverrides(ollama_url="http://x:11434/").ollama_url == "http://x:11434"
    with pytest.raises(ValueError):
        SettingsOverrides(ollama_url="nope")
    with pytest.raises(ValueError):
        SettingsOverrides(anthropic_api_key="  ")


# --- routes ---------------------------------------------------------------

BASE = "https://hb.test"
API = f"{BASE}/api/v1"
_CONFIGURED = pytest.mark.parametrize(
    "app_config",
    [{"homebox_url": BASE, "homebox_api_key": "hb_k", "homebox_writes_enabled": True}],
    indirect=True,
)


async def _enable(client, **extra):
    resp = await client.put(
        "/api/v1/settings",
        json={
            "ai_enabled": True,
            "ai_provider": "ollama",
            "ai_model": "m",
            "ollama_url": "http://ollama.test",
            **extra,
        },
    )
    assert resp.status_code == 200


@_CONFIGURED
async def test_describe_route_filters_unknown_tags_and_sends_context(app_and_client):
    _, client = app_and_client
    await _enable(client)
    with mock_router() as mock:
        mock.get(f"{API}/tags").mock(
            return_value=httpx.Response(200, json=[{"id": "t1", "name": "Tools"}])
        )
        mock.get(f"{API}/entities/e1").mock(
            return_value=httpx.Response(200, json={"id": "e1", "name": "Drill", "description": "d"})
        )
        chat = _mock("ollama", mock)
        resp = await client.post(
            "/api/v1/ai/describe",
            files=[("files", ("a.jpg", _jpeg(), "image/jpeg"))],
            data={"entity_id": "e1"},
        )
    assert resp.status_code == 200, resp.text
    assert resp.json()["tag_ids"] == ["t1"]
    prompt = json.loads(chat.calls.last.request.content)["messages"][0]["content"]
    assert "t1: Tools" in prompt and "name: Drill" in prompt


@_CONFIGURED
async def test_describe_route_errors(app_and_client):
    _, client = app_and_client
    f = [("files", ("a.jpg", _jpeg(), "image/jpeg"))]
    first = await client.post("/api/v1/ai/describe", files=f)
    assert first.json()["error"]["code"] == "ai_disabled"
    await _enable(client)
    bad = [("files", ("a.jpg", b"not an image at all!!", "image/jpeg"))]
    assert (await client.post("/api/v1/ai/describe", files=bad)).status_code == 415
    many = [("files", (f"{i}.jpg", _jpeg(), "image/jpeg")) for i in range(5)]
    assert (await client.post("/api/v1/ai/describe", files=many)).status_code == 422
    with mock_router() as mock:
        mock.get(f"{API}/tags").mock(return_value=httpx.Response(200, json=[]))
        _mock("ollama", mock, status=429)
        resp = await client.post("/api/v1/ai/describe", files=f)
    assert resp.status_code == 429
    assert resp.json()["error"]["code"] == "ai_rate_limited"


@_CONFIGURED
async def test_models_and_test_routes(app_and_client):
    _, client = app_and_client
    await _enable(client)
    with mock_router() as mock:
        _mock_models("ollama", mock)
        resp = await client.get("/api/v1/ai/models", params={"provider": "ollama"})
        assert resp.json() == {"provider": "ollama", "models": ["a-model", "b-model"]}
        test = await client.post("/api/v1/ai/test")
        assert test.json()["ok"] is True and test.json()["model_count"] == 2
    assert (await client.get("/api/v1/ai/models", params={"provider": "x"})).status_code == 422
    # key missing -> readable 502, key never echoed
    resp = await client.get("/api/v1/ai/models", params={"provider": "anthropic"})
    assert resp.status_code == 502 and "API key" in resp.json()["error"]["message"]


async def test_keys_are_write_only_in_settings(app_and_client):
    _, client = app_and_client
    resp = await client.put("/api/v1/settings", json={"anthropic_api_key": "sk-ant-secret"})
    assert resp.status_code == 200
    assert "sk-ant-secret" not in resp.text
    rows = {r["key"]: r for r in resp.json()["settings"]}
    assert rows["anthropic_api_key"]["set"] is True and "value" not in rows["anthropic_api_key"]
    bad = await client.put("/api/v1/settings", json={"openai_api_key": " "})
    assert bad.status_code == 422


@_CONFIGURED
async def test_update_entity_route(app_and_client):
    _, client = app_and_client
    with mock_router() as mock:
        mock.get(f"{API}/entities/e1").mock(
            return_value=httpx.Response(200, json={"id": "e1", "name": "Old"})
        )
        put = mock.put(f"{API}/entities/e1").mock(
            return_value=httpx.Response(200, json={"id": "e1", "name": "New"})
        )
        resp = await client.put("/api/v1/homebox/entities/e1", json={"name": "New"})
    assert resp.status_code == 200 and resp.json()["name"] == "New"
    assert json.loads(put.calls.last.request.content)["name"] == "New"


@pytest.mark.parametrize(
    "app_config", [{"homebox_url": BASE, "homebox_api_key": "hb_k"}], indirect=True
)
async def test_update_entity_blocked_when_writes_disabled(app_and_client):
    _, client = app_and_client
    resp = await client.put("/api/v1/homebox/entities/e1", json={"name": "New"})
    assert resp.status_code == 403
    assert resp.json()["error"]["code"] == "writes_disabled"


def test_build_prompt_override_keeps_tag_list():
    from labelmaker.ai.schema import DEFAULT_AI_PROMPT, build_prompt

    custom = build_prompt([("t1", "Tools")], None, "MY CUSTOM TEXT")
    assert "MY CUSTOM TEXT" in custom and DEFAULT_AI_PROMPT not in custom
    assert "ONLY ids" in custom and "t1: Tools" in custom
    assert DEFAULT_AI_PROMPT in build_prompt([], None)


@_CONFIGURED
async def test_describe_route_uses_saved_prompt_and_default_endpoint(app_and_client):
    from labelmaker.ai.schema import DEFAULT_AI_PROMPT

    _, client = app_and_client
    await _enable(client, ai_prompt="  Be terse.  ")
    got = await client.get("/api/v1/ai/default-prompt")
    assert got.json()["prompt"] == DEFAULT_AI_PROMPT
    with mock_router() as mock:
        mock.get(f"{API}/tags").mock(
            return_value=httpx.Response(200, json=[{"id": "t1", "name": "Tools"}])
        )
        chat = _mock("ollama", mock)
        resp = await client.post(
            "/api/v1/ai/describe", files=[("files", ("a.jpg", _jpeg(), "image/jpeg"))]
        )
    assert resp.status_code == 200, resp.text
    prompt = json.loads(chat.calls.last.request.content)["messages"][0]["content"]
    assert prompt.startswith("Be terse.\n") and "t1: Tools" in prompt
    assert DEFAULT_AI_PROMPT not in prompt
