"""
Tests for the robust candlestick display range and the export pipeline.

Coverage:
* outlier handling (extreme prints are excluded from the window; ordinary
  prices are not; candles keep their original OHLC values),
* the display window re-derived when the ticker or date range changes,
* the export control (view fidelity, repeatability, bounded memory growth,
  readable failure messages),
* end-to-end rendering of the Streamlit panel.
"""

from __future__ import annotations


import numpy as np
import pandas as pd
import plotly.graph_objects as go
import pytest

from utils.chart_export import (
    ChartExportError,
    ChartExporter,
    export_figure_png,
    resolve_browser_path,
)
from utils.chart_range import compute_display_range
from utils.plotting import (
    CHART_HEIGHT,
    CHART_WIDTH,
    build_candlestick_figure,
    plot_candlestick,
)


# ----------------------------------------------------------------------
# Fixtures
# ----------------------------------------------------------------------
def _ohlc_from_close(close: np.ndarray, index: pd.DatetimeIndex, rng, body_vol=0.006, wick=0.008):
    open_ = close * (1 + rng.normal(0, body_vol, len(close)))
    high = np.maximum(open_, close) * (1 + np.abs(rng.normal(0, wick, len(close))))
    low = np.minimum(open_, close) * (1 - np.abs(rng.normal(0, wick, len(close))))
    return pd.DataFrame({"Open": open_, "High": high, "Low": low, "Close": close}, index=index)


@pytest.fixture
def long_trend_with_spikes():
    """~2 years of trending prices plus extreme prints on a few days."""
    rng = np.random.default_rng(7)
    n = 500
    index = pd.bdate_range("2023-01-02", periods=n)
    close = np.linspace(100, 300, n) * (1 + rng.normal(0, 0.012, n))
    df = _ohlc_from_close(close, index, rng)

    # Isolated bad prints: a 50x high and a 2%-of-close low.
    df.iloc[100, df.columns.get_loc("High")] = close[100] * 50
    df.iloc[200, df.columns.get_loc("Low")] = close[200] * 0.02
    # A candle entirely outside the display window.
    df.iloc[300, [df.columns.get_loc(c) for c in ("Open", "High", "Low", "Close")]] = (
        close[300] * 6.0
    )
    # A genuine earnings-style gap (15%) must NOT be treated as extreme.
    df.loc[df.index[400], ["Open", "High", "Low", "Close"]] = (
        df.iloc[399][["Open", "High", "Low", "Close"]] * 1.15
    ).values
    return df


@pytest.fixture
def calm_prices():
    rng = np.random.default_rng(3)
    n = 250
    index = pd.bdate_range("2022-01-03", periods=n)
    close = 100 * (1 + rng.normal(0, 0.01, n)).cumprod()
    return _ohlc_from_close(close, index, rng)


# ----------------------------------------------------------------------
# Display range: outlier handling
# ----------------------------------------------------------------------
def test_extreme_prints_are_excluded_from_window(long_trend_with_spikes):
    df = long_trend_with_spikes
    display = compute_display_range(df)

    # Raw data span is enormous because of the planted spikes.
    assert display.data_max / display.data_min > 500
    # The display window follows the bulk of the candles instead.
    assert 60 < display.y_min < 130
    assert 280 < display.y_max < 340
    assert display.y_max / display.y_min < 6

    assert display.has_exclusions
    above = {pd.Timestamp(ts).date() for ts in display.above_rows}
    below = {pd.Timestamp(ts).date() for ts in display.below_rows}
    assert pd.Timestamp(df.index[100]).date() in above
    assert pd.Timestamp(df.index[200]).date() in below
    assert pd.Timestamp(df.index[300]).date() in above


def test_ordinary_moves_are_not_excluded(calm_prices):
    display = compute_display_range(calm_prices)

    assert not display.has_exclusions
    assert display.above_rows == ()
    assert display.below_rows == ()
    # Tight window around a calm series.
    assert display.y_max / display.y_min < 2


