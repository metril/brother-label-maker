"""One error type for every provider SDK's failure mode."""

from __future__ import annotations

from typing import Literal

AIErrorKind = Literal["auth", "rate_limit", "connection", "refusal", "invalid_response", "other"]


class AIError(Exception):
    def __init__(self, kind: AIErrorKind, message: str) -> None:
        super().__init__(message)
        self.kind = kind
        self.message = message
