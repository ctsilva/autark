/**
 * @module VectorTileSource
 * Vector tile source configuration, public parameter types, and tile reading.
 *
 * A source is either an XYZ URL template that serves Mapbox Vector Tiles in
 * the Web Mercator grid, or a single PMTiles archive of MVT tiles.
 * `resolveVectorTileSource` turns either into a tile grid and a `readTile`
 * function that returns uncompressed MVT bytes, or `null` for a missing tile.
 * Gzip-compressed bodies are decompressed here. For archives, the zoom range
 * and bounds can be read from the archive header.
 *
 * The module also defines the types used by `AutkMap.loadVectorTiles` and the
 * vector tile query, selection and override methods, and
 * `listVectorTileSourceLayers`, which finds the source-layer names a source
 * offers.
 */

import type { ColorMapOptions, ColorRGB } from '@urban-toolkit/autk-core';

import { ADVANCED_TILE_SOURCES } from './advanced-tile-sources';
import type { TileAttribution, TileCredit } from './attribution';
import { createPmtilesSource, readPmtilesTile, TileType } from './pmtiles-source';
import { isValidTile, lonLatToTileCoord, MAX_TILE_ZOOM } from './tile-index';
import type { TileIndex } from './tile-index';
import { isPermanentStatus, TileLoadError } from './tile-loader';
import { TileReadCache } from './tile-read-cache';
import type { TileSelectionOptions } from './tile-selection';
import { expandTileUrl, resolveRasterTileSource, resolveTileSource } from './tile-source';
import type { ResolvedRasterTileSource, TileSourceBounds } from './tile-source';

/** Settings shared by both kinds of vector tile source. */
interface VectorTileSourceOptions {
    /** Credit shown for the data. */
    attribution: TileAttribution;
    /** Lowest zoom the source serves. */
    minZoom?: number;
    /** Highest zoom the source serves. For an archive, the archive's own range also applies. */
    maxZoom?: number;
    /** Default is 512, the conventional vector-tile reference size. */
    tileSize?: number;
    /** Area the source covers; tiles outside it are not requested. For an archive, defaults to the archive's bounds. */
    bounds?: TileSourceBounds;
    /** HTTP headers sent with tile and archive requests. */
    headers?: HeadersInit;
    /** Credentials for XYZ requests. Defaults to omitting credentials. */
    credentials?: RequestCredentials;
}

/** A Web Mercator MVT endpoint or a single PMTiles archive. */
export type VectorTileSource = VectorTileSourceOptions & (
    | { urlTemplate: string; archiveUrl?: never; subdomains?: string | readonly string[] }
    | { archiveUrl: string; urlTemplate?: never; subdomains?: never }
);

/** Geometry family a vector tile layer draws. Features of other families are skipped. */
export type VectorTileGeometry = 'points' | 'polylines' | 'polygons';
/** Identity of a source feature: its MVT ID or the value of `featureIdProperty`. */
export type VectorTileFeatureId = string | number;

/** Per-source-feature changes that carry across tile and zoom boundaries. */
export interface VectorTileFeatureOverrides {
    /** Features not to draw or return from queries. */
    hidden?: readonly VectorTileFeatureId[];
    /** Fill and stroke color for individual features. */
    colors?: ReadonlyMap<VectorTileFeatureId, ColorRGB>;
}

/** Feature metadata from the visible portions of the selected vector tiles. */
export interface VectorTileFeatureHit {
    /** Original tile feature ID, or the property chosen as the ID. */
    id?: VectorTileFeatureId;
    /** The feature's MVT properties. */
    properties: Readonly<Record<string, string | number | boolean>>;
    /** Tile the feature was read from. */
    tile: TileIndex;
    /** Source-layer name when querying a layer configured to draw several source layers. */
    sourceLayer?: string;
    /** Stable selection key that disambiguates identical IDs from different source layers. */
    selectionId?: string;
}

/** Parameters for `AutkMap.loadVectorTiles`. */
export interface LoadVectorTilesParams extends TileSelectionOptions {
    /** Layer ID, unique on the map. */
    id: string;
    /** Where the tiles come from. */
    source: VectorTileSource;
    /** Omit to draw all MVT source layers of the requested geometry family. */
    sourceLayer?: string;
    /** Geometry family to draw. */
    type: VectorTileGeometry;
    /** Style by a feature property with explicit stops, a fixed numeric domain, or a fixed category list. */
    property?: string;
    /** Map authored category values to ordinal explicit color stops. Undefined selects the missing-property category. */
    propertyCategories?: readonly (string | number | boolean | undefined)[];
    /** Stable feature key shared by clipped parts of one feature and by zoom levels. */
    featureIdProperty?: string;
    /** Color map used with `property`. */
    colorMap?: ColorMapOptions;
    /** Layer opacity. Defaults to 1. */
    opacity?: number;
    /** Most decoded tiles to keep in the cache. */
    maxCachedTiles?: number;
}

