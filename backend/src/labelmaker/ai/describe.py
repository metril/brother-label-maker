"""Run the active provider on prepared photos and sanitise the result."""

from __future__ import annotations

from collections.abc import Sequence

import anyio

from labelmaker.ai.image import prepare_image
from labelmaker.ai.providers.base import VisionProvider
from labelmaker.ai.schema import ItemSuggestion, build_prompt


async def describe_photos(
    provider: VisionProvider,
    photos: Sequence[bytes],
    tags: Sequence[tuple[str, str]],
    current: dict[str, str] | None = None,
    instructions: str | None = None,
) -> ItemSuggestion:
    """`photos` are raw uploads (any supported type); raises ValueError for
    an undecodable one, AIError for provider failures."""
    prepared = [await anyio.to_thread.run_sync(prepare_image, p) for p in photos]
    suggestion = await provider.describe(prepared, build_prompt(tags, current, instructions))
    valid = {tid for tid, _ in tags}
    suggestion.tag_ids = [t for t in dict.fromkeys(suggestion.tag_ids) if t in valid]
    suggestion.quantity = max(1, suggestion.quantity)
    return suggestion
