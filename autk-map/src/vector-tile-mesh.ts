/**
 * @module VectorTileMesh
 * Decodes one Mapbox Vector Tile into render-ready layer data.
 *
 * `decodeVectorTile` reads the selected source layers, keeps the features of
 * one geometry family, and builds the same point, polyline or triangle data
 * the vector layers draw. Coordinates are converted from tile units to Web
 * Mercator, then to the map CRS when it differs, relative to the map origin.
 * Geometry is clipped to the tile's own square, so the buffer that MVT tiles
 * carry beyond their edges is not drawn twice where neighboring tiles meet;
 * polygon outlines also drop the segments that lie on the tile edge.
 *
 * Each feature keeps its properties and an identity (the `featureIdProperty`
 * value or the MVT ID), so the layer can match the parts of one feature
 * across tiles and zoom levels. The decoder worker runs this module; the
 * main thread loads it only as a fallback when the worker cannot decode a tile.
 */

import type { VectorTileLayer } from '@mapbox/vector-tile';
import { classifyRings } from '@mapbox/vector-tile';
import {
    crsToLonLat, lonLatToCrs, PolylineBuilder, TriangulatorPoints, TriangulatorPolygons,
} from '@urban-toolkit/autk-core';
import type { LayerBorder, LayerGeometry } from '@urban-toolkit/autk-core';
import type { FeatureCollection, Geometry } from 'geojson';

import { readMvt, readMvtFeatureIds } from './mvt';
import { tileMercatorBounds } from './tile-index';
import type { TileIndex } from './tile-index';
import type { LayerData } from './types-layers';
import type { VectorTileFeatureHit, VectorTileFeatureId, VectorTileGeometry } from './vector-tile-source';

type Point = [number, number];
/** Converts a point in tile units to map coordinates relative to the origin. */
type Project = (point: Point) => Point;

/** What to decode from a tile and how to place it on the map. */
export interface VectorTileDecodeOptions {
    /** Address of the tile, used to place its coordinates. */
    tile: TileIndex;
    /** Source layer to read. Omit to read all source layers. */
    sourceLayer?: string;
    /** Geometry family to keep. */
    type: VectorTileGeometry;
    /** Map origin, subtracted from every coordinate. */
    origin: readonly [number, number];
    /** Map CRS to project to. */
    crs: string;
    /** Numeric feature property copied into the thematic values. A `properties.` prefix is ignored. */
    property?: string;
    /** Feature property to use as the feature ID instead of the MVT ID. */
    featureIdProperty?: string;
}

/** Decoded geometry of one tile with the metadata of its features. */
export interface VectorTileMesh {
    /** Geometry, components and thematic values, in the form the vector layers take. */
    data: LayerData;
    /** Metadata indexed by the component's original feature index in this mesh. */
    features: VectorTileFeatureHit[];
    /** Extent of the projected coordinates, relative to the origin. Absent when the tile had no matching features. */
    bounds?: [minX: number, minY: number, maxX: number, maxY: number];
}

/** MVT geometry type codes: 1 point, 2 line string, 3 polygon. */
const mvtTypes: Record<VectorTileGeometry, 1 | 2 | 3> = { points: 1, polylines: 2, polygons: 3 };

function inTile([x, y]: Point, extent: number): boolean {
    return x >= 0 && y >= 0 && x <= extent && y <= extent;
}

/** Clip a segment to the unbuffered tile footprint, retaining its direction. */
function clipSegment(a: Point, b: Point, extent: number): [Point, Point] | undefined {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    let start = 0;
    let end = 1;

    for (const [p, q] of [[-dx, a[0]], [dx, extent - a[0]], [-dy, a[1]], [dy, extent - a[1]]]) {
        if (p === 0) {
            if (q < 0) return undefined;
        } else if (p < 0) {
            start = Math.max(start, q / p);
        } else {
            end = Math.min(end, q / p);
        }
    }

    if (start >= end || (dx === 0 && dy === 0)) return undefined;
    const clamp = (value: number) => Math.min(extent, Math.max(0, value));
    return [
        start === 0 ? a : [clamp(a[0] + start * dx), clamp(a[1] + start * dy)],
        end === 1 ? b : [clamp(a[0] + end * dx), clamp(a[1] + end * dy)],
    ];
}

/** Whether a segment runs along one edge of the tile, where it is a clipping artifact rather than a real outline. */
function onSameTileEdge(a: Point, b: Point, extent: number): boolean {
    return (a[0] === b[0] && (a[0] === 0 || a[0] === extent)) ||
        (a[1] === b[1] && (a[1] === 0 || a[1] === extent));
}

