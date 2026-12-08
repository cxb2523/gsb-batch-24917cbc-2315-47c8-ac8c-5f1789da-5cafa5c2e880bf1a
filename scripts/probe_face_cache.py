#!/usr/bin/env python3
"""
Multi-round local probe for snapshot face-comparison caching.

Runs entirely on this machine: a threaded HTTP server serves deterministic
PNG snapshots, and two instrumented fake face backends (8-d Euclidean and
16-d cosine) stand in for the real dlib / DeepFace backends so download and
detection costs can be counted and timed without installing heavy ML libs.

Rounds
------
1. Repeated analysis of the same snapshot URL  -> reuse (1 download / 1 detect)
2. Concurrent analysis of the same URL x10      -> single-flight coalescing
3. Enrol / delete a person then re-analyse     -> live roster, cached snapshot
4. Switch backend A -> B then re-analyse        -> cache/result isolation
5. Download failure / non-image content         -> understandable degradation
6. Cache bound under 2000 distinct URLs         -> bounded entries + RSS

Usage:
    python scripts/probe_face_cache.py
"""

from __future__ import annotations

import asyncio
import os
import struct
import sys
import tempfile
import threading
import time
import zlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

# Make the repo importable regardless of the current working directory.
REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT))

import numpy as np  # noqa: E402

from cctvql.core.database import Database  # noqa: E402
from cctvql.core.face_backends.base import BaseFaceBackend  # noqa: E402
from cctvql.core.face_registry import FaceRegistry  # noqa: E402
from cctvql.core.snapshot_cache import SnapshotArtifact, SnapshotFaceCache  # noqa: E402

try:
    import psutil  # noqa: E402

    def rss_mb() -> float:
        return psutil.Process(os.getpid()).memory_info().rss / (1024 * 1024)
except Exception:  # noqa: BLE001 — psutil is present in the probe env, keep a fallback
    import ctypes  # noqa: E402

    class _PROCESS_MEMORY_COUNTERS(ctypes.Structure):
        _fields_ = [
            ("cb", ctypes.c_ulong),
            ("PageFaultCount", ctypes.c_ulong),
            ("PeakWorkingSetSize", ctypes.c_size_t),
            ("WorkingSetSize", ctypes.c_size_t),
            ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPagedPoolUsage", ctypes.c_size_t),
            ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
            ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
            ("PagefileUsage", ctypes.c_size_t),
            ("PeakPagefileUsage", ctypes.c_size_t),
        ]

    def rss_mb() -> float:
        counters = _PROCESS_MEMORY_COUNTERS()
        counters.cb = ctypes.sizeof(counters)
        ctypes.windll.psapi.GetProcessMemoryInfo(
            ctypes.windll.kernel32.GetCurrentProcess(), ctypes.byref(counters), counters.cb
        )
        return counters.WorkingSetSize / (1024 * 1024)


# ---------------------------------------------------------------------------
# Instrumented fake backend
# ---------------------------------------------------------------------------


class ProbeBackend(BaseFaceBackend):
    """Deterministic backend: image bytes bind to exact embedding vectors."""

    def __init__(
        self, name: str, dim: int, metric: str, tolerance: float, detect_delay: float = 0.08
    ) -> None:
        self._probe_name = name
        self.embedding_dim = dim
        self.metric = metric
        self.tolerance = tolerance
        self.detect_delay = detect_delay
        self._vectors: dict[bytes, list[list[float]]] = {}
        self.detect_calls = 0
        self.embed_calls = 0
        self.compare_calls = 0
        self._lock = threading.Lock()

    @property
    def available(self) -> bool:
        return True

    def bind(self, data: bytes, vectors: list[list[float]] | list[float]) -> None:
        # Accept either a single flat vector or a list of face vectors.
        if vectors and isinstance(vectors[0], (int, float)):
            vectors = [vectors]  # type: ignore[assignment]
        self._vectors[bytes(data)] = [list(map(float, v)) for v in vectors]  # type: ignore[arg-type]

    def embed_single(self, image_bytes: bytes) -> list[float]:
        with self._lock:
            self.embed_calls += 1
        vecs = self._vectors.get(bytes(image_bytes), [])
        if not vecs:
            raise ValueError("no face bound to enrollment image")
        return list(vecs[0])

    def detect_and_embed(self, image_bytes: bytes) -> list[list[float]]:
        with self._lock:
            self.detect_calls += 1
        time.sleep(self.detect_delay)  # simulate heavy detection cost
        return [list(v) for v in self._vectors.get(bytes(image_bytes), [])]

    def compare(self, known_embeddings, query_embedding):
        with self._lock:
            self.compare_calls += 1
        q = np.asarray(query_embedding, dtype=float)
        known = np.asarray(known_embeddings, dtype=float)
        if self.metric == "cosine":
            norms = np.linalg.norm(known, axis=1, keepdims=True)
            kn = known / np.clip(norms, 1e-12, None)
            qn = np.linalg.norm(q)
            q = q / (qn if qn else 1.0)
            return [float(1.0 - float(s)) for s in kn @ q]
        return [float(np.linalg.norm(k - q)) for k in known]


