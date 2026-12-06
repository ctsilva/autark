import { afterEach, describe, expect, it, vi } from 'vitest';
import { Camera, lonLatToCrs, mercatorYToLat } from '@urban-toolkit/autk-core';
import { writeArrayBuffer } from 'geotiff';

import { createCogTileSource } from '../src/cog-tile-source';
import { createHillshadeTileSource, hillshadePixels } from '../src/hillshade-tile-source';
import { buildImageOverlayGrid, projectImageOverlay } from '../src/layer-image-overlay';
import { fitTerrainCamera } from '../src/map-terrain';
import { createPmtilesRasterSource } from '../src/pmtiles-raster-source';
import { compileRasterColorStyle, rasterBandsForGpu } from '../src/raster-color-style';
import { locateTileSamples, sampleTileBands } from '../src/raster-tile-samples';
import { buildTileFrame } from '../src/tile-frame';
import { tileLonLatBounds, tileMercatorBounds } from '../src/tile-index';
import { fetchTileImage } from '../src/tile-loader';
import { selectTiles } from '../src/tile-selection';
import { expandTileUrl, resolveRasterTileSource, resolveTileSource } from '../src/tile-source';
import { TileStore } from '../src/tile-store';
import { createWmsTileSource, wmsTileUrl } from '../src/wms-tile-source';
import { geographicCogFixture } from './cog-fixtures';

afterEach(() => vi.unstubAllGlobals());

describe('custom and bounded raster tiles', () => {
    it('applies URL query parameters and fetch headers', async () => {
        const source = resolveTileSource({
            urlTemplate: '/tiles/{z}/{x}/{y}.png?mode=old&keep=1#credit', attribution: 'Test',
            query: { mode: 'relief & labels', alpha: false }, headers: { 'X-Tile-Provider': 'test' },
        });
        const url = expandTileUrl(source, { z: 1, x: 1, y: 0 });
        expect(url).toBe('/tiles/1/1/0.png?mode=relief+%26+labels&keep=1&alpha=false#credit');
        const fetch = vi.fn(async () => new Response(new Blob()));
        vi.stubGlobal('fetch', fetch);
        vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close: vi.fn() })));
        const { signal } = new AbortController();
        await fetchTileImage(url, signal, undefined, source.headers);
        expect(fetch).toHaveBeenCalledWith(url, expect.objectContaining({ signal, headers: { 'X-Tile-Provider': 'test' } }));
    });

    it('passes addresses and signals to the loader and caches empty tiles without retry or error', async () => {
        const tile = { z: 1, x: 1, y: 0 };
        const source = resolveRasterTileSource({
            attribution: 'Test', bounds: [0, 0, 180, 80], loadTile: async () => null,
        });
        const load = vi.fn(async (_url, _signal, address) => address.z > 0 ? null : 'parent');
        const errors = vi.fn();
        const store = new TileStore({ source, load, onError: errors });
        try {
            store.update([tile, { z: 1, x: 0, y: 1 }]);
            await vi.waitFor(() => expect(store.inFlightCount).toBe(0));
            store.update([tile]);
            expect(load.mock.calls.map(([, signal, address]) => [signal instanceof AbortSignal, address])).toEqual([
                [true, { z: 0, x: 0, y: 0 }], [true, tile],
            ]);
            expect(errors).not.toHaveBeenCalled();
            expect(store.fallbackFor(tile)).toMatchObject({ levels: 1, entry: { value: 'parent' } });
        } finally {
            store.destroy();
        }
    });

    it('clips tile geometry and preserves original texture coordinates on both sides of the antimeridian', () => {
        const tile = { z: 0, x: 0, y: 0 };
        const frame = buildTileFrame([{ tile, ref: 'image' }], 'EPSG:3857', [0, 0], [170, -20, -170, 20]);
        expect(frame.draws).toHaveLength(2);
        const eastStart = frame.draws[0]!.baseVertex * 2;
        const westStart = frame.draws[1]!.baseVertex * 2;
        expect(frame.texCoords[eastStart]).toBeCloseTo(350 / 360);
        expect(frame.texCoords[westStart]).toBe(0);
        expect(frame.positions[eastStart]).toBeGreaterThan(0);
        expect(frame.positions[westStart]).toBeLessThan(0);
    });

    it('budgets only the tiles inside a wrapped extent when the view spans the world', () => {
        const camera = new Camera();
        const { minX, maxX } = tileMercatorBounds({ z: 0, x: 0, y: 0 });
        camera.setOrthographicBounds(minX, maxX, -100000, 100000);
        camera.resize(4096, 256);
        const source = resolveRasterTileSource({ attribution: 'Test', bounds: [179, -1, -179, 1], loadTile: async () => null });
        const selected = selectTiles({ camera, origin: [0, 0], crs: 'EPSG:3857' }, source, { maxTiles: 4 });
        expect(selected?.z).toBe(selected?.wantedZoom);
        expect(selected?.tiles).toHaveLength(4);
        expect(selected?.tiles.every(tile => tile.x === 0 || tile.x === 2 ** tile.z - 1)).toBe(true);
    });

    it('samples original bands in their own CRS and returns null for no-data values', () => {
        const tile = { z: 1, x: 1, y: 0 };
        const raw = locateTileSamples(tile, {
            width: 2, height: 2, crs: 'EPSG:4326', noData: [null, -77.1],
            bands: [new Float32Array([101, 102, 103, 104]), new Float32Array([5, -77.1, NaN, 8])],
        });
        expect(sampleTileBands(tile, raw, 135, 70)).toEqual({ tile, pixel: [1, 0], values: [102, null] });
        expect(sampleTileBands(tile, raw, 45, 10)).toEqual({ tile, pixel: [0, 1], values: [103, null] });
        expect(sampleTileBands(tile, raw, -1, 10)).toBeNull();
    });
});

