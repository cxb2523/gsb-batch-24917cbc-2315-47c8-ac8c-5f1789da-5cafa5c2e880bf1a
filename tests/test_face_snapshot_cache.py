"""
Tests for snapshot face-comparison caching and roster/backend consistency.

Covers the requirements:
  * repeated analysis of the same snapshot URL reuses download + detection;
  * concurrent analyses coalesce into one download/detection (single-flight);
  * enrol / delete are reflected immediately even when the snapshot artefact
    is cached (matching always runs against the live roster);
  * switching face backends never reuses the old backend's artefacts/results
    and cross-dimensional roster embeddings are skipped safely;
  * download failure / non-image content yield a degraded result, never crash;
  * the cache is bounded (LRU + TTL) and coalesces concurrent producers.

A deterministic in-memory fake backend and a local threaded HTTP server are
used so the tests need no heavy face libraries or network access.
"""

from __future__ import annotations

import asyncio
import json
import struct
import sys
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any

import numpy as np
import pytest

from cctvql.core.database import Database
from cctvql.core.face_backends.base import BaseFaceBackend
from cctvql.core.face_registry import FaceRegistry
from cctvql.core.snapshot_cache import (
    BoundedTTLCache,
    SnapshotArtifact,
    SnapshotFaceCache,
    sniff_image_bytes,
)

# ---------------------------------------------------------------------------
# Deterministic fake face backend
# ---------------------------------------------------------------------------


class FakeFaceBackend(BaseFaceBackend):
    """
    Backend whose embeddings are exact vectors bound to image bytes.

    Same bytes → same embedding(s); distance is Euclidean or cosine so tests
    can assert precise hits and backend-space isolation.
    """

    def __init__(
        self,
        dim: int = 8,
        tolerance: float = 0.6,
        metric: str = "euclidean",
        delay: float = 0.0,
        available: bool = True,
    ) -> None:
        self.embedding_dim = dim
        self.tolerance = tolerance
        self.metric = metric
        self.delay = delay
        self._available = available
        self._vectors: dict[bytes, list[list[float]]] = {}
        self._lock = threading.Lock()
        self.detect_count = 0
        self.embed_count = 0
        self.compare_count = 0

    @property
    def available(self) -> bool:
        return self._available

    def bind(self, image_bytes: bytes, embeddings: list[list[float] | float]) -> None:
        """Bind one or more embeddings to the given image bytes."""
        if embeddings and isinstance(embeddings[0], (int, float)):
            embeddings = [embeddings]  # type: ignore[list-item]
        self._vectors[bytes(image_bytes)] = [list(map(float, vec)) for vec in embeddings]  # type: ignore[arg-type]

    def _lookup(self, image_bytes: bytes) -> list[list[float]]:
        return self._vectors.get(bytes(image_bytes), [])

    def embed_single(self, image_bytes: bytes) -> list[float]:
        with self._lock:
            self.embed_count += 1
        if self.delay:
            time.sleep(self.delay)
        vecs = self._lookup(image_bytes)
        if not vecs:
            raise ValueError("No face detected in the enrollment image.")
        if len(vecs) > 1:
            raise ValueError("More than one face in enrollment image.")
        return list(vecs[0])

    def detect_and_embed(self, image_bytes: bytes) -> list[list[float]]:
        with self._lock:
            self.detect_count += 1
        if self.delay:
            time.sleep(self.delay)
        return [list(v) for v in self._lookup(image_bytes)]

    def compare(
        self,
        known_embeddings: list[list[float]],
        query_embedding: list[float],
    ) -> list[float]:
        with self._lock:
            self.compare_count += 1
        query = np.asarray(query_embedding, dtype=float)
        known = np.asarray(known_embeddings, dtype=float)
        if self.metric == "cosine":
            if known.size == 0:
                return []
            kn = known / np.where(
                np.linalg.norm(known, axis=1, keepdims=True) == 0,
                1.0,
                np.linalg.norm(known, axis=1, keepdims=True),
            )
            qn = np.linalg.norm(query)
            q = query / (qn if qn else 1.0)
            return [float(1.0 - float(sim)) for sim in kn @ q]
        return [float(np.linalg.norm(k - query)) for k in known]


def one_hot(index: int, dim: int) -> list[float]:
    vec = [0.0] * dim
    vec[index] = 1.0
    return vec


