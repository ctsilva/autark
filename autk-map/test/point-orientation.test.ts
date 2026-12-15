import { describe, expect, it, vi } from 'vitest';
import { AutkMap } from '../src/map';
import { SpriteLayer } from '../src/layer-sprite';
import { DEFAULT_WEDGE_SPREAD, orientationOf } from '../src/point-orientation';

const deg = Math.PI / 180;
const components = (featureIndices: number[]) => featureIndices.map((featureIndex) => ({ nPoints: 1, nTriangles: 2, featureIndex }));

function spriteLayer(featureIndices: number[]) {
    const comps = components(featureIndices);
    return new SpriteLayer(
        { id: 'frames', typeLayer: 'points' } as any,
        { opacity: 1 } as any,
        { pointInstances: new Float32Array(2 * comps.length), components: comps } as any,
    );
}

describe('orientationOf', () => {
    it('gives each component the heading and half spread of its source feature, in radians', () => {
        // Feature 1 has no point, so the components draw features 0 and 2.
        const o = orientationOf(components([0, 2]), { headings: [90, 45, 180], spreads: [30, 10, 120] });
        expect(o[0]).toBeCloseTo(90 * deg);
        expect(o[1]).toBeCloseTo(15 * deg);
        expect(o[2]).toBeCloseTo(180 * deg);
        expect(o[3]).toBeCloseTo(60 * deg);
    });

    it('takes one spread for every feature, and 60 degrees when none is given', () => {
        expect(orientationOf(components([0]), { headings: [0], spreads: 90 })[1]).toBeCloseTo(45 * deg);
        expect(orientationOf(components([0]), { headings: [0] })[1]).toBeCloseTo(DEFAULT_WEDGE_SPREAD / 2 * deg);
        expect(orientationOf(components([0]), { headings: [0], spreads: 720 })[1]).toBeCloseTo(Math.PI);
    });

    it('gives NaN, a full disc, for a missing heading or a missing or non-positive spread', () => {
        const o = orientationOf(components([0, 1, 2, 3]), { headings: [null, NaN, 10, 10], spreads: [30, 30, 0, null] });
        expect(Array.from(o).every(Number.isNaN)).toBe(true);
    });

    it('reads numbers given as text, as a table may hold them', () => {
        expect(orientationOf(components([0]), { headings: ['270'] })[0]).toBeCloseTo(270 * deg);
    });
});

describe('SpriteLayer orientation', () => {
    it('draws full discs until it is given an orientation, and again after new data', () => {
        const layer = spriteLayer([0, 1]);
        expect(Array.from(layer.orientation)).toEqual([0, Math.fround(Math.PI), 0, Math.fround(Math.PI)]);
        layer.loadOrientation(new Float32Array([1, 0.5, NaN, NaN]));
        expect(Array.from(layer.orientation)).toEqual([1, 0.5, 0, Math.fround(Math.PI)]);
        layer.loadLayerData({ pointInstances: new Float32Array(2), components: components([0]) } as any);
        expect(Array.from(layer.orientation)).toEqual([0, Math.fround(Math.PI)]);
    });

    it('refuses an orientation for another number of components', () => {
        expect(() => spriteLayer([0, 1]).loadOrientation(new Float32Array(2))).toThrow(/expected 4 values/);
    });
});

describe('setPointOrientation', () => {
    function mapWith(layer: unknown) {
        const map = Object.create(AutkMap.prototype) as any;
        map._layerManager = { searchByLayerId: (id: string) => (id === 'frames' ? layer : null) };
        return map as AutkMap;
    }

    it('orients a points layer by its features', () => {
        const layer = spriteLayer([0, 1]);
        mapWith(layer).setPointOrientation('frames', { headings: [0, 90], spreads: 90 });
        expect(layer.orientation[2]).toBeCloseTo(90 * deg);
        expect(layer.orientation[3]).toBeCloseTo(45 * deg);
    });

    it('refuses a missing layer and a layer that is not of points', () => {
        expect(() => mapWith(null).setPointOrientation('nope', { headings: [] })).toThrow(/not found/);
        expect(() => mapWith({ components: [] }).setPointOrientation('frames', { headings: [] })).toThrow(/only a points layer/);
    });
});

describe('loadPoints with an orientation', () => {
    it('orients the layer it creates', () => {
        const map = Object.create(AutkMap.prototype) as any;
        const spy = vi.spyOn(map, 'setPointOrientation').mockImplementation(() => {});
        map._workspaceCrs = 'EPSG:3395';
        let origin: number[] | undefined;
        map._layerManager = {
            get hasOrigin() { return origin !== undefined; }, get origin() { return origin; },
            initializeOriginFromBounds: (b: number[]) => { origin = [b[0], b[1]]; }, removeLayerById: vi.fn(), layers: [],
        };
        map._ui = { refreshLayerList: vi.fn() };
        map.createPointsLayerFromInstances = vi.fn();
        const orientation = { headings: [10, 20] };
        map.loadPoints('frames', { positions: [0, 0, 1, 1], orientation });
        expect(spy).toHaveBeenCalledWith('frames', orientation);
    });
});
