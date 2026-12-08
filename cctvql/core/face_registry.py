"""
cctvQL Face Registry
--------------------
Enroll known faces and recognise them across CCTV event snapshots.

The registry stores per-person face embeddings in SQLite and uses a
pluggable backend for embedding extraction and comparison:

  - ``dlib``     (default) — face_recognition library; 128-d Euclidean space
  - ``deepface`` — DeepFace library; ArcFace 512-d cosine space, GPU support
  - ``insightface`` — InsightFace / ONNX; 512-d cosine space

Install backends:
  pip install cctvql[face]      # dlib (default)
  pip install cctvql[deepface]  # DeepFace / ArcFace
  pip install cctvql[insightface]

Typical flow:
  1. Operator enrolls a face:
        await registry.enroll("Alice", image_bytes)
  2. An event fires with a snapshot URL.
  3. Caller calls:
        result = await registry.recognise_url(snapshot_url)
        # → RecognitionResult(matches=[FaceMatch(face_id=..., name="Alice", ...)])
  4. Event metadata is enriched with the matched names.

Snapshot analysis caching
-------------------------
Download + face detection are the expensive steps and are cached per
``(backend_id, url)`` in a bounded TTL/LRU :class:`SnapshotFaceCache` with
single-flight coalescing (see :mod:`cctvql.core.snapshot_cache`).  Roster
matching runs against the **live** enrolment cache on every call, so:

  * repeated analysis of the same snapshot reuses the download/detection
    artefact (fast, no duplicated work under concurrency);
  * enrolment / deletion is visible on the very next comparison — cached
    snapshot embeddings are never matched against a stale roster;
  * switching backend namespaces (and, via :meth:`set_backend`, clears) the
    snapshot cache, so embeddings/results from a different dimension or
    metric space are never reused.

When no backend library is installed, enrolment stores the raw image and
all recognise_* calls return a degraded :class:`RecognitionResult` with an
explanatory message instead of raising.
"""

from __future__ import annotations

import asyncio
import base64
import json
import logging
import os
import uuid
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

import numpy as np

from cctvql.core.face_backends import BaseFaceBackend, DlibBackend
from cctvql.core.snapshot_cache import (
    SOURCE_COALESCED,
    SOURCE_HIT,
    SnapshotArtifact,
    SnapshotFaceCache,
    sniff_image_bytes,
)

logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Public data-classes
# ---------------------------------------------------------------------------


@dataclass
class FaceEnrollment:
    """A stored face record."""

    face_id: str
    name: str
    label: str  # optional free-text label / role (e.g. "employee", "resident")
    created_at: str
    image_b64: str  # base64-encoded JPEG thumbnail stored for reference


@dataclass
class FaceMatch:
    """A single recognition hit returned by ``recognise_image``."""

    face_id: str
    name: str
    label: str
    confidence: float  # 0.0 – 1.0; higher is better


@dataclass
class RecognitionResult:
    """Full result for one call to ``recognise_image`` / ``recognise_url``."""

    matches: list[FaceMatch] = field(default_factory=list)
    face_count: int = 0  # how many faces the detector found in the image
    recognition_available: bool = True
    #: True when the expensive snapshot analysis (download/detect) was reused
    #: from the cache or from a coalesced in-flight request.
    cache_hit: bool = False
    #: Cache source for URL analyses: "hit" | "miss" | "coalesced" | "".
    cache_source: str = ""
    #: True when the snapshot could not be analysed normally (download
    #: failure, non-image content, detection error, unavailable backend).
    degraded: bool = False
    #: Human-readable explanation of the degradation or any actionable note.
    message: str = ""


# ---------------------------------------------------------------------------
# FaceRegistry
# ---------------------------------------------------------------------------


