"""Tests for GET/PUT /api/settings (task 4.5): the DB-backed settings
overlay's HTTP surface. See settings_overlay.py for the underlying model
these tests exercise through the real app (the `client`/`app_and_client`
fixtures), not `SettingsOverlay` directly -- that's test_settings_overlay.py's
job.
"""

from __future__ import annotations

import pytest

# The full, exact row-key set the Settings page renders -- asserted with
# `==` (not "is a subset of") so a future field addition to
# router_settings.py's `_FIELD_ORDER`/`_READONLY_FIELDS` is a conscious,
# reviewed change to this test, not a silent drift.
_EXPECTED_ROW_KEYS = {
    "printer_mode",
    "printer_bridge_address",
    "printer_bridge_cert",
    "printer_init_strategy",
    "printer_bit_order",
    "printer_flip_pins",
    "els_tape_mm",
    "homebox_url",
    "homebox_api_key",
    "homebox_writes_enabled",
    "keep_printer_awake",
    "keep_awake_interval_min",
    "auth_mode",
    "oidc_issuer",
    "oidc_client_id",
    "oidc_client_secret",
    "oidc_scopes",
    "session_max_age_s",
    "session_cookie_secure",
    "cors_origins",
    "els_enabled",
    "ai_enabled",
    "ai_provider",
    "ai_model",
    "ai_prompt",
    "anthropic_api_key",
    "openai_api_key",
    "gemini_api_key",
    "openai_compat_api_key",
    "ollama_url",
    "openai_compat_base_url",
    "data_dir",
    "static_dir",
    "oidc_verified",
    "oidc_redirect_uri",
}
_READONLY = {"data_dir", "static_dir", "oidc_verified", "oidc_redirect_uri"}

# Nothing shaped like a secret (or OIDC/session config) may ever appear in
# the raw response text -- catches a future accidental
# `**cfg.model_dump()`-style shortcut even if it slipped past
# _EXPECTED_ROW_KEYS above (e.g. by renaming a secret field to something
# innocuous-looking).
_FORBIDDEN_SUBSTRINGS = ("session_secret", "auth.session")


def _rows_by_key(body: dict) -> dict[str, dict]:
    return {row["key"]: row for row in body["settings"]}


# -- GET: shape, allowlist, no secret leakage -----------------------------


async def test_get_settings_returns_exactly_the_allowlisted_keys(client):
    resp = await client.get("/api/v1/settings")
    assert resp.status_code == 200
    rows = _rows_by_key(resp.json())
    assert rows.keys() == _EXPECTED_ROW_KEYS


async def test_get_settings_reflects_app_config_defaults(client):
    resp = await client.get("/api/v1/settings")
    rows = _rows_by_key(resp.json())
    assert rows["printer_mode"]["value"] == "mock"
    assert rows["printer_init_strategy"]["value"] == "classic"
    assert rows["printer_bit_order"]["value"] == "msb_first"
    # app_config's fixture default (conftest.py's _DEFAULT_APP_CONFIG_KWARGS)
    # is False here -- distinct from the AppConfig class's own True default,
    # see that fixture's docstring for why tests pin this explicitly.
    assert rows["printer_flip_pins"]["value"] is False
    assert rows["els_tape_mm"]["value"] == 24.0
    assert rows["els_enabled"]["value"] is False
    assert rows["auth_mode"]["value"] == "none"
    assert rows["homebox_url"]["value"] is None
    assert rows["homebox_api_key"]["set"] is False
    assert "value" not in rows["homebox_api_key"]
    # DB-only fields, no override stored yet -> their hardcoded defaults.
    assert rows["keep_printer_awake"]["value"] is False
    assert rows["keep_awake_interval_min"]["value"] == 5
    # Overridable fields have no env tier: AppConfig's value (even a test's
    # constructor kwarg) is a hardcoded default, never reported as "env".
    assert rows["printer_flip_pins"]["source"] == "default"
    assert rows["data_dir"]["editable"] is False
    assert rows["cors_origins"]["editable"] is True
    assert rows["auth_mode"]["editable"] is True
    assert rows["data_dir"]["editable"] is False
    # els_enabled (task 4.5 Track A): a plain bool, not a secret -- flows
    # through the normal editable-row path like every other overridable
    # field, unlike the three genuinely read-only rows above.
    assert rows["els_enabled"]["editable"] is True
    for field in _EXPECTED_ROW_KEYS - _READONLY:
        assert rows[field]["editable"] is True


