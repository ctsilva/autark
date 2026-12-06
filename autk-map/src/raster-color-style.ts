/**
 * @module RasterColorStyle
 * Compiles a raster color style into a WGSL fragment shader.
 *
 * A `RasterColorStyle` combines tile bands with a small arithmetic expression
 * and maps the result through an explicit color map. `TileLayer` compiles the
 * style once with `compileRasterColorStyle`: the expression becomes WGSL code
 * spliced into `shaders/raster-bands.frag.wgsl`, and the color stops become a
 * float array for a storage buffer. Only fixed operators and validated float32
 * literals reach the shader text. For each loaded tile with raw samples,
 * `rasterBandsForGpu` resamples the bands the expression uses onto the tile's
 * Web Mercator pixel grid for upload as a texture array.
 */

import { ColorMap, createCoordinateTransform } from '@urban-toolkit/autk-core';
import type { ColorHEX, ExplicitColorMap } from '@urban-toolkit/autk-core';

import type { LocatedTileSamples } from './raster-tile-samples';
import rawFragment from './shaders/raster-bands.frag.wgsl';
import { tileMercatorBounds } from './tile-index';
import type { TileIndex } from './tile-index';
import { TileLoadError } from './tile-loader';
import { rasterPixelGrid } from './tiled-raster-utils';

type Binary = '+' | '-' | '*' | '/' | 'min' | 'max' | 'pow';
type Unary = 'abs' | 'sqrt' | 'neg';

/**
 * Arithmetic over zero-based band indices and finite constants.
 * Division by zero, square roots of negatives and undefined powers produce NaN,
 * and a non-finite result is drawn with the color map's fallback color.
 */
export type RasterBandExpression = number | readonly ['band', number]
    | readonly [Binary, RasterBandExpression, RasterBandExpression] | readonly [Unary, RasterBandExpression];

/** Colors raw tile bands on the GPU. Tiles that supply only an image use that image. */
export interface RasterColorStyle {
    /** Value computed per pixel from the tile's bands. */
    expression: RasterBandExpression;
    /** Stops that map the value to a color. Values with no data use its fallback, or transparent. */
    colorMap: ExplicitColorMap;
    /** Gamma applied to the position within the stop range. Defaults to 1. */
    gamma?: number;
    /** Texture sampling before evaluating band math. Defaults to nearest. */
    sampling?: 'nearest' | 'linear';
}

/** A compiled raster color style. */
export interface RasterColorProgram {
    /** Complete WGSL fragment shader source. */
    shader: string;
    /** Source band indices, in texture layer order. `[0]` when the expression uses no band. */
    bands: readonly number[];
    /** Eight floats per stop: value, three padding floats, then RGBA. */
    stops: Float32Array<ArrayBuffer>;
}

/**
 * Compiles only a fixed set of expression operators and finite WGSL literals.
 *
 * @param style The style to compile.
 * @returns The shader, the bands it reads and the packed color stops.
 * @throws When the color map is invalid, its stop values are not strictly
 * increasing in float32, gamma is not a finite positive value, sampling is not
 * `nearest` or `linear`, or the expression is malformed, uses an unknown
 * operator or a non-finite constant, or has more than 128 terms.
 */
export function compileRasterColorStyle(style: RasterColorStyle): RasterColorProgram {
    const { colorMap, gamma = 1, sampling = 'nearest' } = style;
    ColorMap.validateExplicitStops(colorMap);
    const inverseGamma = Math.fround(1 / gamma);
    if (!(gamma > 0) || !(inverseGamma > 0) || !Number.isFinite(inverseGamma)) {
        throw new Error('Raster gamma must be a finite positive value.');
    }
    if (sampling !== 'nearest' && sampling !== 'linear') throw new Error('Raster sampling must be nearest or linear.');
    const stops = new Float32Array(colorMap.stops.length * 8);
    colorMap.stops.forEach(({ value, color }, i) => {
        const converted = Math.fround(value);
        if (!Number.isFinite(converted) || (i > 0 && converted <= stops[(i - 1) * 8]!)) {
            throw new Error('Raster color stops must remain strictly increasing in float32.');
        }
        stops[i * 8] = converted;
        stops.set(rgba(color), i * 8 + 4);
    });
    if (!Number.isFinite(Math.fround(stops[stops.length - 8]! - stops[0]!))) {
        throw new Error('The raster color stop range exceeds float32.');
    }

    // Each distinct band index gets one texture layer, in order of first use.
    const bands: number[] = [];
    let nodeCount = 0;
    const compile = (node: RasterBandExpression): string => {
        if (++nodeCount > 128) throw new Error('Raster band expressions are limited to 128 terms.');
        if (typeof node === 'number') return `literal(${floatLiteral(node)})`;
        if (!Array.isArray(node)) throw new Error('Invalid raster band expression.');
        switch (node[0]) {
            case 'band': {
                const index = node[1];
                if (node.length !== 2 || !Number.isSafeInteger(index) || index < 0) {
                    throw new Error('Raster band indices must be zero-based integers.');
                }
                let slot = bands.indexOf(index);
                if (slot < 0) { slot = bands.length; bands.push(index); }
                return `sample${slot}`;
            }
            case '+': case '-': case '*':
                if (node.length === 3) return `(${compile(node[1])} ${node[0]} ${compile(node[2])})`;
                break;
            case '/':
                if (node.length === 3) return `divide(${compile(node[1])}, ${compile(node[2])})`;
                break;
            case 'min': case 'max':
                if (node.length === 3) return `${node[0]}(${compile(node[1])}, ${compile(node[2])})`;
                break;
            case 'pow':
                if (node.length === 3) return `power(${compile(node[1])}, ${compile(node[2])})`;
                break;
            case 'abs':
                if (node.length === 2) return `abs(${compile(node[1])})`;
                break;
            case 'sqrt':
                if (node.length === 2) return `squareRoot(${compile(node[1])})`;
                break;
            case 'neg':
                if (node.length === 2) return `(-${compile(node[1])})`;
                break;
        }
        throw new Error('Raster band expression contains an unsupported operator or missing operand.');
    };
    const expression = compile(style.expression);
    const reads = bands.map((_, i) => `let sample${i} = bandSample(uv, ${i});\nif !finite(sample${i}) { return invalid(); }`);
    const shader = rawFragment
        .replace('__BAND_EXPRESSION__', `${reads.join('\n')}\nreturn ${expression};`)
        .replace('__LINEAR_SAMPLING__', String(sampling === 'linear'))
        .replace('__LINEAR_COLORS__', String(colorMap.interpolation === 'linear'))
        .replace('__INVERSE_GAMMA__', floatLiteral(inverseGamma))
        .replace('__FALLBACK_COLOR__', `vec4f(${rgba(colorMap.fallback ?? '#0000').map(floatLiteral).join(', ')})`);
    return { shader, bands: bands.length ? bands : [0], stops };
}