describe('WMS raster tiles', () => {
    const tile = { z: 3, x: 5, y: 2 };
    const options = { url: 'https://wms.example/ows?service=old&cRs=old&keep=yes', attribution: 'Test', layers: 'land:roads' };

    it('uses longitude-latitude for 1.1.1 and latitude-longitude for 1.3.0 in EPSG:4326', () => {
        const { west, south, east, north } = tileLonLatBounds(tile);
        const old = new URL(wmsTileUrl({ ...options, version: '1.1.1', crs: 'EPSG:4326' }, tile)).searchParams;
        const modern = new URL(wmsTileUrl({ ...options, version: '1.3.0', crs: 'EPSG:4326' }, tile)).searchParams;
        expect(old.get('SRS')).toBe('EPSG:4326');
        expect(old.get('CRS')).toBeNull();
        expect(old.get('BBOX')?.split(',').map(Number)).toEqual([west, south, east, north]);
        expect(modern.get('CRS')).toBe('EPSG:4326');
        expect(modern.get('SRS')).toBeNull();
        expect(modern.get('BBOX')?.split(',').map(Number)).toEqual([south, west, north, east]);
        expect(modern.get('cRs')).toBeNull();
        expect(modern.get('service')).toBeNull();
        expect(modern.get('SERVICE')).toBe('WMS');
        expect(modern.get('keep')).toBe('yes');
    });

    it.each([false, true])('uses a per-tile projected extent when a proxy encodes braces (%s)', async (encodeBraces) => {
        const resolveUrl = vi.fn(async (template: string) => {
            const encoded = encodeURIComponent(template);
            return `/proxy?url=${encodeBraces ? encoded : encoded.replace(/%7B(.*?)%7D/g, '{$1}')}`;
        });
        const source = createWmsTileSource({ ...options, resolveUrl });
        const fetch = vi.fn(async () => new Response(new Blob()));
        vi.stubGlobal('fetch', fetch);
        vi.stubGlobal('createImageBitmap', vi.fn(async () => ({ close: vi.fn() })));
        const { signal } = new AbortController();
        await source.loadTile(tile.z, tile.x, tile.y, signal);
        await source.loadTile(tile.z, tile.x + 1, tile.y, signal);
        expect(resolveUrl).toHaveBeenCalledTimes(1);
        const expected = tileMercatorBounds(tile);
        const proxied = new URL(fetch.mock.calls[0]![0]!, 'https://host.example/').searchParams.get('url')!;
        expect(new URL(proxied).searchParams.get('BBOX')?.split(',').map(Number)).toEqual([
            expected.minX, expected.minY, expected.maxX, expected.maxY,
        ]);
        expect(fetch.mock.calls[1]![0]).not.toBe(fetch.mock.calls[0]![0]);
    });
});

