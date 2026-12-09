// deck.gl-community
// SPDX-License-Identifier: MIT
// Copyright (c) vis.gl contributors

import type {
  CompositeLayerProps,
  DefaultProps,
  GetPickingInfoParams,
  Layer,
  LayerContext,
  LayersList,
  UpdateParameters,
} from "@deck.gl/core";
import { assert, CompositeLayer } from "@deck.gl/core";
import type { SolidPolygonLayerProps } from "@deck.gl/layers";
import { SolidPolygonLayer } from "@deck.gl/layers";
import * as ga from "@geoarrow/geoarrow-js";
import type * as arrow from "apache-arrow";
import type { FunctionThread } from "threads";
import { BlobWorker, Pool, spawn, Transfer } from "threads";
import type { PoolOptions, QueuedTask } from "threads/dist/master/pool";
import { EXTENSION_NAME } from "../constants";
import type {
  ColorAccessor,
  FloatAccessor,
  GeoArrowPickingInfo,
} from "../types";
import type { GeoArrowExtraPickingProps } from "../utils/picking";
import { getPickingInfo } from "../utils/picking";
import {
  assignAccessor,
  extractAccessorsFromProps,
  getGeometryData,
  getInterleavedPolygon,
  getMultiPolygonResolvedOffsets,
  getPolygonResolvedOffsets,
  invertOffsets,
  isGeomSeparate,
} from "../utils/utils";
import { validateAccessors } from "../utils/validate";

/** A helper function to initialize a worker threadpool for earcut */
export async function initEarcutPool(
  earcutWorkerUrl?: string | URL | null,
  optionsOrSize?: number | PoolOptions,
): Promise<Pool<FunctionThread> | null> {
  let earcutWorkerText: string | null = null;
  if (earcutWorkerUrl !== null && earcutWorkerUrl !== undefined) {
    try {
      earcutWorkerText = await fetch(earcutWorkerUrl).then((resp) =>
        resp.text(),
      );
    } catch (_err) {
      // Network failures should degrade to the synchronous triangulation path
      // instead of rejecting the caller (and leaving the layer blank).
      earcutWorkerText = null;
    }
  }

  if (!earcutWorkerText) {
    return null;
  }

  // Some environments are not able to execute `importScripts`
  // E.g. on a non-served HTML file (e.g. from lonboard export) you get
  // Uncaught DOMException: Failed to execute 'importScripts' on
  // 'WorkerGlobalScope': The script at
  // 'blob:null/4ffb0b98-d1bd-4d9e-be52-998f50829723' failed to load.
  //
  // Additionally, it appears impossible to _catch_ this exception (at least
  // on Chrome), so we'll hack around this by additionally checking if the
  // current file is served from file://
  if (
    typeof window !== "undefined" &&
    window.location?.href?.startsWith("file://")
  ) {
    return null;
  }

  try {
    return Pool<FunctionThread>(
      () => spawn(BlobWorker.fromText(earcutWorkerText)),
      optionsOrSize || 8,
    );
  } catch (_err) {
    return null;
  }
}

/** All properties supported by GeoArrowSolidPolygonLayer */
export type GeoArrowSolidPolygonLayerProps = Omit<
  SolidPolygonLayerProps,
  "data" | "getPolygon" | "getElevation" | "getFillColor" | "getLineColor"
> &
  _GeoArrowSolidPolygonLayerProps &
  CompositeLayerProps;

/** Properties added by GeoArrowSolidPolygonLayer */
type _GeoArrowSolidPolygonLayerProps = {
  data: arrow.RecordBatch;

  /** Polygon geometry accessor. */
  getPolygon?: ga.data.PolygonData | ga.data.MultiPolygonData;

  /** Extrusion height accessor.
   * @default 1000
   */
  getElevation?: FloatAccessor;
  /** Fill color accessor.
   * @default [0, 0, 0, 255]
   */
  getFillColor?: ColorAccessor;
  /** Stroke color accessor.
   * @default [0, 0, 0, 255]
   */
  getLineColor?: ColorAccessor;

  /**
   * If `true`, validate the arrays provided (e.g. chunk lengths)
   * @default true
   */
  _validate?: boolean;

  /** If `true`, print metrics via `console.time`.
   *
   * This is primarily used for logging the time required for earcut
   * triangulation.
   */
  metrics?: boolean;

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
};

