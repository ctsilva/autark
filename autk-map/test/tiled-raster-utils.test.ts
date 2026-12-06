import { describe, expect, it } from 'vitest';

import {
    chooseResolutionLevel, createRawRasterTileSource, forEachTilePixel, integerRasterRange, rasterPixelGrid,
    readWithLimit, resolveDisplayBands, tilePixelSizeInSource,
} from '../src/tiled-raster-utils';

describe('tiled raster helpers', () => {
    it('defaults display bands to grayscale or RGB and rejects bad choices', () => {
        expect(resolveDisplayBands(undefined, 2, 'bad')).toEqual([0]);
        expect(resolveDisplayBands(undefined, 4, 'bad')).toEqual([0, 1, 2]);
        expect(resolveDisplayBands([3], 4, 'bad')).toEqual([3]);
        expect(() => resolveDisplayBands([0, 1], 4, 'bad')).toThrow('bad');
        expect(() => resolveDisplayBands([4], 4, 'bad')).toThrow('bad');
    });

    it('gives integer types their full range', () => {
        expect(integerRasterRange(8, false)).toEqual([0, 255]);
        expect(integerRasterRange(16, true)).toEqual([-32768, 32767]);
    });

    it('chooses the coarsest level at least as fine as the tile', () => {
        const levels = [{ size: 8 }, { size: 4 }, { size: 2 }, { size: 1 }];
        const pick = (target: number) => chooseResolutionLevel(levels, level => [level.size, level.size], [target, target], levels[3]!).size;
        expect(pick(5)).toBe(4);
        expect(pick(4)).toBe(4);
        expect(pick(0.5)).toBe(1);
    });

    it('measures a Web Mercator tile pixel in the same CRS exactly', () => {
        const tile = [0, 0, 256, 512] as const;
        expect(tilePixelSizeInSource(tile, 256, [0, 0, 128, 128], 'EPSG:3857')).toEqual([1, 2]);
    });

    it('visits only the tile pixels inside the overlap, in row-major order', () => {
        const grid = rasterPixelGrid([0, 0, 4, 4], 4, 4);
        const visited: number[] = [];
        forEachTilePixel(grid, 4, [2, 2, 4, 4], index => visited.push(index));
        expect(visited).toEqual([2, 3, 6, 7]);
    });

    it('keeps at most the given number of reads in flight', async () => {
        let active = 0, peak = 0;
        const done: number[] = [];
        await readWithLimit([1, 2, 3, 4, 5, 6, 7], 3, async (item) => {
            peak = Math.max(peak, ++active);
            await new Promise(resolve => setTimeout(resolve, item % 3));
            active--;
            done.push(item);
        });
        expect(peak).toBe(3);
        expect(done.sort()).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });

    it('passes the sampling option through to the tile source', () => {
        const source = createRawRasterTileSource({
            attribution: 'Test', bounds: [-10, -10, 10, 10], size: 16, ranges: [[0, 1]], display: [0],
            sampling: 'nearest', loadRawTile: async () => null,
        });
        expect(source.sampling).toBe('nearest');
        expect(source.tileSize).toBe(16);
    });
});
