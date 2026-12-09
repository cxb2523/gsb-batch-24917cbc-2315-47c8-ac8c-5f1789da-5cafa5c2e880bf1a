"""
Zephyr – Chart image export

Renders a Plotly figure to PNG using the same data that is shown on screen.
The exported file therefore carries the same candles, the same (robust)
display range, the same title and the same out-of-view markers.

Implementation notes
--------------------
* One long-lived Kaleido/Chrome server is reused for every export.  Starting
  a browser per export is slow and leaks memory; reusing it keeps repeated
  exports fast and flat in memory.
* Export calls are serialised with a lock, so overlapping Streamlit reruns
  cannot interleave two renders.
* On failure a :class:`ChartExportError` is raised with a message that can be
  shown to the user verbatim.  No partial image is ever returned.
"""

from __future__ import annotations

import glob
import os
import threading
from dataclasses import dataclass

from typing import Callable, Optional, Tuple

import plotly.graph_objects as go

from utils.plotting import CHART_HEIGHT, CHART_WIDTH, EXPORT_SCALE

DEFAULT_EXPORT_TIMEOUT_SECONDS = 90.0

# Set ZEPHYR_CHART_BROWSER (or BROWSER_PATH) to point at a specific
# Chrome/Chromium binary if auto-detection picks the wrong one.
BROWSER_ENV_VARS = ("ZEPHYR_CHART_BROWSER", "BROWSER_PATH")


# ----------------------------------------------------------------------
# Errors and results
# ----------------------------------------------------------------------
class ChartExportError(RuntimeError):
    """Raised when a chart cannot be exported.  Message is user-facing."""

    def __init__(self, message: str, *, cause: Optional[BaseException] = None):
        super().__init__(message)
        self.user_message = message
        self.cause = cause


@dataclass(frozen=True)
class ExportedImage:
    """A fully rendered PNG plus the view metadata it represents."""

    png: bytes
    width: int
    height: int
    display_range: Tuple[float, float]
    title: str
    excluded_count: int = 0

    @property
    def size(self) -> Tuple[int, int]:
        return self.width, self.height


# ----------------------------------------------------------------------
# Browser discovery
# ----------------------------------------------------------------------
def _existing(path: Optional[str]) -> Optional[str]:
    if not path:
        return None
    if os.path.isfile(path):
        return path
    return None


def _puppeteer_candidates() -> list[str]:
    """Chrome builds cached by Puppeteer/Playwright are ideal for headless use."""
    patterns = [
        "~/.cache/puppeteer/chrome-headless-shell/*/*/chrome-headless-shell.exe",
        "~/.cache/puppeteer/chrome-headless-shell/*/*/chrome-headless-shell",
        "~/.cache/puppeteer/chrome/*/*/chrome.exe",
        "~/.cache/puppeteer/chrome/*/*/chrome",
        "~/.cache/ms-playwright/chromium_headless_shell-*/chrome-win*/headless_shell.exe",
        "~/.cache/ms-playwright/chromium-*/chrome-win*/chrome.exe",
        "~/.cache/ms-playwright/chromium_headless_shell-*/chrome-linux*/headless_shell",
    ]
    found: list[str] = []
    for pattern in patterns:
        found.extend(sorted(glob.glob(os.path.expanduser(pattern))))
    return [p for p in found if os.path.isfile(p)]


def _browser_env_override() -> Optional[str]:
    """
    The explicitly configured browser path (raw, not necessarily existing).

    ``ZEPHYR_CHART_BROWSER`` wins over the generic ``BROWSER_PATH``.  Callers
    decide whether a missing file is fatal (see :func:`configured_browser_missing`).
    """
    for var in BROWSER_ENV_VARS:
        raw = os.environ.get(var)
        if raw:
            return raw
    return None


def _normalise_browser_path(path: str) -> Optional[str]:
    """Return the path if it names a real file, trying a forward-slash variant."""
    if _existing(path):
        return path
    return _existing(path.replace("\\", "/").replace("/", os.sep))


def resolve_browser_path() -> Optional[str]:
    """
    Pick a usable Chrome/Chromium binary.

    An explicit environment override always wins when its path exists.
    Automation-friendly headless builds are preferred over desktop Chrome
    because they start faster and are not affected by desktop-profile issues.
    """
    explicit = _browser_env_override()
    if explicit:
        normalised = _normalise_browser_path(explicit)
        if normalised:
            return normalised

    for candidate in _puppeteer_candidates() + _system_browser_candidates():
        if _existing(candidate):
            return candidate
    return None


