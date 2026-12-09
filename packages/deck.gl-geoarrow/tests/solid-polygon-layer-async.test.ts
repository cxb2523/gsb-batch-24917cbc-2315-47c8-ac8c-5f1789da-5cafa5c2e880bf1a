import * as ga from "@geoarrow/geoarrow-js";
import type * as arrow from "apache-arrow";
import * as arrowNs from "apache-arrow";
import type { FunctionThread, Pool } from "threads";
import { afterEach, describe, expect, it } from "vitest";
import { GeoArrowSolidPolygonLayer } from "../src/layers/solid-polygon-layer.js";

// ---------------------------------------------------------------------------
// A deterministic, manual pool
//
// Tests decide exactly when each queued task starts and finishes (and whether
// it fails), so the asynchronous interleavings under test are reproducible.
// ---------------------------------------------------------------------------

type ManualTask = {
  run: (worker: unknown) => Promise<Uint32Array>;
  cancel: () => void;
  then: Promise<Uint32Array>["then"];
  resolve: (value: Uint32Array) => void;
  reject: (error: Error) => void;
  cancelled: boolean;
  started: boolean;
  settled: boolean;
};

type ManualPool = {
  tasks: ManualTask[];
  terminated: boolean;
  terminateCalls: Array<boolean | undefined>;
  queue: (run: (worker: unknown) => Promise<Uint32Array>) => ManualTask;
  terminate: (force?: boolean) => Promise<void>;
  completed: (allowResolvingImmediately?: boolean) => Promise<void>;
  settled: () => Promise<Error[]>;
  events: () => unknown;
};

function createManualPool(): ManualPool {
  const tasks: ManualTask[] = [];
  const pool: ManualPool = {
    tasks,
    terminated: false,
    terminateCalls: [],
    queue(run) {
      if (pool.terminated) {
        throw new Error("Cannot schedule pool tasks after terminate()");
      }
      let rawResolve!: (value: Uint32Array) => void;
      let rawReject!: (error: Error) => void;
      const raw = new Promise<Uint32Array>((resolve, reject) => {
        rawResolve = resolve;
        rawReject = reject;
      });
      const task: ManualTask = {
        run,
        cancel: () => {
          // Mirror threads.js: only tasks that have not started are
          // removable. A running task keeps going and the caller must discard
          // its result.
          if (task.started || task.settled) return;
          task.cancelled = true;
        },
        // threads.js `QueuedTask`s are thenable; mirror that contract.
        // biome-ignore lint/suspicious/noThenProperty: intentionally a thenable
        then: raw.then.bind(raw),
        resolve: (value) => {
          if (task.settled) return;
          task.settled = true;
          rawResolve(value);
        },
        reject: (error) => {
          if (task.settled) return;
          task.settled = true;
          rawReject(error);
        },
        cancelled: false,
        started: false,
        settled: false,
      };
      tasks.push(task);
      return task;
    },
    terminate(force) {
      pool.terminateCalls.push(force);
      pool.terminated = true;
      return Promise.resolve();
    },
    completed: () => Promise.resolve(),
    settled: () => Promise.resolve([]),
    events: () => ({ subscribe: () => ({ unsubscribe: () => {} }) }),
  };
  return pool;
}

function asPool(pool: ManualPool) {
  return pool as unknown as Pool<FunctionThread>;
}

/** In-process stand-in for the earcut worker. */
async function earcutWorker(payload: unknown): Promise<Uint32Array> {
  const message = payload as { send: ga.data.PolygonData };
  const polygonData = ga.worker.rehydrateData(structuredClone(message.send));
  return ga.algorithm.earcut(polygonData);
}

/** Start a task (marking it un-cancellable) without resolving the layer. */
async function startTask(task: ManualTask): Promise<Uint32Array> {
  task.started = true;
  return task.run(earcutWorker);
}