/** Clips paths to the tile, splitting a path wherever it leaves the tile (and, for borders, wherever it runs along an edge). */
function clipPaths(paths: Point[][], extent: number, border: boolean): Point[][] {
    const clipped: Point[][] = [];

    for (const path of paths) {
        let current: Point[] = [];
        for (let i = 1; i < path.length; i++) {
            const segment = clipSegment(path[i - 1], path[i], extent);
            if (!segment || (border && onSameTileEdge(...segment, extent))) {
                current = [];
                continue;
            }
            const [start, end] = segment;
            const last = current[current.length - 1];
            if (last && last[0] === start[0] && last[1] === start[1]) {
                current.push(end);
            } else {
                current = [start, end];
                clipped.push(current);
            }
        }
    }
    return clipped;
}

/** Clip a convex triangle, so concave polygon splits and holes stay resolved by the triangulator. */
function clipTriangle(vertices: Point[], extent: number): Point[] {
    for (const [axis, boundary, sign] of [[0, 0, 1], [0, extent, -1], [1, 0, 1], [1, extent, -1]]) {
        if (vertices.length === 0) break;
        const clipped: Point[] = [];
        let previous = vertices[vertices.length - 1];
        for (const current of vertices) {
            const prevDistance = sign * (previous[axis] - boundary);
            const currDistance = sign * (current[axis] - boundary);
            if ((prevDistance >= 0) !== (currDistance >= 0)) {
                const ratio = prevDistance / (prevDistance - currDistance);
                const other = 1 - axis;
                const point: Point = [boundary, boundary];
                point[other] = previous[other] + (current[other] - previous[other]) * ratio;
                clipped.push(point);
            }
            if (currDistance >= 0) clipped.push(current);
            previous = current;
        }
        vertices = clipped;
    }
    return vertices;
}

/**
 * Projects a triangulated polygon mesh, clipping triangles that extend past the tile.
 * Triangles that are fully inside keep shared vertices; clipped ones are fanned with new vertices.
 */
function polygonMesh(mesh: LayerGeometry, extent: number, project: Project): LayerGeometry {
    const points: Point[] = [];
    const indices = mesh.indices ?? new Uint32Array(0);
    for (let i = 0; i < mesh.position.length; i += 2) {
        points.push([mesh.position[i], mesh.position[i + 1]]);
    }
    if (points.every(point => inTile(point, extent))) {
        return { ...mesh, position: new Float32Array(points.flatMap(project)) };
    }

    const vertexIndices = new Map<number, number>();
    const position: number[] = [];
    const clippedIndices: number[] = [];
    for (let i = 0; i < indices.length; i += 3) {
        const triangle = [indices[i], indices[i + 1], indices[i + 2]];
        if (triangle.every(index => inTile(points[index], extent))) {
            for (const index of triangle) {
                let existing = vertexIndices.get(index);
                if (existing === undefined) {
                    existing = position.length / 2;
                    position.push(...project(points[index]));
                    vertexIndices.set(index, existing);
                }
                clippedIndices.push(existing);
            }
            continue;
        }
        const vertices = clipTriangle(triangle.map(index => points[index]), extent);
        if (vertices.length < 3) continue;
        const first = position.length / 2;
        for (const point of vertices) position.push(...project(point));
        for (let j = 2; j < vertices.length; j++) clippedIndices.push(first, first + j - 1, first + j);
    }
    return { ...mesh, position: new Float32Array(position), indices: new Uint32Array(clippedIndices) };
}

