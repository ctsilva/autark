/**
 * @module ImageOverlayLayer
 * Map layer that draws one image placed by its four corners.
 *
 * `AutkMap.loadImage` creates this layer through the layer manager. The image
 * is fetched once and uploaded as a single texture, then drawn with the tile
 * pipeline (`PipelineTiles`). To follow the map projection, the quadrilateral
 * between the corners is split into a 32 by 32 grid: grid points are
 * interpolated in longitude and latitude and then projected, so straight
 * edges in WGS 84 may bend on the map. Vertex positions are kept in double
 * precision and made relative to the map origin when the frame is built.
 */

import { isSupportedCrs, lonLatToCrs } from '@urban-toolkit/autk-core';
import type { Camera } from '@urban-toolkit/autk-core';

import { Layer } from './layer';
import { PipelineTiles } from './pipeline-tiles';
import type { TileTexture } from './pipeline-tiles';
import type { Renderer } from './renderer';
import type { TileFrame } from './tile-frame';
import { fetchTileImage } from './tile-loader';
import type { LayerInfo, LayerRenderInfo } from './types-layers';

type Coordinate = readonly [longitude: number, latitude: number];
type ImageVertex = readonly [longitude: number, latitude: number, u: number, v: number];

/** Four `[longitude, latitude]` corners, ordered from the image's upper left clockwise. */
export type ImageOverlayCoordinates = readonly [Coordinate, Coordinate, Coordinate, Coordinate];

/** One image and its corners in WGS 84. */
export interface ImageOverlaySource {
    /** HTTP(S), root-relative, blob or `data:image/` URL of the image. */
    url: string;
    /** Corners of the image on the map. */
    coordinates: ImageOverlayCoordinates;
    /** Extra HTTP headers sent with the image request. */
    headers?: HeadersInit;
}

/**
 * Projects the corners and rejects crossed or collapsed edges.
 *
 * @param coordinates Corners in WGS 84.
 * @param crs Map CRS to project into.
 * @returns The four projected corners, in input order.
 * @throws When a corner is not a finite `[longitude, latitude]` within range,
 * the CRS is unsupported, a corner cannot be projected, or the projected
 * corners do not form a convex quadrilateral.
 */
export function projectImageOverlay(coordinates: ImageOverlayCoordinates, crs: string): readonly Coordinate[] {
    if (!Array.isArray(coordinates) || coordinates.length !== 4 || coordinates.some(coordinate =>
        !Array.isArray(coordinate) || coordinate.length !== 2 || !coordinate.every(Number.isFinite)
        || Math.abs(coordinate[0]) > 180 || Math.abs(coordinate[1]) > 90)) {
        throw new Error('An image overlay requires four [longitude, latitude] corners.');
    }
    if (!isSupportedCrs(crs)) throw new Error(`Unsupported image overlay CRS '${crs}'.`);
    const points = coordinates.map(([lon, lat]) => lonLatToCrs(crs, lon, lat));
    if (points.some(point => !point.every(Number.isFinite))) {
        throw new Error('Image overlay corners are outside the map projection.');
    }
    // Convex and non-degenerate when every turn between consecutive edges has the same sign.
    const unwrapped = unwrapCorners(coordinates);
    const shape = unwrapped.some(([longitude], index) => longitude !== coordinates[index][0]) ? unwrapped : points;
    const crosses = shape.map(([ax, ay], index) => {
        const [bx, by] = shape[(index + 1) % 4]!;
        const [cx, cy] = shape[(index + 2) % 4]!;
        return (bx - ax) * (cy - by) - (by - ay) * (cx - bx);
    });
    if (!(crosses.every(cross => cross < 0) || crosses.every(cross => cross > 0))) {
        throw new Error('Image overlay corners must define a nonempty convex quadrilateral in edge order.');
    }
    return points;
}

/** Represent corners near the first corner, before clipping back to the canonical world. */
function unwrapCorners(coordinates: ImageOverlayCoordinates): readonly Coordinate[] {
    const [[anchor]] = coordinates;
    return coordinates.map(([longitude, latitude]) => [
        longitude > anchor + 180 ? longitude - 360 : longitude < anchor - 180 ? longitude + 360 : longitude,
        latitude,
    ]);
}

/** Triangle grid covering the image. */
interface ImageOverlayGrid {
    /** Projected `x, y` pairs in the map CRS. */
    positions: Float64Array;
    /** Texture `u, v` pairs, one per position. */
    texCoords: Float32Array;
    indices: Uint32Array;
}

// Grid cells per side of the image.
const IMAGE_OVERLAY_DIVISIONS = 32;
const mix = (a: number, b: number, t: number) => a + (b - a) * t;

