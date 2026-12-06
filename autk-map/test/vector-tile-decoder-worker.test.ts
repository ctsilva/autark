import { afterEach, describe, expect, it, vi } from 'vitest';
import { Camera, ColorMapDomainStrategy, ColorMapInterpolator, registerCrs } from '@urban-toolkit/autk-core';

import { VectorTileLayer } from '../src/layer-vector-tiles';
import type { Renderer } from '../src/renderer';
import type { VectorTileWorkerRequest, VectorTileWorkerResponse } from '../src/vector-tile-worker';
import { VectorTileDecoder } from '../src/vector-tile-decoder';
import { decodeVectorTile } from '../src/vector-tile-mesh';
import type { VectorTileDecodeOptions } from '../src/vector-tile-mesh';
import { encodeVectorTile } from './vector-tile-fixtures';

const mocks = vi.hoisted(() => {
    const workers: MockWorker[] = [];
    let rejectConstruction = false;
    class MockWorker {
        onmessage?: (message: MessageEvent<VectorTileWorkerResponse>) => void;
        onerror?: (event: ErrorEvent) => void;
        requests: VectorTileWorkerRequest[] = [];
        terminated = false;
        constructor() {
            if (rejectConstruction) throw new DOMException('Worker blocked', 'SecurityError');
            workers.push(this);
        }
        postMessage(request: VectorTileWorkerRequest) { this.requests.push(request); }
        terminate() { this.terminated = true; }
        send(data: VectorTileWorkerResponse) { this.onmessage?.({ data } as MessageEvent<VectorTileWorkerResponse>); }
    }
    return { workers, MockWorker, block() { rejectConstruction = true; }, reset() { workers.length = 0; rejectConstruction = false; } };
});
vi.mock('../src/vector-tile-worker?worker&inline', () => ({ default: mocks.MockWorker }));

const bytes = encodeVectorTile({ places: [{ type: 1, paths: [[[8, 8]]] }] });
const options: VectorTileDecodeOptions = {
    tile: { z: 0, x: 0, y: 0 }, sourceLayer: 'places', type: 'points', origin: [0, 0], crs: 'EPSG:3857',
};
const mesh = decodeVectorTile(bytes, options);
const signal = () => new AbortController().signal;
const clients: VectorTileDecoder[] = [];
const layers: VectorTileLayer[] = [];
const emptyMesh = { data: { geometry: [], components: [] }, features: [] };