def test_earnings_gap_is_kept_inside_window(long_trend_with_spikes):
    df = long_trend_with_spikes
    display = compute_display_range(df)

    gap_ts = pd.Timestamp(df.index[400])
    assert gap_ts not in set(display.outlier_rows)
    assert gap_ts not in set(display.above_rows)
    assert gap_ts not in set(display.below_rows)


def test_candles_keep_original_ohlc_values(long_trend_with_spikes):
    df = long_trend_with_spikes
    fig, display = build_candlestick_figure(df, title="t")

    candle = fig.data[0]
    assert candle.type == "candlestick"
    np.testing.assert_allclose(np.asarray(candle.open, dtype=float), df["Open"].to_numpy())
    np.testing.assert_allclose(np.asarray(candle.high, dtype=float), df["High"].to_numpy())
    np.testing.assert_allclose(np.asarray(candle.low, dtype=float), df["Low"].to_numpy())
    np.testing.assert_allclose(np.asarray(candle.close, dtype=float), df["Close"].to_numpy())
    assert len(candle.x) == len(df)

    # And the axis itself is pinned to the robust window.
    assert tuple(fig.layout.yaxis.range) == pytest.approx((display.y_min, display.y_max))


def test_out_of_view_bars_are_marked_on_chart(long_trend_with_spikes):
    df = long_trend_with_spikes
    fig, display = build_candlestick_figure(df, title="t")

    marker_traces = [t for t in fig.data if t.type == "scatter" and t.mode == "markers"]
    assert display.has_exclusions
    assert len(marker_traces) == 2
    marker_dates = set()
    for trace in marker_traces:
        marker_dates.update(pd.Timestamp(v) for v in trace.x)
    assert marker_dates == set(display.above_rows) | set(display.below_rows)

    # The note is part of the figure (and therefore of exports).
    notes = [ann for ann in fig.layout.annotations if "Display range" in (ann.text or "")]
    assert len(notes) == 1
    assert str(display.excluded_count) in notes[0].text


def test_marker_y_values_sit_inside_axis_window(long_trend_with_spikes):
    df = long_trend_with_spikes
    fig, display = build_candlestick_figure(df, title="t")
    for trace in fig.data:
        if trace.type == "scatter" and trace.mode == "markers":
            values = list(trace.y)
            assert all(display.y_min <= v <= display.y_max for v in values)


def test_summary_text_mentions_excluded_prints(long_trend_with_spikes):
    display = compute_display_range(long_trend_with_spikes)
    text = display.summary_text()
    assert "Display range" in text
    assert "extreme" in text
    assert str(display.excluded_count) in text


# ----------------------------------------------------------------------
# Display range: refresh after switching ticker or date range
# ----------------------------------------------------------------------
def test_window_is_rederived_for_a_new_ticker(long_trend_with_spikes):
    low_price = long_trend_with_spikes.copy() * 0.2  # a different instrument
    first = compute_display_range(long_trend_with_spikes)
    second = compute_display_range(low_price)

    assert second.y_min != pytest.approx(first.y_min)
    assert second.y_max != pytest.approx(first.y_max)
    assert second.y_max < first.y_min * 2


def test_window_is_rederived_for_a_new_date_range(long_trend_with_spikes):
    whole = compute_display_range(long_trend_with_spikes)
    window = compute_display_range(long_trend_with_spikes.loc["2024-01-01":"2024-03-01"])

    assert window.y_min >= whole.y_min
    assert window.y_max <= whole.y_max
    assert (window.y_min, window.y_max) != pytest.approx((whole.y_min, whole.y_max))


def test_short_history_does_not_prune_and_covers_true_range(calm_prices):
    short = calm_prices.iloc[:8]
    display = compute_display_range(short)
    assert not display.has_exclusions
    assert display.y_min < display.data_min
    assert display.y_max > display.data_max


def test_plot_candlestick_backwards_compatible(calm_prices):
    fig = plot_candlestick(calm_prices, title="Calm")
    display = compute_display_range(calm_prices)
    assert isinstance(fig, go.Figure)
    assert tuple(fig.layout.yaxis.range) == pytest.approx((display.y_min, display.y_max))
    assert "excluded" in fig.layout.meta["display_range"]