def make_png(
    color: tuple[int, int, int] = (120, 130, 140),
    size: tuple[int, int] = (16, 16),
) -> bytes:
    """
    Encode a small valid solid-colour RGB PNG with the stdlib only.

    Distinct colours produce distinct byte strings (used as fake-backend
    keys), and the result passes both magic-byte sniffing and Pillow's
    decode/verify when Pillow is installed.
    """
    width, height = size
    row = b"\x00" + bytes(color) * width  # filter type 0 + RGB pixels
    raw = row * height

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    signature = b"\x89PNG\r\n\x1a\n"
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)  # 8-bit RGB
    return (
        signature
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(raw, 9))
        + chunk(b"IEND", b"")
    )


# ---------------------------------------------------------------------------
# Local threaded HTTP snapshot server
# ---------------------------------------------------------------------------


class _SnapshotHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        server: _SnapshotServer = self.server  # type: ignore[assignment]
        path = self.path.split("?", 1)[0]
        with server.counter_lock:
            server.hits[path] = server.hits.get(path, 0) + 1
        route = server.routes.get(path)
        if route is None:
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()
            return
        status, content_type, body = route
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command == "GET":
            self.wfile.write(body)

    def log_message(self, *args: Any) -> None:  # silence stderr noise
        pass


class _SnapshotServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), _SnapshotHandler)
        self.routes: dict[str, tuple[int, str, bytes]] = {}
        self.hits: dict[str, int] = {}
        self.counter_lock = threading.Lock()

    @property
    def base_url(self) -> str:
        return f"http://127.0.0.1:{self.server_address[1]}"


@pytest.fixture
def snapshot_server():
    server = _SnapshotServer()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield server
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


@pytest.fixture
async def face_db(tmp_path):
    db = Database(str(tmp_path / "face_test.db"))
    await db.connect()
    try:
        yield db
    finally:
        await db.disconnect()


def _add_image_route(
    server: _SnapshotServer,
    path: str,
    body: bytes,
    content_type: str = "image/png",
    status: int = 200,
) -> str:
    server.routes[path] = (status, content_type, body)
    return server.base_url + path


# ---------------------------------------------------------------------------
# Image validation unit checks
# ---------------------------------------------------------------------------


def test_sniff_image_accepts_real_png_and_rejects_html() -> None:
    png = make_png((1, 2, 3))
    ok, media, reason = sniff_image_bytes(png, "image/png")
    assert ok is True
    assert media == "image/png"
    assert reason == ""

    ok, _, reason = sniff_image_bytes(b"<html><body>login</body></html>", "text/html")
    assert ok is False
    assert "not a supported image" in reason

    ok, _, reason = sniff_image_bytes(b"\x89PNG\r\n\x1a\n" + b"truncated", "image/png")
    assert ok is False
    assert "corrupt or truncated" in reason


def test_sniff_accepts_png_by_magic_when_pillow_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    png = make_png((5, 6, 7))
    # Simulate an environment without Pillow: magic signatures still suffice.
    monkeypatch.setitem(sys.modules, "PIL", None)
    ok, media, reason = sniff_image_bytes(png, "image/png")
    assert ok is True
    assert media == "image/png"
    assert reason == ""


# ---------------------------------------------------------------------------
# Bounded cache unit checks
# ---------------------------------------------------------------------------


def test_bounded_ttl_lru_eviction_and_expiry() -> None:
    clock = [1000.0]
    cache = BoundedTTLCache(maxsize=3, ttl=10.0, clock=lambda: clock[0])
    for i in range(3):
        cache.set(f"k{i}", i)
    assert len(cache) == 3

    assert cache.get("k0") == 0  # touch k0 → most-recently-used
    cache.set("k3", 3)  # cap exceeded → evict LRU = k1
    assert cache.get("k1") is None
    assert cache.get("k0") == 0
    assert cache.get("k3") == 3
    assert cache.evictions == 1

    clock[0] += 11.0
    assert cache.get("k2") is None  # TTL expired
    assert cache.hits >= 3 and cache.misses >= 2