// Remove data from the upstream default props
const {
  data: _data,
  getPolygon: _getPolygon,
  ..._defaultProps
} = SolidPolygonLayer.defaultProps;

// Default props added by us
const ourDefaultProps: Pick<
  GeoArrowSolidPolygonLayerProps,
  | "_normalize"
  | "_windingOrder"
  | "_validate"
  | "metrics"
  | "earcutWorkerUrl"
  | "earcutWorkerPoolSize"
> = {
  // Note: this diverges from upstream, where here we default to no
  // normalization
  _normalize: false,
  // Note: this diverges from upstream, where here we default to CCW
  _windingOrder: "CCW",

  _validate: true,
  metrics: false,

  // Note: set this to current version
  earcutWorkerUrl:
    "https://cdn.jsdelivr.net/npm/@geoarrow/geoarrow-js@0.3.0/dist/earcut-worker.min.js",

  // The default is set to 1 because we don't iterate over chunks of a table
  // inside the layer anymore. We only run earcut on a **single** Arrow Polygon
  // array, so we only run a single post message to a thread.
  earcutWorkerPoolSize: 1,
};

// @ts-expect-error Type error in merging default props with ours
const defaultProps: DefaultProps<GeoArrowSolidPolygonLayerProps> = {
  ..._defaultProps,
  ...ourDefaultProps,
};

/** Geometry that was triangulated for a given batch. */
export type GeoArrowTriangulatedGeometry =
  | { kind: "polygon"; polygonData: ga.data.PolygonData }
  | { kind: "multipolygon"; multiPolygonData: ga.data.MultiPolygonData };

/** One incoming data batch, resolved but not yet triangulated. */
type TriangulationRequest = {
  batch: arrow.RecordBatch;
  geometry: GeoArrowTriangulatedGeometry;
  accessors: Record<string, any>;
};

/**
 * A consistent set of inputs for the fill sub-layer.
 *
 * `batch`, `geometry`, `triangles` and `accessors` are always produced together
 * from one `props` object, so a render can never combine geometry from one
 * generation with triangles (or feature colors) from another. Snapshots are
 * replaced atomically, and only for the most recent request.
 *
 * Exported so that `GeoArrowPolygonLayer` can render its outline from exactly
 * the same committed snapshot as the fill.
 */
export type GeoArrowPolygonSnapshot = {
  batch: arrow.RecordBatch;
  geometry: GeoArrowTriangulatedGeometry;
  triangles: Uint32Array;
  /** Accessor props captured alongside this batch. */
  accessors: Record<string, any>;
};

export class GeoArrowSolidPolygonLayer<
  ExtraProps extends object = object,