function startLayer(id: string): VectorTileLayer {
    const layer = new VectorTileLayer(
        { id, typeLayer: 'points' },
        { opacity: 1, colormap: { config: {
            interpolator: ColorMapInterpolator.SEQ_VIRIDIS,
            domainSpec: { type: ColorMapDomainStrategy.MIN_MAX },
        } } },
        { source: { urlTemplate: `https://example.test/${id}/{z}/{x}/{y}`, minZoom: 0, maxZoom: 0, attribution: 'Test' },
            type: 'points', sourceLayer: 'places' },
        () => [0, 0],
    );
    layers.push(layer);
    layer.createPipeline({} as Renderer);
    const camera = new Camera({ eye: [0, 0, 1_000], lookAt: [0, 0, 0], up: [0, 1, 0] });
    camera.resize(256, 256);
    camera.update();
    layer.prepareRender(camera);
    return layer;
}
function client() {
    const decoder = new VectorTileDecoder();
    clients.push(decoder);
    return decoder;
}
afterEach(() => {
    for (const layer of layers.splice(0)) layer.destroy();
    for (const decoder of clients.splice(0)) decoder.destroy();
    mocks.reset();
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe('shared vector tile worker', () => {
    it('serializes active jobs from distinct layers and keeps the worker until the last layer leaves', async () => {
        const layer1 = client();
        const layer2 = client();
        const first = layer1.decode(bytes, options, signal());
        const second = layer2.decode(bytes, options, signal());
        const [worker] = mocks.workers;
        expect(mocks.workers).toHaveLength(1);
        expect(worker.requests).toHaveLength(1);
        worker.send({ id: worker.requests[0].id, mesh });
        await expect(first).resolves.toEqual(mesh);
        expect(worker.requests).toHaveLength(2);
        layer1.destroy();
        expect(worker.terminated).toBe(false);
        worker.send({ id: worker.requests[1].id, mesh });
        await expect(second).resolves.toEqual(mesh);
        layer2.destroy();
        expect(worker.terminated).toBe(true);
    });

    it('removes queued jobs and reuses the worker after an active tile is canceled', async () => {
        const layer = client();
        const active = new AbortController(), queued = new AbortController();
        const first = layer.decode(bytes, options, active.signal);
        const second = layer.decode(bytes, options, queued.signal);
        const desired = layer.decode(bytes, options, signal());
        const [worker] = mocks.workers;
        queued.abort();
        await expect(second).rejects.toMatchObject({ name: 'AbortError' });
        active.abort();
        await expect(first).rejects.toMatchObject({ name: 'AbortError' });
        expect(worker.terminated).toBe(false);
        expect(worker.requests).toHaveLength(1);
        // Completion frees the worker; the canceled tile's result and duplicate reply are ignored.
        worker.send({ id: worker.requests[0].id, mesh: emptyMesh });
        expect(worker.requests).toHaveLength(2);
        worker.send({ id: worker.requests[0].id, mesh: emptyMesh });
        worker.send({ id: worker.requests[1].id, mesh });
        await expect(desired).resolves.toEqual(mesh);
        expect(mocks.workers).toHaveLength(1);
    });

    it('falls back when worker construction is blocked', async () => {
        mocks.block();
        await expect(client().decode(bytes, options, signal())).resolves.toEqual(mesh);
        expect(mocks.workers).toHaveLength(0);
    });

    it('falls back for all waiting layers after an asynchronous worker error', async () => {
        const first = client().decode(bytes, options, signal());
        const second = client().decode(bytes, options, signal());
        const [worker] = mocks.workers;
        const preventDefault = vi.fn();
        worker.onerror?.({ preventDefault } as unknown as ErrorEvent);
        await expect(Promise.all([first, second])).resolves.toEqual([mesh, mesh]);
        expect(preventDefault).toHaveBeenCalledOnce();
        expect(worker.terminated).toBe(true);
    });

    it('uses the page registry for custom projections and skips the worker for subsequent tiles in that CRS', async () => {
        const crs = 'autark-worker-fixture';
        registerCrs(crs, '+proj=longlat +datum=WGS84 +no_defs');
        const custom = { ...options, crs };
        const decoder = client();
        const first = decoder.decode(bytes, custom, signal());
        const [worker] = mocks.workers;
        worker.send({ id: worker.requests[0].id, unsupportedCrs: crs });
        const expected = decodeVectorTile(bytes, custom);
        await expect(first).resolves.toEqual(expected);
        await expect(decoder.decode(bytes, custom, signal())).resolves.toEqual(expected);
        expect(worker.requests).toHaveLength(1);
    });

    it('gives a canceled decode a short grace period before starting queued work on a new worker', async () => {
        vi.useFakeTimers();
        const disconnected = client();
        const stale = disconnected.decode(bytes, options, signal());
        const waiting = client().decode(bytes, options, signal());
        const [worker] = mocks.workers;
        disconnected.destroy();
        await expect(stale).rejects.toMatchObject({ name: 'AbortError' });
        await vi.advanceTimersByTimeAsync(249);
        expect(worker.terminated).toBe(false);
        expect(mocks.workers).toHaveLength(1);
        await vi.advanceTimersByTimeAsync(1);
        expect(worker.terminated).toBe(true);
        const replacement = mocks.workers[1];
        replacement.send({ id: replacement.requests[0].id, mesh });
        await expect(waiting).resolves.toEqual(mesh);
    });

    it('reports a genuine decode timeout and recovers pending work', async () => {
        vi.useFakeTimers();
        const hanging = client().decode(bytes, options, signal());
        const waiting = client().decode(bytes, options, signal());
        const timeout = expect(hanging).rejects.toMatchObject({ name: 'VectorTileDecodeTimeout' });
        await vi.advanceTimersByTimeAsync(30_000);
        await timeout;
        const replacement = mocks.workers[1];
        replacement.send({ id: replacement.requests[0].id, mesh });
        await expect(waiting).resolves.toEqual(mesh);
    });

    it('does not abort or refetch downloaded tiles while decoding or waiting for the shared worker', async () => {
        vi.useFakeTimers();
        const fetchTile = vi.fn(async (_url: string, _init: RequestInit) => new Response(bytes));
        vi.stubGlobal('fetch', fetchTile);
        const first = startLayer('first');
        const second = startLayer('second');
        await vi.waitFor(() => expect(mocks.workers[0]?.requests).toHaveLength(1));
        const [worker] = mocks.workers;
        await vi.advanceTimersByTimeAsync(20_000);

        expect(fetchTile).toHaveBeenCalledTimes(2);
        expect(fetchTile.mock.calls.every(([, init]) => !init.signal?.aborted)).toBe(true);
        expect(worker.terminated).toBe(false);
        expect(worker.requests).toHaveLength(1);
        worker.send({ id: worker.requests[0].id, mesh: emptyMesh });
        expect(worker.requests).toHaveLength(2);
        worker.send({ id: worker.requests[1].id, mesh: emptyMesh });
        await vi.advanceTimersByTimeAsync(0);
        expect(first.tileStats?.cachedTiles).toBe(1);
        expect(second.tileStats?.cachedTiles).toBe(1);
    });

    it('still times out a vector tile response body that never finishes arriving', async () => {
        vi.useFakeTimers();
        const fetchTile = vi.fn(async (_url: string, { signal }: RequestInit) => {
            const response = new Response(null);
            response.arrayBuffer = () => new Promise((_, reject) => {
                signal?.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
            return response;
        });
        vi.stubGlobal('fetch', fetchTile);
        startLayer('slow-body');
        const [, init] = fetchTile.mock.calls[0];
        await vi.advanceTimersByTimeAsync(14_999);
        expect(init.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
        expect(init.signal?.aborted).toBe(true);
        expect(mocks.workers).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(500);
        expect(fetchTile).toHaveBeenCalledTimes(2);
    });
});