describe('PMTiles raster tiles', () => {
    it('uses real archive range requests, preserves the tile MIME type, and skips missing entries', async () => {
        const tileOffset = 16384;
        const bytes = new Uint8Array(tileOffset + 3);
        bytes.set(new TextEncoder().encode('PMTiles'));
        const header = new DataView(bytes.buffer);
        header.setUint8(7, 3);
        header.setBigUint64(8, 127n, true);
        header.setBigUint64(16, 5n, true);
        header.setBigUint64(56, BigInt(tileOffset), true);
        header.setBigUint64(64, 3n, true);
        header.setUint8(97, 1);
        header.setUint8(98, 1);
        header.setUint8(99, 2);
        header.setUint8(100, 1);
        header.setUint8(101, 1);
        [-180, -85, 180, 85].forEach((value, i) => header.setInt32(102 + i * 4, value * 1e7, true));
        bytes.set([1, 1, 1, 3, 1], 127); // One three-byte payload for Hilbert tile ID 1 (1/0/0).
        bytes.set([123, 42, 7], tileOffset);
        const ranges: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
            const headers = new Headers(init.headers);
            expect(headers.get('X-Provider')).toBe('fixture');
            const range = headers.get('range')!;
            ranges.push(range);
            const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range)!;
            const data = bytes.slice(Number(start), Number(end) + 1);
            return new Response(data, { status: 206, headers: { 'content-range': `bytes ${start}-${end}/${bytes.length}` } });
        }));
        const bitmap = { close: vi.fn() };
        const decode = vi.fn(async (blob: Blob) => {
            expect(blob.type).toBe('image/png');
            expect(new Uint8Array(await blob.arrayBuffer())).toEqual(new Uint8Array([123, 42, 7]));
            return bitmap;
        });
        vi.stubGlobal('createImageBitmap', decode);
        const source = await createPmtilesRasterSource({ url: '/archive.pmtiles', attribution: 'Test', headers: { 'X-Provider': 'fixture' } });
        const { signal } = new AbortController();
        expect(source).toMatchObject({ minZoom: 1, maxZoom: 1, bounds: [-180, -85, 180, 85] });
        expect(await source.loadTile(1, 0, 0, signal)).toBe(bitmap);
        expect(await source.loadTile(1, 1, 0, signal)).toBeNull();
        expect(decode).toHaveBeenCalledOnce();
        expect(ranges).toEqual(['bytes=0-16383', 'bytes=16384-16386']);
    });
});