/** A validated source, ready to read tiles. */
export interface ResolvedVectorTileSource {
    /** Tile grid: zoom range, bounds and tile size. */
    grid: ResolvedRasterTileSource;
    /** Credits to display for the source. */
    readonly attribution: readonly TileCredit[];
    /**
     * Reads one tile as uncompressed MVT bytes, or `null` when the source has no
     * such tile. Calls `finishNetworkRead` once the bytes have been received.
     */
    readTile: (tile: TileIndex, signal: AbortSignal, finishNetworkRead?: () => void) => Promise<ArrayBuffer | null>;
    /** Reads the archive's JSON metadata. Archives only. */
    readMetadata?: (signal?: AbortSignal) => Promise<unknown>;
    /** Reads zoom range and bounds from the archive header. Archives only. */
    readArchiveBounds?: (signal?: AbortSignal) => Promise<Pick<VectorTileSourceOptions, 'minZoom' | 'maxZoom' | 'bounds'>>;
}

/** One PMTiles reader per source object, so repeated resolves share its header and directory state. */
const archiveReaders = new WeakMap<VectorTileSource, ReturnType<typeof createPmtilesSource>>();

const tileReads = new TileReadCache<string, ArrayBuffer | null>();

/**
 * Validate the source and open one stateful reader for subsequent requests.
 *
 * XYZ responses with status 204, 404 or 410 count as missing tiles. For
 * archives, `readTile` and `readArchiveBounds` fail permanently when the
 * archive does not hold MVT tiles.
 *
 * @param source XYZ URL template or PMTiles archive, with its options.
 * @returns The tile grid and functions to read tiles and archive metadata.
 * @throws When the source has both or neither of `urlTemplate` and `archiveUrl`,
 * or when the URL or tile grid options are invalid.
 */
export function resolveVectorTileSource(source: VectorTileSource): ResolvedVectorTileSource {
    const { urlTemplate, archiveUrl, headers, tileSize = 512, ...options } = source;
    const headerKey = JSON.stringify([...new Headers(headers)]);
    if (Boolean(urlTemplate) === Boolean(archiveUrl)) {
        throw new Error('A vector tile source requires either a URL template or a PMTiles archive.');
    }
    if (archiveUrl) {
        let archive = archiveReaders.get(source);
        if (!archive) {
            archive = createPmtilesSource(archiveUrl, headers);
            archiveReaders.set(source, archive);
        }
        const reader = archive;
        const grid = resolveRasterTileSource({ ...options, tileSize, maxZoom: options.maxZoom ?? MAX_TILE_ZOOM, loadTile: async () => null });
        return {
            grid,
            attribution: grid.attribution,
            readTile: async ({ z, x, y }, signal, finishNetworkRead) => {
                const key = JSON.stringify(['archive', archiveUrl, headerKey, z, x, y]);
                const data = await tileReads.read(key, signal, async requestSignal => {
                    const header = await reader.getHeader(requestSignal);
                    if (header.tileType !== TileType.Mvt) {
                        throw new TileLoadError('The PMTiles archive does not contain vector tiles.', { permanent: true });
                    }
                    return readPmtilesTile(reader, z, x, y, requestSignal);
                });
                finishNetworkRead?.();
                return data && decompressMvt(data, signal);
            },
            readMetadata: (signal) => reader.getMetadata(signal),
            readArchiveBounds: async (signal) => {
                const header = await reader.getHeader(signal);
                if (header.tileType !== TileType.Mvt) {
                    throw new TileLoadError('The PMTiles archive does not contain vector tiles.', { permanent: true });
                }
                return {
                    minZoom: header.minZoom,
                    maxZoom: header.maxZoom,
                    bounds: [header.minLon, header.minLat, header.maxLon, header.maxLat],
                };
            },
        };
    }

    const grid = resolveTileSource({ ...options, tileSize, urlTemplate: urlTemplate! });
    return {
        grid,
        attribution: grid.attribution,
        readTile: async (tile, signal, finishNetworkRead) => {
            const url = expandTileUrl(grid, tile);
            const credentials = options.credentials ?? 'omit';
            const key = JSON.stringify([url, headerKey, credentials]);
            const data = await tileReads.read(key, signal, async requestSignal => {
                const response = await fetch(url, {
                    signal: requestSignal, headers, mode: 'cors', credentials,
                });
                if (response.status === 204 || response.status === 404 || response.status === 410) return null;
                if (!response.ok) {
                    throw new TileLoadError(`Vector tile request failed with status ${response.status}.`, {
                        status: response.status, permanent: isPermanentStatus(response.status),
                    });
                }
                return response.arrayBuffer();
            });
            finishNetworkRead?.();
            return data && decompressMvt(data, signal);
        },
    };
}