async def test_get_settings_never_leaks_oidc_or_session_material(client):
    resp = await client.get("/api/v1/settings")
    text = resp.text.lower()
    for forbidden in _FORBIDDEN_SUBSTRINGS:
        assert forbidden not in text


@pytest.mark.parametrize(
    "app_config",
    [{"homebox_url": "https://hb.test", "homebox_api_key": "hb_env_key_plant"}],
    indirect=True,
)
async def test_get_settings_reports_homebox_config_without_leaking_the_key(client):
    resp = await client.get("/api/v1/settings")
    rows = _rows_by_key(resp.json())
    assert rows["homebox_url"]["value"] == "https://hb.test"
    assert rows["homebox_url"]["source"] == "default"
    assert rows["homebox_api_key"]["set"] is True
    assert rows["homebox_api_key"]["source"] == "default"
    assert "value" not in rows["homebox_api_key"]
    assert "hb_env_key_plant" not in resp.text


# -- PUT: the secret is never echoed back, in any provenance state --------


async def test_put_homebox_api_key_never_echoes_the_planted_value(client):
    resp = await client.put("/api/v1/settings", json={"homebox_api_key": "hb_super_secret_plant"})
    assert resp.status_code == 200
    assert "hb_super_secret_plant" not in resp.text
    row = _rows_by_key(resp.json())["homebox_api_key"]
    assert "value" not in row
    assert row["set"] is True
    assert row["source"] == "db"

    resp = await client.get("/api/v1/settings")
    assert "hb_super_secret_plant" not in resp.text


# -- PUT: roundtrip changes provenance, null reverts -----------------------


async def test_put_printer_flip_pins_roundtrip_changes_provenance(client):
    resp = await client.get("/api/v1/settings")
    row = _rows_by_key(resp.json())["printer_flip_pins"]
    assert row["value"] is False
    assert row["source"] == "default"

    resp = await client.put("/api/v1/settings", json={"printer_flip_pins": True})
    assert resp.status_code == 200
    row = _rows_by_key(resp.json())["printer_flip_pins"]
    assert row["value"] is True
    assert row["source"] == "db"

    # Persists across a fresh GET, not just the PUT's own echoed response.
    resp = await client.get("/api/v1/settings")
    row = _rows_by_key(resp.json())["printer_flip_pins"]
    assert row["value"] is True
    assert row["source"] == "db"

    resp = await client.put("/api/v1/settings", json={"printer_flip_pins": None})
    assert resp.status_code == 200
    row = _rows_by_key(resp.json())["printer_flip_pins"]
    assert row["value"] is False
    assert row["source"] == "default"


async def test_put_els_enabled_roundtrip_gates_the_els_route(client):
    """els_enabled (task 4.5 Track A) flows through the same DB-override
    path every other field does -- unlike the fields above, though, a wrong
    answer here wouldn't just mis-report a settings row, it would mis-gate a
    whole other route (GET /api/els/label, unauthenticated by design -- see
    router_els.py's module docstring), so this asserts the actual gating
    effect, not just the row's own value/provenance."""
    els_params = {"TitleText": "Cordless Drill", "URL": "https://homebox.example.com/item/1"}

    resp = await client.get("/api/v1/els/label", params=els_params)
    assert resp.status_code == 404

    resp = await client.put("/api/v1/settings", json={"els_enabled": True})
    assert resp.status_code == 200
    row = _rows_by_key(resp.json())["els_enabled"]
    assert row["value"] is True
    assert row["source"] == "db"

    resp = await client.get("/api/v1/els/label", params=els_params)
    assert resp.status_code == 200

    resp = await client.put("/api/v1/settings", json={"els_enabled": False})
    assert resp.status_code == 200

    resp = await client.get("/api/v1/els/label", params=els_params)
    assert resp.status_code == 404


