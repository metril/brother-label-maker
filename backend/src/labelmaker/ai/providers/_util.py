from __future__ import annotations

import base64

from labelmaker.ai.errors import AIError


def b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def need_model(model: str | None) -> str:
    if not model:
        raise AIError("other", "No AI model selected -- pick one in Settings")
    return model


def map_http_status(status: int, detail: str) -> AIError:
    """Shared status -> AIError mapping for SDKs that expose a status code."""
    if status in (401, 403):
        return AIError("auth", f"The provider rejected the API key (HTTP {status})")
    if status == 429:
        return AIError("rate_limit", "The provider rate-limited the request; try again shortly")
    return AIError("other", f"Provider error (HTTP {status}): {detail[:200]}")