def test_invalid_input_raises_readable_error():
    with pytest.raises(ValueError, match="missing required column"):
        compute_display_range(pd.DataFrame({"Open": [1.0], "High": [2.0]}))
    with pytest.raises(ValueError, match="empty"):
        compute_display_range(pd.DataFrame(columns=["Open", "High", "Low", "Close"]))


# ----------------------------------------------------------------------
# Export: view fidelity and repeatability
# ----------------------------------------------------------------------
def _png_header(width: int, height: int, extra: bytes = b"") -> bytes:
    """Minimal PNG signature + IHDR so size parsing works without Pillow."""
    import struct

    header = struct.pack(">II", int(width), int(height))
    return b"\x89PNG\r\n\x1a\n" + b"\x00" * 8 + header + extra


def _fake_png(width: int, height: int, payload: bytes = b"data") -> bytes:
    """A byte blob with a valid-looking PNG size header (Pillow-free for CI)."""
    return _png_header(width, height, payload)


def test_exported_image_matches_on_screen_dimensions(long_trend_with_spikes):
    df = long_trend_with_spikes
    fig, display = build_candlestick_figure(df, title="EXPORT TEST")

    captured = {}

    def fake_renderer(fig_dict, width, height, scale):
        captured["width"] = width
        captured["height"] = height
        captured["scale"] = scale
        captured["fig"] = fig_dict
        return _fake_png(int(width * scale), int(height * scale))

    image = ChartExporter(renderer=fake_renderer).export(fig, scale=2)

    assert image.size == (CHART_WIDTH * 2, CHART_HEIGHT * 2)
    assert captured["width"] == int(fig.layout.width) == CHART_WIDTH
    assert captured["height"] == int(fig.layout.height) == CHART_HEIGHT
    # The serialised figure carries the same title, note and markers.
    assert captured["fig"]["layout"]["title"]["text"] == "EXPORT TEST"
    assert any("Display range" in (ann.get("text") or "")
               for ann in captured["fig"]["layout"]["annotations"])
    assert [t["type"] for t in captured["fig"]["data"]].count("candlestick") == 1
    assert image.display_range == pytest.approx((display.y_min, display.y_max))
    assert image.excluded_count == display.excluded_count


def test_explicit_export_size_reaches_renderer(long_trend_with_spikes):
    """A caller-supplied size must frame the exported image identically."""
    fig, _ = build_candlestick_figure(long_trend_with_spikes, title="resized")
    captured = {}

    def renderer(fig_dict, width, height, scale):
        captured["layout_width"] = fig_dict["layout"]["width"]
        captured["layout_height"] = fig_dict["layout"]["height"]
        captured["width"] = width
        captured["height"] = height
        return _fake_png(int(width * scale), int(height * scale))

    image = ChartExporter(renderer=renderer).export(fig, width=900, height=400, scale=2)
    assert captured == {"layout_width": 900, "layout_height": 400, "width": 900, "height": 400}
    assert image.size == (1800, 800)


def test_repeated_exports_are_identical_and_flat_in_memory(long_trend_with_spikes):
    pytest.importorskip("psutil")
    import psutil

    df = long_trend_with_spikes
    fig, _ = build_candlestick_figure(df, title="stable")

    # Deterministic renderer that tracks every request.
    render_calls = []

    def renderer(fig_dict, width, height, scale):
        render_calls.append((fig_dict["layout"]["title"]["text"], width, height))
        return _fake_png(int(width * scale), int(height * scale))

    exporter = ChartExporter(renderer=renderer)
    smallest = 10**9

    for i in range(20):
        image = exporter.export(fig)
        assert image.size == (CHART_WIDTH * 2, CHART_HEIGHT * 2)
        process = psutil.Process()
        smallest = min(smallest, process.memory_info().rss)

    assert len(render_calls) == 20
    assert all(call == ("stable", CHART_WIDTH, CHART_HEIGHT) for call in render_calls)

    # Memory growth measured over the export loop (RSS is noisy, so allow a
    # generous 50 MB ceiling as the acceptance criterion states).
    growth_mb = (psutil.Process().memory_info().rss - smallest) / (1024 * 1024)
    assert growth_mb < 50, f"RSS grew by {growth_mb:.1f} MB over 20 exports"


