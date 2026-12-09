import type { FunctionThread } from "threads";
import { afterEach, describe, expect, it, vi } from "vitest";

// ---------------------------------------------------------------------------
// Fake `threads` module
//
// Real worker threads cannot run inside this unit-test process, so the module
// is replaced with a fake that mirrors the parts of the threads.js contract the
// layer relies on: `Pool()` constructs a pool (counting constructions), and a
// pool's `queue()` returns a cancellable thenable.
// ---------------------------------------------------------------------------

type FakeTask = {
  cancel: () => void;
  then: Promise<Uint32Array>["then"];
  cancelled: boolean;
  settle: (value: Uint32Array) => void;
};

type FakePool = {
  id: number;
  tasks: FakeTask[];
  terminated: boolean;
  terminateCalls: Array<boolean | undefined>;
  queue: (run: (worker: unknown) => Promise<Uint32Array>) => FakeTask;
  terminate: (force?: boolean) => Promise<void>;
  completed: (allowResolvingImmediately?: boolean) => Promise<void>;
  settled: () => Promise<Error[]>;
  events: () => unknown;
};

const createdPools: FakePool[] = [];
let nextPoolId = 1;

function createFakePool(): FakePool {
  const tasks: FakeTask[] = [];
  const pool: FakePool = {
    id: nextPoolId++,
    tasks,
    terminated: false,
    terminateCalls: [],
    queue() {
      if (pool.terminated) {
        throw new Error("Cannot schedule pool tasks after terminate()");
      }
      let rawResolve!: (value: Uint32Array) => void;
      const raw = new Promise<Uint32Array>((resolve) => {
        rawResolve = resolve;
      });
      const task: FakeTask = {
        cancel: () => {
          task.cancelled = true;
        },
        // threads.js `QueuedTask`s are thenable; mirror that contract.
        // biome-ignore lint/suspicious/noThenProperty: intentionally a thenable
        then: raw.then.bind(raw),
        cancelled: false,
        settle: (value) => rawResolve(value),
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
  createdPools.push(pool);
  return pool;
}

vi.mock("threads", () => {
  const Pool = vi.fn(() => createFakePool());
  return {
    Pool,
    spawn: vi.fn(() => Promise.resolve({})),
    BlobWorker: { fromText: vi.fn(() => ({ fromSource: true })) },
    Transfer: (payload: unknown, transferables: unknown[]) => ({
      send: payload,
      transferables,
    }),
  };
});

// Import after the mock is registered.
const { GeoArrowSolidPolygonLayer } = await import(
  "../src/layers/solid-polygon-layer.js"
);
const arrow = await import("apache-arrow");

// A square polygon; only its identity matters for these lifecycle tests.
function makePolygon(base: number) {
  const xs = [base, base + 1, base + 1, base, base];
  const ys = [base, base, base + 1, base + 1, base];
  const float = new arrow.Float64();
  const coords = arrow.makeData({
    type: new arrow.FixedSizeList(2, new arrow.Field("xy", float)),
    length: xs.length,
    child: arrow.makeData({
      type: float,
      data: new Float64Array(xs.flatMap((x, i) => [x, ys[i]])),
    }),
  });
  const rings = arrow.makeData({
    type: new arrow.List(new arrow.Field("vertices", coords.type)),
    length: 1,
    valueOffsets: new Int32Array([0, coords.length]),
    child: coords,
  });
  return arrow.makeData({
    type: new arrow.List(new arrow.Field("rings", rings.type)),
    length: 1,
    valueOffsets: new Int32Array([0, rings.length]),
    child: rings,
  });
}

function makeBatch(marker: string) {
  return { marker } as unknown as import("apache-arrow").RecordBatch;
}

function makeProps(options: {
  batch: import("apache-arrow").RecordBatch;
  pool?: FakePool;
}) {
  return {
    id: "pool-lifecycle-layer",
    data: options.batch,
    getPolygon: makePolygon(0),
    // A URL makes the layer try to create its own pool (worker source fetch).
    earcutWorkerUrl: "https://example.invalid/earcut-worker.js",
    earcutWorkerPool: options.pool as unknown as
      | import("threads").Pool<FunctionThread>
      | undefined,
    earcutWorkerPoolSize: 1,
    _validate: false,
  };
}

function createLayer(options: {
  batch: import("apache-arrow").RecordBatch;
  pool?: FakePool;
}) {
  const layer = new GeoArrowSolidPolygonLayer(makeProps(options) as never);
  layer.initializeState({} as never);
  return layer;
}

function flush(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

/** Resolve a queued task's promise so the layer's promise settles. */
function completeTask(task: FakeTask) {
  task.settle(new Uint32Array([0, 1, 2]));
}

afterEach(() => {
  createdPools.splice(0);
  vi.unstubAllGlobals();
});

describe("GeoArrowSolidPolygonLayer own earcut pool lifecycle", () => {
  it("creates exactly one pool across 50 rapid updates", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ text: async () => "/* earcut worker */" })),
    );

    const layer = createLayer({ batch: makeBatch("gen-0") });

    for (let i = 1; i <= 50; i++) {
      const layer2 = new GeoArrowSolidPolygonLayer(
        makeProps({ batch: makeBatch(`gen-${i}`) }) as never,
      );
      // deck.gl would transfer state between matched layer instances.
      (layer as unknown as { props: unknown }).props = layer2.props;
      layer.updateData();
      await flush();
    }

    // At most one pool was constructed, even though 50 updates each awaited
    // pool creation concurrently.
    expect(createdPools).toHaveLength(1);
    expect(vi.mocked((await import("threads")).Pool)).toHaveBeenCalledTimes(1);

    // Finish outstanding work.
    for (const task of createdPools[0].tasks) {
      if (!task.cancelled) completeTask(task);
    }
    await flush();
  });

  it("uses the externally supplied pool instead of creating one", async () => {
    const external = createFakePool();
    const layer = createLayer({
      batch: makeBatch("external"),
      pool: external,
    });

    layer.updateData();
    await flush();

    expect(createdPools.filter((pool) => pool !== external)).toHaveLength(0);
    expect(external.tasks.length).toBeGreaterThan(0);
  });

  it("terminates only a self-created pool on finalize, with queued work cancelled", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ text: async () => "/* earcut worker */" })),
    );

    const layer = createLayer({ batch: makeBatch("gen-1") });
    layer.updateData();
    await flush();
    expect(createdPools).toHaveLength(1);

    // Queue two more updates, leaving their tasks pending.
    for (const generation of [2, 3]) {
      const next = new GeoArrowSolidPolygonLayer(
        makeProps({ batch: makeBatch(`gen-${generation}`) }) as never,
      );
      (layer as unknown as { props: unknown }).props = next.props;
      layer.updateData();
      await flush();
    }

    const pool = createdPools[0];
    await layer.finalizeState({} as never);

    expect(pool.terminateCalls).toEqual([true]);
    expect(pool.terminated).toBe(true);
    expect(
      (layer.state as { pendingCancellations: Set<unknown> })
        .pendingCancellations.size,
    ).toBe(0);
    // No visible snapshot may be committed after finalize.
    expect(layer.getCommittedSnapshot()).toBeNull();

    // Any task that manages to settle after disposal is ignored.
    for (const task of pool.tasks) completeTask(task);
    await flush();
    expect(layer.getCommittedSnapshot()).toBeNull();
  });

  it("never terminates an external pool on finalize", async () => {
    const external = createFakePool();
    const layer = createLayer({
      batch: makeBatch("external"),
      pool: external,
    });

    layer.updateData();
    await flush();
    await layer.finalizeState({} as never);

    expect(external.terminateCalls).toHaveLength(0);
    expect(external.terminated).toBe(false);
  });

  it("does not accumulate pools when layers are destroyed and recreated", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ text: async () => "/* earcut worker */" })),
    );

    const rounds = 10;
    for (let i = 0; i < rounds; i++) {
      const layer = createLayer({ batch: makeBatch(`round-${i}`) });
      layer.updateData();
      await flush();
      for (const task of createdPools[createdPools.length - 1].tasks) {
        if (!task.cancelled) completeTask(task);
      }
      await flush();
      await layer.finalizeState({} as never);
    }

    // One pool per layer lifetime, all terminated by the time each layer is
    // finalized: the live pool count does not grow with the number of layers.
    expect(createdPools).toHaveLength(rounds);
    expect(createdPools.every((pool) => pool.terminated)).toBe(true);
  });
});
