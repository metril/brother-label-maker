from __future__ import annotations

from typing import Protocol

from labelmaker.ai.errors import AIError
from labelmaker.ai.schema import ItemSuggestion
from labelmaker.settings_overlay import EffectiveSettings

PROVIDERS = ("anthropic", "openai", "gemini", "ollama", "openai_compat")


class VisionProvider(Protocol):
    async def list_models(self) -> list[str]: ...

    async def describe(self, images: list[bytes], prompt: str) -> ItemSuggestion: ...


def get_provider(
    settings: EffectiveSettings, provider: str | None = None, *, require_model: bool = False
) -> VisionProvider:
    """Build the provider from effective settings (keys are always passed
    explicitly -- SDKs never read them from the environment)."""
    name = provider or settings.ai_provider
    if name is None:
        raise AIError("other", "No AI provider selected -- choose one in Settings")
    model = settings.ai_model if (provider is None or provider == settings.ai_provider) else None
    if require_model and not model:
        raise AIError("other", "No AI model selected -- pick one in Settings")

    def need(key: str | None, label: str) -> str:
        if not key:
            raise AIError("auth", f"{label} is not set -- add it in Settings")
        return key

    if name == "anthropic":
        from labelmaker.ai.providers.anthropic import AnthropicProvider

        return AnthropicProvider(need(settings.anthropic_api_key, "Anthropic API key"), model)
    if name == "openai":
        from labelmaker.ai.providers.openai import OpenAIProvider

        return OpenAIProvider(need(settings.openai_api_key, "OpenAI API key"), model)
    if name == "gemini":
        from labelmaker.ai.providers.gemini import GeminiProvider

        return GeminiProvider(need(settings.gemini_api_key, "Gemini API key"), model)
    if name == "ollama":
        from labelmaker.ai.providers.ollama import OllamaProvider

        return OllamaProvider(settings.ollama_url, model)
    if name == "openai_compat":
        from labelmaker.ai.providers.openai_compat import OpenAICompatProvider

        return OpenAICompatProvider(
            need(settings.openai_compat_base_url, "OpenAI-compatible base URL"),
            settings.openai_compat_api_key,
            model,
        )
    raise AIError("other", f"Unknown AI provider {name!r}")
