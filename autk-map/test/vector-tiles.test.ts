import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ColorMapDomainStrategy, ColorMapInterpolator } from '@urban-toolkit/autk-core';

import { readMvt } from '../src/mvt';
import { VectorTileLayer } from '../src/layer-vector-tiles';
import { tileMercatorBounds } from '../src/tile-index';
import { VectorTileDecoder } from '../src/vector-tile-decoder';
import { decodeVectorTile } from '../src/vector-tile-mesh';
import type { VectorTileDecodeOptions } from '../src/vector-tile-mesh';
import { listVectorTileSourceLayers, resolveVectorTileSource } from '../src/vector-tile-source';
import { encodePmtiles, encodeVectorTile, extent } from './vector-tile-fixtures';

const world = { z: 0, x: 0, y: 0 };
const roof = { z: 1, x: 1, y: 0 };
const options: VectorTileDecodeOptions = { tile: world, type: 'polygons', sourceLayer: 'regions', origin: [0, 0], crs: 'EPSG:3857' };
const source = { urlTemplate: 'https://tiles.example.test/{z}/{x}/{y}.pbf', attribution: 'Fixture' };
const fixture = encodeVectorTile({
    regions: [{ type: 3, id: 34, properties: { key: 'region-34', elevation: 120, opaque: false },
        paths: [[[-4, 2], [12, 2], [12, 14], [-4, 14]], [[2, 6], [2, 10], [6, 10], [6, 6]]] }],
    places: [{ type: 1, id: 7, paths: [[[8, 8], [16, 2], [-1, 0]]] }],
    paths: [{ type: 2, id: 8, paths: [[[-2, 4], [8, 4], [22, 4]]] }],
});

afterEach(() => vi.unstubAllGlobals());

