import { WEB_MERCATOR_EXTENT } from '@urban-toolkit/autk-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createGeoZarrTileSource } from '../src/geozarr-tile-source';
import type { GeoZarrTileSourceOptions } from '../src/geozarr-tile-source';

const url = 'https://tiles.example.test/fixture.zarr';
const origin = WEB_MERCATOR_EXTENT;
const world = [-origin, -origin, origin, origin];
const sourceOptions: GeoZarrTileSourceOptions = { attribution: 'Fixture', url, bands: ['red'], tileSize: 2 };
const tileSignal = () => new AbortController().signal;

class FakeImageData {
    constructor(readonly data: Uint8ClampedArray, readonly width: number, readonly height: number) {}
}

function arrayMetadata(shape: number[], dimensions: string[] = ['y', 'x']) {
    return {
        zarr_format: 3, node_type: 'array', data_type: 'uint16', dimension_names: dimensions, shape,
        chunk_grid: { name: 'regular', configuration: { chunk_shape: [2, 2] } },
        chunk_key_encoding: { name: 'default', configuration: { separator: '/' } },
        codecs: [{ name: 'bytes', configuration: { endian: 'little' } }],
        fill_value: 65535, attributes: { valid_range: [0, 200], missing_value: 65535 },
    };
}

function chunk(values: readonly number[]): ArrayBuffer {
    const bytes = new ArrayBuffer(values.length * 2);
    const view = new DataView(bytes);
    values.forEach((value, index) => view.setUint16(index * 2, value, true));
    return bytes;
}

function fixture(levels: Array<{ name: string; size: number; offset: number }> = [
    { name: 'fine', size: 8, offset: 150 }, { name: 'coarse', size: 4, offset: 100 },
]) {
    const responses = new Map<string, object | ArrayBuffer>();
    responses.set('/zarr.json', {
        zarr_format: 3, node_type: 'group', attributes: {
            'proj:code': 'EPSG:3857', 'spatial:bbox': world, 'spatial:dimensions': ['y', 'x'],
            multiscales: { layout: levels.map(({ name }) => ({ asset: name })) },
        },
    });
    for (const { name, size, offset } of levels) {
        const band = `/${name}/red`;
        responses.set(`${band}/zarr.json`, arrayMetadata([size, size]));
        for (let row = 0; row < size / 2; row++) {
            for (let column = 0; column < size / 2; column++) {
                const y = row * 2, x = column * 2;
                const value = (dy: number, dx: number) => name === 'fine' && y + dy === 1 && x + dx === 1
                    ? 65535 : offset + (y + dy) * size + x + dx;
                responses.set(`${band}/c/${row}/${column}`, chunk([value(0, 0), value(0, 1), value(1, 0), value(1, 1)]));
            }
        }
    }
    return responses;
}

function useStore(responses: Map<string, object | ArrayBuffer>) {
    const requests: Array<{ path: string; headers: Headers; signal: AbortSignal }> = [];
    const bitmaps: FakeImageData[] = [];
    vi.stubGlobal('ImageData', FakeImageData);
    vi.stubGlobal('createImageBitmap', async (image: FakeImageData) => {
        bitmaps.push(image);
        return { close: vi.fn() };
    });
    vi.stubGlobal('fetch', async (request: Request) => {
        request.signal.throwIfAborted();
        const path = new URL(request.url).pathname.replace('/fixture.zarr', '');
        requests.push({ path, headers: request.headers, signal: request.signal });
        const response = responses.get(path);
        if (!response) return new Response(null, { status: 404 });
        return new Response(response instanceof ArrayBuffer ? response : JSON.stringify(response));
    });
    return { requests, bitmaps };
}

afterEach(() => vi.unstubAllGlobals());

