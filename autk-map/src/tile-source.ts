/**
 * @module AutkMapTileSource
 * Description, validation and URL building for web map tile sources.
 *
 * A source is a URL template plus the facts a tile layer needs to use it:
 * zoom limits, tile size, subdomains and the attribution it must show. The
 * template uses `{z}`, `{x}` and `{y}`, plus optionally `{s}` for a subdomain
 * and `{reverseY}` for TMS-style sources that count rows from the south.
 */

import { normalizeAttribution } from './attribution';
import type { TileAttribution, TileCredit } from './attribution';
import type { TileIndex } from './tile-index';
import type { TileTheme } from './tile-theme';
import { MAX_TILE_ZOOM, isValidTile, lonLatToTileCoord, tileLonLatBounds, tilesPerAxis } from './tile-index';

/** Bounds as `[west, south, east, north]` in longitude and latitude degrees. */
export type TileSourceBounds = readonly [number, number, number, number];

/** Options shared by URL template and custom raster tile sources. */
interface RasterTileSourceCommon {
    /** Client-side image treatment. Changes colors and contrast; retains baked-in labels and geometry. */
    theme?: TileTheme;
    /**
     * Credit shown on the map. Required: providers' terms ask for it. Give a
     * string, a `{ text, url }` entry that links to the provider's page, or a
     * list of either. Links must be `http` or `https` URLs.
     */
    attribution: TileAttribution;
    /** Smallest zoom level the source serves. Defaults to 0. */
    minZoom?: number;
    /** Largest zoom level the source serves. Defaults to 19. */
    maxZoom?: number;
    /** Tile edge in pixels. Defaults to 256. */
    tileSize?: number;
    /** Texture filtering for displayed tiles. Defaults to linear. */
    sampling?: 'nearest' | 'linear';
    /** Optional geographic clipping extent. A west edge greater than east crosses the antimeridian. */
    bounds?: TileSourceBounds;
}

/** A web map tile source using a URL template. */
export interface TileSource extends RasterTileSourceCommon {
    /** URL with `{z}`, `{x}` and `{y}` (or `{reverseY}`), and optionally `{s}`. */
    urlTemplate: string;
    /**
     * Subdomains substituted for `{s}`, as a string of one-letter names or an
     * array. Required when the template uses `{s}`.
     */
    subdomains?: string | readonly string[];
    /** Headers passed to the browser's tile request. */
    headers?: HeadersInit;
    /** Additional query parameters. A supplied name replaces the template's value for that name. */
    query?: Readonly<Record<string, string | number | boolean>>;
}

/** Original samples, in row-major order from the upper-left pixel, independent of the display image. */
export interface RawTileSamples {
    /** Columns of samples in each band. */
    readonly width: number;
    /** Rows of samples in each band. */
    readonly height: number;
    /** One array of `width * height` samples per band. */
    readonly bands: readonly Float32Array[];
    /** CRS of the sample grid and its bounds. */
    readonly crs: string;
    /** One sentinel for all bands, or one per band. NaN is always treated as no data. */
    readonly noData?: number | readonly (number | null)[];
    /** `[minX, minY, maxX, maxY]` in the sample CRS. Defaults to the XYZ footprint in that CRS. */
    readonly bounds?: readonly [number, number, number, number];
}

/** The layer takes ownership of the returned bitmap and closes it after GPU upload. */
export type TileLoadResult = ImageBitmap | { image: ImageBitmap; raw?: RawTileSamples } | null;

/** A raster tile source supplied by the application. Return `null` for a missing tile. */
export interface CustomTileSource extends RasterTileSourceCommon {
    /** Loads the display image, and optionally raw samples, for one XYZ tile. Abort work when `signal` fires. */
    loadTile(z: number, x: number, y: number, signal: AbortSignal): Promise<TileLoadResult>;
    /** Optional numeric-only read when the layer shades bands on the GPU. */
    loadRawTile?(z: number, x: number, y: number, signal: AbortSignal): Promise<RawTileSamples | null>;
    /** Optional native-resolution query in WGS 84, independent of the display tiles. */
    identify?(longitude: number, latitude: number, signal: AbortSignal): Promise<readonly (number | null)[] | null>;
}

/** A raster tile source given as a URL template or as a tile loading function. */
export type RasterTileSource = TileSource | CustomTileSource;

/** Validated options shared by both kinds of resolved raster tile source. */
interface ResolvedRasterTileSourceCommon {
    readonly theme?: TileTheme;
    readonly attribution: readonly TileCredit[];
    readonly minZoom: number;
    readonly maxZoom: number;
    readonly tileSize: number;
    readonly sampling?: 'nearest' | 'linear';
    readonly bounds?: TileSourceBounds;
}

