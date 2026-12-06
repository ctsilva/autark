import { describe, expect, it } from 'vitest';
import type { FeatureCollection } from 'geojson';
import { resolveFeatureStyles } from '../src/feature-style';

const collection: FeatureCollection = {
    type: 'FeatureCollection', features: [-2, 5, 10, 30, null].map(value => ({
        type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] }, properties: { value, nested: { value } },
    })),
};

describe('feature styles from numerical scales', () => {
    it('resolves clamped domain/range and stop scales with missing-value fallbacks', () => {
        const styled = resolveFeatureStyles(collection, {
            pointSize: { property: 'properties.nested.value', domain: [0, 20], range: [4, 12], fallback: 2 },
            borderWidth: { property: 'nested.value', domain: [0, 20], range: [4, 12], fallback: 2 },
            polylinesWidth: { property: 'value', stops: [{ value: 0, output: 0 }, { value: 10, output: 6 }, { value: 20, output: 10 }] },
            opacity: { property: 'value', domain: [0, 10], range: [1, 0] },
        });
        expect(Array.from(styled.pointSize!)).toEqual([4, 6, 8, 12, 2]);
        expect(Array.from(styled.borderWidth!)).toEqual([4, 6, 8, 12, 2]);
        expect(Array.from(styled.polylinesWidth!)).toEqual([0, 3, 6, 10, NaN]);
        expect(Array.from(styled.opacity!)).toEqual([1, 0.5, 0, 0, NaN]);
    });

    it('maps stroke and fill colors independently', () => {
        const styled = resolveFeatureStyles(collection, {
            color: { property: 'value', colorMap: { stops: [{ value: 0, color: '#f00' }], interpolation: 'step' } },
            strokeColor: { property: 'value', colorMap: {
                stops: [{ value: 0, color: '#00f' }, { value: 10, color: '#0f0' }], interpolation: 'step', fallback: '#0000',
            } },
        });
        expect(styled.color?.[2]).toEqual({ r: 255, g: 0, b: 0, alpha: 1 });
        expect(styled.strokeColor?.[2]).toEqual({ r: 0, g: 255, b: 0, alpha: 1 });
        expect(styled.color?.[4]).toBeUndefined();
        expect(styled.strokeColor?.[4]).toEqual({ r: 0, g: 0, b: 0, alpha: 0 });
    });

    it('uses the native thematic coercion for decimal text in both scalar and color scales', () => {
        const csv: FeatureCollection = {
            type: 'FeatureCollection', features: ['12.5', ' 12.5 ', '', null, true, 'unknown'].map(value => ({
                type: 'Feature', geometry: { type: 'Point', coordinates: [0, 0] }, properties: { value },
            })),
        };
        const styled = resolveFeatureStyles(csv, {
            pointSize: { property: 'value', domain: [0, 25], range: [0, 10], fallback: 2 },
            color: { property: 'value', colorMap: {
                stops: [{ value: 0, color: '#000' }, { value: 25, color: '#fff' }], interpolation: 'linear', fallback: '#f00',
            } },
        });
        expect(Array.from(styled.pointSize!)).toEqual([5, 5, 2, 2, 2, 2]);
        expect(styled.color?.map(color => [color?.r, color?.g, color?.b])).toEqual([
            [127.5, 127.5, 127.5], [127.5, 127.5, 127.5], [255, 0, 0], [255, 0, 0], [255, 0, 0], [255, 0, 0],
        ]);
    });
});