async def test_snapshot_cache_single_flight_coalesces() -> None:
    cache = SnapshotFaceCache(maxsize=8, ttl=100.0)
    calls = 0

    async def producer() -> SnapshotArtifact:
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.03)
        return SnapshotArtifact(
            url="u", backend_id="b", ok=True, query_embeddings=[[1.0, 0.0]], face_count=1
        )

    outcomes = await asyncio.gather(
        *[cache.get_or_analyze(url="u", backend_id="b", producer=producer) for _ in range(6)]
    )
    assert calls == 1  # producer ran once
    assert all(art.ok for art, _ in outcomes)
    assert cache.coalesced_requests == 5
    assert cache.stats()["coalesced"] == 5

    # A subsequent call is a plain cache hit.
    art, source = await cache.get_or_analyze(url="u", backend_id="b", producer=producer)
    assert source == "hit" and art.ok
    assert calls == 1


async def test_snapshot_cache_respects_maxsize() -> None:
    cache = SnapshotFaceCache(maxsize=2, ttl=1000.0)

    for i in range(5):

        async def producer(i: int = i) -> SnapshotArtifact:
            return SnapshotArtifact(
                url=f"u{i}", backend_id="b", ok=True, query_embeddings=[[float(i)]], face_count=1
            )

        await cache.get_or_analyze(url=f"u{i}", backend_id="b", producer=producer)
    assert len(cache) == 2
    assert cache.stats()["entries"] == 2
    assert cache.stats()["evictions"] >= 3


# ---------------------------------------------------------------------------
# Repeated analysis: reuse download + detection
# ---------------------------------------------------------------------------


async def test_repeated_analysis_reuses_download_and_detection(
    snapshot_server: _SnapshotServer, face_db: Database
) -> None:
    png = make_png((10, 20, 30))
    alice_vec = one_hot(0, 8)
    backend = FakeFaceBackend(dim=8, delay=0.02)
    backend.bind(png, alice_vec)
    alice_enroll = make_png((1, 1, 1))
    backend.bind(alice_enroll, alice_vec)

    registry = FaceRegistry(face_db, backend)
    await registry.load_cache()
    await registry.enroll("Alice", alice_enroll, label="staff")

    url = _add_image_route(snapshot_server, "/snap/alice.png", png)

    first = await registry.recognise_url(url)
    assert [m.name for m in first.matches] == ["Alice"]
    assert first.cache_source == "miss"
    assert first.cache_hit is False
    assert first.degraded is False

    second = await registry.recognise_url(url)
    assert [m.name for m in second.matches] == ["Alice"]
    assert second.cache_source == "hit"
    assert second.cache_hit is True

    # Exactly one HTTP download and one detection for two analyses.
    assert snapshot_server.hits["/snap/alice.png"] == 1
    assert backend.detect_count == 1
    assert registry.cache_stats()["hits"] >= 1


# ---------------------------------------------------------------------------
# Concurrency: one download/detect for many simultaneous callers
# ---------------------------------------------------------------------------


async def test_concurrent_same_snapshot_is_single_flight(
    snapshot_server: _SnapshotServer, face_db: Database
) -> None:
    png = make_png((40, 50, 60))
    alice_vec = one_hot(0, 8)
    backend = FakeFaceBackend(dim=8, delay=0.05)
    backend.bind(png, alice_vec)
    alice_enroll = make_png((2, 2, 2))
    backend.bind(alice_enroll, alice_vec)

    registry = FaceRegistry(face_db, backend)
    await registry.load_cache()
    await registry.enroll("Alice", alice_enroll)

    url = _add_image_route(snapshot_server, "/snap/concurrent.png", png)

    results = await asyncio.gather(*[registry.recognise_url(url) for _ in range(12)])

    assert len(results) == 12
    for result in results:
        assert not result.degraded
        assert [m.name for m in result.matches] == ["Alice"]
        assert result.matches[0].confidence == 1.0

    assert snapshot_server.hits["/snap/concurrent.png"] == 1
    assert backend.detect_count == 1
    stats = registry.cache_stats()
    assert stats["coalesced"] == 11
    assert stats["inflight"] == 0


# ---------------------------------------------------------------------------
# Roster changes must be reflected immediately (snapshot artefact reused)
# ---------------------------------------------------------------------------