describe('GeoZarr tile sources', () => {
    it('opens metadata only, reads the selected level and chunks, and exposes original numeric samples', async () => {
        const { requests, bitmaps } = useStore(fixture());
        const source = await createGeoZarrTileSource({ ...sourceOptions, headers: { 'X-Fixture': 'geo' } });
        expect(requests.every(request => request.headers.get('X-Fixture') === 'geo')).toBe(true);
        expect(requests.some(request => request.path.includes('/c/'))).toBe(false);
        expect(requests.some(request => request.path === '/.zmetadata')).toBe(false);

        const overview = await source.loadTile(0, 0, 0, tileSignal());
        if (!overview || !('raw' in overview)) throw new Error('An overview raster with raw values is required.');
        expect(overview.raw).toMatchObject({ bounds: world, width: 2, height: 2, crs: 'EPSG:3857' });
        expect([...overview.raw!.bands[0]]).toEqual([105, 107, 113, 115]);
        expect(requests.filter(({ path }) => path.includes('/c/')).map(({ path }) => path).sort()).toEqual([
            '/coarse/red/c/0/0', '/coarse/red/c/0/1', '/coarse/red/c/1/0', '/coarse/red/c/1/1',
        ]);

        const detailed = await source.loadTile(2, 0, 0, tileSignal());
        if (!detailed || !('raw' in detailed)) throw new Error('A fine raster with raw values is required.');
        expect([...detailed.raw!.bands[0]]).toEqual([150, 151, 158, NaN]);
        expect(requests.filter(({ path }) => path.startsWith('/fine/red/c/')).map(({ path }) => path)).toEqual([
            '/fine/red/c/0/0',
        ]);
        expect([...bitmaps.at(-1)!.data.slice(0, 4)]).toEqual([191, 191, 191, 255]);
        expect(bitmaps.at(-1)!.data[15]).toBe(0);

        const requestCount = requests.length;
        await source.loadTile(3, 0, 0, tileSignal());
        expect(requests).toHaveLength(requestCount);
    });

    it('uses geographic affine transforms and transposed named dimensions', async () => {
        const responses = new Map<string, object | ArrayBuffer>([
            ['/zarr.json', { zarr_format: 3, node_type: 'group', attributes: {
                'proj:code': 'EPSG:4326', 'spatial:dimensions': ['latitude', 'longitude'],
                'spatial:transform': [20, 0, -20, 0, 20, -20],
            } }],
            ['/red/zarr.json', arrayMetadata([2, 2], ['longitude', 'latitude'])],
            ['/red/c/0/0', chunk([10, 20, 30, 40])],
        ]);
        const { requests } = useStore(responses);
        const source = await createGeoZarrTileSource(sourceOptions);
        expect(source.bounds).toEqual([-20, -20, 20, 20]);
        const detailed = await source.loadTile(3, 4, 3, tileSignal());
        expect(detailed && 'raw' in detailed && Array.from(detailed.raw!.bands[0])).toEqual([NaN, NaN, 40, NaN]);
        const requestCount = requests.length;
        await expect(source.loadTile(3, 0, 0, tileSignal())).resolves.toBeNull();
        expect(requests).toHaveLength(requestCount);
    });

    it('loads distinct chunks on each side of a geographic antimeridian crossing', async () => {
        const responses = new Map<string, object | ArrayBuffer>([
            ['/zarr.json', { zarr_format: 3, node_type: 'group', attributes: { 'spatial:bbox': [135, 0, 225, 45] } }],
            ['/red/zarr.json', arrayMetadata([2, 4])],
            ['/red/c/0/0', chunk([10, 20, 30, 40])],
            ['/red/c/0/1', chunk([50, 60, 70, 80])],
        ]);
        const { requests, bitmaps } = useStore(responses);
        const source = await createGeoZarrTileSource({ ...sourceOptions, tileSize: 10 });
        expect(source.bounds).toEqual([135, 0, -135, 45]);
        const samples = async (z: number, x: number, y: number) => {
            const tile = await source.loadTile(z, x, y, tileSignal());
            return tile && 'raw' in tile ? tile.raw?.bands[0] : undefined;
        };
        expect((await samples(3, 7, 3))?.[0]).toBe(10);
        expect(requests.filter(({ path }) => path.includes('/c/')).map(({ path }) => path)).toEqual(['/red/c/0/0']);
        expect((await samples(3, 0, 3))?.[0]).toBe(50);
        expect(requests.filter(({ path }) => path.includes('/c/')).map(({ path }) => path))
            .toEqual(['/red/c/0/0', '/red/c/0/1']);
        const world = await samples(0, 0, 0);
        expect(world?.[4 * 10]).toBe(70);
        expect(world?.[5 * 10 - 1]).toBe(40);
        expect(world?.[4 * 10 + 4]).toBeNaN();
        expect(bitmaps.at(-1)?.data[(4 * 10 + 4) * 4 + 3]).toBe(0);
        await expect(source.loadTile(3, 4, 3, tileSignal())).resolves.toBeNull();
    });

    it('keeps the full world covered when a geographic source spans 0 to 360 degrees', async () => {
        useStore(new Map<string, object | ArrayBuffer>([
            ['/zarr.json', { zarr_format: 3, node_type: 'group', attributes: { 'spatial:bbox': [0, -90, 360, 90] } }],
            ['/red/zarr.json', arrayMetadata([2, 4])],
            ['/red/c/0/0', chunk([10, 20, 30, 40])],
            ['/red/c/0/1', chunk([50, 60, 70, 80])],
        ]));
        const source = await createGeoZarrTileSource({ ...sourceOptions, tileSize: 4 });
        expect(source.bounds).toEqual([-180, -90, 180, 90]);
        const result = await source.loadTile(0, 0, 0, tileSignal());
        const band = result && 'raw' in result ? result.raw?.bands[0] : undefined;
        expect(band && Array.from(band.slice(0, 4))).toEqual([50, 60, 10, 20]);
        expect(band && Array.from(band.slice(-4))).toEqual([70, 80, 30, 40]);
    });

    it('uses consolidated metadata when individual array metadata is absent', async () => {
        const responses = fixture([{ name: 'fine', size: 8, offset: 150 }]);
        const root = responses.get('/zarr.json');
        responses.set('/zarr.json', { ...root, consolidated_metadata: {
            kind: 'inline',
            must_understand: false,
            metadata: {
                fine: { zarr_format: 3, node_type: 'group', attributes: {} },
                'fine/red': responses.get('/fine/red/zarr.json'),
            },
        } });
        responses.delete('/fine/red/zarr.json');
        useStore(responses);
        const source = await createGeoZarrTileSource(sourceOptions);
        const result = await source.loadTile(2, 0, 0, tileSignal());
        expect(result && 'raw' in result && result.raw?.bands[0][0]).toBe(150);
    });

    it('preserves finite Zarr fill values without an explicit no-data declaration', async () => {
        const responses = new Map<string, object | ArrayBuffer>([
            ['/.zgroup', { zarr_format: 2 }],
            ['/.zattrs', {
                'proj:code': 'EPSG:4326', 'spatial:bbox': [-180, -90, 180, 90],
                multiscales: [{ datasets: [{ path: 'overview' }] }],
            }],
            ['/overview/red/.zarray', {
                zarr_format: 2, shape: [2, 2], chunks: [2, 2], dtype: '<u2', compressor: null,
                fill_value: 0, order: 'C', filters: null,
            }],
            ['/overview/red/.zattrs', { _ARRAY_DIMENSIONS: ['y', 'x'] }],
            ['/overview/red/0.0', chunk([0, 20, 30, 40])],
        ]);
        const { requests } = useStore(responses);
        const source = await createGeoZarrTileSource(sourceOptions);
        const result = await source.loadTile(0, 0, 0, tileSignal());
        expect(source.bounds).toEqual([-180, -90, 180, 90]);
        expect(result && 'raw' in result && Array.from(result.raw!.bands[0])).toEqual([0, 20, 30, 40]);
        expect(requests.filter(({ path }) => path === '/overview/red/0.0')).toHaveLength(1);
    });

    it('passes the request signal to each chunk and rejects a canceled tile', async () => {
        useStore(fixture());
        const source = await createGeoZarrTileSource(sourceOptions);
        const controller = new AbortController();
        const fetch = vi.fn((request: Request) => new Promise<Response>((_resolve, reject) => {
            request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true });
            controller.abort();
        }));
        vi.stubGlobal('fetch', fetch);
        await expect(source.loadTile(2, 0, 0, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetch).toHaveBeenCalledTimes(1);
    });
});