/** Fetch already unwraps Content-Encoding; also accept gzip files served as raw bytes. */
async function decompressMvt(data: ArrayBuffer, signal: AbortSignal): Promise<ArrayBuffer> {
    signal.throwIfAborted();
    const signature = new Uint8Array(data, 0, Math.min(2, data.byteLength));
    if (signature[0] !== 0x1f || signature[1] !== 0x8b) return data;
    const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream('gzip'), { signal });
    return new Response(stream).arrayBuffer();
}

/** The tile at the center of the bounds (or of the world) at `zoom`, and its eight neighbors inside the grid. */
function defaultSamples(zoom: number, bounds?: TileSourceBounds): TileIndex[] {
    // Bounds whose west edge exceeds the east edge cross the antimeridian.
    const longitude = bounds ? (bounds[0] + bounds[2] + (bounds[0] > bounds[2] ? 360 : 0)) / 2 : 0;
    const latitude = bounds ? (bounds[1] + bounds[3]) / 2 : 0;
    const position = lonLatToTileCoord(longitude > 180 ? longitude - 360 : longitude, latitude, zoom);
    const x = Math.floor(position.x), y = Math.floor(position.y);
    return [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [-1, 1], [1, -1], [1, 1]]
        .map(([dx, dy]) => ({ z: zoom, x: x + dx, y: y + dy })).filter(isValidTile);
}

/**
 * Reads archive metadata or inspects a sample tile. Pass a sample in the dataset for sparse XYZ endpoints.
 *
 * Archive metadata `vector_layers` IDs are used when present. Otherwise the
 * function reads `sample`, or tiles near the center of the source bounds at the
 * lowest zoom, and returns the layer names of the first nonempty tile.
 *
 * @param source Source to inspect.
 * @param sample Tile to read instead of the default samples.
 * @param signal Cancels the requests.
 * @returns Source-layer names, or an empty list when none were found.
 * @throws When this build lacks vector tile support, when `sample` is outside
 * the grid, when `signal` is aborted, or when the source is invalid or a read fails.
 */
export async function listVectorTileSourceLayers(source: VectorTileSource, sample?: TileIndex, signal?: AbortSignal): Promise<string[]> {
    if (!ADVANCED_TILE_SOURCES) throw new Error('Vector tiles require the ESM or CJS build of Autark.');
    const requestSignal = signal ?? new AbortController().signal;
    requestSignal.throwIfAborted();
    if (sample && !isValidTile(sample)) throw new Error('The vector tile sample is outside the Web Mercator grid.');
    const resolved = resolveVectorTileSource(source);
    const archiveBounds = await resolved.readArchiveBounds?.(requestSignal);
    const metadata = await resolved.readMetadata?.(requestSignal);
    requestSignal.throwIfAborted();
    if (typeof metadata === 'object' && metadata !== null && 'vector_layers' in metadata && Array.isArray(metadata.vector_layers)) {
        const ids = metadata.vector_layers.flatMap((layer: { id?: unknown } | null) =>
            typeof layer?.id === 'string' && layer.id.length > 0 ? [layer.id] : [],
        );
        if (ids.length) return [...new Set(ids)];
    }

    const zoom = Math.max(source.minZoom ?? 0, archiveBounds?.minZoom ?? 0);
    const samples = sample ? [sample] : defaultSamples(zoom, source.bounds ?? archiveBounds?.bounds);
    for (const tile of samples) {
        const data = await resolved.readTile(tile, requestSignal);
        if (!data?.byteLength) continue;
        const { readMvt } = await import('./mvt');
        requestSignal.throwIfAborted();
        const names = Object.keys(readMvt(data).layers);
        if (names.length) return names;
    }
    return [];
}
