"""
Bounded, single-flight cache for snapshot face analysis.

The two expensive steps in snapshot face comparison are:

  1. downloading the snapshot over HTTP;
  2. running the face backend's detector / embedder (usually a heavy ML model).

This module caches the *analysis artefact* — validated image identity and the
per-face embeddings produced by a specific backend — under the key
``(backend_id, url)``.  Repeated analysis of the same snapshot with the same
backend then skips both the download and the detection.

Roster matching is deliberately **not** cached here: :class:`FaceRegistry`
re-runs comparison against its live enrolment cache on every call, so
enrolling or deleting a person is reflected immediately even when the
snapshot artefact is served from cache.

Guarantees
----------
* **Bounded memory** — entries live behind a TTL and an LRU cap
  (``maxsize``); the cache never grows with the number of distinct URLs.
* **Single-flight** — concurrent calls for the same ``(backend_id, url)``
  share one producer task, so download/detection run exactly once.
* **Failure isolation** — the producer converts download / decode /
  detection failures into a degraded :class:`SnapshotArtifact`; every
  coalesced caller receives the same complete outcome instead of an
  exception or partial data.
* **Backend isolation** — the key includes the backend's embedding-space
  identity (class, metric, dimensionality).  Results from an old backend can
  never be served to a new one.
"""

from __future__ import annotations

import asyncio
import io
import logging
import os
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Any, Generic, TypeVar

logger = logging.getLogger(__name__)

T = TypeVar("T")

#: Default maximum number of cached snapshot artefacts.  Each artefact holds
#: only embeddings (a few KB at most), never the raw image bytes.
DEFAULT_CACHE_MAXSIZE = int(os.environ.get("CCTVQL_SNAPSHOT_CACHE_MAX", "256"))

#: Default lifetime (seconds) of a successful snapshot artefact.  "Short
#: time" reuse window for repeated analysis of the same snapshot address.
DEFAULT_CACHE_TTL = float(os.environ.get("CCTVQL_SNAPSHOT_CACHE_TTL", "300.0"))

#: Shorter lifetime for degraded artefacts (download/non-image/detect
#: failures) so a recovered URL is retried soon while a burst of failures is
#: still coalesced and not re-fetched per request.
DEFAULT_NEGATIVE_TTL = float(os.environ.get("CCTVQL_SNAPSHOT_NEGATIVE_TTL", "10.0"))

#: Cache-source labels returned alongside an artefact.
SOURCE_HIT = "hit"
SOURCE_MISS = "miss"
SOURCE_COALESCED = "coalesced"


# ---------------------------------------------------------------------------
# Bounded TTL + LRU store
# ---------------------------------------------------------------------------


class BoundedTTLCache(Generic[T]):
    """An ``OrderedDict``-backed cache with TTL expiry and an LRU entry cap."""

    def __init__(
        self,
        maxsize: int = 256,
        ttl: float = 300.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        if maxsize < 1:
            raise ValueError("maxsize must be at least 1")
        self.maxsize = maxsize
        self.ttl = ttl
        self._clock = clock
        self._items: OrderedDict[Any, tuple[float, T]] = OrderedDict()
        self.hits = 0
        self.misses = 0
        self.evictions = 0

    def get(self, key: Any) -> T | None:
        item = self._items.get(key)
        if item is None:
            self.misses += 1
            return None
        expires_at, value = item
        if expires_at <= self._clock():
            self._items.pop(key, None)
            self.misses += 1
            return None
        self._items.move_to_end(key)
        self.hits += 1
        return value

    def set(self, key: Any, value: T, ttl: float | None = None) -> None:
        lifetime = self.ttl if ttl is None else ttl
        if key in self._items:
            self._items.move_to_end(key)
        self._items[key] = (self._clock() + max(0.0, lifetime), value)
        while len(self._items) > self.maxsize:
            self._items.popitem(last=False)
            self.evictions += 1

    def purge_expired(self) -> int:
        """Drop every expired entry; return how many were removed."""
        now = self._clock()
        expired = [key for key, (expires_at, _) in self._items.items() if expires_at <= now]
        for key in expired:
            self._items.pop(key, None)
        return len(expired)

    def clear(self) -> None:
        self._items.clear()

    def __len__(self) -> int:
        return len(self._items)


# ---------------------------------------------------------------------------
# Snapshot artefact
# ---------------------------------------------------------------------------


@dataclass
class SnapshotArtifact:
    """
    The reusable result of downloading and detecting faces in one snapshot.

    A degraded artefact (``ok=False`` / ``degraded=True``) carries a
    human-readable ``message`` and no embeddings; callers translate it into a
    ``RecognitionResult`` with an explanatory status rather than raising.
    """

    url: str
    backend_id: str
    ok: bool
    query_embeddings: list[list[float]] = field(default_factory=list)
    face_count: int = 0
    content_type: str = ""
    degraded: bool = False
    message: str = ""


# ---------------------------------------------------------------------------
# Image validation
# ---------------------------------------------------------------------------

# Magic-byte signatures for the image formats the face backends can decode.
_IMAGE_SIGNATURES: tuple[tuple[bytes, str], ...] = (
    (b"\xff\xd8\xff", "image/jpeg"),
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"GIF87a", "image/gif"),
    (b"GIF89a", "image/gif"),
    (b"BM", "image/bmp"),
)


