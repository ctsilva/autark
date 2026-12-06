/**
 * @module CogTileSource
 * Raster tile source that reads Cloud Optimized GeoTIFF files.
 *
 * `createCogTileSource` returns a `CustomTileSource` for `AutkMap.loadTiles`.
 * Each file is opened once with `geotiff`, which is imported on first use. The
 * file's CRS, grid, overviews and display ranges are read up front. For each
 * XYZ tile the source picks the coarsest overview that is at least as fine as
 * the tile's pixels, maps every tile pixel to a source pixel (reprojecting
 * from Web Mercator when the file uses another CRS), and reads only the pixel
 * windows it needs, with a bounded number of reads in flight. The bands of all
 * files are concatenated, so one tile can combine bands from several files.
 *
 * Tiles carry the resampled band values as raw samples, so a layer can color
 * them on the GPU or report them on identify. `identify` reads one pixel from
 * the full-resolution image of each file.
 */

import { createCoordinateTransform, reprojectBounds } from '@urban-toolkit/autk-core';
import type GeoTIFF from 'geotiff';
import type { TypedArray } from 'geotiff';

import { ADVANCED_TILE_SOURCES } from './advanced-tile-sources';
import { TileReadCache } from './tile-read-cache';
import { resolveRasterTileSource } from './tile-source';
import type { CustomTileSource } from './tile-source';

import {
    geographicRasterFootprints, intersectRasterBounds, mercatorTileBounds, rasterPixelGrid, rasterTileImageData, unionGeographicRasterBounds,
} from './tiled-raster-utils';
import type { GeographicRasterFootprint, RasterBounds as Bounds, RasterRange as Range } from './tiled-raster-utils';

type CogImage = Awaited<ReturnType<GeoTIFF['getImage']>>;
type PixelWindow = [left: number, top: number, right: number, bottom: number];

// Lets an overview whose resolution equals the target, up to rounding, still be chosen.
const OVERVIEW_TOLERANCE = 1.000001;
// A source window up to this many times the tile size is read in one request;
// larger windows are read block by block, aligned to the file's internal tiles.
const MAX_WINDOW_SCALE = 4;
const MAX_PARALLEL_BLOCKS = 8;
const BLOCK_CACHE_BYTES = 24 * 1024 * 1024;
const EXPENSIVE_TILE_BLOCK_COUNT = 256;

/** One file contributing bands to a raster tile source. */
export interface CogTileFileOptions {
    /** HTTP(S) or root-relative URL of the GeoTIFF. */
    url: string;
    /** Overrides the CRS declared in the GeoTIFF. */
    crs?: string;
    /** Zero-based sample indices to expose, in output order. Defaults to all samples. */
    bands?: readonly number[];
    /** Display range per exposed band. A null entry uses the file metadata or the data type's default. */
    ranges?: readonly (Range | null)[];
    /** Override the file's no-data sample. Null means only non-finite values are no data. */
    noData?: number | null;
    /** Extra HTTP headers sent with each range request. */
    headers?: HeadersInit;
}

/** Cloud Optimized GeoTIFF files composed as one tiled raster with concatenated bands. */
export interface CogTileSourceOptions extends Omit<CustomTileSource, 'loadTile' | 'loadRawTile' | 'identify' | 'theme'> {
    /** The files, in band order. Their selected bands are concatenated. */
    files: readonly CogTileFileOptions[];
    /** Zero-based grayscale or RGB channels from the concatenated bands. */
    colorBands?: readonly [number] | readonly [number, number, number];
    /** Cancels the initial metadata requests when the source is no longer needed. */
    signal?: AbortSignal;
}

/** One resolution level of a file. Pixel sizes are positive, in the file's CRS units. */
interface CogOverview {
    image: CogImage;
    pixelX: number;
    pixelY: number;
}

/** An opened file and the metadata needed to read tiles from it. */
interface CogFile {
    crs: string;
    /** Grid extent in the file's CRS. */
    bounds: Bounds;
    /** Extent in WGS 84 and Web Mercator; geographic files may have two pieces. */
    footprints: readonly GeographicRasterFootprint[];
    fromMercator: ReturnType<typeof createCoordinateTransform> | null;
    fromLonLat: ReturnType<typeof createCoordinateTransform> | null;
    /** Upper-left corner of the grid in the file's CRS. */
    origin: readonly [number, number];
    /** Selected sample indices. */
    bands: number[];
    ranges: readonly Range[];
    base: CogOverview;
    /** All levels including `base`, coarsest first. */
    overviews: readonly CogOverview[];
    noData: number | null;
    cache: TileReadCache<string, TypedArray[]>;
    warnedAboutOverviews: boolean;
}

