import { describe, expect, it } from 'vitest';
import { groundDistance, viewOf, zoomOf } from '../src/map-view';

describe('groundDistance', () => {
    it('gives a degree of latitude as about 111 km', () => {
        expect(groundDistance([0, 0], [0, 1])).toBeCloseTo(111319.5, 0);
    });
});

describe('zoomOf', () => {
    it('reads zoom as setView does: the world 256 pixels wide at zoom 0', () => {
        expect(zoomOf(2 * Math.PI * 6378137 / 256, 0)).toBeCloseTo(0, 9);
        expect(zoomOf(2 * Math.PI * 6378137 / 256 / 2 ** 16, 0)).toBeCloseTo(16, 9);
        // At 60 degrees a pixel of the same zoom covers half the ground.
        expect(zoomOf(2 * Math.PI * 6378137 / 256 / 2 ** 16 / 2, 60)).toBeCloseTo(16, 9);
    });
});

describe('viewOf', () => {
    // A flat view: one pixel is 1e-5 degrees, centred on (10, 0) at the canvas's middle.
    const flat = (px: number, py: number): [number, number] => [10 + (px - 200) * 1e-5, (100 - py) * 1e-5];

    it('gives the center, the scale, the zoom and the bounds', () => {
        const view = viewOf(flat, 400, 200);
        expect(view.center).toEqual([10, 0]);
        expect(view.metersPerPixel).toBeCloseTo(1.113195, 5);
        expect(view.zoom).toBeCloseTo(zoomOf(view.metersPerPixel!, 0), 9);
        expect(view.bounds![0]).toBeCloseTo(9.998, 9);
        expect(view.bounds![1]).toBeCloseTo(-0.001, 9);
        expect(view.bounds![2]).toBeCloseTo(10.002, 9);
        expect(view.bounds![3]).toBeCloseTo(0.001, 9);
    });

    it('has no bounds when a corner shows no ground, as in a view tilted to the horizon', () => {
        const view = viewOf((px, py) => (py < 10 ? null : flat(px, py)), 400, 200);
        expect(view.bounds).toBeNull();
        expect(view.center).toEqual([10, 0]);
    });

    it('has nothing without ground at the middle, or without a canvas', () => {
        expect(viewOf(() => null, 400, 200)).toEqual({ center: null, metersPerPixel: null, zoom: null, bounds: null });
        expect(viewOf(flat, 0, 200)).toEqual({ center: null, metersPerPixel: null, zoom: null, bounds: null });
    });
});
