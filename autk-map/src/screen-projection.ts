/**
 * @module ScreenProjection
 * Projection from workspace coordinates to canvas pixels, and segment clipping.
 *
 * `screenProjector` captures the camera's view-projection matrix, the map
 * origin, the canvas size and, in terrain mode, the height lookup once, then
 * projects many points with that state. `AutkMap.workspaceToScreen` and
 * `lonLatToScreen` use it, and through them the geometry editor's snapping and
 * point clustering, as does the label overlay. They therefore agree on where a
 * point lands and when it is hidden.
 *
 * `clipSegmentToBounds` clips a segment to an axis-aligned rectangle with the
 * Liang–Barsky method. Labels clip projected lines to their screen area, and
 * vector tile meshing clips lines to the tile extent.
 */

import type { LonLat } from '@urban-toolkit/autk-core';

/**
 * Clips a segment to a rectangle while retaining its original direction.
 * Endpoints inside the rectangle are copied unchanged. Computed endpoints are clamped to the
 * rectangle, so rounding cannot place them outside it.
 *
 * @param a Start of the segment.
 * @param b End of the segment.
 * @param bounds Rectangle as `[left, top, right, bottom]`, with `left <= right` and `top <= bottom`.
 * @returns The clipped start and end, or `undefined` when the segment misses the rectangle,
 * only touches it at a point, or has zero length.
 */
export function clipSegmentToBounds(
    a: readonly [number, number], b: readonly [number, number],
    bounds: readonly [number, number, number, number],
): [LonLat, LonLat] | undefined {
    const [left, top, right, bottom] = bounds;
    const dx = b[0] - a[0], dy = b[1] - a[1];
    if (dx === 0 && dy === 0) return undefined;
    let start = 0, end = 1;
    for (const [p, q] of [[-dx, a[0] - left], [dx, right - a[0]], [-dy, a[1] - top], [dy, bottom - a[1]]]) {
        if (p === 0) {
            if (q < 0) return undefined;
        } else if (p < 0) start = Math.max(start, q / p);
        else end = Math.min(end, q / p);
    }
    if (start >= end) return undefined;
    const at = (t: number): LonLat => [
        Math.min(right, Math.max(left, a[0] + t * dx)),
        Math.min(bottom, Math.max(top, a[1] + t * dy)),
    ];
    return [start === 0 ? [...a] : at(start), end === 1 ? [...b] : at(end)];
}

/**
 * Captures the camera and viewport for projecting a batch of ground or terrain points.
 * Later camera or canvas changes do not affect the returned function.
 *
 * @param matrix Column-major view-projection matrix.
 * @param origin Map origin, subtracted from world coordinates before projection.
 * @param width Canvas width in CSS pixels.
 * @param height Canvas height in CSS pixels.
 * @param heightAt Terrain height at an origin-relative position. Omit it for a flat map, where heights are 0.
 * @param clipDepth Whether to also reject points outside the near and far planes.
 * @returns A function from workspace coordinates to CSS pixels from the canvas's top-left corner.
 * It returns `null` for a point behind the camera, outside the depth range when `clipDepth` is set,
 * on an empty canvas, or when the result is not finite.
 */
export function screenProjector(
    matrix: ArrayLike<number>, origin: readonly number[], width: number, height: number,
    heightAt?: (localX: number, localY: number) => number, clipDepth = false,
): (worldX: number, worldY: number) => LonLat | null {
    return (worldX, worldY) => {
        if (!width || !height) return null;
        const x = worldX - origin[0], y = worldY - origin[1];
        const z = heightAt?.(x, y) ?? 0;
        const cx = matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12];
        const cy = matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13];
        const cw = matrix[3] * x + matrix[7] * y + matrix[11] * z + matrix[15];
        // A nonpositive w means the point is behind the camera.
        if (!(cw > 1e-9)) return null;
        if (clipDepth) {
            const depth = matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14];
            if (depth < 0 || depth > cw) return null;
        }
        const point: LonLat = [(cx / cw + 1) / 2 * width, (1 - cy / cw) / 2 * height];
        return point.every(Number.isFinite) ? point : null;
    };
}