def one_hot(index: int, dim: int) -> list[float]:
    vec = [0.0] * dim
    vec[index] = 1.0
    return vec


def png_bytes(color: tuple[int, int, int], size: tuple[int, int] = (32, 32)) -> bytes:
    """Encode a valid solid-colour RGB PNG with the stdlib only."""
    width, height = size
    row = b"\x00" + bytes(color) * width

    def chunk(tag: bytes, data: bytes) -> bytes:
        return (
            struct.pack(">I", len(data))
            + tag
            + data
            + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)
        )

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 2, 0, 0, 0)
    return (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(row * height, 9))
        + chunk(b"IEND", b"")
    )


# ---------------------------------------------------------------------------
# Local snapshot HTTP server with counters and optional latency
# ---------------------------------------------------------------------------


class ProbeHandler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        server: ProbeServer = self.server  # type: ignore[assignment]
        path = self.path.split("?", 1)[0]
        with server.lock:
            server.hits[path] = server.hits.get(path, 0) + 1
        route = server.routes.get(path)
        if route is None:
            body = b"not found"
            self.send_response(404)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        status, ctype, body, delay = route
        if delay:
            time.sleep(delay)
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: Any) -> None:  # silence access logs
        pass


class ProbeServer(ThreadingHTTPServer):
    daemon_threads = True
    allow_reuse_address = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), ProbeHandler)
        self.routes: dict[str, tuple[int, str, bytes, float]] = {}
        self.hits: dict[str, int] = {}
        self.lock = threading.Lock()

    def add(
        self,
        path: str,
        body: bytes,
        ctype: str = "image/png",
        status: int = 200,
        delay: float = 0.0,
    ) -> str:
        self.routes[path] = (status, ctype, body, delay)
        return f"http://127.0.0.1:{self.server_address[1]}{path}"


# ---------------------------------------------------------------------------
# Reporting helpers
# ---------------------------------------------------------------------------

CHECKS: list[tuple[str, bool, str]] = []


def check(name: str, ok: bool, detail: str = "") -> None:
    CHECKS.append((name, bool(ok), detail))
    print(f"    [{'PASS' if ok else 'FAIL'}] {name}" + (f" — {detail}" if detail else ""))


def section(title: str) -> None:
    print("\n" + "=" * 84)
    print(title)
    print("=" * 84)


def fmt_result(r) -> str:
    names = ", ".join(f"{m.name}({m.confidence})" for m in r.matches) or "(no hits)"
    reuse = f"reuse={r.cache_source}" if r.cache_source else "no-cache"
    flags = [reuse]
    if r.degraded:
        flags.append("DEGRADED")
    text = f"hits=[{names}] {' '.join(flags)}"
    if r.message:
        text += f" msg={r.message[:100]!r}"
    return text


async def timed(coro):
    start = time.perf_counter()
    out = await coro
    return out, (time.perf_counter() - start) * 1000.0


# ---------------------------------------------------------------------------
# Main probe
# ---------------------------------------------------------------------------