describe('vector tile decoder', () => {
    it('clips buffered polygon fills without filling holes or inventing a tile-edge border', () => {
        const bounds = tileMercatorBounds(roof);
        const scale = (bounds.maxX - bounds.minX) / extent;
        const mesh = decodeVectorTile(fixture, {
            ...options, tile: roof, origin: [bounds.minX, bounds.maxY], featureIdProperty: 'key', property: 'elevation',
        });

        expect(mesh.features).toEqual([{ id: 'region-34', properties: { key: 'region-34', elevation: 120, opaque: false }, tile: roof }]);
        expect(mesh.data.components[0]).toMatchObject({ featureIndex: 0, featureId: 'region-34' });
        expect(mesh.data.thematic).toEqual([{ value: 120, valid: 1 }]);

        let area = 0;
        for (const { position, indices } of mesh.data.geometry) {
            for (let i = 0; i < position.length; i += 2) {
                expect(position[i] / scale).toBeGreaterThanOrEqual(0);
                expect(position[i] / scale).toBeLessThanOrEqual(extent);
                expect(position[i + 1] / scale).toBeGreaterThanOrEqual(-extent);
                expect(position[i + 1] / scale).toBeLessThanOrEqual(0);
            }
            for (let i = 0; i < indices!.length; i += 3) {
                const [a, b, c] = Array.from(indices!.subarray(i, i + 3), index => index * 2);
                area += Math.abs((position[b] - position[a]) * (position[c + 1] - position[a + 1]) -
                    (position[c] - position[a]) * (position[b + 1] - position[a + 1])) / (2 * scale * scale);
            }
        }
        expect(area).toBeCloseTo(12 * 12 - 4 * 4, 4);
        expect(mesh.data.border).toHaveLength(2);
        for (const { position, indices } of mesh.data.border!) {
            for (let i = 0; i < indices.length; i += 2) {
                expect(position[indices[i] * 2] !== 0 || position[indices[i + 1] * 2] !== 0).toBe(true);
            }
        }
    });

    it('uses only points within their own tile and projects them into the requested local CRS', () => {
        const mesh = decodeVectorTile(fixture, {
            ...options, sourceLayer: 'places', type: 'points', crs: 'EPSG:4326', origin: [2, 3], property: 'missing',
        });
        expect(Array.from(mesh.data.pointInstances!)).toEqual([-2, -3]);
        expect(mesh.data.components).toEqual([{ featureIndex: 0, featureId: 7, nPoints: 1, nTriangles: 2 }]);
        expect(mesh.data.thematic).toEqual([{ value: 0, valid: 0 }]);
        expect(decodeVectorTile(fixture, { ...options, sourceLayer: 'unknown' }).data.components).toEqual([]);
    });

    it('clips line centerlines and preserves theme data with the source component', () => {
        const mesh = decodeVectorTile(fixture, { ...options, type: 'polylines', sourceLayer: 'paths', crs: 'EPSG:4326' });
        expect(mesh.data.components[0]).toMatchObject({ featureIndex: 0, featureId: 8 });
        expect(mesh.data.polylineAttributes?.length).toBe(12);
        expect(mesh.bounds![0]).toBeCloseTo(-180, 5);
        expect(mesh.bounds![2]).toBeCloseTo(180, 5);
    });

    it('keeps multiple outer rings and holes at extent 4096 and omits borders along every tile edge', () => {
        const tileExtent = 4096;
        const bytes = encodeVectorTile({
            regions: [{
                type: 3, id: 9007199254740993n,
                paths: [
                    [[-128, 100], [1000, 100], [1000, 1500], [-128, 1500]],
                    [[250, 250], [250, 750], [750, 750], [750, 250]],
                    [[3500, 3000], [4224, 3000], [4224, 4224], [3500, 4224]],
                    [[1600, -128], [2400, -128], [2400, 500], [1600, 500]],
                    [[1150, 3700], [1600, 3700], [1600, 4096], [1150, 4096]],
                ],
            }],
            extra: [{ type: 3, id: 2, paths: [[[2000, 2000], [2200, 2000], [2200, 2200], [2000, 2200]]] }],
        }, tileExtent);
        const bounds = tileMercatorBounds(roof);
        const scale = (bounds.maxX - bounds.minX) / tileExtent;
        const mesh = decodeVectorTile(bytes, { ...options, sourceLayer: undefined, tile: roof, origin: [bounds.minX, bounds.maxY] });
        expect(mesh.features.map(({ id, sourceLayer }) => [id, sourceLayer])).toEqual([
            ['9007199254740993', 'regions'], [2, 'extra'],
        ]);
        expect(mesh.data.components.map(component => component.featureIndex)).toEqual([0, 1]);
        expect(mesh.data.geometry.filter(entry => entry.featureIndex === 0)).toHaveLength(4);
        for (const { position, indices } of mesh.data.border!) {
            for (let i = 0; i < indices.length; i += 2) {
                const a = indices[i] * 2, b = indices[i + 1] * 2;
                const clipX = (index: number) => Math.round(position[index] / scale);
                const clipY = (index: number) => Math.round(position[index + 1] / scale);
                expect(
                    (clipX(a) === clipX(b) && [0, tileExtent].includes(clipX(a))) ||
                    (clipY(a) === clipY(b) && [0, -tileExtent].includes(clipY(a))),
                ).toBe(false);
            }
        }
    });

    it('decodes all three geometry families from a Tippecanoe extent-4096 tile', () => {
        const bytes = Uint8Array.from(readFileSync(new URL('./fixtures/tippecanoe-landmarks-2-2-1.pbf', import.meta.url))).buffer;
        const tile = { z: 2, x: 2, y: 1 };
        expect(readMvt(bytes).layers.landmarks.extent).toBe(4096);
        const config = { ...options, tile, sourceLayer: 'landmarks' };
        const polygons = decodeVectorTile(bytes, { ...config, type: 'polygons' });
        expect(polygons.features).toEqual([{ id: 7, properties: { kind: 'reserve', name: 'Crossing Reserve' }, tile }]);
        expect(polygons.data.geometry).toHaveLength(2);
        const lines = decodeVectorTile(bytes, { ...config, type: 'polylines' });
        expect(lines.features).toEqual([{ id: 11, properties: { kind: 'trail', name: 'Ridge Trail' }, tile }]);
        expect(lines.data.polylineAttributes?.length).toBeGreaterThan(0);
        const points = decodeVectorTile(bytes, { ...config, type: 'points' });
        expect(points.features).toEqual([{ id: 19, properties: { kind: 'lookout', name: 'East Lookout' }, tile }]);
        expect(points.data.pointInstanceCount).toBe(1);
    });

    it('decodes without a worker and honors cancellation', async () => {
        vi.stubGlobal('Worker', undefined);
        const decoder = new VectorTileDecoder();
        try {
            const signal = new AbortController().signal;
            expect(await decoder.decode(fixture, options, signal)).toEqual(decodeVectorTile(fixture, options));
            await expect(decoder.decode(fixture, options, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' });
        } finally {
            decoder.destroy();
        }
    });

    it('requires a consistent color domain for thematic rendering', () => {
        const layer = new VectorTileLayer({ id: 'tiles', typeLayer: 'polygons' }, {
            opacity: 1, isColorMap: false,
            colormap: { config: { interpolator: ColorMapInterpolator.SEQ_VIRIDIS, domainSpec: { type: ColorMapDomainStrategy.MIN_MAX } } },
        }, { source, type: 'polygons', sourceLayer: 'regions', property: 'elevation' }, () => [0, 0]);
        try {
            expect(() => layer.updateLayerRenderInfo({ isColorMap: true })).toThrow(/fixed numeric user domain/i);
            const config = layer.layerRenderInfo.colormap.config;
            layer.updateLayerRenderInfo({
                isColorMap: true, colormap: { config: { ...config, domainSpec: { type: ColorMapDomainStrategy.USER, params: [0, 120] } } },
            });
            expect(layer.layerRenderInfo.colormap.computedDomain).toEqual([0, 120]);
            layer.updateLayerRenderInfo({ colormap: {
                config: { ...config, explicitStops: { interpolation: 'step', stops: [{ value: 5, color: '#f00' }, { value: 120, color: '#00f' }] } },
            } });
            expect(layer.layerRenderInfo.colormap.computedDomain).toEqual([5, 120]);
        } finally {
            layer.destroy();
        }
    });
});

describe('vector tile sources', () => {
    it('lists source layer names from an XYZ sample and propagates request options', async () => {
        const signal = new AbortController().signal;
        const fetch = vi.fn(async () => new Response(fixture));
        vi.stubGlobal('fetch', fetch);
        expect(await listVectorTileSourceLayers({ ...source, headers: { 'X-Test': 'one' } }, world, signal))
            .toEqual(['regions', 'places', 'paths']);
        expect(fetch).toHaveBeenCalledWith('https://tiles.example.test/0/0/0.pbf', expect.objectContaining({
            signal: expect.any(AbortSignal), headers: { 'X-Test': 'one' },
        }));
    });

    it('shares identical XYZ requests and keeps a second caller alive after the first aborts', async () => {
        let resolveResponse!: (response: Response) => void;
        const fetch = vi.fn(() => new Promise<Response>(resolve => { resolveResponse = resolve; }));
        vi.stubGlobal('fetch', fetch);
        const left = resolveVectorTileSource(source);
        const right = resolveVectorTileSource({ ...source });
        const first = new AbortController();
        const second = new AbortController();
        const canceled = left.readTile(world, first.signal);
        const waiting = right.readTile(world, second.signal);
        first.abort();
        await expect(canceled).rejects.toMatchObject({ name: 'AbortError' });
        expect(fetch).toHaveBeenCalledTimes(1);
        resolveResponse(new Response(fixture));
        expect(new Uint8Array((await waiting)!)).toEqual(new Uint8Array(fixture));
    });

    it('probes nearby tiles at the configured minimum zoom and accepts gzip bodies', async () => {
        const zip = new CompressionStream('gzip');
        const payload = await new Response(new Blob([fixture]).stream().pipeThrough(zip)).arrayBuffer();
        const fetch = vi.fn(async (url: string) => url.includes('/4/7/8')
            ? new Response(payload)
            : new Response(null, { status: 404 }));
        vi.stubGlobal('fetch', fetch);
        await expect(listVectorTileSourceLayers({ ...source, minZoom: 4 })).resolves.toEqual(['regions', 'places', 'paths']);
        expect(fetch.mock.calls.map(([url]) => url.split('.test')[1])).toEqual(['/4/8/8.pbf', '/4/7/8.pbf']);
    });

    it('treats missing responses as empty tiles and other transport errors as errors', async () => {
        const fetch = vi.fn().mockResolvedValueOnce(new Response(null, { status: 404 }))
            .mockResolvedValueOnce(new Response(null, { status: 503 }));
        vi.stubGlobal('fetch', fetch);
        const resolved = resolveVectorTileSource(source);
        const signal = new AbortController().signal;
        await expect(resolved.readTile(world, signal)).resolves.toBeNull();
        await expect(resolved.readTile(world, signal)).rejects.toMatchObject({ status: 503, permanent: false });
    });

    it('aborts an archive metadata consumer without canceling another consumer of the shared header', async () => {
        const archive = encodePmtiles(fixture);
        const requests: string[] = [];
        let releaseHeader: () => void = () => {};
        const header = new Promise<void>(resolve => { releaseHeader = resolve; });
        vi.stubGlobal('fetch', vi.fn(async (_url: string, options: RequestInit) => {
            const range = new Headers(options.headers).get('Range')!;
            requests.push(range);
            if (range === 'bytes=0-16383') await header;
            const [, start, end] = range.match(/bytes=(\d+)-(\d+)/)!;
            const last = Math.min(Number(end), archive.byteLength - 1);
            return new Response(archive.slice(Number(start), last + 1), { status: 206, headers: {
                'Content-Range': `bytes ${start}-${last}/${archive.byteLength}`, ETag: 'archive',
            } });
        }));
        const source = { archiveUrl: 'https://tiles.example.test/abort.pmtiles', attribution: 'Fixture' };
        const controller = new AbortController();
        const canceled = expect(listVectorTileSourceLayers(source, undefined, controller.signal))
            .rejects.toMatchObject({ name: 'AbortError' });
        const preserved = listVectorTileSourceLayers(source);
        controller.abort();
        await canceled;
        releaseHeader();
        await expect(preserved).resolves.toEqual(['regions', 'places']);
        expect(requests.filter(range => range === 'bytes=0-16383')).toHaveLength(1);
    });

    it('uses a shared PMTiles HTTP range reader for metadata, tile data and absent tiles', async () => {
        const archive = encodePmtiles(fixture);
        const ranges: string[] = [];
        vi.stubGlobal('fetch', vi.fn(async (_url: string, options: RequestInit) => {
            const range = new Headers(options.headers).get('Range')!;
            ranges.push(range);
            const [, start, end] = range.match(/bytes=(\d+)-(\d+)/)!;
            const last = Math.min(Number(end), archive.byteLength - 1);
            return new Response(archive.slice(Number(start), last + 1), { status: 206, headers: {
                'Content-Range': `bytes ${start}-${last}/${archive.byteLength}`, ETag: 'fixture-archive',
            } });
        }));
        const source = { archiveUrl: 'https://tiles.example.test/fixture.pmtiles', attribution: 'Fixture' };
        expect(await listVectorTileSourceLayers(source)).toEqual(['regions', 'places']);
        const resolved = resolveVectorTileSource(source);
        const signal = new AbortController().signal;
        await expect(resolved.readArchiveBounds!()).resolves.toMatchObject({ minZoom: 0, maxZoom: 0, bounds: [-180, -85, 180, 85] });
        await expect(resolved.readTile(world, signal)).resolves.toEqual(fixture);
        await expect(resolved.readTile(roof, signal)).resolves.toBeNull();
        expect(ranges.filter(range => range === 'bytes=0-16383')).toHaveLength(1);
        expect(ranges).toHaveLength(3);
    });
});
