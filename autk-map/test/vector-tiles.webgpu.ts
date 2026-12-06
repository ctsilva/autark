import { ColorMapDomainStrategy } from '@urban-toolkit/autk-core';
import { AutkMap } from '../src/map';
import { VectorTileLayer } from '../src/layer-vector-tiles';
import { encodePmtiles, encodeVectorTile } from './vector-tile-fixtures';

function polygon(left: number, right: number, top: number, bottom: number, piece: string, id: number): ArrayBuffer {
    return encodeVectorTile({ regions: [{
        type: 3, id, properties: { key: 'same-region', piece, value: 15 },
        paths: [[[left, top], [right, top], [right, bottom], [left, bottom]]],
    }] });
}

/** Renders the same source feature in two independently streamed tiles and queries across the seam. */
export async function runWebGpuCases(runtime = { AutkMap, VectorTileLayer }) {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display:block;width:256px;height:256px';
    document.body.append(canvas);
    const map = new runtime.AutkMap(canvas, { crs: 'EPSG:3857', showUi: false, selectionColor: '#00ff00' });
    const originalFetch = window.fetch;
    const OriginalWorker = window.Worker;
    let workers = 0;
    let workerMeshes = 0;
    let childrenReady = false;
    let resolveChildren: () => void = () => {};
    const waitingForChildren = new Promise<void>(resolve => { resolveChildren = resolve; });
    const parent = polygon(6, 10, 2, 5, 'parent', 30);
    const west = polygon(12, 20, 4, 10, 'west', 31);
    const east = polygon(-4, 4, 4, 10, 'east', 32);
    let readback: GPUBuffer | undefined;

    const assert = (condition: boolean, message: string) => { if (!condition) throw new Error(message); };
    const nextFrame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    const waitFor = async (predicate: () => boolean, message: string) => {
        const end = performance.now() + 10000;
        while (!predicate()) {
            if (performance.now() > end) throw new Error(message);
            await nextFrame();
        }
        await nextFrame();
    };

    try {
        window.Worker = class extends OriginalWorker {
            constructor(url: string | URL, options?: WorkerOptions) {
                super(url, options);
                workers++;
                this.addEventListener('message', event => { if ('mesh' in event.data) workerMeshes++; });
            }
        };
        window.fetch = async (input, init) => {
            const url = new URL(String(input), window.location.href);
            if (url.origin !== 'https://autark-vector-fixture.test') return originalFetch(input, init);
            const [z, x, y] = url.pathname.slice(1).split('/').map(Number);
            if (z === 0) return new Response(parent);
            if (!childrenReady) await waitingForChildren;
            return y === 0 ? new Response(x === 0 ? west : east) : new Response(null, { status: 404 });
        };
        await map.init();
        assert(map.isInitialized, 'WebGPU canvas setup failed.');
        assert(workers === 0, 'Loading the map started a vector-tile worker.');
        map.renderer.resize(256, 256, 1);
        map.camera.resize(256, 256);
        map.setView({ center: { longitude: 0, latitude: 62 }, zoom: 3 });
        map.loadVectorTiles({
            id: 'regions', source: { urlTemplate: 'https://autark-vector-fixture.test/{z}/{x}/{y}', attribution: 'Fixture', maxZoom: 1 },
            sourceLayer: 'regions', type: 'polygons', property: 'value', featureIdProperty: 'key',
            colorMap: { explicitStops: { interpolation: 'step', stops: [{ value: 0, color: '#ff0000' }] } },
        });
        map.draw({ onDemand: true });
        const layer = map.layerManager.searchByLayerId('regions');
        if (!(layer instanceof runtime.VectorTileLayer)) throw new Error('Vector tile layer did not register.');
        await waitFor(() => Boolean(layer.tileStats?.cachedTiles), 'No parent tile loaded.');
        assert(workers === 1 && workerMeshes === 1, 'The parent tile did not decode in the lazily started worker.');
        const pick = async (longitude: number, tolerance = 0) => {
            const point = map.lonLatToScreen(longitude, 62);
            if (!point) throw new Error('The feature fell outside the camera.');
            return map.queryVectorTileFeatures(...point, { layer: 'regions', tolerance });
        };
        let hits = await pick(0, 2);
        assert(hits.length === 1 && hits[0].properties.piece === 'parent', 'A missing child did not draw a pickable parent.');

        const read = map.renderer.readPickingWindow.bind(map.renderer);
        let finishRead: () => void = () => {};
        const waitRead = new Promise<void>(resolve => { finishRead = resolve; });
        map.renderer.readPickingWindow = async (...args) => {
            const snapshot = await read(...args);
            await waitRead;
            return snapshot;
        };
        const pendingPick = pick(0, 2);
        childrenReady = true;
        resolveChildren();
        try {
            await waitFor(() => workerMeshes >= 3 && layer.pendingTiles === 0, 'The neighboring tiles did not finish decoding.');
        } finally {
            finishRead();
            map.renderer.readPickingWindow = read;
        }
        const oldHits = await pendingPick;
        assert(oldHits.length === 1 && oldHits[0].properties.piece === 'parent',
            'A tile arriving during GPU readback discarded the submitted Identify result.');
        for (const [longitude, piece] of [[-8, 'west'], [8, 'east']] as const) {
            hits = await pick(longitude);
            assert(hits.length === 1 && hits[0].id === 'same-region' && hits[0].properties.piece === piece,
                `Query at longitude ${longitude} did not identify the expected source tile.`);
        }
        hits = await pick(0, 3);
        assert(hits.length === 1 && hits[0].id === 'same-region' && hits[0].properties.piece !== 'parent',
            'A seam query did not deduplicate the matching feature ID across both children.');

        readback = map.renderer.device.createBuffer({ size: 256 * 1024, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        const readColors = async () => {
            const finish = map.renderer.finish.bind(map.renderer);
            map.renderer.finish = () => {
                map.renderer.commandEncoder.copyTextureToBuffer({ texture: canvas.getContext('webgpu')!.getCurrentTexture() },
                    { buffer: readback!, bytesPerRow: 1024 }, [256, 256]);
                finish();
            };
            try {
                (map as unknown as { _flatRenderPath: { renderFrame(): void } })._flatRenderPath.renderFrame();
            } finally {
                map.renderer.finish = finish;
            }
            await readback!.mapAsync(GPUMapMode.READ);
            const bytes = new Uint8Array(readback!.getMappedRange());
            const colors = [-8, 8].map(longitude => {
                const [x, y] = map.lonLatToScreen(longitude, 62)!;
                const offset = (Math.floor(y) * 256 + Math.floor(x)) * 4;
                return Array.from(bytes.slice(offset, offset + 4));
            });
            readback!.unmap();
            return colors;
        };
        const before = await readColors();
        assert(JSON.stringify(before[0]) === JSON.stringify(before[1]) && before[0][2] > before[0][1],
            'The same fixed color was not applied to both pieces.');
        map.setVectorTileSelection('regions', ['same-region']);
        const after = await readColors();
        assert(JSON.stringify(after[0]) === JSON.stringify(after[1]) && after[0][1] > before[0][1],
            'Selection did not highlight both visible parts of the feature.');
        map.setVectorTileSelection('regions', []);
        map.setVectorTileFeatureOverrides('regions', {
            colors: new Map([['same-region', { r: 0, g: 0, b: 255, alpha: 1 }]]),
        });
        const marked = await readColors();
        assert(marked.every(pixel => pixel[0] > 240 && pixel[1] < 15 && pixel[2] < 15),
            'A per-feature color must override the thematic color in both tiles.');
        map.setVectorTileFeatureOverrides('regions', { hidden: ['same-region'] });
        assert(!(await pick(0, 3)).length, 'Hidden source features must stop picking before the next render.');
        map.setVectorTileFeatureOverrides('regions', {});
        assert((await pick(0, 3)).length === 1 && JSON.stringify(await readColors()) === JSON.stringify(before),
            'Clearing overrides must restore the source feature and its thematic color.');
        const archive = await runPmtilesCase(runtime);
        assert(workers === 1 && workerMeshes >= 5, 'The vector layers did not share a worker.');
        const fallback = await runFallbackCase(runtime);
        return { status: 'passed', workers, workerMeshes, before, after, archive, fallback };
    } finally {
        resolveChildren();
        window.Worker = OriginalWorker;
        window.fetch = originalFetch;
        readback?.destroy();
        map.destroy();
        canvas.remove();
    }
}

async function runPmtilesCase(runtime: { AutkMap: typeof AutkMap; VectorTileLayer: typeof VectorTileLayer }) {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display:block;width:256px;height:256px';
    document.body.append(canvas);
    const map = new runtime.AutkMap(canvas, { crs: 'EPSG:3857', showUi: false });
    const previousFetch = window.fetch;
    const fixture = encodePmtiles(encodeVectorTile({
        places: [{ type: 1, id: 4, paths: [[[2048, 2048]]], properties: { class: 'city' } }],
        paths: [{ type: 2, id: 8, paths: [[[1800, 2048], [2300, 2048]]] }],
    }, 4096));
    const ranges: string[] = [];
    try {
        window.fetch = async (input, init) => {
            if (!String(input).startsWith('https://autark-streamed-archive.test/')) return previousFetch(input, init);
            const range = new Headers(init?.headers).get('Range')!;
            const [, first, last] = /bytes=(\d+)-(\d+)/.exec(range)!;
            const end = Math.min(Number(last), fixture.byteLength - 1);
            ranges.push(range);
            return new Response(fixture.slice(Number(first), end + 1), {
                status: 206, headers: { 'Content-Range': `bytes ${first}-${end}/${fixture.byteLength}`, ETag: 'archive' },
            });
        };
        await map.init();
        map.setView({ center: { longitude: 0, latitude: 0 }, zoom: 2 });
        const source = { archiveUrl: 'https://autark-streamed-archive.test/tile.pmtiles', attribution: 'Archive fixture' };
        map.loadVectorTiles({
            id: 'places', source, sourceLayer: 'places', type: 'points', property: 'class',
            colorMap: { type: 'categorical', colors: ['#ff6600', '#0077dd'], domainSpec: {
                type: ColorMapDomainStrategy.USER, params: ['city', 'town'],
            } },
        });
        map.loadVectorTiles({ id: 'paths', source, sourceLayer: 'paths', type: 'polylines' });
        map.updateRenderInfo('places', { sizeUnits: 'pixels', pointSize: 8 });
        map.updateRenderInfo('paths', { sizeUnits: 'pixels', polylinesWidth: 8 });
        map.draw({ onDemand: true });
        const end = performance.now() + 10000;
        while (performance.now() < end) {
            const point = map.lonLatToScreen(0, 0);
            if (point) {
                const places = await map.queryVectorTileFeatures(...point, { layer: 'places', tolerance: 3 });
                const paths = await map.queryVectorTileFeatures(...point, { layer: 'paths', tolerance: 3 });
                if (places[0]?.id === 4 && paths[0]?.id === 8) {
                    if (ranges.filter(range => range === 'bytes=0-16383').length !== 1) {
                        throw new Error('The two archive layers fetched separate headers.');
                    }
                    return { point: places[0], line: paths[0], ranges };
                }
            }
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        }
        throw new Error('PMTiles points and lines did not reach WebGPU picking.');
    } finally {
        window.fetch = previousFetch;
        map.destroy();
        canvas.remove();
    }
}

async function runFallbackCase(runtime: { AutkMap: typeof AutkMap }) {
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'display:block;width:256px;height:256px';
    document.body.append(canvas);
    const map = new runtime.AutkMap(canvas, { crs: 'EPSG:3857', showUi: false });
    const previousFetch = window.fetch;
    const center = { longitude: 22, latitude: 25 };
    const requests = new Set<string>();
    let releaseFine: () => void = () => {};
    let releaseOverview: () => void = () => {};
    const fine = new Promise<void>(resolve => { releaseFine = resolve; });
    const overview = new Promise<void>(resolve => { releaseOverview = resolve; });
    const tile = (id: number) => encodeVectorTile({ regions: [{
        type: 3, id, paths: [[[1, 1], [15, 1], [15, 15], [1, 15]]],
    }] });
    const waitFor = async (test: () => boolean | Promise<boolean>, message: string) => {
        const end = performance.now() + 10000;
        while (!(await test())) {
            if (performance.now() > end) throw new Error(message);
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        }
        await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    };
    const pick = async (layer: string) => {
        const point = map.lonLatToScreen(center.longitude, center.latitude)!;
        const hits = await map.queryVectorTileFeatures(...point, { layer, tolerance: 2 });
        return hits[0]?.id;
    };
    const load = (name: string) => map.loadVectorTiles({
        id: name,
        source: { urlTemplate: `https://autark-fallback-vector.test/${name}/{z}/{x}/{y}`, attribution: 'Fixture', maxZoom: 2 },
        type: 'polygons', sourceLayer: 'regions',
    });
    try {
        window.fetch = async (input, init) => {
            const url = new URL(String(input), location.href);
            if (url.origin !== 'https://autark-fallback-vector.test') return previousFetch(input, init);
            const [name, level] = url.pathname.slice(1).split('/');
            requests.add(`${name}/${level}`);
            if (name === 'parent') {
                if (level === '1') return new Response(null, { status: 404 });
                if (level === '2') await fine;
                return new Response(tile(level === '0' ? 3 : 7));
            }
            if (level === '0') return new Response(null, { status: 404 });
            if (level === '1') await overview;
            return new Response(tile(level === '1' ? 9 : 12));
        };
        await map.init();
        map.setView({ center, zoom: 0 });
        load('parent');
        map.draw({ onDemand: true });
        await waitFor(async () => (await pick('parent')) === 3, 'Initial ancestor did not load.');
        map.setView({ center, zoom: 6 });
        await waitFor(() => requests.has('parent/1') && requests.has('parent/2'), 'Zoom-in did not request child and intermediate tiles.');
        if ((await pick('parent')) !== 3) throw new Error('An empty intermediate parent hid a loaded ancestor.');
        releaseFine();
        await waitFor(async () => (await pick('parent')) === 7, 'The target tile did not replace its ancestor.');
        map.removeLayer('parent');

        load('children');
        await waitFor(async () => (await pick('children')) === 12, 'The fine tiles did not load.');
        map.setView({ center, zoom: 2 });
        await waitFor(() => requests.has('children/0') && requests.has('children/1'), 'Zoom-out did not request a coarse tile.');
        if ((await pick('children')) !== 12) throw new Error('Zooming out discarded the loaded child meshes.');
        releaseOverview();
        await waitFor(async () => (await pick('children')) === 9, 'The completed overview did not replace the children.');
        return { emptyParentUsesAncestor: true, zoomOutKeepsChildren: true };
    } finally {
        releaseFine();
        releaseOverview();
        window.fetch = previousFetch;
        map.destroy();
        canvas.remove();
    }
}
