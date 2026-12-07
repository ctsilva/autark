import { AutkMap } from '../src/map';
import type { TileLayer } from '../src/layer-tiles';
import { createCogTileSource } from '../src/cog-tile-source';
import { createGeoZarrTileSource } from '../src/geozarr-tile-source';
import { createPmtilesRasterSource } from '../src/pmtiles-raster-source';
import { geographicCogFixture } from './cog-fixtures';

/** One PNG at z0 with a PMTiles v3 directory kept apart from its tile data. */
function pmtilesFixture(png: Uint8Array): Uint8Array<ArrayBuffer> {
    const offset = 16384;
    const length = png.byteLength;
    const bytes = new Uint8Array(offset + length);
    const directory = [1, 0, 1, ...(length < 128 ? [length] : [128 + (length % 128), length >> 7]), 1];
    bytes.set(new TextEncoder().encode('PMTiles'));
    const header = new DataView(bytes.buffer);
    header.setUint8(7, 3);
    header.setBigUint64(8, 127n, true);
    header.setBigUint64(16, BigInt(directory.length), true);
    header.setBigUint64(56, BigInt(offset), true);
    header.setBigUint64(64, BigInt(length), true);
    header.setUint8(97, 1);
    header.setUint8(98, 1);
    header.setUint8(99, 2);
    [-180, -85, 180, 85].forEach((value, index) => header.setInt32(102 + index * 4, value * 1e7, true));
    bytes.set(directory, 127);
    bytes.set(png, offset);
    return bytes;
}

