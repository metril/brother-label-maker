from __future__ import annotations

import httpx
from pydantic import ValidationError

from labelmaker.ai.errors import AIError
from labelmaker.ai.providers._util import b64, map_http_status, need_model
from labelmaker.ai.schema import ItemSuggestion


class OllamaProvider:
    def __init__(self, base_url: str, model: str | None) -> None:
        self._base = base_url.rstrip("/")
        self._model = model

    async def _request(self, method: str, path: str, **kw) -> dict:
        try:
            async with httpx.AsyncClient(timeout=180.0) as client:
                resp = await client.request(method, self._base + path, **kw)
        except httpx.HTTPError as exc:
            raise AIError("connection", f"Could not reach Ollama at {self._base}") from exc
        if resp.status_code >= 400:
            raise map_http_status(resp.status_code, resp.text)
        try:
            return resp.json()
        except ValueError as exc:
            raise AIError("invalid_response", "Ollama returned a non-JSON response") from exc

    async def list_models(self) -> list[str]:
        data = await self._request("GET", "/api/tags")
        return sorted(m["name"] for m in data.get("models", []) if "name" in m)

    async def describe(self, images: list[bytes], prompt: str) -> ItemSuggestion:
        model = need_model(self._model)
        data = await self._request(
            "POST",
            "/api/chat",
            json={
                "model": model,
                "stream": False,
                "format": ItemSuggestion.model_json_schema(),
                "messages": [
                    {"role": "user", "content": prompt, "images": [b64(i) for i in images]}
                ],
            },
        )
        try:
            return ItemSuggestion.model_validate_json(data.get("message", {}).get("content", ""))
        except ValidationError as exc:
            raise AIError("invalid_response", "The model returned no usable suggestion") from exc
