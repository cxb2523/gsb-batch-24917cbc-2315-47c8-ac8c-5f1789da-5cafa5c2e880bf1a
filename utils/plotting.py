"""
Zephyr – Shared plotting helpers
Plotly-based charts used across multiple tabs.

The candlestick helper is deliberately *non-destructive*: every candle is
drawn with its original Open/High/Low/Close values.  Only the vertical axis
window is narrowed (see :mod:`utils.chart_range`); any candle or wick that the
window hides is surfaced with an edge marker, a hover tooltip carrying the
original values, and a note in the chart itself so nothing disappears quietly.
"""

from __future__ import annotations

from typing import Optional, Tuple

import pandas as pd
import plotly.graph_objects as go

from utils.chart_range import PriceDisplayRange, compute_display_range

# Fixed viewport used both on screen and when exporting so the exported image
# always matches what the reader is looking at.
CHART_WIDTH = 1100
CHART_HEIGHT = 460
EXPORT_SCALE = 2

_ABOVE_COLOR = "#B45309"   # amber-700
_BELOW_COLOR = "#1D4ED8"   # blue-700
_NOTE_COLOR = "#92400E"


def _edge_markers(
    df: pd.DataFrame,
    display: PriceDisplayRange,
    y_min: float,
    y_max: float,
) -> list[go.Scatter]:
    """Build marker traces that flag candles hidden by the axis window."""
    if not display.has_exclusions:
        return []

    span = max(y_max - y_min, 0.0)
    inset = span * 0.012

    traces: list[go.Scatter] = []

    def _trace(rows: Tuple[pd.Timestamp, ...], at: float, symbol: str, name: str, colour: str):
        if not rows:
            return None
        subset = df.loc[list(rows)]
        hover = [
            (
                f"<b>{pd.Timestamp(ts):%Y-%m-%d}</b><br>"
                f"Open {row['Open']:.4g}<br>"
                f"High {row['High']:.4g}<br>"
                f"Low {row['Low']:.4g}<br>"
                f"Close {row['Close']:.4g}<br>"
                "<i>Outside the display range</i>"
            )
            for ts, row in subset.iterrows()
        ]
        return go.Scatter(
            x=list(rows),
            y=[at] * len(rows),
            mode="markers",
            name=name,
            marker=dict(
                symbol=symbol,
                size=10,
                color=colour,
                line=dict(width=1, color="white"),
            ),
            hovertext=hover,
            hoverinfo="text",
            showlegend=True,
            cliponaxis=False,
        )

    above = _trace(
        display.above_rows,
        y_max - inset,
        "triangle-up",
        "Above display range",
        _ABOVE_COLOR,
    )
    if above is not None:
        traces.append(above)

    below = _trace(
        display.below_rows,
        y_min + inset,
        "triangle-down",
        "Below display range",
        _BELOW_COLOR,
    )
    if below is not None:
        traces.append(below)

    return traces


def _range_annotation(display: PriceDisplayRange) -> Optional[dict]:
    """A compact note in the chart itself (exported with the image)."""
    if not display.has_exclusions:
        return None

    count = display.excluded_count
    hidden = display.fully_outside_count
    text = (
        "<b>⚠ Display range narrowed</b>  "
        f"{count} extreme print{'' if count == 1 else 's'} outside view · "
    )
    if hidden:
        text += (
            f"{hidden} candle{'' if hidden == 1 else 's'} marked at the edge"
        )
    else:
        text += "wick ends marked at the edge"

    return dict(
        x=0.0,
        y=1.035,
        xref="paper",
        yref="paper",
        xanchor="left",
        yanchor="bottom",
        showarrow=False,
        align="left",
        text=text,
        font=dict(size=11, color=_NOTE_COLOR),
    )