async def test_enroll_and_delete_reflected_immediately_with_cached_snapshot(
    snapshot_server: _SnapshotServer, face_db: Database
) -> None:
    both_png = make_png((70, 80, 90))
    alice_vec = one_hot(0, 8)
    bob_vec = one_hot(1, 8)
    backend = FakeFaceBackend(dim=8)
    # The snapshot contains two faces; the fake returns both embeddings.
    backend.bind(both_png, [alice_vec, bob_vec])

    alice_enroll = make_png((11, 11, 11))
    bob_enroll = make_png((22, 22, 22))
    backend.bind(alice_enroll, alice_vec)
    backend.bind(bob_enroll, bob_vec)

    registry = FaceRegistry(face_db, backend)
    await registry.load_cache()
    alice = await registry.enroll("Alice", alice_enroll, label="resident")

    url = _add_image_route(snapshot_server, "/snap/both.png", both_png)

    # Before Bob is enrolled: only Alice can be reported.
    result = await registry.recognise_url(url)
    assert [m.name for m in result.matches] == ["Alice"]
    assert backend.detect_count == 1

    # Enrol Bob → the very next analysis must include him, WITHOUT
    # re-downloading or re-detecting the cached snapshot.
    bob = await registry.enroll("Bob", bob_enroll, label="visitor")
    result = await registry.recognise_url(url)
    assert sorted(m.name for m in result.matches) == ["Alice", "Bob"]
    assert backend.detect_count == 1
    assert snapshot_server.hits["/snap/both.png"] == 1

    # Delete Alice → she must never be reported again; Bob remains.
    assert await registry.delete_enrollment(alice.face_id) is True
    result = await registry.recognise_url(url)
    assert [m.name for m in result.matches] == ["Bob"]
    assert all(m.face_id != alice.face_id for m in result.matches)
    assert backend.detect_count == 1
    assert result.cache_hit is True

    # Deleting again is a no-op False; Bob still hits.
    assert await registry.delete_enrollment(alice.face_id) is False
    result = await registry.recognise_url(url)
    assert [m.name for m in result.matches] == ["Bob"]

    # Bob's record really is gone from the live roster.
    assert registry._cache.get(bob.face_id) is not None


# ---------------------------------------------------------------------------
# Backend switching: cache/result isolation + safe cross-space handling
# ---------------------------------------------------------------------------


async def test_backend_switch_isolates_cache_and_embedding_spaces(
    snapshot_server: _SnapshotServer, face_db: Database
) -> None:
    snap_png = make_png((90, 91, 92))
    alice8 = one_hot(0, 8)

    backend_a = FakeFaceBackend(dim=8, metric="euclidean", tolerance=0.6)
    backend_a.bind(snap_png, alice8)
    alice_enroll_a = make_png((3, 3, 3))
    backend_a.bind(alice_enroll_a, alice8)

    registry = FaceRegistry(face_db, backend_a)
    await registry.load_cache()
    await registry.enroll("Alice", alice_enroll_a)

    url = _add_image_route(snapshot_server, "/snap/switch.png", snap_png)

    first = await registry.recognise_url(url)
    assert [m.name for m in first.matches] == ["Alice"]
    assert backend_a.detect_count == 1

    # Switch to a different space: 16-d cosine with a different threshold.
    backend_b = FakeFaceBackend(dim=16, metric="cosine", tolerance=0.4)
    alice16 = [1.0] + [0.0] * 15
    backend_b.bind(snap_png, alice16)
    alice_enroll_b = make_png((4, 4, 4))
    backend_b.bind(alice_enroll_b, alice16)

    previous_id = registry.set_backend(backend_b)
    assert previous_id == "FakeFaceBackend:euclidean:dim=8"
    assert registry.backend.backend_id == "FakeFaceBackend:cosine:dim=16"
    assert registry.cache_stats()["entries"] == 0  # cache cleared on switch

    switched = await registry.recognise_url(url)
    # The old backend's result/embedding must not be reused: fresh detection
    # under B, and A's 8-d roster vector is excluded as a different space.
    assert switched.cache_source == "miss"
    assert switched.matches == []
    assert switched.degraded is False
    assert "different face backend" in switched.message
    assert backend_b.detect_count == 1
    assert backend_a.detect_count == 1

    # Enrol the same person under the new backend → immediate correct hit.
    await registry.enroll("Alice", alice_enroll_b)
    hit = await registry.recognise_url(url)
    assert [m.name for m in hit.matches] == ["Alice"]
    assert backend_b.detect_count == 1  # B artefact reused on repeat