/** Triangulates polygons in tile units, then clips and projects their fills and outlines. */
function polygonData(collection: FeatureCollection, extent: number, project: Project): LayerData {
    const [geometry, components] = TriangulatorPolygons.buildMesh(collection, [0, 0]);
    const data: LayerData = { geometry: [], components: [], border: [], borderComponents: [] };
    const meshByFeature = new Map<number, LayerGeometry[]>();
    for (const mesh of geometry) {
        const clipped = polygonMesh(mesh, extent, project);
        if (!clipped.indices?.length) continue;
        const featureIndex = mesh.featureIndex!;
        const featureMeshes = meshByFeature.get(featureIndex) ?? [];
        featureMeshes.push(clipped);
        meshByFeature.set(featureIndex, featureMeshes);
    }

    const border: LayerBorder[] = data.border!;
    for (const component of components) {
        const meshes = meshByFeature.get(component.featureIndex);
        // Skip features whose fill lies entirely outside the tile.
        if (!meshes) continue;
        data.geometry.push(...meshes);
        data.components.push({
            ...component,
            nPoints: meshes.reduce((count, mesh) => count + mesh.position.length / 2, 0),
            nTriangles: meshes.reduce((count, mesh) => count + mesh.indices!.length / 3, 0),
        });

        const geometry = collection.features[component.featureIndex].geometry;
        if (geometry.type !== 'MultiPolygon') throw new Error('Expected a vector tile polygon.');
        const paths = clipPaths(geometry.coordinates.flat() as Point[][], extent, true);
        let nPoints = 0;
        let nLines = 0;
        for (const path of paths) {
            const indices: number[] = [];
            for (let i = 1; i < path.length; i++) indices.push(i - 1, i);
            border.push({ position: new Float32Array(path.flatMap(project)), indices: new Uint32Array(indices) });
            nPoints += path.length;
            nLines += path.length - 1;
        }
        data.borderComponents!.push({ nPoints, nLines });
    }
    return data;
}

/**
 * Render-ready geometry and identity for the selected Web Mercator tile layers.
 *
 * When `sourceLayer` is omitted, every source layer is read, their meshes are
 * merged into one, and each feature records its source layer and a
 * `selectionId`.
 *
 * @param bytes Uncompressed MVT bytes.
 * @param options Tile, source layer, geometry family and projection.
 * @returns The decoded mesh. Its feature list is indexed by component `featureIndex`.
 * @throws When the tile is malformed, a source layer's extent is not positive,
 * or projecting to the CRS fails.
 */
export function decodeVectorTile(bytes: ArrayBuffer, options: VectorTileDecodeOptions): VectorTileMesh {
    const selected = Object.entries(readMvt(bytes).layers).filter(([name]) => options.sourceLayer === undefined || name === options.sourceLayer);
    let originalIds: ReturnType<typeof readMvtFeatureIds> | undefined;
    const meshes = selected.map(([name, layer]) => decodeSourceLayer(layer, options, (index, value) => {
        // IDs above 2^53 lose precision as numbers; reread them as strings, once per tile.
        if (value === undefined || Number.isSafeInteger(value)) return value;
        originalIds ??= readMvtFeatureIds(bytes);
        return originalIds.get(name)?.get(index);
    }));
    if (meshes.length === 1) return meshes[0];

    const data: LayerData = { geometry: [], components: [] };
    const features: VectorTileFeatureHit[] = [];
    const instances: Float32Array[] = [];
    const attributes: Float32Array[] = [];
    let bounds: VectorTileMesh['bounds'];
    for (const mesh of meshes) {
        const offset = features.length;
        for (const feature of mesh.features) features.push(feature);
        for (const geometry of mesh.data.geometry) {
            if (geometry.featureIndex !== undefined) geometry.featureIndex += offset;
            data.geometry.push(geometry);
        }
        for (const component of mesh.data.components) {
            component.featureIndex += offset;
            data.components.push(component);
        }
        if (mesh.data.border) {
            const border = data.border ??= [];
            for (const entry of mesh.data.border) border.push(entry);
        }
        if (mesh.data.borderComponents) {
            const components = data.borderComponents ??= [];
            for (const component of mesh.data.borderComponents) components.push(component);
        }
        if (mesh.data.thematic) {
            const thematic = data.thematic ??= [];
            for (const value of mesh.data.thematic) thematic.push(value);
        }
        if (mesh.data.pointInstances) instances.push(mesh.data.pointInstances);
        if (mesh.data.polylineAttributes) attributes.push(mesh.data.polylineAttributes);
        const next = mesh.bounds;
        if (next) bounds = bounds ? [
            Math.min(bounds[0], next[0]), Math.min(bounds[1], next[1]),
            Math.max(bounds[2], next[2]), Math.max(bounds[3], next[3]),
        ] : next;
    }
    if (instances.length) {
        data.pointInstances = concatenate(instances);
        data.pointInstanceCount = data.pointInstances.length / 2;
    }
    if (attributes.length) data.polylineAttributes = concatenate(attributes);
    return { data, features, bounds };
}

function concatenate(arrays: Float32Array[]): Float32Array {
    const output = new Float32Array(arrays.reduce((length, array) => length + array.length, 0));
    let offset = 0;
    for (const array of arrays) {
        output.set(array, offset);
        offset += array.length;
    }
    return output;
}

/**
 * Decodes the features of one source layer that match the requested geometry family.
 * `nativeId` maps a feature's index and MVT ID to the ID to report.
 */