> extends CompositeLayer<GeoArrowSolidPolygonLayerProps & ExtraProps> {
  static override defaultProps = defaultProps;
  static override layerName = "GeoArrowSolidPolygonLayer";

  declare state: CompositeLayer["state"] & {
    /** Last fully triangulated, self-consistent result. */
    snapshot: GeoArrowPolygonSnapshot | null;
    earcutWorkerPool: Pool<FunctionThread> | null;
    earcutWorkerRequest: Promise<string | null> | null;
    /** Memoized own-pool creation, so concurrent updates share one pool. */
    earcutPoolPromise: Promise<Pool<FunctionThread> | null> | null;
    ownsEarcutWorkerPool: boolean;
    /**
     * The single most-recent request that has not been committed yet.
     *
     * Replacing it supersedes any older in-flight request. Because at most one
     * worker task is ever outstanding (see `pumpPromise`), rapid updates can
     * never build up a queue of pending triangulations.
     */
    pendingRequest: TriangulationRequest | null;
    /** The in-flight processing loop, shared by concurrent `updateData`s. */
    pumpPromise: Promise<void> | null;
    /**
     * Cancellation hooks for worker tasks this layer has queued.
     *
     * Each hook both removes a still-queued task from the pool and settles
     * the awaiting promise with `null`, so finalization never leaves a task
     * promise (or the pump awaiting it) suspended forever.
     */
    pendingCancellations: Set<() => void>;
    /** Set by `finalizeState` so late async results are discarded. */
    finalized: boolean;
  };

  override initializeState(_context: LayerContext): void {
    this.state = {
      snapshot: null,
      earcutWorkerRequest:
        this.props.earcutWorkerUrl === null ||
        this.props.earcutWorkerUrl === undefined
          ? null
          : fetch(this.props.earcutWorkerUrl)
              .then((resp) => resp.text())
              .catch(() => null),
      earcutWorkerPool: this.props.earcutWorkerPool || null,
      earcutPoolPromise: null,
      ownsEarcutWorkerPool: false,
      pendingRequest: null,
      pumpPromise: null,
      pendingCancellations: new Set(),
      finalized: false,
    };
  }

  /**
   * Returns the layer's earcut pool, creating at most one pool.
   *
   * An externally supplied pool is used as-is. Concurrent calls that need to
   * create the layer's own pool share a single memoized promise, so rapid
   * updates can never spawn more than one pool per layer instance.
   */
  async initEarcutPool(): Promise<Pool<FunctionThread> | null> {
    if (this.props.earcutWorkerPool) {
      return this.props.earcutWorkerPool;
    }
    if (this.state.earcutWorkerPool) return this.state.earcutWorkerPool;
    if (this.state.finalized) return null;

    if (!this.state.earcutPoolPromise) {
      this.state.earcutPoolPromise = this._createOwnEarcutPool();
    }
    return this.state.earcutPoolPromise;
  }

  private async _createOwnEarcutPool(): Promise<Pool<FunctionThread> | null> {
    let workerText: string | null = null;
    try {
      workerText = await this.state.earcutWorkerRequest;
    } catch (_err) {
      workerText = null;
    }
    if (!workerText) {
      return null;
    }

    // Some environments are not able to execute `importScripts`
    // E.g. on a non-served HTML file (e.g. from lonboard export) you get
    // Uncaught DOMException: Failed to execute 'importScripts' on
    // 'WorkerGlobalScope': The script at
    // 'blob:null/4ffb0b98-d1bd-4d9e-be52-998f50829723' failed to load.
    //
    // Additionally, it appears impossible to _catch_ this exception (at least
    // on Chrome), so we'll hack around this by additionally checking if the
    // current file is served from file://
    if (
      typeof window !== "undefined" &&
      window.location?.href?.startsWith("file://")
    ) {
      return null;
    }

    if (this.state.finalized) return null;

    let pool: Pool<FunctionThread> | null = null;
    try {
      pool = Pool<FunctionThread>(
        () => spawn(BlobWorker.fromText(workerText as string)),
        this.props.earcutWorkerPoolSize || 1,
      );
    } catch (_err) {
      return null;
    }

    // The layer may have been finalized while the worker source was loading.
    if (this.state.finalized) {
      await pool.terminate(true);
      return null;
    }

    this.state.earcutWorkerPool = pool;
    this.state.ownsEarcutWorkerPool = true;
    return pool;
  }

  override async finalizeState(_context: LayerContext): Promise<void> {
    // Mark the shared state as finalized before any awaits, so in-flight
    // updates cannot call `setState` on a disposed layer and the pump stops
    // scheduling further work.
    this.state.finalized = true;

    // Drop the pending request and cancel any task still waiting in the pool
    // queue. Each hook also settles its awaiting promise with `null`. A task
    // that is already running keeps going on its worker, but its result is
    // discarded because of the `finalized` flag.
    this.state.pendingRequest = null;
    for (const cancel of this.state.pendingCancellations) {
      try {
        cancel();
      } catch (_err) {
        // Ignore failures from tasks that already started running.
      }
    }
    this.state.pendingCancellations.clear();

    // Only terminate a pool that this layer created itself. A shared pool
    // supplied through props belongs to the caller, so it is intentionally
    // left untouched (including any of its in-flight tasks).
    if (this.state.ownsEarcutWorkerPool) {
      const pool = this.state.earcutWorkerPool;
      this.state.earcutWorkerPool = null;
      this.state.earcutPoolPromise = null;
      this.state.ownsEarcutWorkerPool = false;
      if (pool) {
        try {
          // Force-terminate so finalization cannot hang on a stuck worker and
          // no worker outlives the layer.
          await pool.terminate(true);
        } catch (_err) {
          // The pool is already unusable; nothing else to clean up.
        }
      }
    }
  }

  /**
   * Requests triangulation of the current data batch.
   *
   * Updates coalesce: only the newest request is kept, older pending requests
   * are dropped, and the returned promise resolves once the layer has either
   * committed the newest result or determined that a newer request has taken
   * its place. At most one worker task is ever outstanding, so the wait for a
   * fill to become visible does not grow with the number of updates.
   */
  updateData(): Promise<void> {
    if (this.state.finalized) return Promise.resolve();

    const props = this.props;
    let geometry: GeoArrowTriangulatedGeometry;
    try {
      geometry = this._resolveGeometry(props, props.data);
    } catch (error) {
      // Keep the last good snapshot rather than blanking the layer.
      this.raiseError(
        error instanceof Error ? error : new Error(String(error)),
        "triangulation",
      );
      return Promise.resolve();
    }

    const [accessors] = extractAccessorsFromProps(props, ["getPolygon"]);
    const request: TriangulationRequest = {
      batch: props.data,
      geometry,
      accessors,
    };
    // Replacing the slot supersedes any older, uncommitted request.
    this.state.pendingRequest = request;

    this._ensurePump();
    return this.state.pumpPromise ?? Promise.resolve();
  }

  /**
   * Starts the single-consumer pump if it is not already running.
   *
   * Assignment happens synchronously before any `.then` callback can run, so
   * a pump that finishes quickly cannot leave a stale resolved promise behind.
   */
  private _ensurePump(): void {
    if (this.state.pumpPromise) return;
    const pump = this._pumpLoop();
    this.state.pumpPromise = pump;
    const onSettled = () => {
      if (this.state.pumpPromise === pump) {
        this.state.pumpPromise = null;
      }
      // A request may have arrived exactly as the loop was exiting.
      if (!this.state.finalized && this.state.pendingRequest) {
        this._ensurePump();
      }
    };
    pump.then(onSettled, onSettled);
  }

  /**
   * The single-consumer loop that drains the request slot.
   *
   * It always triangulates the request that is current *when a worker frees
   * up*, so if 50 updates arrive while one task runs, only the last is ever
   * queued: intermediates are coalesced instead of accumulating.
   */
  private async _pumpLoop(): Promise<void> {
    while (!this.state.finalized) {
      const request = this.state.pendingRequest;
      if (!request) return;
      // Claim the request: a newer update will install a fresh slot value,
      // which this loop picks up on its next iteration.
      this.state.pendingRequest = null;

      let triangles: Uint32Array | null;
      try {
        triangles = await this._triangulate(request.geometry);
      } catch (error) {
        if (this.state.finalized) return;
        // Asynchronous *and* synchronous triangulation failed; keep the
        // last good snapshot rather than blanking the layer.
        this.raiseError(
          error instanceof Error ? error : new Error(String(error)),
          "triangulation",
        );
        continue;
      }

      if (this.state.finalized || !triangles) continue;

      // Only the newest committed request may be visible. If an update
      // arrived while this task ran, the slot is non-empty again and the
      // freshly computed result is already stale.
      if (this.state.pendingRequest) continue;

      this.setState({
        snapshot: {
          batch: request.batch,
          geometry: request.geometry,
          triangles,
          accessors: request.accessors,
        },
      });
      // The parent composite (GeoArrowPolygonLayer) renders the outline from
      // this layer's committed snapshot, so it must regenerate its sublayers
      // once a new snapshot becomes visible.
      this.parent?.setNeedsUpdate?.();
    }
  }

  private _resolveGeometry(
    props: GeoArrowSolidPolygonLayerProps,
    batch: arrow.RecordBatch,
  ): GeoArrowTriangulatedGeometry {
    // Prefer an explicitly supplied geometry accessor, matching what the
    // render path would otherwise use.
    const geometryColumn = props.getPolygon;
    if (geometryColumn !== undefined) {
      if (ga.data.isPolygonData(geometryColumn)) {
        return { kind: "polygon", polygonData: geometryColumn };
      }
      if (ga.data.isMultiPolygonData(geometryColumn)) {
        return { kind: "multipolygon", multiPolygonData: geometryColumn };
      }
      throw new Error(
        "getPolygon should be an arrow Data of Polygon or MultiPolygon type",
      );
    }

    const polygonData = getGeometryData(batch, EXTENSION_NAME.POLYGON);
    if (polygonData !== null && ga.data.isPolygonData(polygonData)) {
      return { kind: "polygon", polygonData };
    }

    const multiPolygonData = getGeometryData(
      batch,
      EXTENSION_NAME.MULTIPOLYGON,
    );
    if (
      multiPolygonData !== null &&
      ga.data.isMultiPolygonData(multiPolygonData)
    ) {
      return { kind: "multipolygon", multiPolygonData };
    }

    throw new Error("geometryColumn not Polygon or MultiPolygon");
  }

  /** Triangulate through the worker pool, falling back to the main thread. */
  private async _triangulate(
    geometry: GeoArrowTriangulatedGeometry,
  ): Promise<Uint32Array | null> {
    const runOnWorker = (
      worker: FunctionThread<[unknown], Uint32Array>,
    ): Promise<Uint32Array> =>
      geometry.kind === "polygon"
        ? this._earcutPolygonOnWorker(worker, geometry.polygonData)
        : this._earcutMultiPolygonOnWorker(worker, geometry.multiPolygonData);
    const runSync = (): Uint32Array =>
      geometry.kind === "polygon"
        ? this._earcutPolygonVectorMainThread(geometry.polygonData)
        : this._earcutMultiPolygonVectorMainThread(geometry.multiPolygonData);

    return this._runEarcut(runOnWorker, runSync);
  }

  private async _runEarcut(
    runOnWorker: (
      worker: FunctionThread<[unknown], Uint32Array>,
    ) => Promise<Uint32Array>,
    runSync: () => Uint32Array,
  ): Promise<Uint32Array | null> {
    if (this.state.finalized) return null;

    let pool: Pool<FunctionThread> | null = null;
    try {
      pool = await this.initEarcutPool();
    } catch (_err) {
      // Pool creation is best-effort; the synchronous path is the fallback.
      pool = null;
    }
    if (this.state.finalized) return null;

    if (pool) {
      const metricId = `${Date.now()}-${Math.floor(Math.random() * 1000)}`;
      if (this.props.metrics) {
        console.time(metricId);
      }
      try {
        const task = this._queueEarcutTask(pool, runOnWorker);
        const result = await task;
        if (this.props.metrics) {
          console.timeEnd(metricId);
        }
        // A null result means the layer was finalized while the task was in
        // flight; there is nothing left to render.
        if (this.state.finalized) return null;
        if (result) return result;
      } catch (_err) {
        if (this.props.metrics) {
          console.timeEnd(metricId);
        }
        if (this.state.finalized) return null;
        // Asynchronous triangulation failed (worker spawn, message transfer or
        // earcut error). Fall through to the synchronous path so the layer can
        // still render instead of staying blank.
      }
    }

    if (this.state.finalized) return null;
    return runSync();
  }

  /**
   * Queues one worker task and returns a promise that additionally settles
   * with `null` if the layer is finalized before the task finishes.
   *
   * Only one such task is in flight per layer at a time (the pump enforces
   * this), so this never contributes to queue growth.
   */
  private _queueEarcutTask(
    pool: Pool<FunctionThread>,
    runOnWorker: (
      worker: FunctionThread<[unknown], Uint32Array>,
    ) => Promise<Uint32Array>,
  ): Promise<Uint32Array | null> {
    return new Promise<Uint32Array | null>((resolve, reject) => {
      if (this.state.finalized) {
        resolve(null);
        return;
      }
      let task: QueuedTask<FunctionThread, Uint32Array>;
      try {
        task = pool.queue(runOnWorker);
      } catch (error) {
        reject(error);
        return;
      }

      let settled = false;
      let cancel: () => void = () => {};

      const finish = (fn: (value: any) => void, value: unknown): void => {
        if (settled) return;
        settled = true;
        this.state.pendingCancellations.delete(cancel);
        fn(value);
      };

      // Cancel a task that is still queued and settle our promise, so a
      // finalizing layer never waits forever on a dropped task.
      cancel = (): void => {
        try {
          task.cancel();
        } catch (_err) {
          // A running task cannot be cancelled; its result will be discarded.
        }
        finish(resolve, null);
      };
      this.state.pendingCancellations.add(cancel);

      task.then(
        (value) => finish(resolve, value),
        (error) => finish(reject, error),
      );
    });
  }

  private _earcutPolygonOnWorker(
    worker: FunctionThread<[unknown], Uint32Array>,
    polygonData: ga.data.PolygonData,
  ): Promise<Uint32Array> {
    // TODO: Note here that [when applicable] we do this conversion twice -
    // one for triangulation (earcut) here and the other for rendering later.
    const interleavedPolygonData = isGeomSeparate(polygonData)
      ? getInterleavedPolygon(polygonData)
      : polygonData;
    const [preparedPolygonData, arrayBuffers] = ga.worker.preparePostMessage(
      interleavedPolygonData,
      true,
    );
    return worker(
      Transfer(preparedPolygonData, arrayBuffers),
    ) as Promise<Uint32Array>;
  }

  private _earcutMultiPolygonOnWorker(
    worker: FunctionThread<[unknown], Uint32Array>,
    multiPolygonData: ga.data.MultiPolygonData,
  ): Promise<Uint32Array> {
    let polygonData = ga.child.getMultiPolygonChild(multiPolygonData);
    // TODO: Note here that [when applicable] we do this conversion twice -
    // one for triangulation (earcut) here and the other for rendering later.
    if (isGeomSeparate(polygonData)) {
      polygonData = getInterleavedPolygon(polygonData);
    }
    const [preparedPolygonData, arrayBuffers] = ga.worker.preparePostMessage(
      polygonData,
      true,
    );
    return worker(
      Transfer(preparedPolygonData, arrayBuffers),
    ) as Promise<Uint32Array>;
  }

  async _earcutPolygonData(
    polygonData: ga.data.PolygonData,
  ): Promise<Uint32Array | null> {
    return this._runEarcut(
      (worker) => this._earcutPolygonOnWorker(worker, polygonData),
      () => this._earcutPolygonVectorMainThread(polygonData),
    );
  }

  _earcutPolygonVectorMainThread(
    polygonData: ga.data.PolygonData,
  ): Uint32Array {
    // TODO: Note here that [when applicable] we do this conversion twice - one
    // for triangulation (earcut) here and the other for rendering later.
    if (isGeomSeparate(polygonData)) {
      polygonData = getInterleavedPolygon(polygonData);
    }
    return ga.algorithm.earcut(polygonData);
  }

  async _earcutMultiPolygonData(
    multiPolygonData: ga.data.MultiPolygonData,
  ): Promise<Uint32Array | null> {
    return this._runEarcut(
      (worker) => this._earcutMultiPolygonOnWorker(worker, multiPolygonData),
      () => this._earcutMultiPolygonVectorMainThread(multiPolygonData),
    );
  }

  _earcutMultiPolygonVectorMainThread(
    multiPolygonData: ga.data.MultiPolygonData,
  ): Uint32Array {
    let polygonData = ga.child.getMultiPolygonChild(multiPolygonData);
    // TODO: Note here that [when applicable] we do this conversion twice -
    // one for triangulation (earcut) here and the other for rendering later.
    if (isGeomSeparate(polygonData)) {
      polygonData = getInterleavedPolygon(polygonData);
    }
    return ga.algorithm.earcut(polygonData);
  }

  override updateState({ changeFlags }: UpdateParameters<this>): void {
    if (changeFlags.dataChanged) {
      // `updateData` is intentionally not awaited: it resolves on the next
      // microtask/worker completion and commits an atomic snapshot via
      // `setState`, which schedules a re-render of this layer.
      void this.updateData();
    }
  }

  override getPickingInfo(
    params: GetPickingInfoParams & {
      sourceLayer: { props: GeoArrowExtraPickingProps };
    },
  ): GeoArrowPickingInfo {
    // Picking must decode against the same batch that produced the fill, not
    // against newer props that may already have replaced it.
    const batch = this.state.snapshot?.batch ?? this.props.data;
    return getPickingInfo(params, batch);
  }

  /**
   * The snapshot this layer last committed for rendering.
   *
   * Used by `GeoArrowPolygonLayer` to render its outline from exactly the same
   * geometry/triangulation generation as the fill.
   */
  getCommittedSnapshot(): GeoArrowPolygonSnapshot | null {
    return this.state.snapshot;
  }

  /** Accessors from the current props, excluding the geometry accessor. */
  private _liveAccessors(): Record<string, any> {
    const [accessors] = extractAccessorsFromProps(this.props, ["getPolygon"]);
    return accessors;
  }

  renderLayers(): Layer<object> | LayersList | null {
    const snapshot = this.state.snapshot;
    if (!snapshot) {
      // Triangulation has not produced a consistent result yet. Rendering
      // nothing (rather than stale triangles over new geometry) avoids both
      // mismatched fills and silently-wrong output.
      return null;
    }

    if (snapshot.geometry.kind === "polygon") {
      return this._renderPolygonLayer(snapshot, snapshot.geometry.polygonData);
    }
    return this._renderMultiPolygonLayer(
      snapshot,
      snapshot.geometry.multiPolygonData,
    );
  }

  _renderPolygonLayer(
    snapshot: GeoArrowPolygonSnapshot,
    polygonData: ga.data.PolygonData,
  ): Layer<object> | LayersList | null {
    const batch = snapshot.batch;
    // When the snapshot is older than the current props (an update is still
    // triangulating), use the accessors captured with the snapshot's batch so
    // per-feature values match that geometry. When it *is* the current batch,
    // read live props so attribute-only changes (e.g. a color update with no
    // data change) still take effect.
    const accessors =
      batch === this.props.data ? this._liveAccessors() : snapshot.accessors;

    if (this.props._validate) {
      assert(ga.data.isPolygonData(polygonData));
      validateAccessors(accessors, batch);
    }

    const otherProps = extractAccessorsFromProps(this.props, ["getPolygon"])[1];

    if (isGeomSeparate(polygonData)) {
      polygonData = getInterleavedPolygon(polygonData);
    }
    const ringData = ga.child.getPolygonChild(polygonData);
    const pointData = ga.child.getLineStringChild(ringData);
    const coordData = ga.child.getPointChild(pointData);

    const nDim = pointData.type.listSize;

    const flatCoordinateArray = coordData.values;

    const resolvedRingOffsets = getPolygonResolvedOffsets(polygonData);

    const earcutTriangles = snapshot.triangles;

    const props: SolidPolygonLayerProps = {
      // Note: because this is a composite layer and not doing the rendering
      // itself, we still have to pass in our defaultProps
      ...ourDefaultProps,
      ...otherProps,

      id: `${this.props.id}-geoarrow-solid-polygon`,
      data: {
        // @ts-expect-error passed through to enable use by function accessors
        data: batch,
        // Number of geometries
        length: polygonData.length,
        // Offsets into coordinateArray where each polygon starts
        startIndices: resolvedRingOffsets,
        attributes: {
          getPolygon: { value: flatCoordinateArray, size: nDim },
          indices: { value: earcutTriangles, size: 1 },
        },
      },
    };

    for (const [propName, propInput] of Object.entries(accessors)) {
      assignAccessor({
        props,
        propName,
        propInput,
        geomCoordOffsets: resolvedRingOffsets,
      });
    }

    return new SolidPolygonLayer(this.getSubLayerProps(props));
  }

  _renderMultiPolygonLayer(
    snapshot: GeoArrowPolygonSnapshot,
    multiPolygonData: ga.data.MultiPolygonData,
  ): Layer<object> | LayersList | null {
    const batch = snapshot.batch;
    const accessors =
      batch === this.props.data ? this._liveAccessors() : snapshot.accessors;

    if (this.props._validate) {
      assert(ga.data.isMultiPolygonData(multiPolygonData));
      validateAccessors(accessors, batch);
    }

    const otherProps = extractAccessorsFromProps(this.props, ["getPolygon"])[1];

    let polygonData = ga.child.getMultiPolygonChild(multiPolygonData);
    if (isGeomSeparate(polygonData)) {
      polygonData = getInterleavedPolygon(polygonData);
    }
    const ringData = ga.child.getPolygonChild(polygonData);
    const pointData = ga.child.getLineStringChild(ringData);
    const coordData = ga.child.getPointChild(pointData);

    const nDim = pointData.type.listSize;

    const geomOffsets = multiPolygonData.valueOffsets;
    const flatCoordinateArray = coordData.values;

    const earcutTriangles = snapshot.triangles;

    // NOTE: we have two different uses of offsets. One is for _rendering_
    // each polygon. The other is for mapping _accessor attributes_ from one
    // value per feature to one value per vertex. And for that we need to use
    // these offsets in two different ways.
    //
    // TODO: Don't construct the offsets twice from scratch? I.e. from the
    // polygon-to-coord offsets you should be able to infer the
    // multi-polygon-to-coord offsets? Or something like that
    const resolvedPolygonToCoordOffsets =
      getPolygonResolvedOffsets(polygonData);

    const resolvedMultiPolygonToCoordOffsets =
      getMultiPolygonResolvedOffsets(multiPolygonData);

    const props: SolidPolygonLayerProps = {
      // Note: because this is a composite layer and not doing the rendering
      // itself, we still have to pass in our defaultProps
      ...ourDefaultProps,
      ...otherProps,

      id: `${this.props.id}-geoarrow-solid-polygon-multi`,
      data: {
        // @ts-expect-error passed through to enable use by function accessors
        data: batch,
        // Map from expanded multi-geometry index to original index
        // Used both in picking and for function callbacks
        invertedGeomOffsets: invertOffsets(geomOffsets),
        // Number of polygons
        // Note: this needs to be the length one level down, because we're
        // rendering the polygons, not the multipolygons
        length: polygonData.length,
        // Offsets into coordinateArray where each single-polygon starts
        //
        // Note that this is polygonToCoordOffsets and not geomToCoordOffsets
        // because we're rendering each part of the MultiPolygon individually
        startIndices: resolvedPolygonToCoordOffsets,
        attributes: {
          getPolygon: { value: flatCoordinateArray, size: nDim },
          indices: { value: earcutTriangles, size: 1 },
          // instancePickingColors: {
          //   value: encodePickingColors(
          //     resolvedMultiPolygonToCoordOffsets,
          //     this.encodePickingColor
          //   ),
          //   size: 3,
          // },
        },
      },
    };

    for (const [propName, propInput] of Object.entries(accessors)) {
      assignAccessor({
        props,
        propName,
        propInput,
        geomCoordOffsets: resolvedMultiPolygonToCoordOffsets,
      });
    }

    const finalProps = this.getSubLayerProps(props);
    return new SolidPolygonLayer(finalProps);
  }
}