async def test_put_is_a_true_partial_update(client):
    """Setting one field leaves every other field's provenance untouched."""
    resp = await client.put("/api/v1/settings", json={"printer_bit_order": "lsb_first"})
    assert resp.status_code == 200
    rows = _rows_by_key(resp.json())
    assert rows["printer_bit_order"]["value"] == "lsb_first"
    assert rows["printer_bit_order"]["source"] == "db"
    assert rows["printer_flip_pins"]["source"] == "default"
    assert rows["printer_mode"]["source"] == "default"


# -- PUT: validation --------------------------------------------------------


async def test_put_unknown_key_is_422(client):
    resp = await client.put("/api/v1/settings", json={"bogus_field": 1})
    assert resp.status_code == 422
    details = resp.json()["error"]["details"]
    assert any("bogus_field" in item["loc"] for item in details)


async def test_put_invalid_literal_is_422(client):
    resp = await client.put("/api/v1/settings", json={"printer_mode": "not-a-mode"})
    assert resp.status_code == 422


async def test_put_els_tape_mm_out_of_bounds_is_422(client):
    resp = await client.put("/api/v1/settings", json={"els_tape_mm": 100})
    assert resp.status_code == 422


async def test_put_homebox_url_bad_scheme_is_422(client):
    resp = await client.put("/api/v1/settings", json={"homebox_url": "ftp://x"})
    assert resp.status_code == 422


async def test_put_homebox_api_key_blank_is_422(client):
    resp = await client.put("/api/v1/settings", json={"homebox_api_key": "   "})
    assert resp.status_code == 422


_SENTINEL_KEY = "hb_sentinel_never_echoed_plant"


async def test_put_422_never_echoes_key_value_for_a_typo_d_field_name(client):
    # extra_forbidden: pydantic's own ValidationError.errors() includes the
    # rejected input_value for this error too -- error_message()'s
    # str(exc) form would embed it, echoing the sentinel back into detail.
    resp = await client.put(
        "/api/v1/settings", json={"homebox_apikey": _SENTINEL_KEY}
    )
    assert resp.status_code == 422
    assert _SENTINEL_KEY not in resp.text


async def test_put_422_never_echoes_key_value_for_wrong_json_type(client):
    # string_type: a list instead of a string for homebox_api_key.
    resp = await client.put(
        "/api/v1/settings", json={"homebox_api_key": [_SENTINEL_KEY]}
    )
    assert resp.status_code == 422
    assert _SENTINEL_KEY not in resp.text


async def test_put_422_never_echoes_key_value_for_a_too_long_key(client):
    # string_too_long: max_length=500 on homebox_api_key.
    too_long_key = _SENTINEL_KEY + ("x" * 500)
    resp = await client.put(
        "/api/v1/settings", json={"homebox_api_key": too_long_key}
    )
    assert resp.status_code == 422
    assert _SENTINEL_KEY not in resp.text


async def test_put_invalid_batch_applies_nothing(client):
    """A batch with one bad field must not partially apply the good ones."""
    resp = await client.put(
        "/api/v1/settings", json={"printer_flip_pins": True, "printer_mode": "not-a-mode"}
    )
    assert resp.status_code == 422

    resp = await client.get("/api/v1/settings")
    row = _rows_by_key(resp.json())["printer_flip_pins"]
    assert row["value"] is False
    assert row["source"] == "default"


# -- PUT homebox_url/homebox_api_key rebuilds app.state.homebox -----------