def test_export_failure_has_readable_message_and_no_partial_image(long_trend_with_spikes):
    df = long_trend_with_spikes
    fig, _ = build_candlestick_figure(df, title="will fail")

    def failing_renderer(fig_dict, width, height, scale):
        raise RuntimeError("browser crashed")

    exporter = ChartExporter(renderer=failing_renderer)
    with pytest.raises(ChartExportError) as excinfo:
        exporter.export(fig)

    message = str(excinfo.value)
    assert "browser crashed" in message
    assert "retry" in message.lower() or "failed" in message.lower()
    # Nothing is returned on failure, so callers cannot present half an image.
    assert excinfo.value.user_message == message


def test_export_rejects_empty_render(long_trend_with_spikes):
    fig, _ = build_candlestick_figure(long_trend_with_spikes, title="empty")
    exporter = ChartExporter(renderer=lambda *a: b"")
    with pytest.raises(ChartExportError, match="no data"):
        exporter.export(fig)


def test_export_rejects_size_mismatch(long_trend_with_spikes):
    fig, _ = build_candlestick_figure(long_trend_with_spikes, title="wrong size")
    exporter = ChartExporter(renderer=lambda fig_dict, w, h, s: _fake_png(100, 100))
    with pytest.raises(ChartExportError, match="does not match"):
        exporter.export(fig)