/** A {@link TileSource} with defaults applied and validated. */
export interface ResolvedTileSource extends ResolvedRasterTileSourceCommon {
    readonly urlTemplate: string;
    readonly subdomains: readonly string[];
    /** Headers passed to the browser's tile request. */
    readonly headers?: HeadersInit;
    /** Copy of the source's additional query parameters. */
    readonly query?: Readonly<Record<string, string | number | boolean>>;
}

/** A {@link CustomTileSource} with defaults applied and validated. */
export interface ResolvedCustomTileSource extends ResolvedRasterTileSourceCommon {
    /** The source's `loadTile`, bound to the source object. */
    readonly loadTile: CustomTileSource['loadTile'];
    readonly loadRawTile?: CustomTileSource['loadRawTile'];
    /** The source's `identify`, bound to the source object, when it has one. */
    readonly identify?: CustomTileSource['identify'];
}

/** Either kind of raster tile source with defaults applied and validated. */
export type ResolvedRasterTileSource = ResolvedTileSource | ResolvedCustomTileSource;

const DEFAULT_MIN_ZOOM = 0;
const DEFAULT_MAX_ZOOM = 19;
const DEFAULT_TILE_SIZE = 256;
const PLACEHOLDER_PATTERN = /\{([^{}]*)\}/g;
const KNOWN_PLACEHOLDERS = new Set(['z', 'x', 'y', 's', 'reverseY']);

/**
 * Applies defaults to a tile source and checks it.
 *
 * @param source - Source as written by the application.
 * @returns The resolved source.
 * @throws If the template has unknown or missing placeholders, a zoom limit or
 *   the tile size is invalid, the attribution is empty or links to something
 *   other than an `http(s)` URL, or `{s}` is used without subdomains.
 * @example
 * const resolved = resolveTileSource({
 *     urlTemplate: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
 *     attribution: '© OpenStreetMap contributors',
 * });
 */