async def main() -> int:
    rss_start = rss_mb()
    print(f"cctvQL face-cache probe — Python {sys.version.split()[0]}")
    print(f"process RSS at start: {rss_start:.1f} MB")

    server = ProbeServer()
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()

    workdir = Path(tempfile.mkdtemp(prefix="cctvql_face_probe_"))
    db = Database(str(workdir / "probe.db"))
    await db.connect()

    # Deterministic images and embedding vectors.
    group_png = png_bytes((10, 20, 30))  # Alice + Bob in one snapshot
    alice_only_png = png_bytes((11, 21, 31))
    roster_png = png_bytes((70, 80, 90))  # Alice + Carol
    concurrent_png = png_bytes((40, 50, 60))  # Alice only
    alice_enroll_a = png_bytes((1, 2, 3))
    bob_enroll_a = png_bytes((4, 5, 6))
    carol_enroll_a = png_bytes((7, 8, 9))
    alice_enroll_b = png_bytes((101, 102, 103))
    bob_enroll_b = png_bytes((104, 105, 106))

    backend_a = ProbeBackend(
        "fake-dlib-A", dim=8, metric="euclidean", tolerance=0.6, detect_delay=0.08
    )
    alice8, bob8, carol8 = one_hot(0, 8), one_hot(1, 8), one_hot(2, 8)
    backend_a.bind(group_png, [alice8, bob8])
    backend_a.bind(alice_only_png, [alice8])
    backend_a.bind(roster_png, [alice8, carol8])
    backend_a.bind(concurrent_png, [alice8])
    backend_a.bind(alice_enroll_a, alice8)
    backend_a.bind(bob_enroll_a, bob8)
    backend_a.bind(carol_enroll_a, carol8)

    registry = FaceRegistry(db, backend_a)
    await registry.load_cache()
    await registry.enroll("Alice", alice_enroll_a, label="employee")
    await registry.enroll("Bob", bob_enroll_a, label="resident")

    group_url = server.add("/snap/group.png", group_png, delay=0.03)
    alice_url = server.add("/snap/alice.png", alice_only_png, delay=0.03)
    roster_url = server.add("/snap/roster.png", roster_png, delay=0.03)
    concurrent_url = server.add("/snap/concurrent.png", concurrent_png, delay=0.05)
    fail_url = server.add("/snap/fail.png", b"internal error", ctype="text/plain", status=500)
    html_url = server.add("/snap/html.png", b"<html>login page</html>", ctype="text/html")

    try:
        # --------------------------------------------------------------
        # Round 1 — repeated sequential analysis
        # --------------------------------------------------------------
        section("ROUND 1 · 连续重复分析同一快照 (same group URL x3, backend A)")
        group_results = []
        timings = []
        for i in range(3):
            result, ms = await timed(registry.recognise_url(group_url))
            group_results.append(result)
            timings.append(ms)
            print(f"  call {i + 1}: {ms:8.1f} ms  {fmt_result(result)}")

        alice_first, ms_a1 = await timed(registry.recognise_url(alice_url))
        alice_second, ms_a2 = await timed(registry.recognise_url(alice_url))
        print(
            f"  alice-only: first {ms_a1:.1f} ms ({alice_first.cache_source})"
            f" -> repeat {ms_a2:.1f} ms ({alice_second.cache_source})"
        )
        print(
            f"  counters: group downloads={server.hits.get('/snap/group.png', 0)}, "
            f"alice downloads={server.hits.get('/snap/alice.png', 0)}, "
            f"A detects={backend_a.detect_calls}, A compares={backend_a.compare_calls}"
        )
        print(f"  cache stats: {registry.cache_stats()}")

        check(
            "R1 首次分析命中 Alice+Bob",
            sorted(m.name for m in group_results[0].matches) == ["Alice", "Bob"]
            and group_results[0].cache_source == "miss",
            fmt_result(group_results[0]),
        )
        check(
            "R1 第 2/3 次为缓存命中且名单不变",
            all(
                r.cache_source == "hit" and sorted(m.name for m in r.matches) == ["Alice", "Bob"]
                for r in group_results[1:]
            ),
            f"sources={[r.cache_source for r in group_results]}",
        )
        check(
            "R1 同一地址只下载 1 次",
            server.hits.get("/snap/group.png", 0) == 1,
            f"downloads={server.hits.get('/snap/group.png', 0)}",
        )
        check(
            "R1 同一地址只检测 1 次 (group)",
            backend_a.detect_calls == 2,
            f"total A detects={backend_a.detect_calls} (group=1 + alice=1)",
        )
        check(
            "R1 重复调用耗时显著下降",
            timings[1] < timings[0] * 0.5 and ms_a2 < ms_a1 * 0.5,
            f"group {timings[0]:.1f}->{timings[1]:.1f} ms; alice {ms_a1:.1f}->{ms_a2:.1f} ms",
        )

        # --------------------------------------------------------------
        # Round 2 — concurrency
        # --------------------------------------------------------------
        section("ROUND 2 · 并发 10 次分析同一快照 (single-flight)")
        n = 10
        t0 = time.perf_counter()
        results = await asyncio.gather(*[registry.recognise_url(concurrent_url) for _ in range(n)])
        wall_ms = (time.perf_counter() - t0) * 1000
        sources: dict[str, int] = {}
        for i, r in enumerate(results):
            sources[r.cache_source] = sources.get(r.cache_source, 0) + 1
            print(f"  concurrent #{i + 1:2d}: {fmt_result(r)}")
        stats = registry.cache_stats()
        print(
            f"  wall time for {n} concurrent calls: {wall_ms:.1f} ms "
            f"(single detect delay is 80 ms + 50 ms server delay)"
        )
        print(
            f"  sources={sources}; concurrent downloads="
            f"{server.hits.get('/snap/concurrent.png', 0)}; A detects={backend_a.detect_calls}"
        )
        print(f"  cache stats: {stats}")

        check(
            "R2 10 个并发请求全部拿到完整一致结果 (Alice)",
            all(not r.degraded and [m.name for m in r.matches] == ["Alice"] for r in results),
        )
        check(
            "R2 并发只触发 1 次下载",
            server.hits.get("/snap/concurrent.png", 0) == 1,
            f"downloads={server.hits.get('/snap/concurrent.png', 0)}",
        )
        check(
            "R2 并发只触发 1 次检测",
            backend_a.detect_calls == 3,
            f"total A detects={backend_a.detect_calls} (prior 2 + concurrent 1)",
        )
        check(
            "R2 恰好 9 个调用合并到在途任务",
            sources.get("coalesced") == 9 and stats["coalesced"] == 9,
            f"sources={sources}, coalesced={stats['coalesced']}",
        )
        check("R2 并发结束后无残留在途任务", stats["inflight"] == 0)

        # --------------------------------------------------------------
        # Round 3 — enroll / delete reflected immediately
        # --------------------------------------------------------------
        section("ROUND 3 · 登记 Carol 后再分析、删除 Alice 后再分析")
        before, ms_before = await timed(registry.recognise_url(roster_url))
        detect_after_first_roster = backend_a.detect_calls
        print(f"  登记 Carol 前: {ms_before:7.1f} ms  {fmt_result(before)}")
        check(
            "R3 登记前快照含 Alice+Carol 但只报已登记的 Alice",
            [m.name for m in before.matches] == ["Alice"],
            f"names={[m.name for m in before.matches]}",
        )

        await registry.enroll("Carol", carol_enroll_a, label="contractor")
        after_enroll, ms_enroll = await timed(registry.recognise_url(roster_url))
        print(f"  登记 Carol 后: {ms_enroll:7.1f} ms  {fmt_result(after_enroll)}")
        print(
            f"  detect calls around roster URL: {detect_after_first_roster} -> "
            f"{backend_a.detect_calls} (cached artefact reused)"
        )
        check(
            "R3 新登记的 Carol 立刻命中 (不漏)",
            sorted(m.name for m in after_enroll.matches) == ["Alice", "Carol"],
            f"names={sorted(m.name for m in after_enroll.matches)}",
        )
        check(
            "R3 登记后未重新下载/检测快照",
            backend_a.detect_calls == detect_after_first_roster
            and server.hits.get("/snap/roster.png", 0) == 1,
        )

        alice_id = next(fid for fid, (name, _, _) in registry._cache.items() if name == "Alice")
        deleted = await registry.delete_enrollment(alice_id)
        after_delete, ms_delete = await timed(registry.recognise_url(roster_url))
        print(f"  删除 Alice 后: {ms_delete:7.1f} ms  {fmt_result(after_delete)}")
        check("R3 删除接口返回 True", deleted is True)
        check(
            "R3 已删除的 Alice 不再被报出",
            all(m.name != "Alice" and m.face_id != alice_id for m in after_delete.matches),
            f"names={[m.name for m in after_delete.matches]}",
        )
        check(
            "R3 删除后 Carol 仍然命中",
            [m.name for m in after_delete.matches] == ["Carol"],
            f"names={[m.name for m in after_delete.matches]}",
        )
        check(
            "R3 删除后依旧复用快照检测 (无重检测)",
            backend_a.detect_calls == detect_after_first_roster,
        )

        # --------------------------------------------------------------
        # Round 4 — backend switch
        # --------------------------------------------------------------
        section("ROUND 4 · 切换后端 A(8d euclidean) -> B(16d cosine)")
        backend_b = ProbeBackend(
            "fake-deepface-B", dim=16, metric="cosine", tolerance=0.4, detect_delay=0.08
        )
        alice16, bob16 = one_hot(0, 16), one_hot(1, 16)
        backend_b.bind(group_png, [alice16, bob16])
        backend_b.bind(alice_enroll_b, alice16)
        backend_b.bind(bob_enroll_b, bob16)

        a_detect_at_switch = backend_a.detect_calls
        old_id = registry.set_backend(backend_b)
        print(f"  switched: {old_id}  =>  {registry.backend.backend_id}")
        print(f"  cache stats immediately after switch: {registry.cache_stats()}")
        check("R4 切换后端清空旧快照缓存", registry.cache_stats()["entries"] == 0)

        switched, ms_sw = await timed(registry.recognise_url(group_url))
        print(f"  切换后首次分析 (名册仍是 A 空间向量): {ms_sw:7.1f} ms  {fmt_result(switched)}")
        check("R4 新后端未沿用旧后端比对结果 (source=miss)", switched.cache_source == "miss")
        check(
            "R4 旧空间向量被安全跳过, 不产生错误命中",
            switched.matches == [] and "different face backend" in switched.message,
            switched.message[:110],
        )
        check("R4 新后端独立重新检测 1 次", backend_b.detect_calls == 1)
        check("R4 旧后端检测计数不再增长", backend_a.detect_calls == a_detect_at_switch)

        await registry.enroll("Alice", alice_enroll_b)
        await registry.enroll("Bob", bob_enroll_b)
        b_hit, ms_b = await timed(registry.recognise_url(group_url))
        b_repeat, ms_b2 = await timed(registry.recognise_url(group_url))
        print(f"  B 重新登记 Alice/Bob 后首次: {ms_b:7.1f} ms  {fmt_result(b_hit)}")
        print(f"  B 重复分析:                {ms_b2:7.1f} ms  {fmt_result(b_repeat)}")
        check(
            "R4 新后端登记后正确命中 Alice+Bob",
            sorted(m.name for m in b_hit.matches) == ["Alice", "Bob"],
            f"names={sorted(m.name for m in b_hit.matches)}",
        )
        check(
            "R4 B 重复分析命中缓存且检测仍为 1 次",
            b_repeat.cache_source == "hit" and backend_b.detect_calls == 1,
            f"B detects={backend_b.detect_calls}",
        )
        check(
            "R4 缓存键随后端隔离 (A/B 各自计数)",
            backend_a.detect_calls == a_detect_at_switch and backend_b.detect_calls == 1,
        )

        # --------------------------------------------------------------
        # Round 5 — degradation
        # --------------------------------------------------------------
        section("ROUND 5 · 快照下载失败 / 内容不是图片")
        fail_result, ms_f = await timed(registry.recognise_url(fail_url))
        print(f"  HTTP 500 URL ({ms_f:.1f} ms): {fmt_result(fail_result)}")
        check(
            "R5 下载失败给出降级结果且不崩溃",
            fail_result.degraded
            and fail_result.matches == []
            and "Could not download" in fail_result.message,
        )

        html_result, ms_h = await timed(registry.recognise_url(html_url))
        print(f"  HTML 伪装成图片的 URL ({ms_h:.1f} ms): {fmt_result(html_result)}")
        check(
            "R5 非图片内容给出可理解降级",
            html_result.degraded and "not a usable image" in html_result.message,
        )

        fail_conc_url = server.add("/snap/fail-conc.png", b"err", ctype="text/plain", status=503)
        conc_fails = await asyncio.gather(
            *[registry.recognise_url(fail_conc_url) for _ in range(6)]
        )
        check(
            "R5 并发失败时每个请求都拿到完整降级结果",
            all(r.degraded and r.message and r.matches == [] for r in conc_fails),
        )
        check(
            "R5 并发失败只共享 1 次下载尝试",
            server.hits.get("/snap/fail-conc.png", 0) == 1,
            f"downloads={server.hits.get('/snap/fail-conc.png', 0)}",
        )

        # --------------------------------------------------------------
        # Round 6 — cache bound + memory
        # --------------------------------------------------------------
        section("ROUND 6 · 缓存上限与内存 (2000 个不同快照 URL, maxsize=64)")
        bounded = SnapshotFaceCache(maxsize=64, ttl=600.0)

        async def produce_bounded(i: int) -> SnapshotArtifact:
            return SnapshotArtifact(
                url=f"http://snap/{i}.jpg",
                backend_id="probe:cosine:dim=16",
                ok=True,
                query_embeddings=[one_hot(i % 16, 16)],
                face_count=1,
            )

        t_mem = time.perf_counter()
        for i in range(2000):
            artifact, source = await bounded.get_or_analyze(
                url=f"http://snap/{i}.jpg",
                backend_id="probe:cosine:dim=16",
                producer=lambda i=i: produce_bounded(i),
            )
            assert artifact.ok and source == "miss"
        loop_ms = (time.perf_counter() - t_mem) * 1000
        bstats = bounded.stats()
        rss_end = rss_mb()
        print(f"  processed 2000 distinct URLs in {loop_ms:.0f} ms")
        print(f"  bounded cache stats: {bstats}")
        print(
            f"  process RSS: {rss_start:.1f} MB -> {rss_end:.1f} MB "
            f"(delta {rss_end - rss_start:+.1f} MB)"
        )
        check(
            "R6 缓存条目数始终不超过 maxsize",
            bstats["entries"] <= 64,
            f"entries={bstats['entries']}",
        )
        check(
            "R6 LRU 淘汰计数正确 (~1936)",
            bstats["evictions"] >= 1900,
            f"evictions={bstats['evictions']}",
        )
        check(
            "R6 长时间/大量请求后 RSS 增长可控 (<150 MB)",
            rss_end - rss_start < 150,
            f"delta={rss_end - rss_start:+.1f} MB",
        )

        # --------------------------------------------------------------
        # Summary
        # --------------------------------------------------------------
        section("PROBE SUMMARY")
        passed = sum(1 for _, ok, _ in CHECKS if ok)
        failed = sum(1 for _, ok, _ in CHECKS if not ok)
        for name, ok, detail in CHECKS:
            if not ok:
                print(f"  [FAIL] {name} — {detail}")
        print(f"\n  {passed} passed / {failed} failed checks")
        print(f"  final RSS: {rss_end:.1f} MB; registry cache stats: {registry.cache_stats()}")

        await db.disconnect()
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)
        return 1 if failed else 0
    finally:
        server.shutdown()
        server.server_close()


if __name__ == "__main__":
    try:
        exit_code = asyncio.run(main())
    except KeyboardInterrupt:
        exit_code = 130
    sys.exit(exit_code)
