/**
 * @module FeatureStyle
 * Per-feature sizes, opacities and colors read from feature properties.
 *
 * `resolveFeatureStyles` turns a set of scales (property name plus a numeric
 * or explicit color mapping) into one value per source feature, which a layer
 * stores in `renderInfo.featureStyle`. The arrays are indexed by feature, not by
 * vertex; `VertexFeatureStyle` later expands them to per-vertex GPU data. A
 * feature with no value (`NaN` or `undefined`) keeps the layer's own style.
 * The module also provides `featureProperty`, the property lookup shared with
 * the label overlay.
 */

import { ColorMap, isNumericLike, valueAtPath } from '@urban-toolkit/autk-core';
import type { ExplicitColorMap } from '@urban-toolkit/autk-core';
import type { Feature, FeatureCollection, Geometry } from 'geojson';
import type { LayerFeatureStyle } from './types-layers';

/** Linear mapping from `domain[0]..domain[1]` onto `range[0]..range[1]`, clamped at both ends. */
type ScalarEndpoints = { domain: readonly [number, number]; range: readonly [number, number] };
/** Piecewise-linear mapping through increasing `value` stops, clamped at the first and last stop. */
type ScalarStops = { stops: readonly { value: number; output: number }[] };

/** Numerical scale reading a property into a size or an opacity. */
export type FeatureScalarScale = (ScalarEndpoints | ScalarStops) & {
    /** Property to read, as accepted by {@link featureProperty}. */
    property: string;
    /** Source features with missing values inherit the layer's style when omitted. */
    fallback?: number;
};

/** Explicit color scale reading a property into an RGBA symbol. */
export interface FeatureColorScale {
    /** Property to read, as accepted by {@link featureProperty}. */
    property: string;
    /** Stops, interpolation and fallback color. Non-numeric values get the fallback. */
    colorMap: ExplicitColorMap;
}

/** Independent scalar and color mappings for a collection's features. */
export interface LayerFeatureScales {
    /** Point radius. */
    pointSize?: FeatureScalarScale;
    /** Width of the outline around points. */
    pointStrokeWidth?: FeatureScalarScale;
    /** Line width. */
    polylinesWidth?: FeatureScalarScale;
    /** Polygon border width. */
    borderWidth?: FeatureScalarScale;
    /** Feature opacity, clamped to 0..1 when drawn. */
    opacity?: FeatureScalarScale;
    /** Fill color. */
    color?: FeatureColorScale;
    /** Outline color for points and polygon borders. */
    strokeColor?: FeatureColorScale;
}

/**
 * Reads a literal property key, a nested property path, or a full GeoJSON feature path.
 * A key that exists literally in `properties` wins over a path with the same text.
 * @param feature Feature to read.
 * @param property Property key or path; paths starting with `properties.` are read from the whole feature.
 * @returns The value found, or `undefined` for an empty name or a missing value.
 */
export function featureProperty(feature: Feature<Geometry | null>, property: string): unknown {
    if (!property) return undefined;
    if (feature.properties && Object.prototype.hasOwnProperty.call(feature.properties, property)) return feature.properties[property];
    return property.startsWith('properties.') ? valueAtPath(feature, property) : authoredProperty(feature.properties, property);
}

/** Gives a literal key priority over dot traversal within a feature's properties. */
export function authoredProperty(properties: unknown, property: string): unknown {
    if (!property || properties === null || typeof properties !== 'object') return undefined;
    if (Object.prototype.hasOwnProperty.call(properties, property)) return (properties as Record<string, unknown>)[property];
    return valueAtPath(properties, property);
}

/** Validates a scalar scale and returns a function mapping a raw value to its output. */
function scalarSampler(scale: FeatureScalarScale): (value: unknown) => number {
    const stops = 'stops' in scale ? scale.stops : scale.domain.map((value, i) => ({ value, output: scale.range[i] }));
    if (stops.length === 0 || stops.some(({ value, output }, i) =>
        !Number.isFinite(value) || !Number.isFinite(Math.fround(output))
        || (i > 0 && value <= stops[i - 1].value))
        || (scale.fallback !== undefined && !Number.isFinite(Math.fround(scale.fallback)))) {
        throw new Error('Feature scalar scales require ordered, distinct, finite stops and a finite fallback.');
    }
    return (input: unknown) => {
        if (!isNumericLike(input)) return scale.fallback ?? NaN;
        const value = Number(input);
        let low = 0, high = stops.length - 1;
        if (value <= stops[low].value) return stops[low].output;
        if (value >= stops[high].value) return stops[high].output;
        while (high - low > 1) {
            const midpoint = low + Math.floor((high - low) / 2);
            if (value < stops[midpoint].value) high = midpoint;
            else low = midpoint;
        }
        const from = stops[low], to = stops[high];
        return from.output + (to.output - from.output) * ((value - from.value) / (to.value - from.value));
    };
}

/**
 * Creates `renderInfo.featureStyle` from the source collection used by the layer.
 * Non-numeric values become the scale's `fallback`, or `NaN` without one; for
 * colors they become the color map's fallback, or `undefined`.
 * @param collection Source features, in the order the layer indexes them.
 * @param scales Mappings to evaluate. Omitted channels stay `undefined`.
 * @returns One entry per feature for each requested channel.
 * @throws When a scalar scale has no stops, stops that are not finite and
 * strictly increasing, or a non-finite fallback, or when a color map's stops
 * fail `ColorMap.validateExplicitStops`.
 */
export function resolveFeatureStyles(collection: FeatureCollection<Geometry | null>, scales: LayerFeatureScales): LayerFeatureStyle {
    const numbers = (scale?: FeatureScalarScale) => {
        if (!scale) return undefined;
        const sample = scalarSampler(scale);
        return Float32Array.from(collection.features, feature => sample(featureProperty(feature, scale.property)));
    };
    const colors = (scale?: FeatureColorScale) => {
        if (!scale) return undefined;
        const sample = ColorMap.getExplicitColorFunction(scale.colorMap);
        return collection.features.map(feature => {
            const value = featureProperty(feature, scale.property);
            return sample(isNumericLike(value) ? Number(value) : undefined);
        });
    };
    return {
        pointSize: numbers(scales.pointSize), pointStrokeWidth: numbers(scales.pointStrokeWidth),
        polylinesWidth: numbers(scales.polylinesWidth), borderWidth: numbers(scales.borderWidth), opacity: numbers(scales.opacity),
        color: colors(scales.color), strokeColor: colors(scales.strokeColor),
    };
}
