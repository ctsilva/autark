import type { LayerComponent } from '@urban-toolkit/autk-core';
import type { PointOrientationParams } from './api';

/** The spread of a wedge when none is given, in degrees: a typical camera's horizontal field of view. */
export const DEFAULT_WEDGE_SPREAD = 60;

/** A number, or NaN for a value that is not one. */
function finite(value: unknown): number {
    if (value === null || value === undefined || value === '') return NaN;
    const number = Number(value);
    return Number.isFinite(number) ? number : NaN;
}

/**
 * The orientation of each component of a points layer, as `SpriteLayer.loadOrientation` takes it: per component, the
 * heading in radians clockwise from north and half the spread, from the values `params` gives per source feature,
 * matched by each component's `featureIndex`, else its position. A missing heading, or a missing or non-positive
 * spread, gives NaN, which draws the full disc.
 */
export function orientationOf(components: readonly LayerComponent[], { headings, spreads }: PointOrientationParams): Float32Array {
    const orientation = new Float32Array(2 * components.length);
    const degrees = Math.PI / 180;
    components.forEach((component, position) => {
        const feature = Number.isInteger(component.featureIndex) ? component.featureIndex! : position;
        const heading = finite(headings[feature]);
        const spread = spreads === undefined ? DEFAULT_WEDGE_SPREAD
            : typeof spreads === 'number' ? spreads : finite(spreads[feature]);
        const usable = Number.isFinite(heading) && Number.isFinite(spread) && spread > 0;
        orientation[2 * position] = usable ? heading * degrees : NaN;
        orientation[2 * position + 1] = usable ? Math.min(spread, 360) * degrees / 2 : NaN;
    });
    return orientation;
}
