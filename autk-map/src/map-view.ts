import { EARTH_RADIUS } from '@urban-toolkit/autk-core';

/**
 * What a map shows: where its view is centred, how much ground a pixel covers, and the web map zoom and bounds that
 * follow. `AutkMap.getView` gives it, and the map's `MapEvent.VIEW` reports it once a change of view settles. Nothing
 * here needs a GPU, so the unit tests run it in Node.
 */
export interface MapViewData {
    /** `[longitude, latitude]` at the middle of the canvas, or `null` where that pixel shows no ground. */
    center: [number, number] | null;
    /** Meters of ground across one CSS pixel at the middle of the canvas, or `null` without a center. */
    metersPerPixel: number | null;
    /**
     * The web map zoom of that scale at the center's latitude, the zoom `setView` takes: tile pixels 256 wide, the world
     * one tile wide at zoom 0. Fractional; `null` without a scale.
     */
    zoom: number | null;
    /**
     * `[west, south, east, north]` in degrees around the canvas's four corners, or `null` when a corner shows no ground,
     * as in a view tilted to the horizon.
     */
    bounds: [number, number, number, number] | null;
}

/** Meters between two `[longitude, latitude]` points on the sphere `EARTH_RADIUS` gives. */
export function groundDistance(a: [number, number], b: [number, number]): number {
    const rad = Math.PI / 180;
    const dLat = (b[1] - a[1]) * rad, dLon = (b[0] - a[0]) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * rad) * Math.cos(b[1] * rad) * Math.sin(dLon / 2) ** 2;
    return 2 * EARTH_RADIUS * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** The web map zoom at which a pixel covers `metersPerPixel` meters of ground at `latitude`, as `setView` reads zoom. */
export function zoomOf(metersPerPixel: number, latitude: number): number {
    return Math.log2(2 * Math.PI * EARTH_RADIUS * Math.cos(latitude * Math.PI / 180) / (256 * metersPerPixel));
}

/** Pixels apart, across the middle of the canvas, of the two points whose distance gives the scale. */
const SCALE_SPAN = 100;

/**
 * The view of a canvas `width` by `height` CSS pixels, from `toLonLat`, which gives the ground under a pixel or `null`
 * (`AutkMap.screenToLonLat`).
 */
export function viewOf(toLonLat: (px: number, py: number) => [number, number] | null, width: number, height: number): MapViewData {
    if (!(width > 0 && height > 0)) return { center: null, metersPerPixel: null, zoom: null, bounds: null };
    const center = toLonLat(width / 2, height / 2);
    const span = Math.min(SCALE_SPAN, width);
    const left = toLonLat((width - span) / 2, height / 2), right = toLonLat((width + span) / 2, height / 2);
    const metersPerPixel = center && left && right ? groundDistance(left, right) / span : null;
    const zoom = center && metersPerPixel && metersPerPixel > 0 ? zoomOf(metersPerPixel, center[1]) : null;
    const corners = [toLonLat(0, 0), toLonLat(width, 0), toLonLat(0, height), toLonLat(width, height)];
    const bounds = corners.every((corner) => corner !== null)
        ? [Math.min(...corners.map((c) => c![0])), Math.min(...corners.map((c) => c![1])),
            Math.max(...corners.map((c) => c![0])), Math.max(...corners.map((c) => c![1]))] as [number, number, number, number]
        : null;
    return { center, metersPerPixel: metersPerPixel && metersPerPixel > 0 ? metersPerPixel : null, zoom, bounds };
}
