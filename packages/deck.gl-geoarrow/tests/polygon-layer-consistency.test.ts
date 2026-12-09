import type { Layer } from "@deck.gl/core";
import * as ga from "@geoarrow/geoarrow-js";
import type * as arrow from "apache-arrow";
import * as arrowNs from "apache-arrow";
import { describe, expect, it } from "vitest";
import { GeoArrowPolygonLayer } from "../src/layers/polygon-layer.js";
import type { GeoArrowSolidPolygonLayer } from "../src/layers/solid-polygon-layer.js";

// ---------------------------------------------------------------------------
// Integration: the composite GeoArrowPolygonLayer must render its fill and its
// outline from the *same* committed snapshot. While a new batch is still being
// triangulated, the outline must not switch to the new geometry ahead of the
// fill.
// ---------------------------------------------------------------------------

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

function makeBatch(marker: string): arrow.RecordBatch {
  return { marker } as unknown as arrow.RecordBatch;
}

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

function manualPool() {
  const tasks: ManualTask[] = [];
  return {
    tasks,
    queue(run: (worker: unknown) => Promise<Uint32Array>): ManualTask {
      let res!: (v: Uint32Array) => void;
      let rej!: (e: Error) => void;
      const raw = new Promise<Uint32Array>((a, b) => {
        res = a;
        rej = b;
      });
      const t: ManualTask = {
        run,
        cancel: () => {
          if (!t.started && !t.settled) t.cancelled = true;
        },
        // biome-ignore lint/suspicious/noThenProperty: intentionally a thenable
        then: raw.then.bind(raw),
        resolve: (v) => {
          if (!t.settled) {
            t.settled = true;
            res(v);
          }
        },
        reject: (e) => {
          if (!t.settled) {
            t.settled = true;
            rej(e);
          }
        },
        cancelled: false,
        started: false,
        settled: false,
      };
      tasks.push(t);
      return t;
    },
    terminate: () => Promise.resolve(),
    completed: () => Promise.resolve(),
    settled: () => Promise.resolve([]),
    events: () => ({ subscribe: () => ({ unsubscribe: () => {} }) }),
  };
}

async function runTask(t: ManualTask) {
  if (t.cancelled) return null;
  t.started = true;
  const worker = async (payload: unknown) => {
    const msg = payload as { send: ga.data.PolygonData };
    const pd = ga.worker.rehydrateData(structuredClone(msg.send));
    return ga.algorithm.earcut(pd);
  };
  const value = await t.run(worker);
  t.resolve(value);
  return value;
}

function flush() {
  return new Promise((r) => setTimeout(r, 0));
}

function findStroke(layers: unknown): Layer | null {
  const list = (Array.isArray(layers) ? layers : [layers]).filter(
    Boolean,
  ) as Layer[];
  return list.find((layer) => layer.id === "composite-stroke") ?? null;
}

function findFill(layers: unknown): Layer | null {
  const list = (Array.isArray(layers) ? layers : [layers]).filter(
    Boolean,
  ) as Layer[];
  return list.find((layer) => layer.id === "composite-fill") ?? null;
}

describe("GeoArrowPolygonLayer outline/fill consistency", () => {
  it("outline is rendered from the fill's committed snapshot, not the new batch", async () => {
    const pool = manualPool();

    const polygonLayer = new GeoArrowPolygonLayer({
      id: "composite",
      data: makeBatch("gen-1"),
      getPolygon: makePolygon(0),
      stroked: true,
      filled: true,
      extruded: false,
      earcutWorkerPool: pool as never,
      earcutWorkerUrl: null,
      _validate: false,
      // Only the fill layer is a sublayer we need to inspect here.
      _subLayerProps: {},
    } as never);

    // Initialize the composite's own state so renderLayers can run.
    polygonLayer.initializeState({} as never);

    // First render: nothing is committed yet, so no fill and no outline.
    const initial = polygonLayer.renderLayers();
    expect(findFill(initial)).not.toBeNull();
    expect(findStroke(initial)).toBeNull();

    const fillSublayer = findFill(
      initial,
    ) as unknown as GeoArrowSolidPolygonLayer;
    fillSublayer.initializeState({} as never);
    fillSublayer.updateData();
    await flush();
    await runTask(pool.tasks[0]);
    await flush();

    // Now re-render the composite while "new" data (generation 2) is supplied
    // but not yet triangulated. It should keep the committed generation 1.
    (polygonLayer as unknown as { props: unknown }).props =
      new GeoArrowPolygonLayer({
        id: "composite",
        data: makeBatch("gen-2"),
        getPolygon: makePolygon(10),
        stroked: true,
        filled: true,
        extruded: false,
        earcutWorkerPool: pool as never,
        earcutWorkerUrl: null,
        _validate: false,
        _subLayerProps: {},
      } as never).props;

    // Connect the composite to the initialized fill sublayer (deck.gl normally
    // does this through `internalState.subLayers` after `_postUpdate`).
    const layerWithState = polygonLayer as unknown as {
      internalState: { subLayers: Layer[] } | null;
    };
    layerWithState.internalState = { subLayers: [fillSublayer] };
    fillSublayer.parent = polygonLayer;

    const nextRender = polygonLayer.renderLayers();
    const stroke = findStroke(nextRender);
    expect(stroke).not.toBeNull();
    const committed = fillSublayer.getCommittedSnapshot();
    const committedMarker = (committed?.batch as unknown as { marker: string })
      .marker;
    expect(committedMarker).toBe("gen-1");

    const strokeData = (
      stroke as unknown as {
        props: { data: arrow.RecordBatch };
      }
    ).props.data;
    // The outline must use the *same* committed batch instance, not gen-2.
    expect(strokeData).toBe(committed?.batch);
    expect(strokeData).not.toBe(
      (polygonLayer.props as unknown as { data: arrow.RecordBatch }).data,
    );
    expect((strokeData as unknown as { marker: string }).marker).toBe("gen-1");
  });
});
