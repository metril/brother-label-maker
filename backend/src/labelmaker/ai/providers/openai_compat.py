from __future__ import annotations

import json

import openai
from pydantic import ValidationError

from labelmaker.ai.errors import AIError
from labelmaker.ai.providers._util import need_model
from labelmaker.ai.providers.openai import image_messages, map_error
from labelmaker.ai.schema import ItemSuggestion


class OpenAICompatProvider:
    """Any OpenAI-compatible server (LM Studio, vLLM, LiteLLM, ...)."""

    def __init__(self, base_url: str, api_key: str | None, model: str | None) -> None:
        # Many local servers need no key, but the SDK insists on a non-empty one.
        self._client = openai.AsyncOpenAI(
            api_key=api_key or "not-needed", base_url=base_url, max_retries=0, timeout=120.0
        )
        self._model = model

    async def list_models(self) -> list[str]:
        try:
            return sorted([m.id async for m in self._client.models.list()])
        except Exception as exc:  # noqa: BLE001
            raise map_error(exc) from exc

    async def describe(self, images: list[bytes], prompt: str) -> ItemSuggestion:
        model = need_model(self._model)
        messages = image_messages(images, prompt)
        try:
            resp = await self._client.chat.completions.parse(
                model=model, messages=messages, response_format=ItemSuggestion
            )
            message = resp.choices[0].message
            if message.refusal:
                raise AIError("refusal", "The model declined to describe this image")
            if message.parsed is not None:
                return message.parsed
        except AIError:
            raise
        except openai.BadRequestError:
            pass  # server rejects json_schema -> fall back to json_object
        except Exception as exc:  # noqa: BLE001
            raise map_error(exc) from exc
        return await self._json_object(model, messages)

    async def _json_object(self, model: str, messages: list[dict]) -> ItemSuggestion:
        schema = json.dumps(ItemSuggestion.model_json_schema())
        messages = [
            {
                **messages[0],
                "content": [
                    *messages[0]["content"],
                    {"type": "text", "text": f"Reply with ONLY a JSON object matching: {schema}"},
                ],
            }
        ]
        last = "empty reply"
        for _ in range(2):  # one retry
            try:
                resp = await self._client.chat.completions.create(
                    model=model, messages=messages, response_format={"type": "json_object"}
                )
            except Exception as exc:  # noqa: BLE001
                raise map_error(exc) from exc
            try:
                return ItemSuggestion.model_validate_json(resp.choices[0].message.content or "")
            except ValidationError as exc:
                last = str(exc.errors()[0]["msg"]) if exc.errors() else "invalid"
        raise AIError("invalid_response", f"The server did not return valid JSON: {last}")
