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

/** Four `[longitude, latitude]` corners, ordered from the image's upper left clockwise. */
export type ImageOverlayCoordinates = readonly [Coordinate, Coordinate, Coordinate, Coordinate];

/** One image and its corners in WGS 84. */
export interface ImageOverlaySource {
    url: string;
    coordinates: ImageOverlayCoordinates;
    headers?: HeadersInit;
}

/** Projects the corners and rejects crossed or collapsed edges. */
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
    const crosses = points.map(([ax, ay], index) => {
        const [bx, by] = points[(index + 1) % 4]!;
        const [cx, cy] = points[(index + 2) % 4]!;
        return (bx - ax) * (cy - by) - (by - ay) * (cx - bx);
    });
    if (!(crosses.every(cross => cross < 0) || crosses.every(cross => cross > 0))) {
        throw new Error('Image overlay corners must define a nonempty convex quadrilateral in edge order.');
    }
    return points;
}

interface ImageOverlayGrid {
    positions: Float64Array;
    texCoords: Float32Array;
    indices: Uint32Array;
}

const IMAGE_OVERLAY_DIVISIONS = 32;

/** Interpolates image coordinates in WGS 84 and then projects the sampled grid. */
export function buildImageOverlayGrid(coordinates: ImageOverlayCoordinates, crs: string): ImageOverlayGrid {
    const corners = projectImageOverlay(coordinates, crs);
    const [topLeft, topRight, bottomRight, bottomLeft] = coordinates;
    const divisions = IMAGE_OVERLAY_DIVISIONS;
    const stride = divisions + 1;
    const positions = new Float64Array(stride * stride * 2);
    const texCoords = new Float32Array(positions.length);
    const indices = new Uint32Array(divisions * divisions * 6);
    const mix = (a: number, b: number, t: number) => (1 - t) * a + t * b;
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
    private readonly controller = new AbortController();
    private pipeline: PipelineTiles | null = null;
    private texture: TileTexture | null = null;
    private frame: TileFrame<TileTexture> | null = null;
    private frameOrigin: Coordinate | null = null;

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

    override get supportsColorMap(): boolean { return false; }

    createPipeline(renderer: Renderer): void {
        const pipeline = new PipelineTiles(renderer);
        this.pipeline = pipeline;
        pipeline.build(this);
    }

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

    override destroy(): void {
        this.controller.abort();
        this.texture?.texture.destroy();
        this.pipeline?.destroy();
        this.texture = this.frame = this.pipeline = null;
    }
}