export function resolveTileSource(source: TileSource): ResolvedTileSource {
    const { urlTemplate } = source;
    if (typeof urlTemplate !== 'string' || urlTemplate.length === 0) {
        throw new Error('Tile source needs a urlTemplate.');
    }
    if (!/^(?:https?:\/\/|\/(?!\/))/i.test(urlTemplate)) {
        throw new Error('Tile source urlTemplate must use http://, https://, or a root-relative path.');
    }

    const placeholders = new Set<string>();
    for (const match of urlTemplate.matchAll(PLACEHOLDER_PATTERN)) {
        const name = match[1] as string;
        if (!KNOWN_PLACEHOLDERS.has(name)) {
            throw new Error(`Tile source urlTemplate has unknown placeholder {${name}}. Supported: {z}, {x}, {y}, {reverseY}, {s}.`);
        }
        placeholders.add(name);
    }
    if (!placeholders.has('z') || !placeholders.has('x')) {
        throw new Error('Tile source urlTemplate must contain {z} and {x}.');
    }
    if (!placeholders.has('y') && !placeholders.has('reverseY')) {
        throw new Error('Tile source urlTemplate must contain {y} or {reverseY}.');
    }
    if (placeholders.has('y') && placeholders.has('reverseY')) {
        throw new Error('Tile source urlTemplate cannot contain both {y} and {reverseY}.');
    }

    const resolved = resolveRasterTileSourceCommon(source);
    const subdomains = typeof source.subdomains === 'string'
        ? Array.from(source.subdomains)
        : [...(source.subdomains ?? [])];
    if (placeholders.has('s') && subdomains.length === 0) {
        throw new Error('Tile source urlTemplate uses {s} but no subdomains were given.');
    }
    for (const subdomain of subdomains) {
        if (typeof subdomain !== 'string' || subdomain.length === 0 || /[/?#@:\\\s]/.test(subdomain)) {
            throw new Error(`Invalid tile subdomain "${String(subdomain)}": must not contain URL delimiters or whitespace.`);
        }
    }

    return {
        ...resolved, urlTemplate, subdomains,
        ...(source.headers !== undefined ? { headers: source.headers } : {}),
        ...(source.query !== undefined ? { query: { ...source.query } } : {}),
    };
}

/**
 * Resolves either kind of raster tile source without changing the URL-only resolver.
 *
 * A source with `urlTemplate` goes through {@link resolveTileSource}. Any other
 * source is treated as a {@link CustomTileSource}.
 *
 * @param source Source as written by the application.
 * @returns The source with defaults applied.
 * @throws If a URL source is invalid, a custom source has no `loadTile` function,
 * or the theme, zoom range, tile size, sampling, or bounds are invalid.
 */
export function resolveRasterTileSource(source: RasterTileSource): ResolvedRasterTileSource {
    if ('urlTemplate' in source) return resolveTileSource(source);
    if (typeof source.loadTile !== 'function') throw new Error('A custom tile source needs a loadTile function.');
    return {
        ...resolveRasterTileSourceCommon(source), loadTile: source.loadTile.bind(source),
        ...(source.loadRawTile ? { loadRawTile: source.loadRawTile.bind(source) } : {}),
        ...(source.identify ? { identify: source.identify.bind(source) } : {}),
    };
}

/** Validates and applies defaults to the options shared by both source kinds. */
function resolveRasterTileSourceCommon(source: RasterTileSourceCommon): ResolvedRasterTileSourceCommon {
    const { theme } = source;
    if (theme !== undefined && !['original', 'light', 'dark'].includes(theme)) {
        throw new Error('Tile theme must be original, light, or dark.');
    }
    const attribution = normalizeAttribution(source.attribution);
    const minZoom = source.minZoom ?? DEFAULT_MIN_ZOOM;
    const maxZoom = source.maxZoom ?? DEFAULT_MAX_ZOOM;
    for (const [name, value] of [['minZoom', minZoom], ['maxZoom', maxZoom]] as const) {
        if (!Number.isInteger(value) || value < 0 || value > MAX_TILE_ZOOM) {
            throw new Error(`Tile source ${name} must be an integer from 0 to ${MAX_TILE_ZOOM}.`);
        }
    }
    if (minZoom > maxZoom) throw new Error('Tile source minZoom cannot be greater than maxZoom.');
    const tileSize = source.tileSize ?? DEFAULT_TILE_SIZE;
    if (!Number.isInteger(tileSize) || tileSize <= 0) throw new Error('Tile source tileSize must be a positive integer.');
    const { sampling } = source;
    if (sampling !== undefined && sampling !== 'nearest' && sampling !== 'linear') {
        throw new Error('Tile source sampling must be nearest or linear.');
    }
    const { bounds } = source;
    let resolvedBounds: TileSourceBounds | undefined;
    if (bounds !== undefined) {
        if (!Array.isArray(bounds) || bounds.length !== 4) {
            throw new Error('Tile source bounds must be [west, south, east, north].');
        }
        const [west, south, east, north] = bounds;
        if (!bounds.every(Number.isFinite) || Math.abs(west) > 180 || Math.abs(east) > 180
            || south < -90 || north > 90 || south >= north || west === east || (west === 180 && east === -180)) {
            throw new Error('Tile source bounds must be nonempty [west, south, east, north] in longitude and latitude degrees.');
        }
        resolvedBounds = [west, south, east, north];
    }
    return {
        attribution, minZoom, maxZoom, tileSize,
        ...(sampling !== undefined ? { sampling } : {}),
        ...(theme !== undefined ? { theme } : {}),
        ...(resolvedBounds !== undefined ? { bounds: resolvedBounds } : {}),
    };
}

/**
 * Builds the URL of one tile.
 *
 * The subdomain is chosen from the tile address, so a tile always comes from
 * the same host and the browser HTTP cache keeps working.
 *
 * @param source - Resolved source.
 * @param tile - Tile address.
 * @returns The tile URL.
 * @throws If the tile address is outside the grid.
 */
export function expandTileUrl(source: ResolvedTileSource, tile: TileIndex): string {
    if (!isValidTile(tile)) {
        throw new Error(`Invalid tile ${tile.z}/${tile.x}/${tile.y}.`);
    }
    const subdomain = source.subdomains.length > 0
        ? source.subdomains[(tile.x + tile.y) % source.subdomains.length] as string
        : '';
    const values: Record<string, string> = {
        z: String(tile.z),
        x: String(tile.x),
        y: String(tile.y),
        reverseY: String(tilesPerAxis(tile.z) - 1 - tile.y),
        s: subdomain,
    };
    const url = source.urlTemplate.replace(PLACEHOLDER_PATTERN, (_, name: string) => values[name] as string);
    return source.query === undefined ? url : withTileQuery(url, source.query);
}

/**
 * Adds or replaces query fields while keeping root-relative URLs root-relative.
 *
 * Any `#` fragment stays at the end of the URL.
 *
 * @param url URL to update.
 * @param query Fields to set. An `undefined` value removes that field.
 * @param ignoreCase Whether a field also replaces existing fields whose names differ only in case.
 * @returns The URL with the updated query string, or `url` unchanged when `query` is empty.
 */
export function withTileQuery(
    url: string, query: Readonly<Record<string, string | number | boolean | undefined>>, ignoreCase = false,
): string {
    const fields = Object.entries(query);
    if (fields.length === 0) return url;
    const delimiter = url.indexOf('#');
    const suffix = delimiter < 0 ? '' : url.slice(delimiter);
    const target = delimiter < 0 ? url : url.slice(0, delimiter);
    const queryIndex = target.indexOf('?');
    const path = queryIndex < 0 ? target : target.slice(0, queryIndex);
    const search = new URLSearchParams(queryIndex < 0 ? '' : target.slice(queryIndex + 1));
    for (const [key, value] of fields) {
        if (ignoreCase) {
            const normalized = key.toUpperCase();
            for (const entry of [...search.keys()]) {
                if (entry.toUpperCase() === normalized) search.delete(entry);
            }
        }
        if (value !== undefined) search.set(key, String(value));
        else search.delete(key);
    }
    const formatted = search.toString();
    return `${path}${formatted ? `?${formatted}` : ''}${suffix}`;
}

/**
 * Whether the geographic footprint of an XYZ tile overlaps the configured extent.
 *
 * @param tile XYZ tile index.
 * @param bounds Source extent. Omitted bounds match every tile.
 * @returns True when the footprint and the extent overlap with nonzero area.
 */
export function tileIntersectsSourceBounds(tile: TileIndex, bounds?: TileSourceBounds): boolean {
    if (!bounds) return true;
    const [west, south, east, north] = bounds;
    const footprint = tileLonLatBounds(tile);
    if (footprint.south >= north || footprint.north <= south) return false;
    return west < east ? footprint.west < east && footprint.east > west : footprint.west < east || footprint.east > west;
}

/** A clipped rectangle in the tile's original UV coordinates. */
export type TileUvBounds = readonly [u0: number, v0: number, u1: number, v1: number];

/**
 * Finds the part of a tile to draw. The zoom-zero tile may intersect both sides of wrapped bounds.
 *
 * @param tile XYZ tile index.
 * @param bounds Source extent; a west edge greater than east crosses the antimeridian.
 * @returns Zero, one, or two UV rectangles clamped to `[0, 1]`, with v increasing southward.
 */
export function tileSourceUvBounds(tile: TileIndex, bounds: TileSourceBounds): readonly TileUvBounds[] {
    const footprint = tileLonLatBounds(tile);
    const [west, south, east, north] = bounds;
    const bottom = Math.max(footprint.south, south);
    const top = Math.min(footprint.north, north);
    if (bottom >= top) return [];
    const intervals = west < east ? [[west, east] as const] : [[west, 180] as const, [-180, east] as const];
    const unit = (value: number) => Math.max(0, Math.min(1, value));
    const regions: TileUvBounds[] = [];
    for (const [left, right] of intervals) {
        const x0 = Math.max(footprint.west, left);
        const x1 = Math.min(footprint.east, right);
        if (x0 >= x1) continue;
        const nw = lonLatToTileCoord(x0, top, tile.z);
        const se = lonLatToTileCoord(x1, bottom, tile.z);
        regions.push([unit(nw.x - tile.x), unit(nw.y - tile.y), unit(se.x - tile.x), unit(se.y - tile.y)]);
    }
    return regions;
}

/**
 * Identifier of a source, used in cache keys.
 *
 * Two sources with the same template, tile size, and image theme share tiles.
 *
 * @param source - Resolved source.
 * @returns A short string.
 */
export function tileSourceId(source: ResolvedRasterTileSource): string {
    return `${'urlTemplate' in source ? source.urlTemplate : 'custom'}@${source.tileSize}${source.theme && source.theme !== 'original' ? `:${source.theme}` : ''}`;
}

/** Where OpenStreetMap asks credits to link, for access to its licence and origin information. */
const OSM_COPYRIGHT_URL = 'https://www.openstreetmap.org/copyright';

const OSM_SOURCE = {
    urlTemplate: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
    attribution: { text: '© OpenStreetMap', url: OSM_COPYRIGHT_URL },
    maxZoom: 19,
} as const;

/**
 * Ready-made tile sources.
 *
 * These are conveniences, not licences. Each provider sets its own terms, and
 * the attribution must stay visible.
 *
 * - `esriWorldImagery`: Esri World Imagery satellite and aerial imagery.
 *   Provider access and usage terms apply.
 * - `openStreetMap`: the public OpenStreetMap tile server. Its usage policy
 *   forbids heavy use and bulk downloading; use a suitable hosted provider
 *   or your own server for heavier traffic.
 * - `osmLight`, `osmDark`: the same OSM raster tiles with muted
 *   client-side color treatments. Labels and geometry remain in the image.
 */
export const TILE_SOURCES = {
    esriWorldImagery: {
        urlTemplate: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        attribution: 'Esri, Vantor, Earthstar Geographics, GIS User Community',
        maxZoom: 19,
    },
    openStreetMap: OSM_SOURCE,
    osmLight: { ...OSM_SOURCE, theme: 'light' },
    osmDark: { ...OSM_SOURCE, theme: 'dark' },
} as const satisfies Record<string, TileSource>;
