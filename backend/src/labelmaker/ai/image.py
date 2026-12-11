"""Normalise an uploaded photo for a vision model: JPEG, upright, <=1568px."""

from __future__ import annotations

import io

from PIL import Image, ImageOps
from pillow_heif import register_heif_opener

register_heif_opener()

MAX_SIDE = 1568


def prepare_image(data: bytes) -> bytes:
    """Open (HEIC included), apply EXIF rotation, shrink the longest side to
    MAX_SIDE, and return JPEG bytes. Raises ValueError for undecodable input."""
    try:
        with Image.open(io.BytesIO(data)) as img:
            img = ImageOps.exif_transpose(img)
            img = img.convert("RGB")
            img.thumbnail((MAX_SIDE, MAX_SIDE), Image.Resampling.LANCZOS)
            out = io.BytesIO()
            img.save(out, format="JPEG", quality=85)
    except Exception as exc:  # noqa: BLE001 -- any decoder failure
        raise ValueError(f"could not decode image: {exc}") from exc
    return out.getvalue()