def sniff_image_bytes(data: bytes, content_type: str = "") -> tuple[bool, str, str]:
    """
    Decide whether *data* is an image.

    Uses magic-byte signatures first (no optional dependency), then — when
    Pillow is available — a full decode/verify as a stronger check for
    truncated or misleading content.

    Returns:
        ``(is_image, media_type, reason)`` where *reason* is empty on success
        and a human-readable explanation on rejection.
    """
    header_ct = (content_type or "").split(";")[0].strip().lower()

    sniffed: str | None = None
    for signature, media_type in _IMAGE_SIGNATURES:
        if data.startswith(signature):
            sniffed = media_type
            break
    # RIFF container with WEBP fourCC: "RIFF????WEBP"
    if sniffed is None and len(data) >= 12 and data[0:4] == b"RIFF" and data[8:12] == b"WEBP":
        sniffed = "image/webp"

    if sniffed is not None:
        # Prefer an explicit image/* Content-Type when it agrees with the
        # sniffed family; otherwise trust the bytes.
        if header_ct.startswith("image/"):
            media_type = header_ct
        else:
            media_type = sniffed
        pillow_state = _pillow_check(data)
        if pillow_state is True:
            return True, media_type, ""
        if pillow_state is False:
            return (
                False,
                media_type,
                (f"content claims to be {media_type} but the image data is corrupt or truncated"),
            )
        # Pillow is not installed: the magic signature is strong enough
        # evidence; the face backend will surface any decode problem itself.
        return True, media_type, ""

    # No recognised image signature.  If the server explicitly says image/*,
    # give Pillow a chance to decode it (e.g. uncommon codec).
    if header_ct.startswith("image/"):
        pillow_state = _pillow_check(data)
        if pillow_state is True:
            return True, header_ct, ""

    preview = data[:64].decode("utf-8", errors="replace").replace("\n", " ").replace("\r", " ")
    if header_ct:
        reason = f"response Content-Type is '{header_ct}' and the bytes are not a supported image"
    else:
        reason = "response bytes do not match any supported image format"
    if preview:
        reason += f" (first bytes: {preview!r})"
    return False, header_ct or "application/octet-stream", reason


def _pillow_check(data: bytes) -> bool | None:
    """
    Verify *data* with Pillow.

    Returns ``True`` when Pillow decodes it, ``False`` when Pillow is present
    but the image is corrupt/truncated, or ``None`` when Pillow is not
    installed (callers then rely on magic-byte sniffing).
    """
    try:
        from PIL import Image
    except ImportError:
        return None
    try:
        with Image.open(io.BytesIO(data)) as img:
            img.verify()
        # verify() leaves the file unusable; reopen and force a real decode to
        # catch truncation that verify() may tolerate in some formats.
        with Image.open(io.BytesIO(data)) as img:
            img.load()
        return True
    except Exception:  # noqa: BLE001 — any decode problem means "not a usable image"
        return False