def build_candlestick_figure(
    df: pd.DataFrame,
    title: str = "OHLC Chart",
    height: int = CHART_HEIGHT,
    width: int = CHART_WIDTH,
    *,
    display_range: PriceDisplayRange | None = None,
    show_note: bool = True,
    ticker: str | None = None,
    start_date: object | None = None,
    end_date: object | None = None,
) -> Tuple[go.Figure, PriceDisplayRange]:
    """
    Build a candlestick figure with a robust, data-driven price window.

    Returns
    -------
    (figure, display_range)
        ``display_range`` describes the axis window and every bar it hides;
        use it for captions or logging.  Candle values in the figure are
        always the original Open/High/Low/Close values from ``df``.
    """
    display = display_range or compute_display_range(df)

    fig = go.Figure()
    fig.add_trace(
        go.Candlestick(
            x=df.index,
            open=df["Open"],
            high=df["High"],
            low=df["Low"],
            close=df["Close"],
            name="OHLC",
            increasing=dict(line=dict(color="#15803D"), fillcolor="#16A34A"),
            decreasing=dict(line=dict(color="#B91C1C"), fillcolor="#DC2626"),
        )
    )

    for trace in _edge_markers(df, display, display.y_min, display.y_max):
        fig.add_trace(trace)

    # ``meta`` travels with the figure into exports, making the exported file
    # self-describing about the view it represents.
    fig.update_layout(
        title=dict(text=title, x=0.0, xanchor="left"),
        xaxis_title="Date",
        yaxis_title="Price",
        xaxis_rangeslider_visible=False,
        height=height,
        width=width,
        template="plotly_white",
        margin=dict(l=60, r=40, t=84, b=52),
        hovermode="x unified",
        meta=dict(
            view=dict(
                ticker=ticker,
                start_date=str(start_date) if start_date is not None else None,
                end_date=str(end_date) if end_date is not None else None,
                title=title,
            ),
            display_range=dict(
                y_min=display.y_min,
                y_max=display.y_max,
                data_min=display.data_min,
                data_max=display.data_max,
                total_bars=display.total_bars,
                kept_bars=display.kept_bars,
                excluded=display.excluded_count,
                fully_outside=display.fully_outside_count,
                above=[pd.Timestamp(ts).isoformat() for ts in display.above_rows],
                below=[pd.Timestamp(ts).isoformat() for ts in display.below_rows],
            ),
        ),
    )

    # Pin the axis to the robust window.  No autorange: the point of the
    # computation is that the view is predictable and reproducible.
    fig.update_yaxes(range=[display.y_min, display.y_max], autorange=False, fixedrange=False)
    fig.update_xaxes(range=[df.index.min(), df.index.max()], fixedrange=False)

    if show_note:
        annotation = _range_annotation(display)
        if annotation is not None:
            fig.add_annotation(**annotation)

    return fig, display


def render_candlestick_view(
    df: pd.DataFrame,
    title: str = "OHLC Chart",
    height: int = CHART_HEIGHT,
    width: int = CHART_WIDTH,
    *,
    ticker: str | None = None,
    start_date: object | None = None,
    end_date: object | None = None,
    display_range: PriceDisplayRange | None = None,
) -> Tuple[go.Figure, PriceDisplayRange]:
    """
    Build a candlestick figure sized for a fixed, canonical viewport.

    This is the view used for both the dashboard and PNG export.  Unlike
    :func:`plot_candlestick`, the figure always declares an explicit ``width``
    and ``height``; Streamlit then cannot re-fit the chart to a narrow
    container and silently change how much data is visible.
    """
    return build_candlestick_figure(
        df,
        title=title,
        height=height,
        width=width,
        display_range=display_range,
        ticker=ticker,
        start_date=start_date,
        end_date=end_date,
    )


def plot_candlestick(
    df: pd.DataFrame,
    title: str = "OHLC Chart",
    height: int = CHART_HEIGHT,
    width: int = CHART_WIDTH,
    *,
    display_range: PriceDisplayRange | None = None,
) -> go.Figure:
    """
    Create a candlestick chart from an OHLCV DataFrame.

    Backwards-compatible entry point.  The returned figure carries its robust
    display window in ``layout.meta`` and never drops or alters candle values.
    """
    fig, _ = build_candlestick_figure(
        df,
        title=title,
        height=height,
        width=width,
        display_range=display_range,
    )
    return fig


__all__ = [
    "CHART_WIDTH",
    "CHART_HEIGHT",
    "EXPORT_SCALE",
    "build_candlestick_figure",
    "plot_candlestick",
    "render_candlestick_view",
]