def configured_browser_missing() -> Optional[str]:
    """
    Return the configured browser path when it does not exist.

    Used to surface a precise error instead of a generic render failure.
    """
    explicit = _browser_env_override()
    if explicit and not _normalise_browser_path(explicit):
        return explicit
    return None


def _system_browser_candidates() -> list[str]:
    if os.name == "nt":
        roots = [
            os.environ.get("PROGRAMFILES"),
            os.environ.get("PROGRAMFILES(X86)"),
            os.environ.get("LOCALAPPDATA"),
        ]
        names = [
            ("Google/Chrome/Application/chrome.exe"),
            ("Microsoft/Edge/Application/msedge.exe"),
            ("Chromium/Application/chrome.exe"),
        ]
        candidates: list[str] = []
        for root in roots:
            if not root:
                continue
            for rel in names:
                candidates.append(os.path.join(root, rel))
        return candidates
    return [
        "/usr/bin/google-chrome",
        "/usr/bin/google-chrome-stable",
        "/usr/bin/chromium",
        "/usr/bin/chromium-browser",
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    ]


def resolve_browser_path() -> Optional[str]:
    """
    Pick a usable Chrome/Chromium binary.

    An explicit environment override always wins.  Automation-friendly
    headless builds are preferred over desktop Chrome because they start
    faster and are less affected by desktop-profile issues.
    """
    for var in BROWSER_ENV_VARS:
        value = _existing(os.environ.get(var))
        if value:
            return value

    for candidate in _puppeteer_candidates() + _system_browser_candidates():
        if _existing(candidate):
            return candidate
    return None


_server_lock = threading.Lock()
_server_started = False


def _ensure_kaleido_server() -> None:
    """Start the shared Kaleido server exactly once per process."""
    global _server_started

    if _server_started:
        return

    with _server_lock:
        if _server_started:
            return

        missing_override = configured_browser_missing()
        if missing_override:
            raise ChartExportError(
                "Image export cannot start: the configured browser path does "
                f"not exist ({missing_override}). Set ZEPHYR_CHART_BROWSER to "
                "an existing Chrome/Chromium executable, or unset it so the "
                "browser can be discovered automatically."
            )

        browser = resolve_browser_path()
        if not browser:
            raise ChartExportError(
                "Image export needs a Chrome or Chromium browser, and none was "
                "found. Install one, or set ZEPHYR_CHART_BROWSER to its "
                "executable path."
            )

        # Kaleido discovers Chrome via BROWSER_PATH; pin it before the server
        # thread launches the browser subprocess.  Re-pin on every attempt so
        # a previously failed start cannot leave a stale path behind.
        os.environ["BROWSER_PATH"] = browser

        try:
            import kaleido
        except ImportError as exc:  # pragma: no cover - environment specific
            raise ChartExportError(
                "Image export needs the 'kaleido' package. Install it with "
                "'pip install kaleido>=1'."
            ) from exc

        try:
            kaleido.start_sync_server(
                timeout=DEFAULT_EXPORT_TIMEOUT_SECONDS,
                silence_warnings=True,
            )
        except Exception as exc:  # pragma: no cover - environment specific
            raise ChartExportError(
                "Image export could not start its rendering engine: "
                f"{_short(exc)}. Check that Chrome or Chromium is installed, "
                "or set ZEPHYR_CHART_BROWSER to a browser executable."
            ) from exc

        _server_started = True


def _short(exc: BaseException, limit: int = 240) -> str:
    text = str(exc).strip() or exc.__class__.__name__
    text = " ".join(text.split())
    return text if len(text) <= limit else text[:limit] + "…"


# ----------------------------------------------------------------------
# Low-level rendering
# ----------------------------------------------------------------------
def _render_png(fig_dict: dict, width: int, height: int, scale: float) -> bytes:
    _ensure_kaleido_server()
    import kaleido

    try:
        png = kaleido.calc_fig_sync(
            fig_dict,
            opts=dict(
                format="png",
                width=int(width),
                height=int(height),
                scale=float(scale),
            ),
        )
    except ChartExportError:
        raise
    except Exception as exc:
        raise ChartExportError(
            "Rendering the chart image failed: "
            f"{_short(exc)}. The chart is still available on screen – "
            "please retry the export."
        ) from exc

    if not isinstance(png, (bytes, bytearray)) or len(png) == 0:
        raise ChartExportError(
            "Rendering the chart image returned no data. Please retry the export."
        )
    return bytes(png)


def _figure_to_dict(fig: go.Figure) -> dict:
    try:
        return fig.to_plotly_json()
    except Exception as exc:  # pragma: no cover - malformed figure
        raise ChartExportError(
            f"The chart could not be serialised for export: {_short(exc)}."
        ) from exc