async def test_legacy_cross_dimension_embedding_is_skipped_not_crashed(
    snapshot_server: _SnapshotServer, face_db: Database
) -> None:
    # A roster row written by an older/different backend: 8-d plain JSON.
    await face_db.save_face_enrollment(
        face_id="legacy-old",
        name="Legacy",
        label="",
        image_b64="data:image/png;base64,xxxx",
        embedding=json.dumps([0.1] * 8),
        created_at="2026-01-01T00:00:00",
    )

    backend = FakeFaceBackend(dim=16, metric="cosine", tolerance=0.4)
    snap_png = make_png((9, 9, 9))
    backend.bind(snap_png, [1.0] + [0.0] * 15)

    registry = FaceRegistry(face_db, backend)
    await registry.load_cache()
    url = _add_image_route(snapshot_server, "/snap/legacy.png", snap_png)

    # Must not raise / broadcast-error despite the dimension mismatch.
    result = await registry.recognise_url(url)
    assert result.matches == []
    assert result.degraded is False


# ---------------------------------------------------------------------------
# Degraded outcomes: download failure and non-image content
# ---------------------------------------------------------------------------


async def test_download_failure_and_non_image_return_degraded(
    snapshot_server: _SnapshotServer, face_db: Database
) -> None:
    registry = FaceRegistry(face_db, FakeFaceBackend(dim=8))

    fail_url = _add_image_route(
        snapshot_server, "/fail", b"boom", content_type="text/plain", status=500
    )
    bad_url = _add_image_route(
        snapshot_server,
        "/notimage",
        b"<html><body>not a picture</body></html>",
        content_type="text/html",
    )

    failed = await registry.recognise_url(fail_url)
    assert failed.degraded is True
    assert failed.matches == []
    assert "Could not download snapshot" in failed.message

    not_image = await registry.recognise_url(bad_url)
    assert not_image.degraded is True
    assert not_image.matches == []
    assert "not a usable image" in not_image.message
    assert registry.snapshot_cache.stats()["misses"] >= 2


async def test_concurrent_failures_all_get_complete_degraded_result(
    snapshot_server: _SnapshotServer, face_db: Database
) -> None:
    registry = FaceRegistry(face_db, FakeFaceBackend(dim=8))
    fail_url = _add_image_route(
        snapshot_server,
        "/fail-concurrent",
        b"internal error",
        content_type="text/plain",
        status=503,
    )

    results = await asyncio.gather(*[registry.recognise_url(fail_url) for _ in range(8)])
    assert len(results) == 8
    for result in results:
        assert result.degraded is True
        assert result.matches == []
        assert result.message and "Could not download" in result.message

    # Single shared attempt despite 8 concurrent callers.
    assert snapshot_server.hits["/fail-concurrent"] == 1
    assert registry.cache_stats()["coalesced"] == 7


async def test_unavailable_backend_returns_degraded_without_network(face_db: Database) -> None:
    registry = FaceRegistry(face_db, FakeFaceBackend(available=False))
    result = await registry.recognise_url("http://127.0.0.1:1/should-not-be-fetched.png")
    assert result.recognition_available is False
    assert result.degraded is True
    assert "not available" in result.message


async def test_backend_attribute_setter_clears_cache_and_isolates(
    snapshot_server: _SnapshotServer, face_db: Database
) -> None:
    backend_a = FakeFaceBackend(dim=8)
    vec8 = one_hot(0, 8)
    png = make_png((31, 32, 33))
    backend_a.bind(png, vec8)
    enroll_png = make_png((33, 34, 35))
    backend_a.bind(enroll_png, vec8)

    registry = FaceRegistry(face_db, backend_a)
    await registry.load_cache()
    await registry.enroll("A", enroll_png)
    url = _add_image_route(snapshot_server, "/snap/setter.png", png)
    await registry.recognise_url(url)
    assert registry.cache_stats()["entries"] == 1

    backend_b = FakeFaceBackend(dim=16, metric="cosine", tolerance=0.4)
    # Attribute assignment must behave like set_backend(): swap + clear.
    registry.backend = backend_b
    assert registry.backend is backend_b
    assert registry.cache_stats()["entries"] == 0
    assert registry.roster_revision >= 2


