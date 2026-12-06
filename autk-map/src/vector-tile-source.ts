import type { ColorMapOptions, ColorRGB } from '@urban-toolkit/autk-core';

import { ADVANCED_TILE_SOURCES } from './advanced-tile-sources';
import type { TileAttribution, TileCredit } from './attribution';
import { createPmtilesSource, readPmtilesTile, TileType } from './pmtiles-source';
import { isValidTile, lonLatToTileCoord, MAX_TILE_ZOOM } from './tile-index';
import type { TileIndex } from './tile-index';
import { isPermanentStatus, TileLoadError } from './tile-loader';
import type { TileSelectionOptions } from './tile-selection';
import { expandTileUrl, resolveRasterTileSource, resolveTileSource } from './tile-source';
import type { ResolvedRasterTileSource, TileSourceBounds } from './tile-source';

interface VectorTileSourceOptions {
    attribution: TileAttribution;
    minZoom?: number;
    maxZoom?: number;
    /** Default is 512, the conventional vector-tile reference size. */
    tileSize?: number;
    bounds?: TileSourceBounds;
    headers?: HeadersInit;
    /** Credentials for XYZ requests. Defaults to omitting credentials. */
    credentials?: RequestCredentials;
}

/** A Web Mercator MVT endpoint or a single PMTiles archive. */
export type VectorTileSource = VectorTileSourceOptions & (
    | { urlTemplate: string; archiveUrl?: never; subdomains?: string | readonly string[] }
    | { archiveUrl: string; urlTemplate?: never; subdomains?: never }
);

export type VectorTileGeometry = 'points' | 'polylines' | 'polygons';
export type VectorTileFeatureId = string | number;

/** Per-source-feature changes that carry across tile and zoom boundaries. */
export interface VectorTileFeatureOverrides {
    hidden?: readonly VectorTileFeatureId[];
    colors?: ReadonlyMap<VectorTileFeatureId, ColorRGB>;
}

/** Feature metadata from the visible portions of the selected vector tiles. */
export interface VectorTileFeatureHit {
    /** Original tile feature ID, or the property chosen as the ID. */
    id?: VectorTileFeatureId;
    properties: Readonly<Record<string, string | number | boolean>>;
    tile: TileIndex;
    /** Source-layer name when querying a layer configured to draw several source layers. */
    sourceLayer?: string;
    /** Stable selection key that disambiguates identical IDs from different source layers. */
    selectionId?: string;
}

export interface LoadVectorTilesParams extends TileSelectionOptions {
    id: string;
    source: VectorTileSource;
    /** Omit to draw all MVT source layers of the requested geometry family. */
    sourceLayer?: string;
    type: VectorTileGeometry;
    /** Style by a feature property with explicit stops, a fixed numeric domain, or a fixed category list. */
    property?: string;
    /** Map authored category values to ordinal explicit color stops. Undefined selects the missing-property category. */
    propertyCategories?: readonly (string | number | boolean | undefined)[];
    /** Stable feature key shared by clipped parts of one feature and by zoom levels. */
    featureIdProperty?: string;
    colorMap?: ColorMapOptions;
    opacity?: number;
    maxCachedTiles?: number;
}

export interface ResolvedVectorTileSource {
    grid: ResolvedRasterTileSource;
    readonly attribution: readonly TileCredit[];
    readTile: (tile: TileIndex, signal: AbortSignal, finishNetworkRead?: () => void) => Promise<ArrayBuffer | null>;
    readMetadata?: (signal?: AbortSignal) => Promise<unknown>;
    readArchiveBounds?: (signal?: AbortSignal) => Promise<Pick<VectorTileSourceOptions, 'minZoom' | 'maxZoom' | 'bounds'>>;
}

const archiveReaders = new WeakMap<VectorTileSource, ReturnType<typeof createPmtilesSource>>();

/** Validate the source and open one stateful reader for subsequent requests. */
export function resolveVectorTileSource(source: VectorTileSource): ResolvedVectorTileSource {
    const { urlTemplate, archiveUrl, headers, tileSize = 512, ...options } = source;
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
                const header = await reader.getHeader(signal);
                if (header.tileType !== TileType.Mvt) {
                    throw new TileLoadError('The PMTiles archive does not contain vector tiles.', { permanent: true });
                }
                const data = await readPmtilesTile(reader, z, x, y, signal);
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
            const response = await fetch(expandTileUrl(grid, tile), {
                signal, headers, mode: 'cors', credentials: options.credentials ?? 'omit',
            });
            if (response.status === 204 || response.status === 404 || response.status === 410) return null;
            if (!response.ok) {
                throw new TileLoadError(`Vector tile request failed with status ${response.status}.`, {
                    status: response.status, permanent: isPermanentStatus(response.status),
                });
            }
            const data = await response.arrayBuffer();
            finishNetworkRead?.();
            return decompressMvt(data, signal);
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

function defaultSamples(zoom: number, bounds?: TileSourceBounds): TileIndex[] {
    const longitude = bounds ? (bounds[0] + bounds[2] + (bounds[0] > bounds[2] ? 360 : 0)) / 2 : 0;
    const latitude = bounds ? (bounds[1] + bounds[3]) / 2 : 0;
    const position = lonLatToTileCoord(longitude > 180 ? longitude - 360 : longitude, latitude, zoom);
    const x = Math.floor(position.x), y = Math.floor(position.y);
    return [[0, 0], [-1, 0], [1, 0], [0, -1], [0, 1], [-1, -1], [-1, 1], [1, -1], [1, 1]]
        .map(([dx, dy]) => ({ z: zoom, x: x + dx, y: y + dy })).filter(isValidTile);
}

/** Reads archive metadata or inspects a sample tile. Pass a sample in the dataset for sparse XYZ endpoints. */
export async function listVectorTileSourceLayers(source: VectorTileSource, sample?: TileIndex, signal?: AbortSignal): Promise<string[]> {
    if (!ADVANCED_TILE_SOURCES) throw new Error('Vector tiles require the Autark ESM build.');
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