_ENV_KEY_ONLY = pytest.mark.parametrize(
    "app_config",
    [{"homebox_api_key": "hb_env_key"}],
    indirect=True,
)


@_ENV_KEY_ONLY
async def test_put_homebox_url_rebuilds_client_using_effective_env_key(app_and_client):
    app, client = app_and_client
    assert app.state.homebox is None  # url unset even though the key is (env)

    resp = await client.put("/api/v1/settings", json={"homebox_url": "https://hb2.test"})
    assert resp.status_code == 200
    assert app.state.homebox is not None
    assert app.state.homebox.base_url == "https://hb2.test"
    assert app.state.homebox._client.headers["Authorization"] == "Bearer hb_env_key"

    resp = await client.put("/api/v1/settings", json={"homebox_url": None})
    assert resp.status_code == 200
    assert app.state.homebox is None  # key alone isn't enough once the url override clears


async def test_put_homebox_url_and_key_together_builds_and_closes_old_client(app_and_client):
    app, client = app_and_client
    assert app.state.homebox is None

    resp = await client.put(
        "/api/v1/settings",
        json={"homebox_url": "https://hb3.test", "homebox_api_key": "hb_new_key"},
    )
    assert resp.status_code == 200
    first_client = app.state.homebox
    assert first_client is not None
    assert first_client.base_url == "https://hb3.test"
    assert first_client._client.is_closed is False

    # A second PUT rebuilds AGAIN -- the first client is not reused, and is
    # actually closed, not just discarded and left dangling.
    resp = await client.put("/api/v1/settings", json={"homebox_url": "https://hb4.test"})
    assert resp.status_code == 200
    second_client = app.state.homebox
    assert second_client is not first_client
    assert second_client.base_url == "https://hb4.test"
    assert first_client._client.is_closed is True

    resp = await client.put(
        "/api/v1/settings", json={"homebox_url": None, "homebox_api_key": None}
    )
    assert resp.status_code == 200
    assert app.state.homebox is None
    assert second_client._client.is_closed is True


async def test_put_unrelated_field_does_not_touch_homebox_client(app_and_client):
    app, client = app_and_client
    assert app.state.homebox is None

    resp = await client.put("/api/v1/settings", json={"printer_flip_pins": True})
    assert resp.status_code == 200
    assert app.state.homebox is None


async def test_homebox_writes_enabled_defaults_off_and_roundtrips(client):
    rows = _rows_by_key((await client.get("/api/v1/settings")).json())
    assert rows["homebox_writes_enabled"]["value"] is False
    assert rows["homebox_writes_enabled"]["source"] == "default"

    resp = await client.put("/api/v1/settings", json={"homebox_writes_enabled": True})
    assert resp.status_code == 200
    row = _rows_by_key(resp.json())["homebox_writes_enabled"]
    assert row["value"] is True
    assert row["source"] == "db"

    resp = await client.put("/api/v1/settings", json={"homebox_writes_enabled": None})
    assert _rows_by_key(resp.json())["homebox_writes_enabled"]["value"] is False


async def test_put_unknown_field_message_names_field_without_echoing_values(client):
    resp = await client.put(
        "/api/v1/settings", json={"bogus_field": "leak_me_plant", "homebox_api_key": 123}
    )
    assert resp.status_code == 422
    err = resp.json()["error"]
    assert err["code"] == "validation_error"
    assert "bogus_field" in err["message"]
    assert "leak_me_plant" not in resp.text


async def test_put_ai_prompt_empty_resets_and_too_long_is_422(client):
    ok = await client.put("/api/v1/settings", json={"ai_prompt": "  hi  "})
    assert _rows_by_key(ok.json())["ai_prompt"]["value"] == "hi"
    cleared = await client.put("/api/v1/settings", json={"ai_prompt": "   "})
    assert _rows_by_key(cleared.json())["ai_prompt"]["source"] == "default"
    long = await client.put("/api/v1/settings", json={"ai_prompt": "x" * 4001})
    assert long.status_code == 422
