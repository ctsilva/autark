import { ColorMap, createCoordinateTransform } from '@urban-toolkit/autk-core';
import type { ColorHEX, ExplicitColorMap } from '@urban-toolkit/autk-core';

import type { LocatedTileSamples } from './raster-tile-samples';
import rawFragment from './shaders/raster-bands.frag.wgsl';
import { tileMercatorBounds } from './tile-index';
import type { TileIndex } from './tile-index';
import { TileLoadError } from './tile-loader';

type Binary = '+' | '-' | '*' | '/' | 'min' | 'max' | 'pow';
type Unary = 'abs' | 'sqrt' | 'neg';

/** Arithmetic over zero-based band indices and finite constants. */
export type RasterBandExpression = number | readonly ['band', number]
    | readonly [Binary, RasterBandExpression, RasterBandExpression] | readonly [Unary, RasterBandExpression];

/** Colors raw tile bands on the GPU. Tiles that supply only an image use that image. */
export interface RasterColorStyle {
    expression: RasterBandExpression;
    colorMap: ExplicitColorMap;
    /** Gamma applied to the position within the stop range. Defaults to 1. */
    gamma?: number;
    /** Texture sampling before evaluating band math. Defaults to nearest. */
    sampling?: 'nearest' | 'linear';
}

export interface RasterColorProgram {
    shader: string;
    bands: readonly number[];
    stops: Float32Array<ArrayBuffer>;
}

/** Compiles only a fixed set of expression operators and finite WGSL literals. */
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

function rgba(hex: ColorHEX): number[] {
    const { r, g, b, alpha } = ColorMap.hexToRgba(hex);
    return [r / 255, g / 255, b / 255, alpha];
}

function floatLiteral(input: number): string {
    const value = Math.fround(input);
    if (!Number.isFinite(value)) throw new Error('Raster expression constants must be finite float32 numbers.');
    return `${value}`.includes('e') ? `${value}f` : `${value}${Number.isInteger(value) ? '.0' : ''}f`;
}

/** Aligns only the bands used by the shader to the tile's Web Mercator texture coordinates. */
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
    const bands = indices.map(() => new Float32Array(width * height).fill(NaN));
    for (let row = 0; row < height; row++) {
        const y = bounds.maxY - (row + 0.5) * (bounds.maxY - bounds.minY) / height;
        for (let column = 0; column < width; column++) {
            const x = bounds.minX + (column + 0.5) * (bounds.maxX - bounds.minX) / width;
            const [sourceX, sourceY] = transform ? transform([x, y]) : [x, y];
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