/**
 * Interpolates image coordinates in WGS 84 and then projects the sampled grid.
 *
 * @param coordinates Corners in WGS 84.
 * @param crs Map CRS to project into.
 * @returns The projected grid and its triangles.
 * @throws When the corners are invalid (see {@link projectImageOverlay}) or a
 * grid point cannot be projected.
 */
export function buildImageOverlayGrid(coordinates: ImageOverlayCoordinates, crs: string): ImageOverlayGrid {
    const corners = projectImageOverlay(coordinates, crs);
    const unwrapped = unwrapCorners(coordinates);
    if (unwrapped.some(([longitude], index) => longitude !== coordinates[index][0])) {
        return buildWrappedImageOverlayGrid(unwrapped, crs);
    }
    const [topLeft, topRight, bottomRight, bottomLeft] = coordinates;
    const divisions = IMAGE_OVERLAY_DIVISIONS;
    const stride = divisions + 1;
    const positions = new Float64Array(stride * stride * 2);
    const texCoords = new Float32Array(positions.length);
    const indices = new Uint32Array(divisions * divisions * 6);
    for (let row = 0; row <= divisions; row++) {
        const v = row / divisions;
        const leftLongitude = mix(topLeft[0], bottomLeft[0], v);
        const leftLatitude = mix(topLeft[1], bottomLeft[1], v);
        const rightLongitude = mix(topRight[0], bottomRight[0], v);
        const rightLatitude = mix(topRight[1], bottomRight[1], v);
        for (let column = 0; column <= divisions; column++) {
            const u = column / divisions;
            const index = (row * stride + column) * 2;
            const [x, y] = lonLatToCrs(crs, mix(leftLongitude, rightLongitude, u), mix(leftLatitude, rightLatitude, u));
            if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('The image overlay crosses the map projection boundary.');
            positions[index] = x;
            positions[index + 1] = y;
            texCoords[index] = u;
            texCoords[index + 1] = v;
        }
    }
    // Use the corners projected once, as validated, for the grid's four corners.
    positions.set(corners[0]!, 0);
    positions.set(corners[1]!, divisions * 2);
    positions.set(corners[2]!, positions.length - 2);
    positions.set(corners[3]!, divisions * stride * 2);
    for (let row = 0; row < divisions; row++) {
        for (let column = 0; column < divisions; column++) {
            const top = row * stride + column;
            const bottom = top + stride;
            indices.set([top, top + 1, bottom, top + 1, bottom + 1, bottom], (row * divisions + column) * 6);
        }
    }
    return { positions, texCoords, indices };
}

/** Clips an antimeridian overlay into each world copy before projecting it. */
function buildWrappedImageOverlayGrid(corners: readonly Coordinate[], crs: string): ImageOverlayGrid {
    const [topLeft, topRight, bottomRight, bottomLeft] = corners;
    const seam = corners.some(([longitude]) => longitude > 180) ? 180 : -180;
    const positions: number[] = [];
    const texCoords: number[] = [];
    const indices: number[] = [];
    const divisions = IMAGE_OVERLAY_DIVISIONS;
    const vertex = (column: number, row: number): ImageVertex => {
        const u = column / divisions, v = row / divisions;
        return [
            mix(mix(topLeft[0], bottomLeft[0], v), mix(topRight[0], bottomRight[0], v), u),
            mix(mix(topLeft[1], bottomLeft[1], v), mix(topRight[1], bottomRight[1], v), u), u, v,
        ];
    };
    const append = (triangle: readonly ImageVertex[], side: number): void => {
        const clipped: ImageVertex[] = [];
        for (let index = 0; index < triangle.length; index++) {
            const a = triangle[index], b = triangle[(index + 1) % triangle.length];
            const inside = (a[0] - seam) * side >= 0;
            if (inside) clipped.push(a);
            if (inside !== ((b[0] - seam) * side >= 0)) {
                const t = (seam - a[0]) / (b[0] - a[0]);
                clipped.push([seam, mix(a[1], b[1], t), mix(a[2], b[2], t), mix(a[3], b[3], t)]);
            }
        }
        if (clipped.length < 3) return;
        const offset = positions.length / 2;
        const shift = side === Math.sign(seam) ? -2 * seam : 0;
        for (const [longitude, latitude, u, v] of clipped) {
            const point = lonLatToCrs(crs, longitude + shift, latitude);
            if (!point.every(Number.isFinite)) throw new Error('The image overlay crosses the map projection boundary.');
            positions.push(...point);
            texCoords.push(u, v);
        }
        for (let index = 1; index < clipped.length - 1; index++) {
            indices.push(offset, offset + index, offset + index + 1);
        }
    };
    for (let row = 0; row < divisions; row++) {
        for (let column = 0; column < divisions; column++) {
            const a = vertex(column, row), b = vertex(column + 1, row);
            const c = vertex(column, row + 1), d = vertex(column + 1, row + 1);
            for (const side of [-1, 1]) {
                append([a, b, c], side);
                append([b, d, c], side);
            }
        }
    }
    return { positions: Float64Array.from(positions), texCoords: Float32Array.from(texCoords), indices: Uint32Array.from(indices) };
}