describe('COG bands and GPU styling', () => {
    function serveCog(bytes: ArrayBuffer) {
        const reads: number[] = [];
        vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
            const range = new Headers(init.headers).get('range')!;
            const [, first, last] = /bytes=(\d+)-(\d+)/.exec(range)!;
            const start = Number(first), end = Math.min(Number(last), bytes.byteLength - 1);
            reads.push(start);
            return new Response(bytes.slice(start, end + 1), { status: 206, headers: {
                'content-type': 'application/octet-stream', 'content-range': `bytes ${start}-${end}/${bytes.byteLength}`,
            } });
        });
        vi.stubGlobal('ImageData', class { constructor(readonly data: Uint8ClampedArray) {} });
        vi.stubGlobal('createImageBitmap', async () => ({ close: vi.fn() }));
        return reads;
    }

    it('reprojects an EPSG:4326 overview for display and identifies the original full-resolution pixel', async () => {
        const { bytes, bounds, baseOffset, overviewOffset } = geographicCogFixture();
        const reads = serveCog(bytes);
        const source = await createCogTileSource({ attribution: 'Test', tileSize: 16, files: [{ url: '/levels.tif' }] });
        const { signal } = new AbortController();
        reads.length = 0;
        const result = await source.loadTile(1, 1, 0, signal);
        expect(reads).toEqual([overviewOffset]);
        const target = tileMercatorBounds({ z: 1, x: 1, y: 0 });
        const latitude = mercatorYToLat(target.maxY - (target.maxY - target.minY) / 32);
        const overviewRow = Math.floor((bounds.north - latitude) * 16 / (bounds.north - bounds.south));
        expect(result && 'raw' in result && result.raw?.bands[0]?.[0]).toBe(200 + overviewRow);

        const longitude = bounds.west + (bounds.east - bounds.west) / 64;
        const originalRow = Math.floor((bounds.north - latitude) * 32 / (bounds.north - bounds.south));
        reads.length = 0;
        expect(await source.identify!(longitude, latitude, signal)).toEqual([originalRow]);
        expect(reads).toEqual([baseOffset]);
        expect(await source.identify!(-1, latitude, signal)).toBeNull();
    });

    it('anchors PixelIsPoint tiepoints at the center of the original sample', async () => {
        const { bytes, bounds } = geographicCogFixture(true);
        serveCog(bytes);
        const source = await createCogTileSource({ attribution: 'Test', tileSize: 16, files: [{ url: '/point-grid.tif' }] });
        const { signal } = new AbortController();
        const lon = bounds.west - (bounds.east - bounds.west) / 128;
        const lat = bounds.north + (bounds.north - bounds.south) / 128;
        expect(await source.identify!(lon, lat, signal)).toEqual([0]);
    });

    it('renders and identifies separate COG blocks from each side of the antimeridian', async () => {
        const { north } = tileLonLatBounds({ z: 3, x: 7, y: 3 });
        const { bytes, baseOffset } = geographicCogFixture(false, false, 1, { west: 135, south: 0, east: 225, north });
        const reads = serveCog(bytes);
        const { signal } = new AbortController();
        const source = await createCogTileSource({ attribution: 'Fixture', tileSize: 9, files: [{ url: '/wrapped.tif' }] });
        expect(source.bounds).toEqual([135, 0, -135, north]);

        const west = await source.loadTile(3, 7, 3, signal);
        const east = await source.loadTile(3, 0, 3, signal);
        const sample = (tile: typeof west, index: number) => tile && 'raw' in tile && tile.raw?.bands[0]?.[index];
        expect(sample(east, 0)).toBe(Number(sample(west, 0)) + 16);
        const tile = await source.loadTile(0, 0, 0, signal);
        expect(Number(sample(tile, 4 * 9 - 1))).toBeLessThan(Number(sample(tile, 3 * 9)));
        expect(sample(tile, 3 * 9 + 4)).toBeNaN();

        reads.length = 0;
        await expect(source.identify!(157.5, north * 0.76, signal)).resolves.toEqual([15]);
        expect(reads).toEqual([baseOffset]);
        reads.length = 0;
        await expect(source.identify!(-157.5, north * 0.76, signal)).resolves.toEqual([31]);
        expect(reads).toEqual([baseOffset + 16 * 16]);
        await expect(source.identify!(0, north * 0.76, signal)).resolves.toBeNull();
        await expect(source.loadTile(3, 4, 3, signal)).resolves.toBeNull();
    });

    it.each([
        [1.0000005, true],
        [1.000002, false],
    ] as const)('uses a COG overview scaled by %s only within the resolution tolerance', async (scale, useOverview) => {
        const { bytes, baseOffset, overviewOffset } = geographicCogFixture(false, true, scale);
        const reads = serveCog(bytes);
        const source = await createCogTileSource({ attribution: 'Test', tileSize: 16, files: [{ url: '/rounded-resolution.tif' }] });
        const { signal } = new AbortController();
        reads.length = 0;
        const result = await source.loadTile(1, 1, 0, signal);
        expect(result).not.toBeNull();
        if (useOverview) expect(reads).toEqual([overviewOffset]);
        else {
            expect(reads.length).toBeGreaterThan(0);
            expect(reads.every(offset => offset >= baseOffset && offset < overviewOffset)).toBe(true);
        }
    });

    it('reads only the native block used by a sparse display window when no overview exists', async () => {
        const { bytes, bounds, baseOffset } = geographicCogFixture(false, false);
        const reads = serveCog(bytes);
        const source = await createCogTileSource({ attribution: 'Test', tileSize: 1, files: [{ url: '/no-overview.tif' }] });
        const { signal } = new AbortController();
        const { minY, maxY } = tileMercatorBounds({ z: 1, x: 1, y: 0 });
        const latitude = mercatorYToLat((minY + maxY) / 2);
        const row = Math.floor((bounds.north - latitude) * 32 / (bounds.north - bounds.south));
        reads.length = 0;
        const result = await source.loadTile(1, 1, 0, signal);
        expect(result && 'raw' in result && result.raw?.bands[0]?.[0]).toBe(row + 16);
        expect(reads).toEqual([baseOffset + 16 * 16]);
    });

    it('requests GeoTIFF windows by byte range and combines unnormalized samples from two files', async () => {
        const { minX, minY, maxX, maxY } = tileMercatorBounds({ z: 1, x: 1, y: 0 });
        const fixture = (samples: number[]) => writeArrayBuffer(new Uint8Array(samples), {
            width: 2, height: 2, ModelPixelScale: [(maxX - minX) / 2, (maxY - minY) / 2, 0],
            ModelTiepoint: [0, 0, 0, minX, maxY, 0], ProjectedCSTypeGeoKey: 3857,
        });
        const fixtures: Record<string, ArrayBuffer> = {
            '/band1.tif': fixture([1, 2, 99, 4]), '/band2.tif': fixture([31, 32, 33, 34]),
        };
        const fetch = vi.fn(async (url: string, init: RequestInit) => {
            const data = fixtures[url]!;
            const header = new Headers(init.headers).get('range')!;
            const [, start, end] = /bytes=(\d+)-(\d+)/.exec(header)!;
            const buffer = data.slice(Number(start), Number(end) + 1);
            return new Response(buffer, { status: 206, headers: {
                'content-type': 'application/octet-stream',
                'content-range': `bytes ${start}-${Number(start) + buffer.byteLength - 1}/${data.byteLength}`,
            } });
        });
        vi.stubGlobal('fetch', fetch);
        vi.stubGlobal('ImageData', class {
            constructor(readonly data: Uint8ClampedArray) {}
        });
        const decode = vi.fn(async (data: ImageData) => ({ data, close: vi.fn() }));
        vi.stubGlobal('createImageBitmap', decode);
        const { signal } = new AbortController();
        const source = await createCogTileSource({ attribution: 'Test', tileSize: 2,
            files: [{ url: '/band1.tif', noData: 99, ranges: [[1, 4]] }, { url: '/band2.tif' }],
        });
        fetch.mockClear();
        const tile = await source.loadTile(1, 1, 0, signal);
        expect(tile).toMatchObject({ raw: { crs: 'EPSG:3857', width: 2, height: 2, bands: [
            new Float32Array([1, 2, NaN, 4]), new Float32Array([31, 32, 33, 34]),
        ] } });
        expect([...decode.mock.calls[0]![0].data]).toEqual([0, 0, 0, 255, 85, 85, 85, 255, 0, 0, 0, 0, 255, 255, 255, 255]);
        expect(fetch.mock.calls.map(([url]) => url).sort()).toEqual(['/band1.tif', '/band2.tif']);
        fetch.mockClear();
        expect(await source.loadTile(1, 0, 1, signal)).toBeNull();
        expect(fetch).not.toHaveBeenCalled();
    });

    it('registers a resolved definition for a CRS code that Proj4js lacks', async () => {
        const bytes = writeArrayBuffer(new Uint8Array([1, 2, 3, 4]), {
            width: 2, height: 2, ModelPixelScale: [1000, 1000, 0],
            ModelTiepoint: [0, 0, 0, 4321000, 3212000, 0], ProjectedCSTypeGeoKey: 3035,
        });
        serveCog(bytes);
        await expect(createCogTileSource({ attribution: 'Test', files: [{ url: '/laea.tif' }] }))
            .rejects.toThrow('EPSG:3035');
        const laea = '+proj=laea +lat_0=52 +lon_0=10 +x_0=4321000 +y_0=3210000 +ellps=GRS80 +units=m +no_defs';
        const resolveCrs = vi.fn(() => laea);
        const source = await createCogTileSource({ attribution: 'Test', files: [{ url: '/laea.tif' }], resolveCrs });
        expect(resolveCrs).toHaveBeenCalledWith('EPSG:3035');
        // The grid's lower-left corner is the projection's natural origin, 52 N 10 E.
        const [west, south] = source.bounds!;
        expect(west).toBeCloseTo(10, 4);
        expect(south).toBeCloseTo(52, 4);
    });

    it('compiles deduplicated band references and float32 stop data, and keeps Identify input intact', () => {
        const program = compileRasterColorStyle({
            expression: ['/', ['-', ['band', 2], ['band', 0]], ['+', ['band', 2], ['band', 0]]],
            colorMap: { interpolation: 'linear', stops: [{ value: 0, color: '#000' }, { value: 1, color: '#ff000080' }] },
        });
        expect(program.bands).toEqual([2, 0]);
        expect(program.shader).toContain('return divide((sample0 - sample1), (sample0 + sample1));');
        expect(program.shader).not.toContain('__');
        expect(program.stops[12]).toBe(1);
        expect(program.stops[15]).toBeCloseTo(128 / 255);
        const tile = { z: 1, x: 1, y: 0 };
        const raw = locateTileSamples(tile, {
            crs: 'EPSG:3857', width: 1, height: 2, noData: [null, null, 99],
            bands: [new Float32Array([7, 8]), new Float32Array([11, 13]), new Float32Array([99, 100])],
        });
        expect(rasterBandsForGpu(tile, raw, program.bands)).toEqual([new Float32Array([NaN, 100]), raw.bands[0]]);
        expect(raw.bands[2]![0]).toBe(99);
    });
});