/** Start and complete a task. Returns null if it was cancelled while queued. */
async function runTask(task: ManualTask): Promise<Uint32Array | null> {
  if (task.cancelled) return null;
  const result = await startTask(task);
  task.resolve(result);
  return result;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// ---------------------------------------------------------------------------
// GeoArrow fixtures
// ---------------------------------------------------------------------------

/** A square polygon whose coordinates encode the given generation. */
function makePolygon(base: number): ga.data.PolygonData {
  const xs = [base, base + 1, base + 1, base, base];
  const ys = [base, base, base + 1, base + 1, base];
  const float = new arrowNs.Float64();
  const coords = arrowNs.makeData({
    type: new arrowNs.FixedSizeList(2, new arrowNs.Field("xy", float)),
    length: xs.length,
    child: arrowNs.makeData({
      type: float,
      data: new Float64Array(xs.flatMap((x, i) => [x, ys[i]])),
    }),
  });
  const rings = arrowNs.makeData({
    type: new arrowNs.List(new arrowNs.Field("vertices", coords.type)),
    length: 1,
    valueOffsets: new Int32Array([0, coords.length]),
    child: coords,
  });
  return arrowNs.makeData({
    type: new arrowNs.List(new arrowNs.Field("rings", rings.type)),
    length: 1,
    valueOffsets: new Int32Array([0, rings.length]),
    child: rings,
  }) as unknown as ga.data.PolygonData;
}

function makeMultiPolygon(base: number): ga.data.MultiPolygonData {
  const polygon = makePolygon(base);
  return arrowNs.makeData({
    type: new arrowNs.List(new arrowNs.Field("polygons", polygon.type)),
    length: 1,
    valueOffsets: new Int32Array([0, polygon.length]),
    child: polygon,
  }) as unknown as ga.data.MultiPolygonData;
}

function makeFillColor(color: [number, number, number, number]) {
  const uint8 = new arrowNs.Uint8();
  return arrowNs.makeData({
    type: new arrowNs.FixedSizeList(4, new arrowNs.Field("rgba", uint8)),
    length: 1,
    child: arrowNs.makeData({ type: uint8, data: new Uint8Array(color) }),
  });
}

/** A batch-shaped marker; only object identity matters to the layer. */
function makeBatch(marker: string): arrow.RecordBatch {
  return { marker } as unknown as arrow.RecordBatch;
}

type LayerProps = ConstructorParameters<typeof GeoArrowSolidPolygonLayer>[0];

function makeProps(options: {
  batch: arrow.RecordBatch;
  geometry: ga.data.PolygonData | ga.data.MultiPolygonData;
  pool: ManualPool;
  fillColor?: [number, number, number, number];
}): LayerProps {
  return {
    id: "async-test-layer",
    data: options.batch,
    getPolygon: options.geometry,
    getFillColor: options.fillColor
      ? makeFillColor(options.fillColor)
      : undefined,
    earcutWorkerPool: asPool(options.pool),
    earcutWorkerUrl: null,
    _validate: false,
  } as unknown as LayerProps;
}

/**
 * Initialize a layer, and expose `setData` which swaps the props the way
 * deck.gl would when a new layer instance is matched to this layer's state.
 */
function createHarness(options: {
  batch: arrow.RecordBatch;
  geometry: ga.data.PolygonData | ga.data.MultiPolygonData;
  pool: ManualPool;
}) {
  const layer = new GeoArrowSolidPolygonLayer(makeProps(options) as never);
  layer.initializeState({} as never);

  const setData = (
    batch: arrow.RecordBatch,
    geometry: ga.data.PolygonData | ga.data.MultiPolygonData,
    fillColor?: [number, number, number, number],
  ): void => {
    const replacement = new GeoArrowSolidPolygonLayer(
      makeProps({ batch, geometry, pool: options.pool, fillColor }) as never,
    );
    (layer as unknown as { props: unknown }).props = replacement.props;
  };

  return { layer, pool: options.pool, setData };
}

function renderedFill(layer: GeoArrowSolidPolygonLayer) {
  const rendered = layer.renderLayers() as unknown as {
    props: {
      data: {
        data: arrow.RecordBatch;
        attributes: Record<string, { value: unknown }>;
      };
    };
  };
  expect(rendered).not.toBeNull();
  return rendered.props.data;
}

afterEach(() => {
  // Nothing global is mutated; each test owns its pool.
});

describe("GeoArrowSolidPolygonLayer async data updates", () => {
  it("a late result from a superseded request never overwrites newer data", async () => {
    const harness = createHarness({
      batch: makeBatch("gen-1"),
      geometry: makePolygon(0),
      pool: createManualPool(),
    });
    const { layer, pool, setData } = harness;

    layer.updateData();
    await flush();
    const staleTask = pool.tasks[0];

    // New data arrives while the first triangulation is still running.
    const newerBatch = makeBatch("gen-2");
    const newerGeometry = makePolygon(10);
    setData(newerBatch, newerGeometry);
    layer.updateData();
    await flush();

    // For this layer, a single-slot pump means the stale task is the only
    // running one; no second task is queued while it runs.
    expect(pool.tasks).toHaveLength(1);

    // The stale task finishes first. Its result must be discarded because a
    // newer request is already pending, and the pump immediately starts the
    // newest request.
    await runTask(staleTask);
    await flush();
    expect(layer.getCommittedSnapshot()).toBeNull();
    expect(pool.tasks).toHaveLength(2);

    await runTask(pool.tasks[1]);
    await flush();
    expect(layer.getCommittedSnapshot()?.batch).toBe(newerBatch);
    expect(layer.getCommittedSnapshot()?.geometry).toEqual({
      kind: "polygon",
      polygonData: newerGeometry,
    });
  });

  it("commits fill data, geometry, triangles and colors from one generation", async () => {
    const pool = createManualPool();
    const { layer, setData } = createHarness({
      batch: makeBatch("gen-1"),
      geometry: makePolygon(0),
      pool,
    });

    // Prime with generation 1.
    layer.updateData();
    await flush();
    await runTask(pool.tasks[0]);
    await flush();

    // Switch to generation 2.
    const batch2 = makeBatch("gen-2");
    const geometry2 = makePolygon(10);
    setData(batch2, geometry2, [7, 8, 9, 255]);
    layer.updateData();
    await flush();
    await runTask(pool.tasks[1]);
    await flush();

    const fill = renderedFill(layer);
    expect(fill.data).toBe(batch2);
    // Colors are expanded to one entry per vertex (5 closed-ring vertices).
    expect(fill.attributes.getFillColor.value).toEqual(
      new Uint8Array([
        7, 8, 9, 255, 7, 8, 9, 255, 7, 8, 9, 255, 7, 8, 9, 255, 7, 8, 9, 255,
      ]),
    );
    expect(Array.from(fill.attributes.indices.value as Uint32Array)).toEqual(
      Array.from(ga.algorithm.earcut(geometry2)),
    );
  });

  it("applies attribute-only changes when the data batch is unchanged", async () => {
    const pool = createManualPool();
    const batch = makeBatch("same-batch");
    const { layer, setData } = createHarness({
      batch,
      geometry: makePolygon(0),
      pool,
    });

    layer.updateData();
    await flush();
    await runTask(pool.tasks[0]);
    await flush();

    // Same data and geometry, new fill color: no triangulation is needed, but
    // the committed snapshot is still the current batch, so live accessors
    // must be used and the new color must show up.
    setData(batch, makePolygon(0), [10, 20, 30, 255]);
    const fill = renderedFill(layer);
    expect(fill.data).toBe(batch);
    expect(
      Array.from(fill.attributes.getFillColor.value as Uint8Array).slice(0, 4),
    ).toEqual([10, 20, 30, 255]);
  });

  it("does not blank the visible fill while a new batch is triangulating", async () => {
    const pool = createManualPool();
    const { layer, setData } = createHarness({
      batch: makeBatch("gen-1"),
      geometry: makePolygon(0),
      pool,
    });

    layer.updateData();
    await flush();
    await runTask(pool.tasks[0]);
    await flush();
    const committed = layer.getCommittedSnapshot();

    setData(makeBatch("gen-2"), makePolygon(10));
    layer.updateData();
    await flush();
    // Do not complete this task yet.

    expect(layer.renderLayers()).not.toBeNull();
    expect(layer.getCommittedSnapshot()).toBe(committed);
  });

  it("of 50 rapid updates, only the last one is visible and latency stays constant", async () => {
    const pool = createManualPool();
    const { layer, setData } = createHarness({
      batch: makeBatch("gen-0"),
      geometry: makePolygon(0),
      pool,
    });

    const updates = 50;
    for (let i = 1; i <= updates; i++) {
      setData(makeBatch(`gen-${i}`), makePolygon(i * 10));
      layer.updateData();
      await flush();
    }

    // The single-slot pump means only one task is outstanding at any moment,
    // regardless of how many updates arrived: no queue build-up.
    expect(pool.tasks).toHaveLength(1);

    const expectedBatch = (
      layer.props as unknown as { data: arrow.RecordBatch }
    ).data;

    // The running task is for generation 1, which is already superseded. It
    // completes without becoming visible, and the pump then starts exactly
    // one task for the final generation.
    await runTask(pool.tasks[0]);
    await flush();
    expect(layer.getCommittedSnapshot()).toBeNull();
    expect(pool.tasks).toHaveLength(2);

    // One more completion makes the final data visible, i.e. visibility
    // latency is one task completion no matter how many updates preceded it.
    await runTask(pool.tasks[1]);
    await flush();
    expect(layer.getCommittedSnapshot()?.batch).toBe(expectedBatch);
  });

  it("falls back to synchronous triangulation when the worker fails", async () => {
    const pool = createManualPool();
    const geometry = makePolygon(0);
    const { layer } = createHarness({
      batch: makeBatch("gen-fail"),
      geometry,
      pool,
    });

    layer.updateData();
    await flush();
    pool.tasks[0].reject(new Error("worker crashed"));
    await flush();
    await flush();

    const snapshot = layer.getCommittedSnapshot();
    expect(snapshot).not.toBeNull();
    expect(Array.from(snapshot?.triangles ?? [])).toEqual(
      Array.from(ga.algorithm.earcut(geometry)),
    );
    expect(layer.renderLayers()).not.toBeNull();
  });

  it("falls back to synchronous triangulation when queueing throws", async () => {
    const pool = createManualPool();
    pool.terminated = true; // queue() throws

    const geometry = makePolygon(0);
    const batch = makeBatch("gen-throw");
    const { layer } = createHarness({ batch, geometry, pool });

    layer.updateData();
    await flush();

    expect(layer.getCommittedSnapshot()?.batch).toBe(batch);
    expect(Array.from(layer.getCommittedSnapshot()?.triangles ?? [])).toEqual(
      Array.from(ga.algorithm.earcut(geometry)),
    );
  });

  it("MultiPolygon data goes through the same coalescing path", async () => {
    const pool = createManualPool();
    const multi = makeMultiPolygon(3);
    const { layer } = createHarness({
      batch: makeBatch("multi"),
      geometry: multi,
      pool,
    });

    layer.updateData();
    await flush();
    await runTask(pool.tasks[0]);
    await flush();

    expect(layer.getCommittedSnapshot()?.geometry.kind).toBe("multipolygon");
    expect(layer.renderLayers()).not.toBeNull();
  });

  it("a failed triangulation keeps the last good snapshot instead of blanking", async () => {
    const pool = createManualPool();
    const { layer, setData } = createHarness({
      batch: makeBatch("good"),
      geometry: makePolygon(0),
      pool,
    });

    layer.updateData();
    await flush();
    await runTask(pool.tasks[0]);
    await flush();
    const good = layer.getCommittedSnapshot();

    // Hand the layer geometry it cannot triangulate. The failure happens
    // before any worker task is queued, so it exercises the same guarantee:
    // a failed update must not blank the layer.
    const brokenGeometry = {} as ga.data.PolygonData;
    setData(makeBatch("broken"), brokenGeometry);
    layer.updateData();

    await flush();
    await flush();
    expect(layer.getCommittedSnapshot()).toBe(good);
    expect(layer.renderLayers()).not.toBeNull();
  });
});
