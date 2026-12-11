"""The structured suggestion every provider returns, and the shared prompt."""

from __future__ import annotations

from collections.abc import Sequence

from pydantic import BaseModel, Field


class ItemSuggestion(BaseModel):
    name: str = Field(description="Short item name, max 80 characters")
    description: str = Field(description="One or two plain sentences describing the item")
    manufacturer: str = Field(description="Brand or manufacturer, empty string if unknown")
    model_number: str = Field(description="Model number, empty string if not visible")
    tag_ids: list[str] = Field(description="Ids of matching tags from the provided list only")
    quantity: int = Field(description="Number of identical items visible, at least 1")
    notes: str = Field(description="What you were unsure about, empty string if nothing")


DEFAULT_AI_PROMPT = (
    "You are cataloguing a household/workshop inventory item from the attached photo(s).\n"
    "Return the item's name, a short description, manufacturer, model number, quantity "
    "and matching tags. Use empty strings for anything you cannot read or infer; "
    "never guess model numbers."
)


def build_prompt(
    tags: Sequence[tuple[str, str]],
    current: dict[str, str] | None = None,
    instructions: str | None = None,
) -> str:
    """`tags` is (id, name) pairs; `current` optional existing item values;
    `instructions` overrides the default text (the tag/current lines stay
    code-built so an override cannot break tag validation)."""
    lines = [
        (instructions or DEFAULT_AI_PROMPT),
        "For tag_ids, choose ONLY ids from this list (an empty list is fine):",
    ]
    lines += [f"{tid}: {name}" for tid, name in tags] or ["(no tags exist)"]
    if current:
        lines.append("The item already has these values (improve on them, do not contradict):")
        lines += [f"{k}: {v}" for k, v in current.items() if v]
    return "\n".join(lines)