function decodeSourceLayer(
    layer: VectorTileLayer, options: VectorTileDecodeOptions,
    nativeId: (index: number, value?: number) => VectorTileFeatureId | undefined,
): VectorTileMesh {
    const features: VectorTileFeatureHit[] = [];
    const collection: FeatureCollection = { type: 'FeatureCollection', features: [] };
    const extent = layer.extent;
    if (!Number.isFinite(extent) || extent <= 0) throw new Error('The vector tile extent must be positive.');
    const { minX, maxX, minY, maxY } = tileMercatorBounds(options.tile);
    const [originX, originY] = options.origin;
    let x0 = Infinity;
    let y0 = Infinity;
    let x1 = -Infinity;
    let y1 = -Infinity;

    const project = ([x, y]: Point): Point => {
        const mercatorX = minX + (maxX - minX) * x / extent;
        // Tile y grows downward; Mercator y grows northward.
        const mercatorY = maxY - (maxY - minY) * y / extent;
        const world = options.crs === 'EPSG:3857' ? [mercatorX, mercatorY] :
            lonLatToCrs(options.crs, ...crsToLonLat('EPSG:3857', mercatorX, mercatorY));
        const local: Point = [world[0] - originX, world[1] - originY];
        x0 = Math.min(x0, local[0]);
        y0 = Math.min(y0, local[1]);
        x1 = Math.max(x1, local[0]);
        y1 = Math.max(y1, local[1]);
        return local;
    };

    for (let i = 0; i < layer.length; i++) {
        const feature = layer.feature(i);
        if (feature.type !== mvtTypes[options.type]) continue;
        const paths = feature.loadGeometry();
        let geometry: Geometry;
        if (options.type === 'points') {
            // Half-open bounds, so a point on a shared edge belongs to only one tile.
            const coordinates = paths.flat().filter(({ x, y }) => x >= 0 && y >= 0 && x < extent && y < extent)
                .map(({ x, y }) => project([x, y]));
            if (coordinates.length === 0) continue;
            geometry = { type: 'MultiPoint', coordinates };
        } else if (options.type === 'polylines') {
            const coordinates = clipPaths(paths.map(path => path.map(({ x, y }) => [x, y])), extent, false)
                .map(path => path.map(project));
            if (coordinates.length === 0) continue;
            geometry = { type: 'MultiLineString', coordinates };
        } else {
            // Polygons are clipped after triangulation, in polygonData.
            const coordinates = classifyRings(paths).map(polygon => polygon.map(ring => ring.map(({ x, y }) => [x, y])));
            if (coordinates.length === 0) continue;
            geometry = { type: 'MultiPolygon', coordinates };
        }
        // Prefer the configured ID property when it holds a string or finite number.
        const propertyId = options.featureIdProperty === undefined ? undefined : feature.properties[options.featureIdProperty];
        const id = typeof propertyId === 'string' || (typeof propertyId === 'number' && Number.isFinite(propertyId))
            ? propertyId : nativeId(i, feature.id);
        features.push({
            id, properties: feature.properties, tile: options.tile,
            ...(options.sourceLayer === undefined ? {
                sourceLayer: layer.name,
                ...(id === undefined ? {} : { selectionId: JSON.stringify([layer.name, String(id)]) }),
            } : {}),
        });
        collection.features.push({ type: 'Feature', id, properties: null, geometry });
    }

    let data: LayerData;
    switch (options.type) {
        case 'points': {
            const { instances, components } = TriangulatorPoints.buildInstances(collection, [0, 0]);
            data = { geometry: [], components, pointInstances: instances, pointInstanceCount: instances.length / 2 };
            break;
        }
        case 'polylines': {
            const { geometry, components, attributes } = PolylineBuilder.build(collection, [0, 0]);
            data = { geometry, components, polylineAttributes: attributes };
            break;
        }
        case 'polygons':
            data = polygonData(collection, extent, project);
            break;
    }
    const property = options.property?.replace(/^properties\./, '');
    if (property !== undefined) {
        data.thematic = data.components.map(({ featureIndex }) => {
            const value = features[featureIndex].properties[property];
            // Values that become infinite as 32-bit floats are marked invalid.
            return typeof value === 'number' && Number.isFinite(Math.fround(value)) ? { value, valid: 1 } : { value: 0, valid: 0 };
        });
    }
    return { data, features, bounds: Number.isFinite(x0 + y0 + x1 + y1) ? [x0, y0, x1, y1] : undefined };
}

