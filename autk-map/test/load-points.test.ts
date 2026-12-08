import type { FeatureCollection } from 'geojson';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AutkMap } from '../src/map';
import { ColorMapDomainStrategy, ColorMapInterpolator } from '@urban-toolkit/autk-core';

/** A map with no DOM or WebGPU state: the layer data handed to createLayer is recorded instead of drawn. */
function bareMap(workspaceCrs = 'EPSG:3395') {
    const map = Object.create(AutkMap.prototype) as any;
    const created: any[] = [];
    let origin: number[] | undefined;
    let bounds: number[] | undefined;
    map._workspaceCrs = workspaceCrs;
    map._layerManager = {
        get hasOrigin() { return origin !== undefined; },
        get origin() { return origin; },
        get bounds() { return bounds; },
        get layers() { return created; },
        initializeOriginFromBounds: (b: number[]) => { bounds = b; origin = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; },
        initializeOrigin: (c: FeatureCollection) => {
            const xs = c.features.map((f) => (f.geometry as any).coordinates[0]);
            const ys = c.features.map((f) => (f.geometry as any).coordinates[1]);
            bounds = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
            origin = [(bounds[0] + bounds[2]) / 2, (bounds[1] + bounds[3]) / 2];
        },
        resetOrigin: () => { origin = bounds = undefined; },
        removeLayerById: vi.fn(),
    };
    map._ui = { refreshLayerList: vi.fn(), refreshLegend: vi.fn() };
    map.createLayer = (info: any, render: any, data: any) => {
        const layer = {
            layerInfo: info, layerRenderInfo: render, components: data.components, data,
            loadThematic: vi.fn((t: unknown) => { layer.thematic = t; return true; }), thematic: data.thematic as unknown,
            updateLayerRenderInfo: vi.fn(), makeLayerDataDirty: vi.fn(),
        };
        created.push(layer);
    };
    map._layerManager.searchByLayerId = (id: string) => created.find((l) => l.layerInfo.id === id) ?? null;
    return { map, created };
}

const pointCollection = (xy: number[][]): FeatureCollection => ({
    type: 'FeatureCollection',
    features: xy.map(([x, y]) => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [x, y] } })),
});

describe('loadPoints', () => {
    afterEach(() => vi.restoreAllMocks());

    it('builds the same point instances and components as loadCollection does from GeoJSON', () => {
        const xy = [[100, 200], [140, 260], [90, 210]];
        const packed = new Float64Array(xy.flat());

        const fromColumns = bareMap();
        fromColumns.map.loadPoints('frames', { positions: packed });
        const fromGeojson = bareMap();
        fromGeojson.map.loadCollection('frames', { collection: pointCollection(xy), type: 'points' });

        const a = fromColumns.created[0].data, b = fromGeojson.created[0].data;
        expect(Array.from(a.pointInstances)).toEqual(Array.from(b.pointInstances));
        expect(a.pointInstanceCount).toBe(3);
        expect(a.components.map((c: any) => c.featureIndex)).toEqual([0, 1, 2]);
        expect(fromColumns.created[0].layerInfo.typeLayer).toBe('points');
        expect(fromColumns.map._layerManager.bounds).toEqual([90, 200, 140, 260]);
    });

    it('skips a point without finite coordinates and keeps the indices of the others', () => {
        const { map, created } = bareMap();
        map.loadPoints('frames', { positions: [0, 0, NaN, NaN, 10, 10] });
        expect(created[0].data.pointInstanceCount).toBe(2);
        expect(created[0].components.map((c: any) => c.featureIndex)).toEqual([0, 2]);
    });

    it('reprojects from sourceCrs and warns about degrees only without it', () => {
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
        const projected = bareMap();
        projected.map.loadPoints('stops', { positions: [-74, 40.7, -73.9, 40.8], sourceCrs: 'EPSG:4326' });
        const [minX, , maxX] = projected.map._layerManager.bounds;
        expect(minX).toBeLessThan(-8_000_000);
        expect(maxX - minX).toBeGreaterThan(10_000);
        expect(warn).not.toHaveBeenCalled();
        bareMap().map.loadPoints('stops', { positions: [-74, 40.7, -73.9, 40.8] });
        expect(warn).toHaveBeenCalledTimes(1);
    });

    it('colors points from values, a NaN being a point without a value', () => {
        const { map, created } = bareMap();
        map.defaultColorMap = () => ({ interpolator: ColorMapInterpolator.SEQ_REDS, domainSpec: { type: ColorMapDomainStrategy.MIN_MAX } });
        map.updateRenderInfo = vi.fn();
        map.loadPoints('frames', { positions: [0, 0, 1, 1, 2, 2], values: new Float64Array([10, NaN, 30]) });
        expect(created[0].thematic).toEqual([{ value: 10, valid: 1 }, { value: 0, valid: 0 }, { value: 30, valid: 1 }]);
    });

    it('refuses positions that are not pairs, or none that can be drawn, leaving no origin behind', () => {
        const { map } = bareMap();
        expect(() => map.loadPoints('p', { positions: [1, 2, 3] })).toThrow(/x, y pairs/);
        expect(() => map.loadPoints('p', { positions: [NaN, 1] })).toThrow(/finite coordinates/);
        expect(map._layerManager.hasOrigin).toBe(false);
    });
});

describe('updateThematic from values', () => {
    it('gives the thematic values a collection and property give, for the same data', () => {
        const categories = ['b', 'a', null, 'b'];
        const run = (params: any) => {
            const { map, created } = bareMap();
            map.loadPoints('p', { positions: [0, 0, 1, 1, 2, 2, 3, 3] });
            created[0].layerRenderInfo.colormap.config = { interpolator: ColorMapInterpolator.CAT_TABLEAU10, domainSpec: { type: ColorMapDomainStrategy.MIN_MAX } };
            map.updateRenderInfo = vi.fn();
            map.updateThematic('p', params);
            return created[0].thematic;
        };
        const collection = { type: 'FeatureCollection', features: categories.map((c) => ({ type: 'Feature', geometry: null, properties: { c } })) };
        expect(run({ values: categories })).toEqual(run({ collection, property: 'properties.c' }));
    });
});