/**
 * Opens each file once. Subsequent XYZ requests read the relevant overview and internal tile ranges.
 *
 * Without `colorBands`, the image shows band 0 as grayscale when there are
 * fewer than three bands, and bands 0-2 as RGB otherwise. Without `bounds`,
 * the source bounds are the union of the files' WGS 84 footprints.
 *
 * @param options Files, display bands and common tile source options.
 * @returns A custom tile source whose tiles include raw band samples.
 * @throws When the build excludes advanced tile sources, no file is given,
 * `options.signal` aborts, a file cannot be opened or is not a north-up grid
 * with a known CRS, band or range options are invalid, or `colorBands` does
 * not name one or three existing bands.
 */
export async function createCogTileSource(options: CogTileSourceOptions): Promise<CustomTileSource> {
    if (!ADVANCED_TILE_SOURCES) throw new Error('Cloud Optimized GeoTIFF sources require the ESM or CJS build.');
    if (!options.files.length) throw new Error('A COG tile source requires at least one GeoTIFF URL.');
    options.signal?.throwIfAborted();
    const { fromUrl } = await import('geotiff');
    const files = await Promise.all(options.files.map(file => openCog(file, fromUrl, options.signal)));
    options.signal?.throwIfAborted();
    const ranges = files.flatMap(file => file.ranges);
    const display = options.colorBands ?? (ranges.length < 3 ? [0] as const : [0, 1, 2] as const);
    if (![1, 3].includes(display.length) || display.some(band => !Number.isInteger(band) || band < 0 || band >= ranges.length)) {
        throw new Error('COG color bands must name one grayscale band or three RGB bands from the selected files.');
    }
    const size = options.tileSize ?? 256;
    const loadRawTile: NonNullable<CustomTileSource['loadRawTile']> = async (z, x, y, signal) => {
        signal.throwIfAborted();
        const bounds = mercatorTileBounds({ z, x, y });
        const bands = (await Promise.all(files.map(file => readCogBands(file, bounds, size, signal)))).flat();
        signal.throwIfAborted();
        if (!bands.some(band => band.some(Number.isFinite))) return null;
        return { width: size, height: size, crs: 'EPSG:3857', bounds, bands };
    };
    const source: CustomTileSource = {
        attribution: options.attribution,
        bounds: options.bounds ?? unionGeographicRasterBounds(files.flatMap(file => file.footprints.map(part => part.bounds))),
        minZoom: options.minZoom, maxZoom: options.maxZoom, tileSize: size,
        loadRawTile,
        async loadTile(z, x, y, signal) {
            const raw = await loadRawTile(z, x, y, signal);
            if (!raw) return null;
            const image = await createImageBitmap(rasterTileImageData(raw.bands, ranges, display, size));
            if (signal.aborted) {
                image.close();
                signal.throwIfAborted();
            }
            return { image, raw };
        },
        async identify(longitude, latitude, signal) {
            signal.throwIfAborted();
            const values = await Promise.all(files.map(file => identifyCogFile(file, longitude, latitude, signal)));
            signal.throwIfAborted();
            if (!values.some(value => value !== null)) return null;
            return values.flatMap((value, file) => value ?? files[file]!.bands.map(() => null));
        },
    };
    resolveRasterTileSource(source);
    return source;
}

