// deck.gl-community
// SPDX-License-Identifier: MIT
// Copyright (c) vis.gl contributors

import type {
  CompositeLayerProps,
  DefaultProps,
  GetPickingInfoParams,
  Layer,
  LayersList,
} from "@deck.gl/core";
import { CompositeLayer } from "@deck.gl/core";
import type { PolygonLayerProps } from "@deck.gl/layers";
import { PolygonLayer } from "@deck.gl/layers";
import * as ga from "@geoarrow/geoarrow-js";
import * as arrow from "apache-arrow";
import type { FunctionThread, Pool } from "threads";
import type {
  ColorAccessor,
  FloatAccessor,
  GeoArrowPickingInfo,
} from "../types";
import type { GeoArrowExtraPickingProps } from "../utils/picking";
import { GeoArrowPathLayer } from "./path-layer";
import type { GeoArrowPolygonSnapshot } from "./solid-polygon-layer";
import { GeoArrowSolidPolygonLayer } from "./solid-polygon-layer";

/**
 * Get the exterior of a PolygonVector or PolygonData as a MultiLineString
 *
 * Note that casting to a MultiLineString is a no-op of the underlying data
 * structure. For the purposes of the PolygonLayer we don't want to cast to a
 * LineString because that would change the number of rows in the table.
 */
export function getPolygonExterior(
  input: ga.vector.PolygonVector,
): ga.vector.MultiLineStringVector;
export function getPolygonExterior(
  input: ga.data.PolygonData,
): ga.data.MultiLineStringData;

export function getPolygonExterior(
  input: ga.vector.PolygonVector | ga.data.PolygonData,
): ga.vector.MultiLineStringVector | ga.data.MultiLineStringData {
  if ("data" in input) {
    return new arrow.Vector(input.data.map((data) => getPolygonExterior(data)));
  }

  return input;
}

/**
 * Get the exterior of a MultiPolygonVector or MultiPolygonData
 *
 * Note that for the purposes of the PolygonLayer, we don't want to change the
 * number of rows in the table. Instead, we convert each MultiPolygon to a
 * single MultiLineString, combining all exteriors of each contained Polygon
 * into a single united MultiLineString.
 *
 * This means that we need to condense both two offset buffers from the
 * MultiPolygonVector/Data (geomOffsets and polygonOffsets) into a single
 * `geomOffsets` for the new MultiLineStringVector/Data.
 */
export function getMultiPolygonExterior(
  input: ga.vector.MultiPolygonVector,
): ga.vector.MultiLineStringVector;
export function getMultiPolygonExterior(
  input: ga.data.MultiPolygonData,
): ga.data.MultiLineStringData;

export function getMultiPolygonExterior(
  input: ga.vector.MultiPolygonVector | ga.data.MultiPolygonData,
): ga.vector.MultiLineStringVector | ga.data.MultiLineStringData {
  if ("data" in input) {
    return new arrow.Vector(
      input.data.map((data) => getMultiPolygonExterior(data)),
    );
  }

  const geomOffsets: Int32Array = input.valueOffsets;
  const polygonData = ga.child.getMultiPolygonChild(input);
  const polygonOffsets: Int32Array = polygonData.valueOffsets;
  const lineStringData = ga.child.getPolygonChild(polygonData);

  const resolvedOffsets = new Int32Array(geomOffsets.length);
  for (let i = 0; i < resolvedOffsets.length; ++i) {
    // Perform the lookup
    resolvedOffsets[i] = polygonOffsets[geomOffsets[i]];
  }

  return arrow.makeData({
    type: new arrow.List(polygonData.type.children[0]),
    length: input.length,
    nullCount: input.nullCount,
    nullBitmap: input.nullBitmap,
    child: lineStringData,
    valueOffsets: resolvedOffsets,
  });
}

/** All properties supported by GeoArrowPolygonLayer */
export type GeoArrowPolygonLayerProps = Omit<
  PolygonLayerProps,
  | "data"
  | "getPolygon"
  | "getFillColor"
  | "getLineColor"
  | "getLineWidth"
  | "getElevation"
> &
  _GeoArrowPolygonLayerProps &
  CompositeLayerProps;

