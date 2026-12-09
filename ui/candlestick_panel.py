"""
Zephyr – Candlestick panel with display-range notice and image export

Renders the OHLC candlestick chart together with:
* a caption describing the robust display window,
* an explicit note whenever extreme prints are outside the window,
* an "Export this view" control that writes exactly the figure on screen.

Every render recomputes the display window from the current DataFrame, so a
ticker or date-range change can never inherit the previous view.
"""

from __future__ import annotations

import hashlib
import json
from typing import Any, Dict, Optional

import pandas as pd
import streamlit as st

from utils.chart_export import EXPORT_SCALE, ChartExportError, export_figure_png
from utils.chart_range import PriceDisplayRange, compute_display_range
from utils.plotting import CHART_WIDTH, build_candlestick_figure


def _view_signature(
    ticker: str,
    start_date: Any,
    end_date: Any,
    display: PriceDisplayRange,
    bars: int,
) -> str:
    """Stable identity of the current chart view (used to invalidate exports)."""
    payload = {
        "ticker": ticker,
        "start": str(start_date),
        "end": str(end_date),
        "bars": bars,
        "first_bar": str(display.outlier_rows[:1]),
        "y_min": round(display.y_min, 6),
        "y_max": round(display.y_max, 6),
        "excluded": display.excluded_count,
    }
    raw = json.dumps(payload, sort_keys=True, default=str)
    return hashlib.sha256(raw.encode("utf-8")).hexdigest()[:16]


def _file_name(ticker: str, start_date: Any, end_date: Any, signature: str) -> str:
    start = str(start_date).replace("-", "") if start_date is not None else "start"
    end = str(end_date).replace("-", "") if end_date is not None else "end"
    return f"{ticker}_candlestick_{start}_{end}_{signature}.png"


def _render_range_notice(display: PriceDisplayRange) -> None:
    if not display.has_exclusions:
        st.caption(display.summary_text())
        return

    st.warning(
        f"**Display range narrowed** · {display.summary_text()}\n\n"
        "Every candle still uses its original open/high/low/close values. "
        "Bars outside the window are flagged with edge markers on the chart – "
        "they are hidden from view, not removed from the data."
    )


def render_candlestick_panel(
    df: pd.DataFrame,
    ticker: str,
    title: Optional[str] = None,
    start_date: Any = None,
    end_date: Any = None,
    height: int = 460,
    key_prefix: str = "candle",
) -> None:
    """
    Render the candlestick chart and its export control.

    Parameters are the same view inputs the user selected in the sidebar; they
    form part of the export cache key so a stale image can never be offered
    after the view changes.
    """
    if df is None or df.empty:
        st.info("No OHLC data available to draw a candlestick chart.")
        return

    try:
        display = compute_display_range(df)
    except ValueError as exc:
        st.error(f"The candlestick chart could not be prepared: {exc}")
        return

    chart_title = title or f"{ticker} – Candlestick"
    fig, display = build_candlestick_figure(
        df,
        title=chart_title,
        height=height,
        width=CHART_WIDTH,
        ticker=ticker,
        start_date=start_date,
        end_date=end_date,
        display_range=display,
    )
    view_width = int(fig.layout.width)
    view_height = int(fig.layout.height)

    # The figure is built for a fixed, canonical viewport and exported at that
    # same layout size (scaled ×2), so the exported file frames the data
    # exactly like the on-screen chart: same candles, display window, title and
    # out-of-view markers, and the same 2200×920 px dimensions on every export.
    st.plotly_chart(
        fig,
        width=view_width,
        theme=None,
        config={"scrollZoom": True, "displaylogo": False},
        key=f"{key_prefix}_chart",
    )
    _render_range_notice(display)

    signature = _view_signature(ticker, start_date, end_date, display, len(df))
    state_key = f"{key_prefix}_export"
    cached: Dict[str, Any] = st.session_state.get(state_key) or {}

    controls = st.columns([1, 2])
    with controls[0]:
        export_clicked = st.button(
            "📷 Export this view as PNG",
            key=f"{key_prefix}_export_button",
            help="Saves the chart exactly as displayed, including the display "
                 "range, title and out-of-range markers.",
        )
    with controls[1]:
        st.caption(
            "Export is at "
            f"{view_width}×{view_height} layout pixels "
            f"({view_width * EXPORT_SCALE}×{view_height * EXPORT_SCALE} actual pixels)."
        )

    if export_clicked:
        with st.spinner("Rendering chart image..."):
            try:
                image = export_figure_png(fig)
            except ChartExportError as exc:
                # Drop any previously cached image so no stale download can
                # survive a failed export.
                st.session_state.pop(state_key, None)
                st.error(f"Export failed: {exc.user_message}")
            except Exception as exc:  # pragma: no cover - defensive
                st.session_state.pop(state_key, None)
                st.error(f"Export failed unexpectedly: {exc}")
            else:
                st.session_state[state_key] = {
                    "signature": signature,
                    "png": image.png,
                    "file_name": _file_name(ticker, start_date, end_date, signature),
                    "size": image.size,
                    "range": image.display_range,
                    "title": image.title,
                    "excluded": image.excluded_count,
                }
                cached = st.session_state[state_key]

    if cached and cached.get("signature") == signature:
        st.download_button(
            "⬇️ Download PNG",
            data=cached["png"],
            file_name=cached["file_name"],
            mime="image/png",
            key=f"{key_prefix}_download_button",
        )
        width, height_px = cached["size"]
        st.caption(
            f"Exported {width}×{height_px} px · display range "
            f"{cached['range'][0]:.4g} – {cached['range'][1]:.4g} · "
            f"{cached['excluded']} out-of-view print(s)."
        )


__all__ = ["render_candlestick_panel"]
