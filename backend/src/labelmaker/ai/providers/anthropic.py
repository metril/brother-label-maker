from __future__ import annotations

import anthropic

from labelmaker.ai.errors import AIError
from labelmaker.ai.providers._util import b64, map_http_status, need_model
from labelmaker.ai.schema import ItemSuggestion


def map_error(exc: Exception) -> AIError:
    if isinstance(exc, anthropic.APIStatusError):
        return map_http_status(exc.status_code, str(exc.message))
    if isinstance(exc, anthropic.APIConnectionError):  # includes timeouts
        return AIError("connection", "Could not reach the Anthropic API")
    return AIError("other", f"Anthropic error: {exc}")


class AnthropicProvider:
    def __init__(self, api_key: str, model: str | None) -> None:
        self._client = anthropic.AsyncAnthropic(api_key=api_key, max_retries=1, timeout=60.0)
        self._model = model

    async def list_models(self) -> list[str]:
        try:
            return [m.id async for m in self._client.models.list(limit=100)]
        except Exception as exc:  # noqa: BLE001
            raise map_error(exc) from exc

    async def describe(self, images: list[bytes], prompt: str) -> ItemSuggestion:
        model = need_model(self._model)
        content: list[dict] = [
            {
                "type": "image",
                "source": {"type": "base64", "media_type": "image/jpeg", "data": b64(img)},
            }
            for img in images
        ]
        content.append({"type": "text", "text": prompt})
        try:
            resp = await self._client.messages.parse(
                model=model,
                max_tokens=4000,
                messages=[{"role": "user", "content": content}],
                output_format=ItemSuggestion,
                output_config={"effort": "low"},
            )
        except Exception as exc:  # noqa: BLE001
            raise map_error(exc) from exc
        if resp.stop_reason == "refusal":
            raise AIError("refusal", "The model declined to describe this image")
        parsed = resp.parsed_output
        if parsed is None:
            raise AIError("invalid_response", "The model returned no usable suggestion")
        return parsed