/** Exercises the band shader, texture upload, CPU Identify, and image opacity on a real WebGPU device. */
export async function runWebGpuCases() {
    const assert = (condition: boolean, message: string) => { if (!condition) throw new Error(message); };
    const checks: string[] = [];
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'width: 128px; height: 128px';
    document.body.append(canvas);
    const map = new AutkMap(canvas, { crs: 'EPSG:3857', showUi: false });
    const resources: Array<{ destroy(): void }> = [];
    try {
        await map.init();
        assert(map.isInitialized, 'WebGPU initialization failed.');
        const renderer = map.renderer;
        renderer.resize(128, 128, 1);
        const device = renderer.device;
        device.pushErrorScope('validation');
        map.setView({ center: { longitude: 0, latitude: 0 }, zoom: 0 });
        const image = () => createImageBitmap(new ImageData(new Uint8ClampedArray([0, 255, 0, 255]), 1, 1));
        map.loadTiles('bands', {
            source: {
                attribution: 'Synthetic raster bands', maxZoom: 0,
                async loadTile() {
                    return { image: await image(), raw: {
                        crs: 'EPSG:3857', width: 2, height: 2,
                        bands: [new Float32Array([0.25, 1, NaN, 0]), new Float32Array([0, 0, 1, 0])],
                    } };
                },
            },
            colorStyle: { expression: ['+', ['band', 0], ['band', 1]], gamma: 2, sampling: 'nearest',
                colorMap: { interpolation: 'linear', fallback: '#ff0', stops: [{ value: 0, color: '#00f' }, { value: 1, color: '#f00' }] } },
        });
        async function waitForTile(id: string) {
            const tiles = map.layerManager.searchByLayerId(id) as TileLayer;
            const deadline = performance.now() + 8000;
            while (!tiles.stats.readyTiles) {
                tiles.prepareRender(map.camera);
                if (performance.now() > deadline) throw new Error(`Raster tile failed to become ready: ${JSON.stringify(tiles.stats)}`);
                await new Promise(resolve => setTimeout(resolve, 10));
            }
            tiles.prepareRender(map.camera);
        }
        await waitForTile('bands');

        const texture = (format: GPUTextureFormat, sampleCount: number, copy = false) => {
            const result = device.createTexture({ size: [128, 128], format, sampleCount,
                usage: GPUTextureUsage.RENDER_ATTACHMENT | (copy ? GPUTextureUsage.COPY_SRC : 0) });
            resources.push(result);
            return result;
        };
        const output = texture(renderer.canvasFormat, 1, true);
        const color = texture(renderer.canvasFormat, renderer.sampleCount);
        const depth = texture('depth32float', renderer.sampleCount);
        const readback = device.createBuffer({ size: 128 * 512, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        resources.push(readback);

        async function readPixels(id: string) {
            renderer.start();
            const pass = renderer.commandEncoder.beginRenderPass({
                colorAttachments: [{ view: color.createView(), resolveTarget: output.createView(), loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 0] }],
                depthStencilAttachment: { view: depth.createView(), depthLoadOp: 'clear', depthStoreOp: 'store', depthClearValue: 0 },
            });
            map.layerManager.searchByLayerId(id)!.renderPass(map.camera, pass);
            pass.end();
            renderer.commandEncoder.copyTextureToBuffer({ texture: output }, { buffer: readback, bytesPerRow: 512 }, [128, 128]);
            renderer.finish();
            await readback.mapAsync(GPUMapMode.READ);
            const bytes = new Uint8Array(readback.getMappedRange()).slice();
            readback.unmap();
            return bytes;
        }
        function near(bytes: Uint8Array, x: number, y: number, expected: number[], label: string) {
            const start = (y * 128 + x) * 4;
            const value = [...bytes.slice(start, start + 4)];
            if (renderer.canvasFormat.startsWith('bgra')) [value[0], value[2]] = [value[2]!, value[0]!];
            assert(value.every((n, i) => Math.abs(n - expected[i]!) <= 4), `${label}: ${value} != ${expected}`);
        }

        const validation = await device.popErrorScope();
        if (validation) throw new Error(validation.message);
        const colored = await readPixels('bands');
        near(colored, 32, 32, [128, 0, 128, 255], 'gamma-corrected interpolation');
        near(colored, 96, 32, [255, 0, 0, 255], 'upper band stop');
        near(colored, 32, 96, [255, 255, 0, 255], 'no-data fallback');
        near(colored, 96, 96, [0, 0, 255, 255], 'lower band stop');
        const sample = map.sampleRasterTile('bands', 32, 32);
        assert(sample?.values[0] === 0.25 && sample.values[1] === 0, 'Identify must return original values before color treatment.');
        checks.push('raw texture upload, band math, gamma, stops, no-data, and Identify');

        const bandLayer = map.layerManager.searchByLayerId('bands') as TileLayer;
        const requests = bandLayer.stats.requests;
        device.pushErrorScope('validation');
        map.setRasterColorStyle('bands', { expression: ['band', 1], sampling: 'nearest',
            colorMap: { interpolation: 'step', fallback: '#000', stops: [{ value: 0, color: '#0f0' }, { value: 0.5, color: '#fff' }] } });
        bandLayer.prepareRender(map.camera);
        const recolored = await readPixels('bands');
        const recolorValidation = await device.popErrorScope();
        if (recolorValidation) throw new Error(recolorValidation.message);
        near(recolored, 32, 32, [0, 255, 0, 255], 'recolored lower step');
        near(recolored, 32, 96, [255, 255, 255, 255], 'recolored upper step');
        near(recolored, 96, 96, [0, 255, 0, 255], 'recolored other band');
        assert(bandLayer.stats.requests === requests, 'Recoloring must not request tiles again.');
        assert(map.sampleRasterTile('bands', 32, 32)?.values[0] === 0.25, 'Identify must still read the original bands after recoloring.');
        let refused = false;
        try { map.setRasterColorStyle('bands', { expression: ['band', 9], colorMap: { stops: [] } } as never); }
        catch { refused = true; }
        assert(refused && (await readPixels('bands'))[(32 * 128 + 32) * 4 + 3] === 255, 'An invalid style must leave the layer drawing.');
        checks.push('setRasterColorStyle recolors loaded tiles without requests');

        const solid = new OffscreenCanvas(4, 4);
        const ctx = solid.getContext('2d')!;
        ctx.fillStyle = 'lime';
        ctx.fillRect(0, 0, 4, 4);
        const png = await solid.convertToBlob();
        const url = URL.createObjectURL(png);
        try {
            await map.loadImage('image', { url, opacity: 0.5,
                coordinates: [[-40, 40], [35, 35], [40, -35], [-35, -40]] });
            const overlay = await readPixels('image');
            near(overlay, 64, 64, [0, 128, 0, 128], 'partial opacity image');
            near(overlay, 5, 5, [0, 0, 0, 0], 'outside the footprint');
            checks.push('georeferenced image quadrilateral and opacity');
        } finally {
            URL.revokeObjectURL(url);
        }

        const bands = new OffscreenCanvas(32, 64);
        const paint = bands.getContext('2d')!;
        paint.fillStyle = 'red';
        paint.fillRect(0, 0, bands.width, bands.height / 2);
        paint.fillStyle = 'blue';
        paint.fillRect(0, bands.height / 2, bands.width, bands.height / 2);
        const bandUrl = URL.createObjectURL(await bands.convertToBlob());
        const coordinates = [[-15, 60], [15, 60], [15, 20], [-15, 20]] as const;
        try {
            map.setView({ center: { longitude: 0, latitude: 40 }, zoom: 3 });
            await map.loadImage('latitude-rows', { url: bandUrl, coordinates });
            const georeferenced = await readPixels('latitude-rows');
            const [x, above] = map.lonLatToScreen(0, 42.5)!;
            const [, below] = map.lonLatToScreen(0, 37.5)!;
            near(georeferenced, Math.floor(x), Math.floor(above), [255, 0, 0, 255], 'north of the geographic middle row at 40° N');
            near(georeferenced, Math.floor(x), Math.floor(below), [0, 0, 255, 255], 'south of the geographic middle row at 40° N');
            checks.push('image latitude rows align through Web Mercator reprojection');
        } finally {
            URL.revokeObjectURL(bandUrl);
        }

        const limit = device.limits.maxTextureDimension2D;
        const oversized = new OffscreenCanvas(limit + 1, 1);
        oversized.getContext('2d')!.fillRect(0, 0, oversized.width, 1);
        const oversizedUrl = URL.createObjectURL(await oversized.convertToBlob());
        device.pushErrorScope('validation');
        try {
            let rejected = false;
            try { await map.loadImage('oversized-image', { url: oversizedUrl, coordinates }); }
            catch (error) { rejected = error instanceof Error && error.message.includes(`WebGPU texture limit of ${limit}`); }
            assert(rejected && !map.layerManager.searchByLayerId('oversized-image'), 'An oversized image must fail clearly and leave no layer');
        } finally {
            URL.revokeObjectURL(oversizedUrl);
        }
        const oversizedValidation = await device.popErrorScope();
        assert(!oversizedValidation, `An oversized image reached WebGPU allocation: ${oversizedValidation?.message}`);
        checks.push('oversized image rejected before GPU allocation');

        const fixture = pmtilesFixture(new Uint8Array(await png.arrayBuffer()));
        const archiveUrl = new URL('/sample-raster.pmtiles', window.location.href).href;
        const ranges: string[] = [];
        const nativeFetch = globalThis.fetch;
        globalThis.fetch = async (input, init) => {
            if (String(input) !== archiveUrl) return nativeFetch(input, init);
            const range = new Headers(init?.headers).get('range')!;
            ranges.push(range);
            const [, first, last] = /bytes=(\d+)-(\d+)/.exec(range)!;
            const start = Number(first), end = Math.min(Number(last), fixture.length - 1);
            return new Response(fixture.slice(start, end + 1), { status: 206,
                headers: { 'Content-Range': `bytes ${start}-${end}/${fixture.length}` } });
        };
        try {
            map.loadTiles('archive', { source: await createPmtilesRasterSource({ url: archiveUrl, attribution: 'Synthetic archive' }) });
            await waitForTile('archive');
            near(await readPixels('archive'), 64, 64, [0, 255, 0, 255], 'raster PMTiles image');
            assert(ranges.join(',') === `bytes=0-16383,bytes=16384-${fixture.length - 1}`, `Unexpected PMTiles ranges ${ranges}`);
            checks.push('PMTiles range responses, PNG decoding, and raster draw');
        } finally {
            globalThis.fetch = nativeFetch;
        }
        const wrappedTiff = geographicCogFixture(false, false, 1, { west: 135, south: 0, east: 225, north: 45 }).bytes;
        const wrappedZarr = new Map<string, object | ArrayBuffer>([
            ['/wrapped.zarr/zarr.json', { zarr_format: 3, node_type: 'group', attributes: {
                'proj:code': 'EPSG:4326', 'spatial:bbox': [135, 0, 225, 45],
            } }],
            ['/wrapped.zarr/data/zarr.json', {
                zarr_format: 3, node_type: 'array', data_type: 'uint8', shape: [2, 4],
                chunk_grid: { name: 'regular', configuration: { chunk_shape: [2, 2] } },
                chunk_key_encoding: { name: 'default' }, codecs: [{ name: 'bytes', configuration: {} }],
                fill_value: 255,
            }],
            ['/wrapped.zarr/data/c/0/0', new Uint8Array([40, 40, 40, 40]).buffer],
            ['/wrapped.zarr/data/c/0/1', new Uint8Array([200, 200, 200, 200]).buffer],
        ]);
        globalThis.fetch = async (input, init) => {
            const path = new URL(input instanceof Request ? input.url : String(input), location.href).pathname;
            if (path === '/wrapped.tif') {
                const range = /bytes=(\d+)-(\d+)/.exec(new Headers(init?.headers).get('range')!)!;
                const start = Number(range[1]), end = Math.min(Number(range[2]), wrappedTiff.byteLength - 1);
                return new Response(wrappedTiff.slice(start, end + 1), { status: 206, headers: {
                    'Content-Type': 'application/octet-stream', 'Content-Range': `bytes ${start}-${end}/${wrappedTiff.byteLength}`,
                } });
            }
            if (path.startsWith('/wrapped.zarr/')) {
                const response = wrappedZarr.get(path);
                return response ? new Response(response instanceof ArrayBuffer ? response : JSON.stringify(response))
                    : new Response(null, { status: 404 });
            }
            return nativeFetch(input, init);
        };
        try {
            const options = { attribution: 'Antimeridian fixture', maxZoom: 0, tileSize: 64 };
            map.loadTiles('wrapped-cog', { source: await createCogTileSource({ ...options, files: [{ url: '/wrapped.tif' }] }) });
            map.loadTiles('wrapped-zarr', { source: await createGeoZarrTileSource({ ...options, bands: ['data'], url: '/wrapped.zarr/' }) });
            for (const [longitude, cogValue, zarrValue] of [[159, 25, 40], [-159, 40, 200]]) {
                map.setView({ center: { longitude, latitude: 20 }, zoom: 4 });
                for (const [id, expected] of [['wrapped-cog', cogValue], ['wrapped-zarr', zarrValue]] as const) {
                    await waitForTile(id);
                    const point = map.lonLatToScreen(longitude, 20)!;
                    const sample = map.sampleRasterTile(id, ...point)?.values[0];
                    if (typeof sample !== 'number') throw new Error(`No display sample for ${id} at ${longitude}°.`);
                    const identified = await map.identifyRasterTile(id, ...point);
                    assert(identified?.[0] === expected, `Expected ${id} Identify at ${longitude}° to report ${expected}, saw ${identified}.`);
                    near(await readPixels(id), 64, 64, [sample, sample, sample, 255], `${id} at ${longitude}°`);
                }
            }
            checks.push('COG and GeoZarr drawing and Identify across the antimeridian');
        } finally {
            globalThis.fetch = nativeFetch;
        }
        return { status: 'passed', checks };
    } finally {
        map.destroy();
        resources.forEach(resource => resource.destroy());
        canvas.remove();
    }
}
