from __future__ import annotations

import openai

from labelmaker.ai.errors import AIError
from labelmaker.ai.providers._util import b64, map_http_status, need_model
from labelmaker.ai.schema import ItemSuggestion


def map_error(exc: Exception) -> AIError:
    if isinstance(exc, openai.APIStatusError):
        return map_http_status(exc.status_code, str(exc.message))
    if isinstance(exc, openai.APIConnectionError):  # includes timeouts
        return AIError("connection", "Could not reach the OpenAI API")
    return AIError("other", f"OpenAI error: {exc}")


def image_messages(images: list[bytes], prompt: str) -> list[dict]:
    content: list[dict] = [{"type": "text", "text": prompt}]
    content += [
        {"type": "image_url", "image_url": {"url": f"data:image/jpeg;base64,{b64(img)}"}}
        for img in images
    ]
    return [{"role": "user", "content": content}]


class OpenAIProvider:
    def __init__(self, api_key: str, model: str | None) -> None:
        self._client = openai.AsyncOpenAI(api_key=api_key, max_retries=1, timeout=60.0)
        self._model = model

    async def list_models(self) -> list[str]:
        try:
            return sorted([m.id async for m in self._client.models.list()])
        except Exception as exc:  # noqa: BLE001
            raise map_error(exc) from exc

    async def describe(self, images: list[bytes], prompt: str) -> ItemSuggestion:
        model = need_model(self._model)
        try:
            resp = await self._client.chat.completions.parse(
                model=model,
                messages=image_messages(images, prompt),
                response_format=ItemSuggestion,
            )
        except Exception as exc:  # noqa: BLE001
            raise map_error(exc) from exc
        message = resp.choices[0].message
        if message.refusal:
            raise AIError("refusal", "The model declined to describe this image")
        if message.parsed is None:
            raise AIError("invalid_response", "The model returned no usable suggestion")
        return message.parsed
