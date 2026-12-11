from __future__ import annotations

from google import genai
from google.genai import errors, types
from pydantic import ValidationError

from labelmaker.ai.errors import AIError
from labelmaker.ai.providers._util import map_http_status, need_model
from labelmaker.ai.schema import ItemSuggestion


def map_error(exc: Exception) -> AIError:
    if isinstance(exc, errors.APIError):
        return map_http_status(int(exc.code or 0), str(exc.message or ""))
    if isinstance(exc, OSError | TimeoutError) or "connect" in type(exc).__name__.lower():
        return AIError("connection", "Could not reach the Gemini API")
    return AIError("other", f"Gemini error: {exc}")


class GeminiProvider:
    def __init__(self, api_key: str, model: str | None) -> None:
        self._client = genai.Client(api_key=api_key, http_options=types.HttpOptions(timeout=60_000))
        self._model = model

    async def list_models(self) -> list[str]:
        try:
            out = []
            async for m in await self._client.aio.models.list():
                if "generateContent" in (m.supported_actions or []) and m.name:
                    out.append(m.name.removeprefix("models/"))
            return sorted(out)
        except Exception as exc:  # noqa: BLE001
            raise map_error(exc) from exc

    async def describe(self, images: list[bytes], prompt: str) -> ItemSuggestion:
        model = need_model(self._model)
        parts = [types.Part.from_bytes(data=img, mime_type="image/jpeg") for img in images]
        try:
            resp = await self._client.aio.models.generate_content(
                model=model,
                contents=[*parts, prompt],
                config=types.GenerateContentConfig(
                    response_mime_type="application/json", response_schema=ItemSuggestion
                ),
            )
        except Exception as exc:  # noqa: BLE001
            raise map_error(exc) from exc
        if isinstance(resp.parsed, ItemSuggestion):
            return resp.parsed
        try:
            return ItemSuggestion.model_validate_json(resp.text or "")
        except ValidationError as exc:
            raise AIError("invalid_response", "The model returned no usable suggestion") from exc