# ---------------------------------------------------------------------------
# Snapshot face cache
# ---------------------------------------------------------------------------

Producer = Callable[[], Awaitable[SnapshotArtifact]]
CacheKey = tuple[str, str]  # (backend_id, url)


class SnapshotFaceCache:
    """
    Bounded TTL/LRU cache of :class:`SnapshotArtifact` with single-flight.

    Args:
        maxsize:     Maximum number of cached ``(backend, url)`` artefacts.
        ttl:         Lifetime in seconds for successful artefacts.
        negative_ttl: Lifetime in seconds for degraded artefacts.
        clock:       Monotonic clock injection (tests).
    """

    def __init__(
        self,
        maxsize: int | None = None,
        ttl: float | None = None,
        negative_ttl: float | None = None,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._maxsize = DEFAULT_CACHE_MAXSIZE if maxsize is None else maxsize
        self._ttl = DEFAULT_CACHE_TTL if ttl is None else ttl
        self._negative_ttl = DEFAULT_NEGATIVE_TTL if negative_ttl is None else negative_ttl
        self._clock = clock
        self._store: BoundedTTLCache[SnapshotArtifact] = BoundedTTLCache(
            maxsize=self._maxsize,
            ttl=self._ttl,
            clock=clock,
        )
        self._inflight: dict[CacheKey, asyncio.Task[SnapshotArtifact]] = {}
        #: Number of callers that joined an already-running producer.
        self.coalesced_requests = 0

    @property
    def maxsize(self) -> int:
        return self._maxsize

    def __len__(self) -> int:
        return len(self._store)

    def stats(self) -> dict[str, int]:
        """Snapshot of cache counters and current occupancy (for probes/ops)."""
        expired = self._store.purge_expired()
        return {
            "entries": len(self._store),
            "maxsize": self._maxsize,
            "ttl_seconds": int(self._ttl),
            "negative_ttl_seconds": int(self._negative_ttl),
            "hits": self._store.hits,
            "misses": self._store.misses,
            "evictions": self._store.evictions,
            "expired": expired,
            "coalesced": self.coalesced_requests,
            "inflight": len(self._inflight),
        }

    def clear(self) -> None:
        """Drop every cached artefact (e.g. on backend switch)."""
        self._store.clear()

    async def get_or_analyze(
        self,
        *,
        url: str,
        backend_id: str,
        producer: Producer,
        force_refresh: bool = False,
    ) -> tuple[SnapshotArtifact, str]:
        """
        Return ``(artefact, source)`` for *url* under *backend_id*.

        ``source`` is one of :data:`SOURCE_HIT`, :data:`SOURCE_MISS` or
        :data:`SOURCE_COALESCED`.  Concurrent callers with the same key share
        one producer task.
        """
        key: CacheKey = (backend_id, url)

        if not force_refresh:
            cached = self._store.get(key)
            if cached is not None:
                return cached, SOURCE_HIT

        task = self._inflight.get(key)
        if task is None:
            task = asyncio.create_task(self._run_producer(key, producer))
            self._inflight[key] = task
            source = SOURCE_MISS
        else:
            self.coalesced_requests += 1
            source = SOURCE_COALESCED

        try:
            # shield(): cancelling one waiting caller must not cancel the
            # shared producer that other callers are relying on.
            artifact = await asyncio.shield(task)
        except asyncio.CancelledError:
            if task.cancelled():
                # The shared producer itself was cancelled (rare; only when the
                # event loop shuts down).  Let the caller observe cancellation.
                raise
            # This waiter was cancelled but the producer survives for the
            # other coalesced callers.
            raise
        return artifact, source

    async def _run_producer(self, key: CacheKey, producer: Producer) -> SnapshotArtifact:
        try:
            artifact = await producer()
            ttl = self._negative_ttl if artifact.degraded else self._ttl
            self._store.set(key, artifact, ttl=ttl)
            return artifact
        finally:
            self._inflight.pop(key, None)