/** Color as RGBA floats in [0, 1]. */
function rgba(hex: ColorHEX): number[] {
    const { r, g, b, alpha } = ColorMap.hexToRgba(hex);
    return [r / 255, g / 255, b / 255, alpha];
}

/** WGSL `f32` literal for a number rounded to float32. */
function floatLiteral(input: number): string {
    const value = Math.fround(input);
    if (!Number.isFinite(value)) throw new Error('Raster expression constants must be finite float32 numbers.');
    return `${value}`.includes('e') ? `${value}f` : `${value}${Number.isInteger(value) ? '.0' : ''}f`;
}

/**
 * Aligns only the bands used by the shader to the tile's Web Mercator texture coordinates.
 *
 * Samples already on the tile's Web Mercator grid are reused; others are
 * resampled to the nearest source pixel at the same width and height. No-data
 * values become NaN.
 *
 * @param tile The tile.
 * @param raw Located samples of the tile.
 * @param indices Band indices from {@link RasterColorProgram.bands}.
 * @returns One band per index, `raw.width * raw.height` each.
 * @throws {TileLoadError} A permanent error when an index is not a band of the tile.
 */
export function rasterBandsForGpu(tile: TileIndex, raw: LocatedTileSamples, indices: readonly number[]): readonly Float32Array[] {
    if (indices.some(index => index >= raw.bands.length)) {
        throw new TileLoadError('Raster style refers to a band missing from the tile.', { permanent: true });
    }
    const bounds = tileMercatorBounds(tile);
    const [minX, minY, maxX, maxY] = raw.bounds;
    const { width, height } = raw;
    const sentinel = (index: number) => {
        const noData = typeof raw.noData === 'number' ? raw.noData : raw.noData?.[index];
        return typeof noData === 'number' ? Math.fround(noData) : undefined;
    };
    const sourceBands = indices.map(index => raw.bands[index]!);
    const missing = indices.map(sentinel);
    if (raw.crs === 'EPSG:3857' && minX === bounds.minX && minY === bounds.minY && maxX === bounds.maxX && maxY === bounds.maxY) {
        return sourceBands.map((band, index) => missing[index] === undefined ? band
            : Float32Array.from(band, value => value === missing[index] ? NaN : value));
    }

    const transform = raw.crs === 'EPSG:3857' ? null : createCoordinateTransform('EPSG:3857', raw.crs);
    const grid = rasterPixelGrid([bounds.minX, bounds.minY, bounds.maxX, bounds.maxY], width, height,
        transform, raw.crs === 'EPSG:4326' || raw.crs === 'EPSG:3395');
    const bands = indices.map(() => new Float32Array(width * height).fill(NaN));
    for (let row = 0; row < height; row++) {
        for (let column = 0; column < width; column++) {
            const [sourceX, sourceY] = grid.project(column, row);
            const i = Math.floor((sourceX - minX) / (maxX - minX) * width);
            const j = Math.floor((maxY - sourceY) / (maxY - minY) * height);
            if (i < 0 || j < 0 || i >= width || j >= height) continue;
            for (let band = 0; band < bands.length; band++) {
                const value = sourceBands[band]![j * width + i]!;
                if (value !== missing[band]) bands[band]![row * width + column] = value;
            }
        }
    }
    return bands;
}