/** Reads a file's header, grid, selected bands, ranges and usable overviews. */
async function openCog(
    file: CogTileFileOptions, fromUrl: typeof import('geotiff').fromUrl, signal?: AbortSignal,
): Promise<CogFile> {
    if (!/^(?:https?:\/\/|\/(?!\/))/i.test(file.url)) {
        throw new Error('A COG file needs an HTTP, HTTPS, or root-relative URL.');
    }
    const headers = file.headers === undefined ? undefined : Object.fromEntries(new Headers(file.headers));
    const tiff = await fromUrl(file.url, { headers, allowFullFile: false }, signal);
    const base = await tiff.getImage();
    const geoKeys = base.getGeoKeys();
    const code = geoKeys?.ProjectedCSTypeGeoKey ?? geoKeys?.GeographicTypeGeoKey;
    const crs = file.crs ?? (typeof code === 'number' && code > 0 && code < 32767 ? `EPSG:${code}` : undefined);
    if (!crs) throw new Error('A COG must declare a standard CRS or provide a CRS override.');
    const matrix = base.getFileDirectory().getValue('ModelTransformation');
    if (matrix && (matrix[1] !== 0 || matrix[4] !== 0)) {
        throw new Error('Rotated and sheared GeoTIFF grids cannot be used as COG tile sources.');
    }
    const [tieX, tieY] = base.getOrigin();
    const [pixelX, pixelY] = base.getResolution();
    // PixelIsPoint ties the origin to the first pixel's center; shift it to the corner.
    const pixelIsPoint = geoKeys?.GTRasterTypeGeoKey === 2;
    const originX = pixelIsPoint ? tieX - pixelX / 2 : tieX;
    const originY = pixelIsPoint ? tieY - pixelY / 2 : tieY;
    if (!(pixelX > 0 && pixelY < 0) || !Number.isFinite(originX + originY + pixelX + pixelY)) {
        throw new Error('A COG tile source requires a north-up raster grid with a finite extent.');
    }
    const bounds: Bounds = [originX, originY + pixelY * base.getHeight(), originX + pixelX * base.getWidth(), originY];
    const footprints = crs === 'EPSG:4326' ? geographicRasterFootprints(bounds) : [{
        bounds: reprojectBounds(bounds, crs, 'EPSG:4326'),
        mercator: crs === 'EPSG:3857' ? bounds : reprojectBounds(bounds, crs, 'EPSG:3857'),
        longitudeOffset: 0,
    }];
    const bands = file.bands ? [...file.bands] : Array.from({ length: base.getSamplesPerPixel() }, (_, index) => index);
    if (!bands.length || bands.some(band => !Number.isInteger(band) || band < 0 || band >= base.getSamplesPerPixel())) {
        throw new Error('COG band indices must refer to samples in the file.');
    }
    if (file.ranges && file.ranges.length !== bands.length) throw new Error('Provide one COG range per selected band.');
    const ranges = await Promise.all(bands.map((band, index) => cogRange(base, band, file.ranges?.[index])));
    const fullResolution: CogOverview = { image: base, pixelX, pixelY: -pixelY };
    const overviews: CogOverview[] = [fullResolution];
    const count = await tiff.getImageCount();
    for (let index = 1; index < count; index++) {
        signal?.throwIfAborted();
        const image = await tiff.getImage(index);
        const directory = image.getFileDirectory();
        const flags = directory.getValue('NewSubfileType') ?? 0;
        // Keep reduced-resolution images only; skip masks (bit 4).
        if ((flags & 4) !== 0 || (!(flags & 1) && directory.getValue('SubfileType') !== 2)) continue;
        if (image.getSamplesPerPixel() !== base.getSamplesPerPixel()) continue;
        const [x, y] = image.getResolution(base);
        if (x > 0 && y < 0 && Number.isFinite(x - y)) overviews.push({ image, pixelX: x, pixelY: -y });
    }
    overviews.sort((a, b) => b.pixelX * b.pixelY - a.pixelX * a.pixelY);
    return {
        crs, bounds, footprints, origin: [originX, originY], bands, ranges, overviews, base: fullResolution,
        noData: file.noData === undefined ? base.getGDALNoData() : file.noData,
        fromMercator: crs === 'EPSG:3857' ? null : createCoordinateTransform('EPSG:3857', crs),
        fromLonLat: crs === 'EPSG:4326' ? null : createCoordinateTransform('EPSG:4326', crs),
        cache: new TileReadCache(bands => bands.reduce((sum, band) => sum + band.byteLength, 0), BLOCK_CACHE_BYTES, 256),
        warnedAboutOverviews: false,
    };
}