class FaceRegistry:
    """
    Async facade for face enrolment and recognition backed by SQLite.

    Args:
        db:      An open ``cctvql.core.database.Database`` instance (or any
                 object implementing the face-enrolment persistence methods).
        backend: A ``BaseFaceBackend`` instance.  Defaults to ``DlibBackend``
                 (uses the ``face_recognition`` library).  Pass a
                 ``DeepFaceBackend`` / ``InsightFaceBackend`` instance for
                 GPU-accelerated recognition.
        snapshot_cache: Optional pre-built :class:`SnapshotFaceCache`
                 (inject for tests or shared tuning).  A default bounded
                 cache is created otherwise.
    """

    def __init__(
        self,
        db: Any,
        backend: BaseFaceBackend | None = None,
        *,
        snapshot_cache: SnapshotFaceCache | None = None,
    ) -> None:
        self._db = db
        self._backend: BaseFaceBackend = backend or DlibBackend()
        # In-memory roster: face_id → (name, label, embedding | None).
        # This is the live authority used for matching and is updated
        # synchronously by enroll/delete.
        self._cache: dict[str, tuple[str, str, list[float] | None]] = {}
        #: face_id → backend_id of the embedding stored in ``_cache``
        #: (None for legacy rows loaded from disk without provenance).
        self._roster_backend: dict[str, str | None] = {}
        self._cache_loaded = False
        #: Monotonic revision of the roster; bumped on every enrol/delete/
        #: reload/backend-switch so downstream result caches can key on it.
        self._roster_revision = 0
        self._snapshot_cache = snapshot_cache or SnapshotFaceCache()

    @property
    def backend(self) -> BaseFaceBackend:
        return self._backend

    @backend.setter
    def backend(self, backend: BaseFaceBackend) -> None:
        """Switch backend via attribute assignment (same safeguards as :meth:`set_backend`)."""
        self.set_backend(backend)

    @property
    def roster_revision(self) -> int:
        """Increments whenever the enrolled roster changes."""
        return self._roster_revision

    @property
    def snapshot_cache(self) -> SnapshotFaceCache:
        return self._snapshot_cache

    def cache_stats(self) -> dict[str, int]:
        """Return bounded-cache counters/occupancy (for monitoring/probes)."""
        return self._snapshot_cache.stats()

    def clear_snapshot_cache(self) -> None:
        """Forget all cached snapshot analyses (does not touch the roster)."""
        self._snapshot_cache.clear()

    def set_backend(self, backend: BaseFaceBackend) -> str:
        """
        Switch the active face backend at runtime.

        The snapshot-analysis cache is keyed by ``backend.backend_id`` and is
        also cleared here, guaranteeing that embeddings / comparison results
        produced by the previous backend (different dimensionality or metric)
        are never reused by the new one.  Roster embeddings produced by the
        old backend remain in the DB but are skipped during matching until
        their person is re-enrolled with the new backend.

        Returns:
            The previous backend's identity string.
        """
        previous_id = self._backend.backend_id
        self._backend = backend
        self._snapshot_cache.clear()
        self._roster_revision += 1
        logger.info(
            "Face backend switched %s -> %s; snapshot cache cleared.",
            previous_id,
            backend.backend_id,
        )
        return previous_id

    # ------------------------------------------------------------------
    # Lifecycle
    # ------------------------------------------------------------------

    async def load_cache(self) -> None:
        """Load all enrollments (with embeddings) from the database into memory."""
        rows = await self._db.list_face_enrollments()
        self._cache.clear()
        self._roster_backend.clear()
        for row in rows:
            embedding: list[float] | None = None
            if row.get("embedding"):
                try:
                    parsed = json.loads(row["embedding"])
                    # Forward-compatible: a provenance wrapper may look like
                    # {"backend": "...", "embedding": [...]}; plain lists are
                    # the current on-disk format.
                    if isinstance(parsed, dict) and isinstance(parsed.get("embedding"), list):
                        embedding = parsed["embedding"]
                        provenance = parsed.get("backend")
                    elif isinstance(parsed, list):
                        embedding = parsed
                        provenance = None
                    else:
                        provenance = None
                except Exception:
                    provenance = None
            else:
                provenance = None
            self._cache[row["face_id"]] = (row["name"], row["label"], embedding)
            self._roster_backend[row["face_id"]] = provenance
        self._cache_loaded = True
        self._roster_revision += 1
        logger.debug(
            "FaceRegistry cache loaded: %d enrollment(s) [backend=%s].",
            len(self._cache),
            type(self._backend).__name__,
        )

    # ------------------------------------------------------------------
    # Enrolment
    # ------------------------------------------------------------------

    async def enroll(
        self,
        name: str,
        image_bytes: bytes,
        label: str = "",
        content_type: str = "image/jpeg",
    ) -> FaceEnrollment:
        """
        Enrol a new face.

        Args:
            name:         Human-readable name (e.g. "Alice Smith").
            image_bytes:  Raw image bytes (JPEG or PNG) containing exactly one face.
            label:        Optional free-text label (e.g. "resident", "employee").
            content_type: MIME type of the image bytes.

        Returns:
            The newly created FaceEnrollment.

        Raises:
            ValueError: If no face is detected, or more than one face is present.
        """
        embedding: list[float] | None = None

        if self._backend.available:
            try:
                embedding = self._backend.embed_single(image_bytes)
            except ValueError:
                raise  # propagate "no face / multiple faces" errors
            except Exception as exc:
                logger.warning("embed_single failed (%s), storing image only.", exc)

        face_id = str(uuid.uuid4())
        now = datetime.utcnow().isoformat()
        image_b64 = _to_b64(image_bytes, content_type)

        await self._db.save_face_enrollment(
            face_id=face_id,
            name=name,
            label=label,
            image_b64=image_b64,
            embedding=_embedding_to_json(embedding),
            created_at=now,
        )

        self._cache[face_id] = (name, label, embedding)
        # Record which embedding space this vector lives in so matching can
        # refuse cross-backend comparisons.
        self._roster_backend[face_id] = self._backend.backend_id if embedding is not None else None
        self._roster_revision += 1
        logger.info(
            "Enrolled face '%s' (id=%s, backend=%s).",
            name,
            face_id,
            type(self._backend).__name__,
        )

        return FaceEnrollment(
            face_id=face_id,
            name=name,
            label=label,
            created_at=now,
            image_b64=image_b64,
        )

    async def delete_enrollment(self, face_id: str) -> bool:
        """
        Remove a face enrollment by ID.

        Returns:
            True if the record existed and was deleted, False otherwise.
        """
        existed = await self._db.delete_face_enrollment(face_id)
        self._cache.pop(face_id, None)
        self._roster_backend.pop(face_id, None)
        if existed:
            self._roster_revision += 1
            logger.info("Deleted face enrollment %s.", face_id)
        return existed

    async def list_enrollments(self) -> list[FaceEnrollment]:
        """Return all enrolled faces (without embeddings — embeddings are large)."""
        rows = await self._db.list_face_enrollments()
        return [
            FaceEnrollment(
                face_id=row["face_id"],
                name=row["name"],
                label=row["label"],
                created_at=row["created_at"],
                image_b64=row["image_b64"],
            )
            for row in rows
        ]

    async def get_enrollment(self, face_id: str) -> FaceEnrollment | None:
        """Fetch a single enrollment by ID, or None if not found."""
        row = await self._db.get_face_enrollment(face_id)
        if row is None:
            return None
        return FaceEnrollment(
            face_id=row["face_id"],
            name=row["name"],
            label=row["label"],
            created_at=row["created_at"],
            image_b64=row["image_b64"],
        )

    # ------------------------------------------------------------------
    # Recognition
    # ------------------------------------------------------------------

    async def recognise_image(
        self,
        image_bytes: bytes,
        tolerance: float | None = None,
    ) -> RecognitionResult:
        """
        Find enrolled faces in the given uploaded image.

        Args:
            image_bytes: Raw image bytes (JPEG or PNG).
            tolerance:   Maximum distance to count as a match. Falls back to
                         the backend's default if not supplied.

        Returns:
            RecognitionResult with matches sorted by confidence (highest first).
            Degraded (never raised) when the backend is unavailable or
            detection fails.
        """
        if not self._backend.available:
            logger.warning(
                "Face recognition backend '%s' is not available. "
                "Install the required library (see pyproject.toml optional deps).",
                type(self._backend).__name__,
            )
            return RecognitionResult(
                recognition_available=False,
                degraded=True,
                message=(
                    f"Face recognition backend '{type(self._backend).__name__}' "
                    "is not available. Install the required face library and "
                    "restart the service."
                ),
            )

        if not self._cache_loaded:
            await self.load_cache()

        try:
            query_embeddings = self._backend.detect_and_embed(image_bytes)
        except Exception as exc:
            logger.warning("detect_and_embed failed: %s", exc)
            return RecognitionResult(
                recognition_available=True,
                degraded=True,
                message=f"Face detection failed on the uploaded image: {type(exc).__name__}: {exc}",
            )

        return self._match_embeddings(query_embeddings, tolerance)

    async def recognise_url(
        self,
        image_url: str,
        tolerance: float | None = None,
        *,
        force_refresh: bool = False,
    ) -> RecognitionResult:
        """
        Fetch a snapshot by URL and run recognition on it.

        The download + detection pipeline is cached per ``(backend_id, url)``
        in a bounded TTL/LRU cache with single-flight coalescing; matching is
        always performed against the current live roster.

        Args:
            image_url:      Publicly reachable (or LAN-reachable) snapshot URL.
            tolerance:      Matching threshold; defaults to backend's tolerance.
            force_refresh:  Bypass the cached artefact and re-run download +
                            detection (a new in-flight producer is still shared
                            with concurrent callers).

        Returns:
            RecognitionResult.  Fetch failures, non-image content and
            detection errors produce a degraded result with an explanatory
            ``message`` instead of raising.
        """
        if not self._backend.available:
            logger.warning(
                "Face recognition backend '%s' is not available. "
                "Install the required library (see pyproject.toml optional deps).",
                type(self._backend).__name__,
            )
            return RecognitionResult(
                recognition_available=False,
                degraded=True,
                message=(
                    f"Face recognition backend '{type(self._backend).__name__}' "
                    "is not available. Install the required face library and "
                    "restart the service."
                ),
            )

        if not self._cache_loaded:
            await self.load_cache()

        tol = tolerance if tolerance is not None else self._backend.tolerance
        backend_id = self._backend.backend_id

        async def producer() -> SnapshotArtifact:
            return await self._fetch_and_detect(image_url, backend_id)

        try:
            artifact, source = await self._snapshot_cache.get_or_analyze(
                url=image_url,
                backend_id=backend_id,
                producer=producer,
                force_refresh=force_refresh,
            )
        except Exception as exc:  # noqa: BLE001 — URL analysis must never crash callers
            logger.exception("Snapshot face analysis failed for %s", image_url)
            return RecognitionResult(
                recognition_available=True,
                degraded=True,
                cache_source="error",
                message=(
                    f"Snapshot face analysis failed for {image_url}: {type(exc).__name__}: {exc}"
                ),
            )

        if artifact.degraded:
            return RecognitionResult(
                matches=[],
                face_count=artifact.face_count,
                recognition_available=True,
                cache_hit=source in (SOURCE_HIT, SOURCE_COALESCED),
                cache_source=source,
                degraded=True,
                message=artifact.message,
            )

        result = self._match_embeddings(artifact.query_embeddings, tol)
        result.cache_source = source
        result.cache_hit = source in (SOURCE_HIT, SOURCE_COALESCED)
        return result

    # ------------------------------------------------------------------
    # Internal: fetch + validate + detect (the cached producer)
    # ------------------------------------------------------------------

    async def _fetch_and_detect(self, image_url: str, backend_id: str) -> SnapshotArtifact:
        """Download *image_url*, validate it is an image, and embed its faces."""
        import httpx

        timeout = float(os.environ.get("CCTVQL_FACE_FETCH_TIMEOUT", "15.0"))
        try:
            async with httpx.AsyncClient(timeout=timeout, follow_redirects=True) as client:
                response = await client.get(image_url)
                response.raise_for_status()
                image_bytes = response.content
                content_type = response.headers.get("content-type", "").split(";")[0].strip()
        except Exception as exc:
            logger.warning("Failed to fetch image for recognition from %s: %s", image_url, exc)
            return SnapshotArtifact(
                url=image_url,
                backend_id=backend_id,
                ok=False,
                degraded=True,
                message=(
                    f"Could not download snapshot from {image_url}: {type(exc).__name__}: {exc}"
                ),
            )

        is_image, media_type, reason = sniff_image_bytes(image_bytes, content_type)
        if not is_image:
            logger.warning("Snapshot at %s is not a usable image: %s", image_url, reason)
            return SnapshotArtifact(
                url=image_url,
                backend_id=backend_id,
                ok=False,
                degraded=True,
                content_type=media_type,
                message=f"Snapshot at {image_url} is not a usable image: {reason}",
            )

        # Detection/embedding is synchronous and CPU-bound; offload it so the
        # event loop (and coalesced waiters) are not blocked.
        try:
            query_embeddings = await asyncio.to_thread(
                self._backend.detect_and_embed,
                image_bytes,
            )
        except Exception as exc:
            logger.warning("detect_and_embed failed for %s: %s", image_url, exc)
            return SnapshotArtifact(
                url=image_url,
                backend_id=backend_id,
                ok=False,
                degraded=True,
                content_type=media_type,
                message=(
                    f"Face detection failed on snapshot {image_url}: {type(exc).__name__}: {exc}"
                ),
            )

        return SnapshotArtifact(
            url=image_url,
            backend_id=backend_id,
            ok=True,
            query_embeddings=[list(emb) for emb in query_embeddings],
            face_count=len(query_embeddings),
            content_type=media_type,
        )

    # ------------------------------------------------------------------
    # Internal: match query embeddings against the LIVE roster
    # ------------------------------------------------------------------

    def _match_embeddings(
        self,
        query_embeddings: list[list[float]],
        tolerance: float | None = None,
    ) -> RecognitionResult:
        """
        Compare detected query embeddings with the current in-memory roster.

        Runs on every call (no result caching) so enrol/delete takes effect
        immediately.  Roster vectors from a different backend embedding space
        (provenance mismatch or dimensional mismatch) are skipped rather
        than compared, preventing dimension/metric-induced false hits.
        """
        if not query_embeddings:
            return RecognitionResult(face_count=0, recognition_available=True)

        tol = tolerance if tolerance is not None else self._backend.tolerance
        backend_id = self._backend.backend_id

        known_ids: list[str] = []
        known_names: list[str] = []
        known_labels: list[str] = []
        known_embeddings: list[list[float]] = []
        skipped_backend_space = 0

        for fid, (name, label, emb) in self._cache.items():
            if emb is None:
                continue
            provenance = self._roster_backend.get(fid)
            if provenance is not None and provenance != backend_id:
                skipped_backend_space += 1
                continue
            known_ids.append(fid)
            known_names.append(name)
            known_labels.append(label)
            known_embeddings.append(emb)

        if not known_embeddings:
            note = ""
            if skipped_backend_space:
                note = (
                    f"{skipped_backend_space} enrolled face(s) were embedded with a "
                    f"different face backend ({backend_id}); re-enrol them with the "
                    "current backend to enable matching."
                )
                logger.warning(note)
            return RecognitionResult(
                face_count=len(query_embeddings),
                recognition_available=True,
                message=note,
            )

        matches: list[FaceMatch] = []
        seen: set[str] = set()  # deduplicate per face_id within this image

        for query_emb in query_embeddings:
            qdim = len(query_emb)
            # Dimension guard: never feed mismatched vectors to the backend
            # distance metric (would raise or produce meaningless distances).
            compatible = [i for i, emb in enumerate(known_embeddings) if len(emb) == qdim]
            if not compatible:
                logger.debug(
                    "Skipping query embedding of dim %d: no roster embeddings of that dim.",
                    qdim,
                )
                continue

            compatible_embeddings = [known_embeddings[i] for i in compatible]
            distances = self._backend.compare(compatible_embeddings, query_emb)
            for j, dist in enumerate(distances):
                if dist <= tol:
                    i = compatible[j]
                    fid = known_ids[i]
                    if fid in seen:
                        continue
                    seen.add(fid)
                    confidence = float(np.clip(1.0 - dist / tol, 0.0, 1.0))
                    matches.append(
                        FaceMatch(
                            face_id=fid,
                            name=known_names[i],
                            label=known_labels[i],
                            confidence=round(confidence, 3),
                        )
                    )

        matches.sort(key=lambda m: m.confidence, reverse=True)
        return RecognitionResult(
            matches=matches,
            face_count=len(query_embeddings),
            recognition_available=True,
        )


# ---------------------------------------------------------------------------
# Internal helpers
# ---------------------------------------------------------------------------


def _to_b64(image_bytes: bytes, content_type: str) -> str:
    """Return a data-URI base64 string for thumbnail storage."""
    b64 = base64.b64encode(image_bytes).decode("utf-8")
    return f"data:{content_type};base64,{b64}"


def _embedding_to_json(embedding: list[float] | None) -> str | None:
    """Serialise an embedding to a compact JSON string for SQLite storage."""
    if embedding is None:
        return None
    return json.dumps(embedding, separators=(",", ":"))