/** Properties added by GeoArrowPolygonLayer */
type _GeoArrowPolygonLayerProps = {
  data: arrow.RecordBatch;

  /** Polygon geometry accessor. */
  getPolygon?: ga.data.PolygonData | ga.data.MultiPolygonData;
  /** Fill color accessor.
   * @default [0, 0, 0, 255]
   */
  getFillColor?: ColorAccessor;
  /** Stroke color accessor.
   * @default [0, 0, 0, 255]
   */
  getLineColor?: ColorAccessor;
  /**
   * Line width value of accessor.
   * @default 1
   */
  getLineWidth?: FloatAccessor;
  /**
   * Elevation value of accessor.
   *
   * Only used if `extruded: true`.
   *
   * @default 1000
   */
  getElevation?: FloatAccessor;

  /** A worker pool for earcut triangulation.
   *
   * You can use the `initEarcutPool` helper function to create a pool. This is
   * helpful if you're rendering many Polygon layers and want to share a pool
   * between them.
   *
   * If not provided, a pool will be created automatically.
   *
   * As of v0.4, layers have been refactored to take in a _RecordBatch_ as
   * input, instead of a table. An externally supplied pool is shared and never
   * terminated by the layer; a pool created by the layer itself is reused for
   * all updates and terminated when the layer is finalized. Sharing one pool
   * between several polygon layers is still recommended to avoid spawning one
   * pool per layer.
   */
  earcutWorkerPool?: Pool<FunctionThread> | null;

  /**
   * URL to worker that performs earcut triangulation.
   *
   * By default this loads from the jsdelivr CDN, but end users may want to host
   * this on their own domain.
   */
  earcutWorkerUrl?: string | URL | null;

  /**
   * The number of workers used for the earcut thread pool.
   */
  earcutWorkerPoolSize?: number;

  /**
   * If `true`, validate the arrays provided (e.g. chunk lengths)
   * @default true
   */
  _validate?: boolean;
};

// Remove data and getPolygon from the upstream default props
const {
  data: _data,
  getPolygon: _getPolygon,
  ..._defaultProps
} = PolygonLayer.defaultProps;

// Default props added by us
const ourDefaultProps: Pick<
  GeoArrowPolygonLayerProps,
  "_normalize" | "_windingOrder" | "_validate"
> = {
  // Note: this diverges from upstream, where here we default to no
  // normalization
  _normalize: false,
  // Note: this diverges from upstream, where here we default to CCW
  _windingOrder: "CCW",

  _validate: true,
};

// @ts-expect-error Type error in merging default props with ours
const defaultProps: DefaultProps<GeoArrowPolygonLayerProps> = {
  ..._defaultProps,
  ...ourDefaultProps,
};

const defaultLineColor: [number, number, number, number] = [0, 0, 0, 255];

/** The `GeoArrowPolygonLayer` renders filled, stroked and/or extruded polygons.
 *
 * GeoArrowPolygonLayer is a CompositeLayer that wraps the
 * GeoArrowSolidPolygonLayer and the GeoArrowPathLayer.
 */
export class GeoArrowPolygonLayer<
  ExtraProps extends object = object,
