"""
Zephyr – Robust candlestick display range

Long date windows and isolated extreme prices (bad ticks, unadjusted
corporate actions, thin-print spikes) can stretch a price axis so far that
normal candles collapse into a flat line.  This module computes a display
window for the vertical (price) axis that:

* follows the data that is actually being shown, so a new ticker or a new
  date window always produces a new window (nothing is cached globally);
* ignores isolated extreme prints when deriving the window, which keeps the
  great majority of candles readable;
* never rewrites candle values – the chart itself still receives the original
  Open/High/Low/Close of every bar, and bars that fall outside the window are
  reported so they can be marked on the chart instead of silently dropped.

Detection works in log-price space relative to a centred rolling median, which
is robust to a slow trend (a genuine 100 → 300 move is not mistaken for a
spike) while a 50x high or a 2%-of-close low stands out clearly.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Tuple

import numpy as np
import pandas as pd

# ----------------------------------------------------------------------
# Tunable defaults
# ----------------------------------------------------------------------
MIN_BARS_FOR_OUTLIER_SCAN = 12
MAX_OUTLIER_FRACTION = 0.05
MAD_MULTIPLIER = 10.0
MIN_RELATIVE_EXCURSION = math.log(1.30)  # never prune less than a 30% excursion
PAD_FRACTION = 0.025                     # breathing room above/below the kept range

_PRICE_COLUMNS = ("Open", "High", "Low", "Close")


@dataclass(frozen=True)
class PriceDisplayRange:
    """Result of :func:`compute_display_range`."""

    y_min: float
    y_max: float
    data_min: float
    data_max: float
    total_bars: int
    kept_bars: int
    outlier_rows: Tuple[pd.Timestamp, ...]
    above_rows: Tuple[pd.Timestamp, ...]
    below_rows: Tuple[pd.Timestamp, ...]
    body_above_rows: Tuple[pd.Timestamp, ...]
    body_below_rows: Tuple[pd.Timestamp, ...]
    threshold_log: float

    @property
    def span(self) -> float:
        return self.y_max - self.y_min

    @property
    def has_exclusions(self) -> bool:
        return bool(self.above_rows or self.below_rows)

    @property
    def excluded_count(self) -> int:
        return len(self.above_rows) + len(self.below_rows)

    @property
    def fully_outside_count(self) -> int:
        return len(self.body_above_rows) + len(self.body_below_rows)

    @property
    def wick_only_count(self) -> int:
        return self.excluded_count - self.fully_outside_count

    def summary_text(self) -> str:
        """Short, human-readable note placed in the chart title."""
        lo = _format_price(self.y_min)
        hi = _format_price(self.y_max)
        base = f"Display range {lo} – {hi} · {self.total_bars} candles"

        if not self.has_exclusions:
            return base

        pieces = []
        if self.above_rows:
            pieces.append(f"{len(self.above_rows)} above")
        if self.below_rows:
            pieces.append(f"{len(self.below_rows)} below")

        detail = " / ".join(pieces)
        if self.fully_outside_count:
            detail += (
                f"; {self.fully_outside_count} candle"
                f"{'s' if self.fully_outside_count != 1 else ''} entirely outside, "
                "marked at the edge"
            )
        else:
            detail += "; edge markers show the affected wicks"

        return (
            f"{base}. {self.excluded_count} extreme print"
            f"{'s' if self.excluded_count != 1 else ''} outside view "
            f"({detail})."
        )


# ----------------------------------------------------------------------
# Helpers
# ----------------------------------------------------------------------
def _format_price(value: float) -> str:
    """Format a price without losing meaningful precision."""
    if not np.isfinite(value):
        return "n/a"
    magnitude = abs(value)
    if magnitude >= 1000:
        return f"{value:,.2f}"
    if magnitude >= 1:
        return f"{value:.2f}"
    return f"{value:.4f}"


def _median_window(n_bars: int) -> int:
    """Odd rolling-median window scaled to the amount of history available."""
    if n_bars < 25:
        return 9
    window = max(9, min(61, n_bars // 10))
    if window % 2 == 0:
        window += 1
    return window


def _pad_range(low: float, high: float) -> Tuple[float, float]:
    """Add a small visual margin around a price range without hiding it."""
    span = max(high - low, 0.0)
    pad = max(span * PAD_FRACTION, abs(high) * 1e-4, 1e-3)
    y_min = low - pad
    if y_min <= 0 and low > 0:
        y_min = low * 0.90
    y_max = high + pad
    if not np.isfinite(y_min) or not np.isfinite(y_max) or y_max <= y_min:
        centre = high if np.isfinite(high) else 0.0
        y_min = centre * 0.99 if centre > 0 else 0.0
        y_max = centre * 1.01 if centre > 0 else 1.0
    return float(y_min), float(y_max)


def _timestamps(index: pd.Index, mask: np.ndarray) -> Tuple[pd.Timestamp, ...]:
    return tuple(index[np.asarray(mask, dtype=bool)])


# ----------------------------------------------------------------------
# Public API
# ----------------------------------------------------------------------
def compute_display_range(
    df: pd.DataFrame,
    *,
    min_bars_for_scan: int = MIN_BARS_FOR_OUTLIER_SCAN,
    max_outlier_fraction: float = MAX_OUTLIER_FRACTION,
    mad_multiplier: float = MAD_MULTIPLIER,
    min_relative_excursion: float = MIN_RELATIVE_EXCURSION,
    pad_fraction: float = PAD_FRACTION,
) -> PriceDisplayRange:
    """
    Compute a robust price-axis window for an OHLC DataFrame.

    Parameters
    ----------
    df:
        OHLC data indexed by date. Requires ``Open``, ``High``, ``Low`` and
        ``Close`` columns.
    min_bars_for_scan:
        Below this many valid bars, no outlier pruning is attempted – with
        very little history there is no reliable local baseline.
    max_outlier_fraction:
        Safety cap: at most this fraction of bars may be treated as extreme.
    mad_multiplier:
        Multiple of the robust (MAD-based) excursion scale used as threshold.
    min_relative_excursion:
        Lower bound on the threshold (log space); prevents pruning ordinary
        range expansion.
    pad_fraction:
        Margin added around the kept high/low range.

    Returns
    -------
    PriceDisplayRange
        ``y_min``/``y_max`` are the axis window.  ``above_rows``/``below_rows``
        list every bar with a high/low outside that window, and
        ``body_above_rows``/``body_below_rows`` identify candles whose body is
        entirely outside (those are invisible on the axis, so the chart marks
        them explicitly).

    Raises
    ------
    ValueError
        If the required OHLC columns are missing or no valid positive prices
        exist.
    """
    missing = [col for col in _PRICE_COLUMNS if col not in df.columns]
    if missing:
        raise ValueError(
            f"Candlestick data is missing required column(s): {', '.join(missing)}."
        )
    if len(df) == 0:
        raise ValueError("Candlestick data is empty.")

    prices = df.loc[:, list(_PRICE_COLUMNS)].apply(pd.to_numeric, errors="coerce")
    finite = np.isfinite(prices.to_numpy(dtype=float)).all(axis=1)
    positive = (prices > 0).all(axis=1).to_numpy()
    valid_mask = finite & positive

    if not valid_mask.any():
        raise ValueError("Candlestick data contains no valid positive OHLC prices.")

    work = prices.loc[valid_mask]
    idx = work.index
    opens = work["Open"].to_numpy(dtype=float)
    highs = work["High"].to_numpy(dtype=float)
    lows = work["Low"].to_numpy(dtype=float)
    closes = work["Close"].to_numpy(dtype=float)
    n = len(work)

    data_min = float(np.min(lows))
    data_max = float(np.max(highs))

    # ------------------------------------------------------------------
    # Too little history: display the true range, no pruning.
    # ------------------------------------------------------------------
    if n < min_bars_for_scan:
        y_min, y_max = _pad_range(data_min, data_max)
        empty: Tuple[pd.Timestamp, ...] = ()
        return PriceDisplayRange(
            y_min=y_min,
            y_max=y_max,
            data_min=data_min,
            data_max=data_max,
            total_bars=len(df),
            kept_bars=n,
            outlier_rows=empty,
            above_rows=empty,
            below_rows=empty,
            body_above_rows=empty,
            body_below_rows=empty,
            threshold_log=float("inf"),
        )

    # ------------------------------------------------------------------
    # Detect local extremes in log-price space.
    # ------------------------------------------------------------------
    log_close = np.log(closes)
    window = _median_window(n)
    centre = (
        pd.Series(log_close)
        .rolling(window=window, center=True, min_periods=max(3, window // 3))
        .median()
        .bfill()
        .ffill()
        .to_numpy(dtype=float)
    )

    up_excursion = np.log(highs) - centre
    down_excursion = centre - np.log(lows)
    excursion = np.maximum(np.maximum(up_excursion, down_excursion), 0.0)

    robust_scale = 1.4826 * float(np.median(excursion))
    threshold = max(mad_multiplier * robust_scale, min_relative_excursion)

    flagged = excursion > threshold
    max_flags = max(3, int(math.floor(n * max_outlier_fraction)))
    if int(np.count_nonzero(flagged)) > max_flags:
        # Keep the most extreme ``max_flags`` observations at most.
        cut = float(np.quantile(excursion, 1.0 - (max_flags / n)))
        threshold = max(threshold, cut + 1e-12)
        flagged = excursion > threshold

    kept = ~flagged
    if not kept.any():  # defensive: never prune every bar
        kept = np.ones(n, dtype=bool)
        flagged = np.zeros(n, dtype=bool)

    kept_low = float(np.min(lows[kept]))
    kept_high = float(np.max(highs[kept]))
    y_min, y_max = _pad_range(kept_low, kept_high)

    # ------------------------------------------------------------------
    # Report anything the axis window still hides.  This is based on the
    # final window rather than on the detector, so the chart markers and the
    # summary always agree with the axis the reader actually sees.
    # ------------------------------------------------------------------
    above = highs > y_max
    below = lows < y_min
    body_above = np.minimum(opens, closes) > y_max
    body_below = np.maximum(opens, closes) < y_min

    return PriceDisplayRange(
        y_min=y_min,
        y_max=y_max,
        data_min=data_min,
        data_max=data_max,
        total_bars=len(df),
        kept_bars=int(np.count_nonzero(kept)),
        outlier_rows=_timestamps(idx, flagged),
        above_rows=_timestamps(idx, above),
        below_rows=_timestamps(idx, below),
        body_above_rows=_timestamps(idx, body_above),
        body_below_rows=_timestamps(idx, body_below),
        threshold_log=float(threshold),
    )


__all__ = ["PriceDisplayRange", "compute_display_range"]