/** Builds a one-draw tile frame with positions relative to `origin`, as float32. */
function imageOverlayFrame(grid: ImageOverlayGrid, origin: Coordinate, texture: TileTexture): TileFrame<TileTexture> {
    const { positions: world, texCoords, indices } = grid;
    const positions = new Float32Array(world.length);
    for (let i = 0; i < positions.length; i += 2) {
        positions[i] = world[i]! - origin[0];
        positions[i + 1] = world[i + 1]! - origin[1];
    }
    return {
        positions, texCoords, indices,
        draws: [{ ref: texture, firstIndex: 0, baseVertex: 0, indexCount: indices.length }],
    };
}

/** A single RGB image, positioned on the map by its corners. */
export class ImageOverlayLayer extends Layer {
    private readonly grid: ImageOverlayGrid;
    /** Aborts the image request when the layer is destroyed. */
    private readonly controller = new AbortController();
    private pipeline: PipelineTiles | null = null;
    private texture: TileTexture | null = null;
    /** Cached frame, rebuilt when the texture or map origin changes. */
    private frame: TileFrame<TileTexture> | null = null;
    private frameOrigin: Coordinate | null = null;

    /**
     * Validates the source and builds the projected grid. The image is not fetched until {@link load}.
     *
     * @param layerInfo Layer metadata.
     * @param layerRenderInfo Render settings; `opacity` must be between 0 and 1.
     * @param source Image URL, corners and request headers.
     * @param crs Map CRS.
     * @param getOrigin Returns the map's current origin in the map CRS.
     * @throws When the URL scheme is not allowed, the opacity is out of range,
     * or the corners are invalid.
     */
    constructor(
        layerInfo: LayerInfo, layerRenderInfo: LayerRenderInfo,
        private readonly source: ImageOverlaySource, crs: string,
        private readonly getOrigin: () => readonly number[] | undefined,
    ) {
        super(layerInfo, layerRenderInfo);
        if (!/^(?:https?:\/\/|\/(?!\/)|blob:|data:image\/)/i.test(source.url)) {
            throw new Error('An image overlay needs an HTTP, root-relative, blob, or image data URL.');
        }
        const opacity = layerRenderInfo.opacity;
        if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
            throw new Error('Image overlay opacity must be between 0 and 1.');
        }
        this.grid = buildImageOverlayGrid(source.coordinates, crs);
    }

    /** Image overlays are drawn with their own colors. */
    override get supportsColorMap(): boolean { return false; }

    /**
     * Creates the tile pipeline that draws the image.
     *
     * @param renderer The map renderer.
     */
    createPipeline(renderer: Renderer): void {
        const pipeline = new PipelineTiles(renderer);
        this.pipeline = pipeline;
        pipeline.build(this);
    }

    /**
     * Fetches the image and uploads it as the layer's texture.
     *
     * @throws When {@link createPipeline} has not run, the image cannot be
     * fetched or decoded, or the layer is destroyed while loading.
     */
    async load(): Promise<void> {
        const pipeline = this.pipeline;
        if (!pipeline) throw new Error('Image overlay pipeline is unavailable.');
        const { signal } = this.controller;
        const bitmap = await fetchTileImage(this.source.url, signal, undefined, this.source.headers);
        try {
            signal.throwIfAborted();
            const texture = pipeline.createTileTexture(bitmap);
            this.texture?.texture.destroy();
            this.texture = texture;
            this.frame = null;
            this.makeLayerDataDirty();
        } finally {
            bitmap.close();
        }
    }

    /**
     * Draws the image once it has loaded and the map has an origin.
     *
     * @param camera The map camera.
     * @param passEncoder The active render pass.
     */
    renderPass(camera: Camera, passEncoder: GPURenderPassEncoder): void {
        const origin = this.getOrigin();
        if (!this.pipeline || !this.texture || !origin || origin.length < 2) return;
        if (!this.frame || origin[0] !== this.frameOrigin?.[0] || origin[1] !== this.frameOrigin[1]) {
            this.frameOrigin = [origin[0]!, origin[1]!];
            this.frame = imageOverlayFrame(this.grid, this.frameOrigin, this.texture);
        }
        if (this._renderInfoIsDirty) this.pipeline.updateColorUniforms(this);
        this._renderInfoIsDirty = this._dataIsDirty = false;
        this.pipeline.renderFrame(camera, passEncoder, this.frame);
    }

    /** Cancels a pending load and releases the texture and pipeline. */
    override destroy(): void {
        this.controller.abort();
        this.texture?.texture.destroy();
        this.pipeline?.destroy();
        this.texture = this.frame = this.pipeline = null;
    }
}