/** Display range from the override, then GDAL statistics, then the sample data type. */
async function cogRange(image: CogImage, sample: number, override?: Range | null): Promise<Range> {
    if (override) {
        if (!override.every(Number.isFinite) || override[1] <= override[0]) throw new Error('COG band ranges must be finite and increasing.');
        return override;
    }
    const metadata = await image.getGDALMetadata(sample);
    const minimum = Number(metadata?.STATISTICS_MINIMUM);
    const maximum = Number(metadata?.STATISTICS_MAXIMUM);
    if (Number.isFinite(minimum) && Number.isFinite(maximum) && minimum < maximum) return [minimum, maximum];
    const bits = image.getBitsPerSample(sample);
    switch (image.getSampleFormat(sample)) {
        case 1: return [0, 2 ** bits - 1];
        case 2: return [-(2 ** (bits - 1)), 2 ** (bits - 1) - 1];
        default: return [0, 1];
    }
}

/** A sample value, or null when it is not finite or equals the no-data value. */
function sourceValue(values: TypedArray, index: number, noData: number | null): number | null {
    const value = values[index]!;
    // Float32 samples hold the no-data value rounded to float32.
    const missing = noData !== null && values instanceof Float32Array ? Math.fround(noData) : noData;
    return Number.isFinite(value) && value !== missing ? value : null;
}

/** Reads one full-resolution pixel of a file, or null outside its grid. */
async function identifyCogFile(file: CogFile, longitude: number, latitude: number, signal: AbortSignal): Promise<(number | null)[] | null> {
    if (!Number.isFinite(longitude + latitude)) return null;
    const contains = (lon: number) => file.footprints.find(({ bounds: [west, south, east, north] }) =>
        lon >= west && lon <= east && latitude >= south && latitude <= north);
    let footprint = contains(longitude);
    // -180 and 180 are the same meridian; try the other spelling.
    if (!footprint && file.crs === 'EPSG:4326' && Math.abs(longitude) === 180) {
        longitude = -longitude;
        footprint = contains(longitude);
    }
    if (!footprint) return null;
    const [x, y] = file.fromLonLat ? file.fromLonLat([longitude, latitude]) : [longitude + footprint.longitudeOffset, latitude];
    const [originX, originY] = file.origin;
    const { image, pixelX, pixelY } = file.base;
    const column = Math.floor((x - originX) / pixelX);
    const row = Math.floor((originY - y) / pixelY);
    if (column < 0 || column >= image.getWidth() || row < 0 || row >= image.getHeight()) return null;
    const pixels = await image.readRasters({ window: [column, row, column + 1, row + 1], samples: file.bands, interleave: false, signal });
    return pixels.map(band => sourceValue(band, 0, file.noData));
}

/** Resamples a file's selected bands into one tile; pixels outside the file are NaN. */
async function readCogBands(file: CogFile, tile: Bounds, size: number, signal: AbortSignal): Promise<Float32Array[]> {
    const output = file.bands.map(() => new Float32Array(size * size).fill(NaN));
    for (const { mercator, longitudeOffset } of file.footprints) {
        const overlap = intersectRasterBounds(tile, mercator);
        if (overlap) await readCogWindow(file, tile, size, overlap, longitudeOffset, output, signal);
    }
    return output;
}

/**
 * Fills the tile pixels inside `overlap` (Web Mercator) from one footprint of a file.
 * Tile pixels are grouped by TIFF block. A bounded per-file cache reuses decoded
 * blocks between tile requests and holds only small windows for very large TIFF strips.
 */
