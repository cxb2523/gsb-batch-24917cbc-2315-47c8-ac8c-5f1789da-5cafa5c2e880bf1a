"""
Zephyr – Utility helpers
Metrics and plotting functions.
"""

from .metrics import (
    mae,
    rmse,
    directional_accuracy,
    evaluate_forecast,
    sharpe_ratio,
    max_drawdown,
    value_at_risk,
)
from .plotting import (
    CHART_HEIGHT,
    CHART_WIDTH,
    build_candlestick_figure,
    plot_candlestick,
)
from .chart_range import PriceDisplayRange, compute_display_range
from .chart_export import (
    ChartExportError,
    ChartExporter,
    ExportedImage,
    export_figure_png,
)

__all__ = [
    # Metrics
    "mae",
    "rmse",
    "directional_accuracy",
    "evaluate_forecast",
    "sharpe_ratio",
    "max_drawdown",
    "value_at_risk",
    # Plotting
    "CHART_HEIGHT",
    "CHART_WIDTH",
    "build_candlestick_figure",
    "plot_candlestick",
    # Chart range
    "PriceDisplayRange",
    "compute_display_range",
    # Chart export
    "ChartExportError",
    "ChartExporter",
    "ExportedImage",
    "export_figure_png",
]