> extends CompositeLayer<Required<GeoArrowPolygonLayerProps> & ExtraProps> {
  static override defaultProps = defaultProps;
  static override layerName = "GeoArrowPolygonLayer";

  override getPickingInfo(
    params: GetPickingInfoParams & {
      sourceLayer: { props: GeoArrowExtraPickingProps };
    },
  ): GeoArrowPickingInfo {
    // Propagate the picked info from the SolidPolygonLayer
    return params.info;
  }

  /**
   * The snapshot the fill sub-layer last committed.
   *
   * The outline is always rendered from the same committed snapshot as the
   * fill, so an in-flight update can never pair new outline geometry with old
   * triangulation (or vice versa).
   */
  private _getCommittedSnapshot(): GeoArrowPolygonSnapshot | null {
    const fillLayer = this.getSubLayers().find(
      (layer) => layer.id === `${this.props.id}-fill`,
    ) as
      | (Layer & {
          getCommittedSnapshot?: () => GeoArrowPolygonSnapshot | null;
        })
      | undefined;
    if (fillLayer && typeof fillLayer.getCommittedSnapshot === "function") {
      return fillLayer.getCommittedSnapshot();
    }
    return null;
  }

  renderLayers(): Layer<object> | LayersList | null {
    const { data: batch } = this.props;
    const snapshot = this._getCommittedSnapshot();

    const FillLayer = this.getSubLayerClass("fill", GeoArrowSolidPolygonLayer);
    const StrokeLayer = this.getSubLayerClass("stroke", GeoArrowPathLayer);

    // Layer composition props
    const {
      stroked,
      filled,
      extruded,
      wireframe,
      _normalize,
      _windingOrder,
      elevationScale,
      transitions,
      positionFormat,
    } = this.props;

    // Rendering props underlying layer
    const {
      lineWidthUnits,
      lineWidthScale,
      lineWidthMinPixels,
      lineWidthMaxPixels,
      lineJointRounded,
      lineMiterLimit,
      lineDashJustified,
    } = this.props;

    // Accessor props for underlying layers
    const {
      getFillColor,
      getLineColor,
      getLineWidth,
      getElevation,
      getPolygon,
      updateTriggers,
      material,
      earcutWorkerPool,
      earcutWorkerPoolSize,
      earcutWorkerUrl,
    } = this.props;

    // The fill sub-layer always receives the *current* batch so that it can
    // triangulate new data. Until it commits that snapshot it keeps drawing
    // its previous, self-consistent result.
    const polygonLayer = new FillLayer(
      {
        // _dataDiff,
        extruded,
        elevationScale,

        filled,
        wireframe,
        _normalize,
        _windingOrder,

        getElevation,
        getFillColor,
        getLineColor: extruded && wireframe ? getLineColor : defaultLineColor,

        material,
        transitions,

        earcutWorkerPool,
        earcutWorkerPoolSize,
        earcutWorkerUrl,
      },
      this.getSubLayerProps({
        id: "fill",
        updateTriggers: updateTriggers && {
          getPolygon: updateTriggers.getPolygon,
          getElevation: updateTriggers.getElevation,
          getFillColor: updateTriggers.getFillColor,
          getLineColor: updateTriggers.getLineColor,
        },
      }),
      {
        data: batch,
        positionFormat,
        getPolygon,
      },
    );

    // The outline is only rendered once the fill has committed a consistent
    // snapshot, and then from exactly that snapshot's batch and geometry.
    let getPath: ga.data.MultiLineStringData | null = null;
    let outlineBatch: arrow.RecordBatch | null = null;
    if (snapshot) {
      outlineBatch = snapshot.batch;
      getPath =
        snapshot.geometry.kind === "polygon"
          ? getPolygonExterior(snapshot.geometry.polygonData)
          : getMultiPolygonExterior(snapshot.geometry.multiPolygonData);
    }

    // Polygon line layer
    const polygonLineLayer =
      !extruded &&
      stroked &&
      getPath !== null &&
      outlineBatch !== null &&
      new StrokeLayer(
        {
          // _dataDiff,
          widthUnits: lineWidthUnits,
          widthScale: lineWidthScale,
          widthMinPixels: lineWidthMinPixels,
          widthMaxPixels: lineWidthMaxPixels,
          jointRounded: lineJointRounded,
          miterLimit: lineMiterLimit,
          dashJustified: lineDashJustified,

          // Already normalized, and since they had been polygons, we know that
          // the lines are a loop.
          _pathType: "loop",

          transitions: transitions && {
            getWidth: transitions.getLineWidth,
            getColor: transitions.getLineColor,
            getPath: transitions.getPolygon,
          },

          getColor: this.getSubLayerAccessor(getLineColor),
          getWidth: this.getSubLayerAccessor(getLineWidth),
        },
        this.getSubLayerProps({
          id: "stroke",
          updateTriggers: updateTriggers && {
            getWidth: updateTriggers.getLineWidth,
            getColor: updateTriggers.getLineColor,
            getDashArray: updateTriggers.getLineDashArray,
          },
        }),
        {
          data: outlineBatch,
          positionFormat,
          getPath,
          // We only pick solid polygon layers, not the path layers
          pickable: false,
        },
      );

    const layers = [
      // If not extruded: flat fill layer is drawn below outlines
      !extruded && polygonLayer,
      polygonLineLayer,
      // If extruded: draw fill layer last for correct blending behavior
      extruded && polygonLayer,
    ];
    return layers;
  }
}