async def test_force_refresh_reruns_pipeline(
    snapshot_server: _SnapshotServer, face_db: Database
) -> None:
    png = make_png((5, 6, 7))
    vec = one_hot(0, 4)
    backend = FakeFaceBackend(dim=4)
    backend.bind(png, vec)
    enroll_png = make_png((8, 8, 8))
    backend.bind(enroll_png, vec)
    registry = FaceRegistry(face_db, backend)
    await registry.load_cache()
    await registry.enroll("A", enroll_png)
    url = _add_image_route(snapshot_server, "/snap/refresh.png", png)

    await registry.recognise_url(url)
    assert backend.detect_count == 1
    refreshed = await registry.recognise_url(url, force_refresh=True)
    assert refreshed.cache_source == "miss"
    assert backend.detect_count == 2
    assert snapshot_server.hits["/snap/refresh.png"] == 2


# ---------------------------------------------------------------------------
# End-to-end through the FastAPI event-summary endpoint
# ---------------------------------------------------------------------------


async def test_event_summary_endpoint_surfaces_hits_cache_and_degradation(
    snapshot_server: _SnapshotServer, face_db: Database
) -> None:
    from unittest.mock import MagicMock

    import httpx

    import cctvql.interfaces.rest_api as api_module
    from cctvql.adapters.base import AdapterRegistry
    from cctvql.adapters.demo import _EVENTS, DemoAdapter
    from cctvql.llm.base import LLMRegistry

    # Wire a demo adapter + a vision-disabled mock LLM (summary text path is
    # irrelevant to face behaviour; no network/LLM calls are made).
    AdapterRegistry._adapters = {}
    AdapterRegistry._active = None
    adapter = DemoAdapter()
    AdapterRegistry.register(adapter)
    AdapterRegistry.set_active("demo")

    mock_llm = MagicMock()
    mock_llm.name = "mock-no-vision"
    mock_llm.supports_vision = False
    LLMRegistry._backends = {}
    LLMRegistry._active = None
    LLMRegistry.register(mock_llm)
    LLMRegistry.set_active("mock-no-vision")

    png = make_png((100, 101, 102))
    alice_vec = one_hot(0, 8)
    backend = FakeFaceBackend(dim=8)
    backend.bind(png, alice_vec)
    enroll_png = make_png((12, 12, 12))
    backend.bind(enroll_png, alice_vec)

    registry = FaceRegistry(face_db, backend)
    await registry.load_cache()
    await registry.enroll("Alice", enroll_png)

    hit_url = _add_image_route(snapshot_server, "/api/snap/evt_001.png", png)
    bad_url = _add_image_route(
        snapshot_server,
        "/api/snap/evt_002.png",
        b"<html>not an image</html>",
        "text/html",
    )

    evt1 = next(e for e in _EVENTS if e.id == "evt_001")
    evt2 = next(e for e in _EVENTS if e.id == "evt_002")
    orig_url1, orig_url2 = evt1.snapshot_url, evt2.snapshot_url
    evt1.snapshot_url = hit_url
    evt2.snapshot_url = bad_url

    saved_registry = api_module._face_registry
    api_module._face_registry = registry
    try:
        transport = httpx.ASGITransport(app=api_module.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as client:
            resp = await client.get("/events/evt_001/summary")
            assert resp.status_code == 200, resp.text
            data = resp.json()
            assert [f["name"] for f in data["faces"]] == ["Alice"]
            assert data["face_cache_hit"] is False
            assert data["face_degraded"] is False

            # Second summary for the same event reuses the snapshot analysis.
            resp2 = await client.get("/events/evt_001/summary")
            d2 = resp2.json()
            assert resp2.status_code == 200
            assert [f["name"] for f in d2["faces"]] == ["Alice"]
            assert d2["face_cache_hit"] is True

            # Non-image snapshot → 200 with an understandable degradation.
            bad_resp = await client.get("/events/evt_002/summary")
            assert bad_resp.status_code == 200, bad_resp.text
            bad_data = bad_resp.json()
            assert bad_data["faces"] == []
            assert bad_data["face_degraded"] is True
            assert "not a usable image" in (bad_data["face_message"] or "")
    finally:
        evt1.snapshot_url = orig_url1
        evt2.snapshot_url = orig_url2
        api_module._face_registry = saved_registry
        AdapterRegistry._adapters = {}
        AdapterRegistry._active = None
        LLMRegistry._backends = {}
        LLMRegistry._active = None