async function readCogWindow(
    file: CogFile, tile: Bounds, size: number, overlap: Bounds, longitudeOffset: number, output: Float32Array[], signal: AbortSignal,
): Promise<void> {
    const bounds = file.fromMercator ? reprojectBounds(overlap, 'EPSG:3857', file.crs) : overlap;
    const projected = [bounds[0] + longitudeOffset, bounds[1], bounds[2] + longitudeOffset, bounds[3]] as const;
    const clipped = intersectRasterBounds(projected, file.bounds);
    if (!clipped) return;

    // Approximate the tile's pixel size in source units from the overlap's projected extent.
    const tilePixelX = (tile[2] - tile[0]) / size, tilePixelY = (tile[3] - tile[1]) / size;
    const resolutionX = (projected[2] - projected[0]) / (overlap[2] - overlap[0]) * tilePixelX;
    const resolutionY = (projected[3] - projected[1]) / (overlap[3] - overlap[1]) * tilePixelY;
    const overview = file.overviews.find(level => level.pixelX <= resolutionX * OVERVIEW_TOLERANCE
        && level.pixelY <= resolutionY * OVERVIEW_TOLERANCE) ?? file.base;
    const [originX, originY] = file.origin;
    const { image, pixelX, pixelY } = overview;
    const x0 = Math.max(0, Math.floor((clipped[0] - originX) / pixelX));
    const y0 = Math.max(0, Math.floor((originY - clipped[3]) / pixelY));
    const x1 = Math.min(image.getWidth(), Math.ceil((clipped[2] - originX) / pixelX));
    const y1 = Math.min(image.getHeight(), Math.ceil((originY - clipped[1]) / pixelY));
    if (x0 >= x1 || y0 >= y1) return;
    const blockWidth = image.getTileWidth(), blockHeight = image.getTileHeight();
    const readWholeBlock = blockWidth <= MAX_WINDOW_SCALE * size && blockHeight <= MAX_WINDOW_SCALE * size
        && 8 * blockWidth * blockHeight * file.bands.length <= BLOCK_CACHE_BYTES / MAX_PARALLEL_BLOCKS;
    const grid = rasterPixelGrid(tile, size, size, file.fromMercator, file.crs === 'EPSG:4326' || file.crs === 'EPSG:3395');
    const overviewIndex = file.overviews.indexOf(overview);
    const blocks = new Map<string, { window: PixelWindow; pixels: Array<readonly [column: number, row: number, output: number]> }>();
    for (let row = 0; row < size; row++) {
        const my = grid.y(row);
        if (my < overlap[1] || my >= overlap[3]) continue;
        for (let col = 0; col < size; col++) {
            const mx = grid.x(col);
            if (mx < overlap[0] || mx >= overlap[2]) continue;
            const [sx, sy] = grid.project(col, row);
            const px = Math.floor((sx + longitudeOffset - originX) / pixelX);
            const py = Math.floor((originY - sy) / pixelY);
            if (px < x0 || px >= x1 || py < y0 || py >= y1) continue;
            const left = Math.floor(px / blockWidth) * blockWidth;
            const top = Math.floor(py / blockHeight) * blockHeight;
            const key = `${left}/${top}`;
            const block = blocks.get(key);
            if (block) block.pixels.push([px, py, row * size + col]);
            else {
                const window: PixelWindow = readWholeBlock
                    ? [left, top, Math.min(left + blockWidth, image.getWidth()), Math.min(top + blockHeight, image.getHeight())]
                    : [px, py, px + 1, py + 1];
                blocks.set(key, { window, pixels: [[px, py, row * size + col]] });
            }
        }
    }
    if (blocks.size > EXPENSIVE_TILE_BLOCK_COUNT && !file.warnedAboutOverviews) {
        file.warnedAboutOverviews = true;
        console.warn(`A COG tile needs ${blocks.size} source blocks at its selected resolution. Add coarser overviews to reduce low-zoom reads.`);
    }
    // Workers share one iterator, so at most MAX_PARALLEL_BLOCKS reads run at once.
    const pending = blocks.values();
    const readBlocks = async () => {
        for (const { window, pixels } of pending) {
            signal.throwIfAborted();
            if (!readWholeBlock) {
                for (const [px, py] of pixels) {
                    window[0] = Math.min(window[0], px);
                    window[1] = Math.min(window[1], py);
                    window[2] = Math.max(window[2], px + 1);
                    window[3] = Math.max(window[3], py + 1);
                }
            }
            const samples = await file.cache.read(`${overviewIndex}:${window.join(',')}`, signal,
                requestSignal => image.readRasters({ window, samples: file.bands, interleave: false, signal: requestSignal }));
            signal.throwIfAborted();
            const [left, top, right] = window;
            for (const [px, py, target] of pixels) {
                const offset = (py - top) * (right - left) + px - left;
                for (let band = 0; band < samples.length; band++) {
                    output[band]![target] = sourceValue(samples[band]!, offset, file.noData) ?? NaN;
                }
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(MAX_PARALLEL_BLOCKS, blocks.size) }, readBlocks));
}