def _figure_dimensions(fig: go.Figure) -> Tuple[int, int]:
    layout = getattr(fig, "layout", None)
    width = getattr(layout, "width", None) or CHART_WIDTH
    height = getattr(layout, "height", None) or CHART_HEIGHT
    return int(width), int(height)


def _view_meta(fig: go.Figure) -> dict:
    meta = getattr(getattr(fig, "layout", None), "meta", None)
    return meta if isinstance(meta, dict) else {}


def _image_size(png: bytes) -> Tuple[int, int]:
    """
    Read back the real pixel size of the rendered PNG.

    Pillow is used when present; otherwise (or if it cannot parse the bytes)
    the PNG IHDR header is read directly, so the exporter works in minimal
    environments too.
    """
    try:
        from PIL import Image
        import io

        with Image.open(io.BytesIO(png)) as image:
            return image.size
    except Exception:
        pass

    if png[:8] != b"\x89PNG\r\n\x1a\n" or len(png) < 24:
        return (0, 0)
    try:
        import struct

        width, height = struct.unpack(">II", png[16:24])
        return int(width), int(height)
    except Exception:
        return (0, 0)


# ----------------------------------------------------------------------
# Public exporter
# ----------------------------------------------------------------------
class ChartExporter:
    """
    Reusable, thread-safe exporter.

    The exporter holds no figure or image of its own – each call renders the
    figure it is given, so consecutive exports cannot show a stale chart, and
    no rendered image accumulates in memory.
    """

    def __init__(self, renderer: Optional[Callable[[dict, int, int, float], bytes]] = None):
        self._renderer = renderer or _render_png
        self._lock = threading.Lock()

    def export(
        self,
        fig: go.Figure,
        *,
        scale: float = EXPORT_SCALE,
        width: Optional[int] = None,
        height: Optional[int] = None,
    ) -> ExportedImage:
        fig_width, fig_height = _figure_dimensions(fig)
        width = int(width or fig_width)
        height = int(height or fig_height)

        if width <= 0 or height <= 0:
            raise ChartExportError(
                "The chart has an invalid size for export; "
                f"got {width}×{height} pixels."
            )

        # Render the figure exactly as sized for the screen: a caller-supplied
        # width must also reach the renderer, otherwise the image would frame
        # the data differently from the live chart.
        fig_dict = _figure_to_dict(fig)
        layout = fig_dict.setdefault("layout", {})
        layout["width"] = width
        layout["height"] = height

        meta = _view_meta(fig)

        with self._lock:
            try:
                png = self._renderer(fig_dict, width, height, scale)
            except ChartExportError:
                raise
            except Exception as exc:
                raise ChartExportError(
                    "Exporting the chart image failed: "
                    f"{_short(exc)}. The chart is still available on screen – "
                    "please retry the export."
                ) from exc

        if not isinstance(png, (bytes, bytearray)) or len(png) == 0:
            raise ChartExportError(
                "Rendering the chart image returned no data. Please retry the export."
            )

        actual_width, actual_height = _image_size(png)
        if actual_width and actual_height:
            # Guard against an engine that silently reused an older raster.
            expected = (int(round(width * scale)), int(round(height * scale)))
            if (actual_width, actual_height) != expected:
                raise ChartExportError(
                    "The rendered image size does not match the requested view "
                    f"(expected {expected[0]}×{expected[1]}, got "
                    f"{actual_width}×{actual_height}). Please retry the export."
                )

        display = meta.get("display_range") or {}
        view = meta.get("view") or {}

        return ExportedImage(
            png=bytes(png),
            width=actual_width or width,
            height=actual_height or height,
            display_range=(
                float(display.get("y_min", float("nan"))),
                float(display.get("y_max", float("nan"))),
            ),
            title=str(view.get("title", "")),
            excluded_count=int(display.get("excluded", 0) or 0),
        )


_default_exporter = ChartExporter()


def export_figure_png(
    fig: go.Figure,
    *,
    scale: float = EXPORT_SCALE,
    width: Optional[int] = None,
    height: Optional[int] = None,
) -> ExportedImage:
    """Export the given figure with the shared, long-lived exporter."""
    return _default_exporter.export(fig, scale=scale, width=width, height=height)


def reset_exporter_for_tests() -> None:
    """Test hook: drop the shared exporter (never used by the UI)."""
    global _default_exporter
    _default_exporter = ChartExporter()


__all__ = [
    "ChartExportError",
    "ChartExporter",
    "ExportedImage",
    "configured_browser_missing",
    "export_figure_png",
    "resolve_browser_path",
    "reset_exporter_for_tests",
]
