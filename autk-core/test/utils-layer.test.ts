import { describe, expect, it } from 'vitest';

import { isLayerType } from '../src/utils-layer';
import { LAYER_TYPE_VALUES } from '../src/types-layer';

describe('isLayerType', () => {
    it('accepts every LayerType value, including background', () => {
        for (const value of LAYER_TYPE_VALUES) expect(isLayerType(value)).toBe(true);
        expect(isLayerType('background')).toBe(true);
    });

    it('rejects other strings', () => {
        expect(isLayerType('vector-tiles')).toBe(false);
        expect(isLayerType('')).toBe(false);
    });
});