describe('georeferenced images, hillshade and terrain framing', () => {
    it('keeps corners in image order and rejects a crossed footprint', () => {
        expect(projectImageOverlay([[4, 6], [8, 7], [9, 3], [3, 4]], 'EPSG:4326')).toEqual([[4, 6], [8, 7], [9, 3], [3, 4]]);
        expect(() => projectImageOverlay([[4, 6], [8, 7], [3, 4], [9, 3]], 'EPSG:4326')).toThrow('quadrilateral');
    });

    it('projects the bilinear WGS 84 midpoint of a skew image and preserves its exact corners', () => {
        const corners = [[-30, 60], [40, 56], [20, 20], [-10, 24]] as const;
        const crs = 'EPSG:3857';
        const { positions, texCoords } = buildImageOverlayGrid(corners, crs);
        const positionAt = (u: number, v: number) => {
            const index = texCoords.findIndex((value, index) => index % 2 === 0 && value === u && texCoords[index + 1] === v);
            expect(index).toBeGreaterThanOrEqual(0);
            return [...positions.slice(index, index + 2)];
        };
        expect(positionAt(0.5, 0.5)).toEqual(lonLatToCrs(crs, 5, 40));
        expect([positionAt(0, 0), positionAt(1, 0), positionAt(1, 1), positionAt(0, 1)]).toEqual(projectImageOverlay(corners, crs));
    });

    it('splits an image at the antimeridian while keeping both halves connected in texture space', () => {
        const { positions, texCoords, indices } = buildImageOverlayGrid(
            [[170, 10], [-170, 10], [-170, -10], [170, -10]], 'EPSG:4326',
        );
        let east = false, west = false;
        for (let index = 0; index < positions.length; index += 2) {
            const longitude = positions[index];
            expect(Math.abs(longitude)).toBeGreaterThanOrEqual(170);
            if (longitude === 180 && texCoords[index] === 0.5) east = true;
            if (longitude === -180 && texCoords[index] === 0.5) west = true;
        }
        for (let index = 0; index < indices.length; index += 3) {
            const longitudes = [0, 1, 2].map(offset => positions[2 * indices[index + offset]]);
            expect(Math.max(...longitudes) - Math.min(...longitudes)).toBeLessThanOrEqual(10);
        }
        expect(east && west).toBe(true);
    });

    it('darkens slopes away from the sun and retains transparent no-data cells', () => {
        const dem = { size: 3, heights: new Float32Array([0, 10, 20, 0, NaN, 20, 0, 10, 20]), min: 0, max: 20 };
        const tile = { z: 18, x: 1024, y: 131072 };
        const shade = hillshadePixels(dem, tile, { azimuth: 90, shadowColor: '#112233' });
        const light = hillshadePixels(dem, tile, { azimuth: 270, shadowColor: '#112233' });
        expect([...shade.slice(0, 3)]).toEqual([17, 34, 51]);
        expect(shade[3]).toBeGreaterThan(0);
        expect([...light.slice(0, 3)]).toEqual([255, 255, 255]);
        expect(shade[4 * 4 + 3]).toBe(0);
    });

    it('uses the neighboring elevations and the physical pixel distance at a tile seam', () => {
        const size = 3;
        const west = { size, heights: new Float32Array(size * size), min: 0, max: 0 };
        const east = { size, heights: new Float32Array(size * size).fill(100), min: 100, max: 100 };
        const tile = { z: 18, x: 1024, y: 131072 };
        const options = { azimuth: 90, elevation: 45 };
        const left = hillshadePixels(west, tile, options, { east });
        const right = hillshadePixels(east, { ...tile, x: tile.x + 1 }, options, { west });
        const { minY, maxY } = tileMercatorBounds(tile);
        const slope = 50 / ((maxY - minY) / size);
        const alpha = Math.round((1 - Math.max(0, (1 - slope) / Math.hypot(1, slope))) * 255);
        expect(alpha).toBeGreaterThan(0);
        expect(left[(size + 2) * 4 + 3]).toBe(alpha);
        expect(right[size * 4 + 3]).toBe(alpha);
        expect(left[(size + 1) * 4 + 3]).toBe(0);
    });

    it('uses the bottom row of the north tile and the top row of the south tile at their shared edge', () => {
        const size = 3;
        const north = { size, heights: new Float32Array([60, 60, 60, 40, 40, 40, 40, 40, 40]), min: 40, max: 60 };
        const south = { size, heights: new Float32Array([0, 0, 0, 0, 0, 0, 15, 15, 15]), min: 0, max: 15 };
        const tile = { z: 18, x: 1024, y: 131071 };
        const options = { azimuth: 0, elevation: 45 };
        const above = hillshadePixels(north, tile, options, { south });
        const below = hillshadePixels(south, { ...tile, y: tile.y + 1 }, options, { north });
        const alpha = (pixels: Uint8ClampedArray, row: number) => pixels[(row * size + 1) * 4 + 3];
        expect(alpha(above, 2)).toBeGreaterThan(0);
        expect(alpha(above, 2)).toBe(alpha(below, 0));
        expect(alpha(hillshadePixels(north, tile, options), 2)).toBe(0);
        expect(alpha(hillshadePixels(south, { ...tile, y: tile.y + 1 }, options), 0)).toBe(0);
    });

    it('releases unused neighboring requests when the center elevation tile fails', async () => {
        const aborted: string[] = [];
        vi.stubGlobal('fetch', async (url: string, { signal }: RequestInit) => {
            if (url === '/dem/2/1/1.png') return new Response(null, { status: 404 });
            return new Promise<Response>((_, reject) => signal!.addEventListener('abort', () => {
                aborted.push(url);
                reject(signal!.reason);
            }, { once: true }));
        });
        const source = createHillshadeTileSource({ source: {
            urlTemplate: '/dem/{z}/{x}/{y}.png', encoding: 'terrarium', attribution: 'Test',
        } });
        const { signal } = new AbortController();
        await expect(source.loadTile(2, 1, 1, signal)).rejects.toMatchObject({ status: 404 });
        expect(aborted.sort()).toEqual(['/dem/2/0/1.png', '/dem/2/1/0.png', '/dem/2/1/2.png', '/dem/2/2/1.png']);
    });

    it('keeps the terrain camera angles while putting the full relief within the viewport', () => {
        const camera = new Camera({ eye: [0, -100, 100], lookAt: [0, 0, 0], up: [0, 1, 1] });
        const before = camera.saveState();
        expect(fitTerrainCamera(camera, [1000, 2000, 1400, 2600], [-100, 300], [500, 800])).toBe(true);
        expect(camera.getViewportWidth()).toBe(500);
        expect(camera.getViewportHeight()).toBe(800);
        expect(camera.saveState().direction).toEqual(before.direction);
        expect(camera.saveState().up).toEqual(before.up);
        expect(camera.getGroundPoint(0.5, 0.5, Number.MAX_VALUE)[0]).toBeCloseTo(1200, 2);
        expect(camera.getGroundPoint(0.5, 0.5, Number.MAX_VALUE)[1]).toBeCloseTo(2300, 2);
        expect(camera.getEye()[2]).toBeGreaterThan(300);
    });
});
