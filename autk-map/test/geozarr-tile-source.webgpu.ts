import { crsToLonLat, WEB_MERCATOR_EXTENT } from '@urban-toolkit/autk-core';
import { createGeoZarrTileSource } from '../src/geozarr-tile-source';
import { AutkMap } from '../src/map';

export async function runWebGpuCases(runtime = { AutkMap, createGeoZarrTileSource }) {
    const extent = WEB_MERCATOR_EXTENT;
    const requests: string[] = [];
    const responses = new Map<string, object | ArrayBuffer>([
        ['/zarr.json', { zarr_format: 3, node_type: 'group', attributes: {
            'spatial:bbox': [-extent, -extent, extent, extent], 'proj:code': 'EPSG:3857',
            multiscales: { layout: [{ asset: 'overview' }, { asset: 'detail' }] },
        } }],
    ]);
    for (const [level, factor] of [['overview', 1], ['detail', 2]] as const) {
        responses.set(`/${level}/signal/zarr.json`, {
            zarr_format: 3, node_type: 'array', data_type: 'uint8', shape: [2 * factor, 2 * factor],
            chunk_grid: { name: 'regular', configuration: { chunk_shape: [2, 2] } },
            chunk_key_encoding: { name: 'default' }, codecs: [{ name: 'bytes', configuration: {} }],
            fill_value: 255,
        });
        for (let y = 0; y < factor; y++) {
            for (let x = 0; x < factor; x++) {
                responses.set(`/${level}/signal/c/${y}/${x}`, new Uint8Array([80, 120, 160, 255]).buffer);
            }
        }
    }

    const nativeFetch = window.fetch;
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'width:192px;height:192px';
    document.body.append(canvas);
    const map = new runtime.AutkMap(canvas, { crs: 'EPSG:3857', showUi: false });
    let readback: GPUBuffer | undefined;
    try {
        window.fetch = async (input, init) => {
            const url = new URL(input instanceof Request ? input.url : String(input), location.href);
            if (url.origin !== 'https://autark-zarr-fixture.test') return nativeFetch(input, init);
            const path = url.pathname;
            requests.push(path);
            const response = responses.get(path);
            return response
                ? new Response(response instanceof ArrayBuffer ? response : JSON.stringify(response))
                : new Response(null, { status: 404 });
        };
        const source = await runtime.createGeoZarrTileSource({
            url: 'https://autark-zarr-fixture.test/', bands: ['signal'], minZoom: 0, maxZoom: 1, tileSize: 2,
            attribution: 'GeoZarr fixture',
        });
        await map.init();
        if (!map.isInitialized) throw new Error('Unable to initialize WebGPU.');
        map.renderer.resize(192, 192, 1);
        map.camera.resize(192, 192);
        const [longitude, latitude] = crsToLonLat('EPSG:3857', -extent * 0.75, extent * 0.25);
        map.setView({ center: { longitude, latitude }, zoom: 3 });
        map.loadTiles('geo', { source });
        map.draw({ onDemand: true });
        const deadline = performance.now() + 10000;
        while (!map.getTileStats('geo')?.readyTiles) {
            if (performance.now() > deadline) throw new Error('GeoZarr tiles did not load.');
            await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
        }
        const point = map.lonLatToScreen(longitude, latitude);
        const sample = point && map.sampleRasterTile('geo', ...point);
        if (!sample || sample.tile.z !== 1 || sample.values[0] !== 160) {
            throw new Error(`Expected the original GeoZarr sample of 160: ${JSON.stringify(sample)}.`);
        }

        const bytesPerRow = 192 * 4;
        readback = map.renderer.device.createBuffer({ size: 192 * bytesPerRow, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        const finish = map.renderer.finish.bind(map.renderer);
        map.renderer.finish = () => {
            map.renderer.commandEncoder.copyTextureToBuffer({ texture: canvas.getContext('webgpu')!.getCurrentTexture() },
                { buffer: readback!, bytesPerRow }, [192, 192]);
            finish();
        };
        try {
            (map as unknown as { _flatRenderPath: { renderFrame(): void } })._flatRenderPath.renderFrame();
        } finally {
            map.renderer.finish = finish;
        }
        await readback.mapAsync(GPUMapMode.READ);
        const center = (96 * 192 + 96) * 4;
        const color = [...new Uint8Array(readback.getMappedRange(), center, 4)];
        readback.unmap();
        if (color[3] !== 255 || color.slice(0, 3).some(channel => Math.abs(channel - 160) > 4)) {
            throw new Error(`Expected a visible grayscale GeoZarr pixel: ${color}.`);
        }
        if (!requests.includes('/detail/signal/c/0/0')) throw new Error('The detailed layer never fetched its intersecting underlying chunk.');
        return { status: 'passed', tile: sample.tile, value: sample.values[0], color, chunkRequests: requests.filter(path => path.includes('/c/')) };
    } finally {
        window.fetch = nativeFetch;
        readback?.destroy();
        map.destroy();
        canvas.remove();
    }
}
