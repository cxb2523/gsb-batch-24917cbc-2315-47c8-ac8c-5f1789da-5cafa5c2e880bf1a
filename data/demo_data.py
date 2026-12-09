"""
Zephyr – Offline demo data source

Opt-in synthetic market data for local demos, UI walk-throughs and offline
development.  Enabled only when ``ZEPHYR_DATA_SOURCE=demo`` is set, so the
normal application path is untouched.

The series are deterministic per ticker and deliberately include a few
extreme prints so the robust candlestick display range has something to handle.
They are *synthetic*: never suitable for research or model evaluation.
"""

from __future__ import annotations

import hashlib
import os
from typing import Dict, List, Optional, Tuple

import numpy as np
import pandas as pd

DEMO_ENV_VAR = "ZEPHYR_DATA_SOURCE"
DEMO_ENV_VALUE = "demo"

# Starting price, drift and volatility per demo symbol make the range switch
# visibly different from ticker to ticker.
_DEMO_PROFILES: Dict[str, Tuple[float, float, float]] = {
    "AAPL": (150.0, 0.10, 0.018),
    "MSFT": (280.0, 0.12, 0.016),
    "NVDA": (45.0, 0.45, 0.032),
    "TSLA": (220.0, 0.05, 0.045),
    "JPM": (130.0, 0.06, 0.014),
    "ASML.AS": (600.0, 0.15, 0.020),
    "CBA.AX": (95.0, 0.04, 0.012),
}


def demo_enabled() -> bool:
    return os.environ.get(DEMO_ENV_VAR, "").strip().lower() == DEMO_ENV_VALUE


def _profile(ticker: str) -> Tuple[float, float, float]:
    if ticker in _DEMO_PROFILES:
        return _DEMO_PROFILES[ticker]
    digest = hashlib.sha256(ticker.encode()).digest()
    start = 40.0 + (digest[0] / 255.0) * 400.0
    drift = 0.02 + (digest[1] / 255.0) * 0.30
    vol = 0.010 + (digest[2] / 255.0) * 0.030
    return start, drift, vol


def demo_ohlcv(
    ticker: str,
    start: Optional[str] = None,
    end: Optional[str] = None,
    period: str = "5y",
) -> pd.DataFrame:
    """Deterministic daily OHLCV series for ``ticker``."""
    start_price, drift, vol = _profile(ticker)
    seed = int(hashlib.sha256(f"{ticker}:series".encode()).hexdigest()[:8], 16)
    rng = np.random.default_rng(seed)

    today = pd.Timestamp.today().normalize()
    if start or end:
        begin = pd.Timestamp(start) if start else today - pd.Timedelta(days=365 * 5)
        finish = pd.Timestamp(end) if end else today + pd.Timedelta(days=1)
    else:
        days = {"1y": 365, "2y": 730, "5y": 1825}.get(period, 1825)
        begin = today - pd.Timedelta(days=days)
        finish = today + pd.Timedelta(days=1)

    index = pd.bdate_range(begin, finish)
    n = len(index)
    if n == 0:
        return pd.DataFrame(columns=["Open", "High", "Low", "Close", "Volume"])

    daily_drift = drift / 252.0
    returns = rng.normal(daily_drift, vol, n)
    closes = start_price * np.exp(np.cumsum(returns))

    opens = closes * np.exp(rng.normal(0, vol * 0.35, n))
    spread = np.abs(rng.normal(0, vol * 0.6, n))
    highs = np.maximum(opens, closes) * (1 + spread)
    lows = np.minimum(opens, closes) * (1 - spread)
    volume = rng.integers(2_000_000, 40_000_000, n).astype(float)

    frame = pd.DataFrame(
        {"Open": opens, "High": highs, "Low": lows, "Close": closes, "Volume": volume},
        index=index,
    )

    # A handful of extreme prints (bad ticks / unadjusted actions) plus one
    # genuine earnings-style gap, mirroring what the display range must cope
    # with on real feeds.
    if n >= 120:
        spike_high = n * 3 // 10
        spike_low = n * 6 // 10
        frame.iloc[spike_high, frame.columns.get_loc("High")] = frame["Close"].iloc[spike_high] * 40
        frame.iloc[spike_low, frame.columns.get_loc("Low")] = frame["Close"].iloc[spike_low] * 0.03
        gap = n * 8 // 10
        frame.loc[frame.index[gap:], ["Open", "High", "Low", "Close"]] = (
            frame.loc[frame.index[gap:], ["Open", "High", "Low", "Close"]] * 1.18
        ).values
        frame.loc[frame.index[spike_low], "Volume"] *= 3

    return frame


def demo_ohlcv_bundle(
    tickers: List[str],
    start: Optional[str] = None,
    end: Optional[str] = None,
    period: str = "5y",
) -> Dict[str, pd.DataFrame]:
    result: Dict[str, pd.DataFrame] = {}
    for ticker in tickers:
        frame = demo_ohlcv(ticker, start=start, end=end, period=period)
        if not frame.empty:
            frame["Ticker"] = ticker
            frame["Region"] = "Demo"
            result[ticker] = frame
    return result


def demo_quote(ticker: str) -> Dict:
    frame = demo_ohlcv(ticker, period="1y")
    if frame.empty:
        return {"ticker": ticker, "error": "No demo data"}

    last = frame.iloc[-1]
    prev = frame.iloc[-2] if len(frame) > 1 else last
    price = float(last["Close"])
    prev_close = float(prev["Close"])
    change = price - prev_close
    change_pct = (change / prev_close * 100) if prev_close else 0.0

    return {
        "ticker": ticker,
        "name": f"{ticker} (synthetic demo)",
        "price": price,
        "prev_close": prev_close,
        "change": change,
        "change_pct": change_pct,
        "open": float(last["Open"]),
        "high": float(last["High"]),
        "low": float(last["Low"]),
        "volume": float(last["Volume"]),
        "currency": "DEMO",
        "region": "Demo",
        "exchange": "Synthetic",
        "timestamp": pd.Timestamp(last.name),
        "age_hours": 0.0,
        "stale": False,
    }


__all__ = ["DEMO_ENV_VAR", "demo_enabled", "demo_ohlcv", "demo_ohlcv_bundle", "demo_quote"]