def test_export_lock_serialises_concurrent_calls(long_trend_with_spikes):
    import threading

    fig, _ = build_candlestick_figure(long_trend_with_spikes, title="threads")
    active = []
    overlaps = []

    def renderer(fig_dict, width, height, scale):
        active.append(1)
        if len(active) > 1:
            overlaps.append(1)
        import time

        time.sleep(0.01)
        active.pop()
        return _fake_png(int(width * scale), int(height * scale))

    exporter = ChartExporter(renderer=renderer)
    threads = [threading.Thread(target=exporter.export, args=(fig,)) for _ in range(4)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()

    assert not overlaps


# ----------------------------------------------------------------------
# Browser discovery and the engine-start failure path
# ----------------------------------------------------------------------
def test_missing_configured_browser_yields_actionable_error(monkeypatch, tmp_path):
    from utils import chart_export as ce

    monkeypatch.setenv("ZEPHYR_CHART_BROWSER", str(tmp_path / "nope" / "chrome.exe"))
    assert ce.configured_browser_missing() is not None
    assert "chrome.exe" in ce.configured_browser_missing()

    monkeypatch.setattr(ce, "_server_started", False, raising=False)
    with pytest.raises(ChartExportError) as excinfo:
        ce._ensure_kaleido_server()

    message = str(excinfo.value)
    assert "configured browser path does not exist" in message
    assert "ZEPHYR_CHART_BROWSER" in message


def test_discovered_browser_is_used_when_no_override(monkeypatch, tmp_path):
    from utils import chart_export as ce

    fake = tmp_path / "chrome.exe"
    fake.write_bytes(b"")
    monkeypatch.delenv("ZEPHYR_CHART_BROWSER", raising=False)
    monkeypatch.delenv("BROWSER_PATH", raising=False)
    monkeypatch.setattr(ce, "_puppeteer_candidates", lambda: [str(fake)])
    monkeypatch.setattr(ce, "_system_browser_candidates", lambda: [])
    assert ce.resolve_browser_path() == str(fake)
    assert ce.configured_browser_missing() is None


# ----------------------------------------------------------------------
# Export: real rendering engine (skipped when no browser is available)
# ----------------------------------------------------------------------
_needs_browser = pytest.mark.skipif(
    resolve_browser_path() is None,
    reason="No Chrome/Chromium available for real image export",
)


@_needs_browser
def test_real_export_matches_view_and_is_repeatable(long_trend_with_spikes):
    df = long_trend_with_spikes
    fig, display = build_candlestick_figure(df, title="real export")

    first = export_figure_png(fig)
    second = export_figure_png(fig)

    assert first.png == second.png
    assert first.size == second.size == (CHART_WIDTH * 2, CHART_HEIGHT * 2)
    assert first.display_range == pytest.approx((display.y_min, display.y_max))
    assert first.excluded_count == display.excluded_count


@_needs_browser
def test_real_export_tracks_view_change(long_trend_with_spikes):
    low = long_trend_with_spikes.loc["2024-01-01":"2024-06-01"]
    fig_a, display_a = build_candlestick_figure(long_trend_with_spikes, title="A")
    fig_b, display_b = build_candlestick_figure(low, title="B")

    image_a = export_figure_png(fig_a)
    image_b = export_figure_png(fig_b)

    assert image_a.png != image_b.png
    assert image_a.display_range != pytest.approx(image_b.display_range)
    assert display_a.y_min != pytest.approx(display_b.y_min)


# ----------------------------------------------------------------------
# UI panel wiring (no browser required: export is stubbed)
# ----------------------------------------------------------------------
def test_panel_renders_chart_and_exports(monkeypatch, long_trend_with_spikes):
    from streamlit.testing.v1 import AppTest

    from ui import candlestick_panel

    exported = {}

    def fake_export(fig):
        exported["title"] = fig.layout.title.text
        exported["range"] = tuple(fig.layout.yaxis.range)
        return type(
            "Image",
            (),
            {
                "png": b"fake-png-bytes",
                "size": (2200, 920),
                "display_range": tuple(fig.layout.yaxis.range),
                "title": fig.layout.title.text,
                "excluded_count": int(fig.layout.meta["display_range"]["excluded"]),
            },
        )()

    monkeypatch.setattr(candlestick_panel, "export_figure_png", fake_export)

    def script(df):
        from ui.candlestick_panel import render_candlestick_panel

        render_candlestick_panel(
            df,
            ticker="AAPL",
            title="AAPL – Candlestick",
            start_date="2023-01-01",
            end_date="2024-12-31",
        )

    at = AppTest.from_function(
        script, args=(long_trend_with_spikes,), default_timeout=30
    )
    at.run()

    assert not at.exception
    display = compute_display_range(long_trend_with_spikes)
    # The narrowed-range warning is shown with the exclusion count.
    assert any(str(display.excluded_count) in w.value for w in at.warning)

    # Trigger the export button.
    at.button[0].click().run()
    assert not at.exception
    assert exported["title"] == "AAPL – Candlestick"
    assert exported["range"] == pytest.approx((display.y_min, display.y_max))

    # A download button appears for the freshly exported image.
    export_state = at.session_state["candle_export"]
    assert export_state["signature"]
    assert export_state["file_name"].startswith("AAPL_candlestick_")
    assert export_state["file_name"].endswith(".png")
    download = at.get("download_button")[0]
    assert download.proto.url.endswith(".png")


def test_panel_reports_export_failure(monkeypatch, long_trend_with_spikes):
    from streamlit.testing.v1 import AppTest

    from ui import candlestick_panel

    def failing_export(fig):
        raise ChartExportError("engine unavailable: browser crashed")

    monkeypatch.setattr(candlestick_panel, "export_figure_png", failing_export)

    def script(df):
        from ui.candlestick_panel import render_candlestick_panel

        render_candlestick_panel(
            df,
            ticker="MSFT",
            title="MSFT – Candlestick",
        )

    at = AppTest.from_function(
        script, args=(long_trend_with_spikes,), default_timeout=30
    )
    at.run()
    at.button[0].click().run()

    assert not at.exception
    assert any("Export failed" in e.value for e in at.error)
    assert any("browser crashed" in e.value for e in at.error)
