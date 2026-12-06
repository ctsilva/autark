import { ColorMap, isNumericLike, valueAtPath } from '@urban-toolkit/autk-core';
import type { ExplicitColorMap } from '@urban-toolkit/autk-core';
import type { Feature, FeatureCollection, Geometry } from 'geojson';
import type { LayerFeatureStyle } from './types-layers';

type ScalarEndpoints = { domain: readonly [number, number]; range: readonly [number, number] };
type ScalarStops = { stops: readonly { value: number; output: number }[] };

/** Numerical scale reading a property into a size or an opacity. */
export type FeatureScalarScale = (ScalarEndpoints | ScalarStops) & {
    property: string;
    /** Source features with missing values inherit the layer's style when omitted. */
    fallback?: number;
};

/** Explicit color scale reading a property into an RGBA symbol. */
export interface FeatureColorScale {
    property: string;
    colorMap: ExplicitColorMap;
}

/** Independent scalar and color mappings for a collection's features. */
export interface LayerFeatureScales {
    pointSize?: FeatureScalarScale;
    pointStrokeWidth?: FeatureScalarScale;
    polylinesWidth?: FeatureScalarScale;
    borderWidth?: FeatureScalarScale;
    opacity?: FeatureScalarScale;
    color?: FeatureColorScale;
    strokeColor?: FeatureColorScale;
}

/** Reads a literal property key, a nested property path, or a full GeoJSON feature path. */
export function featureProperty(feature: Feature<Geometry | null>, property: string): unknown {
    const properties = feature.properties;
    if (!property) return undefined;
    if (properties && Object.prototype.hasOwnProperty.call(properties, property)) return properties[property];
    return property.startsWith('properties.') ? valueAtPath(feature, property) : valueAtPath(properties, property);
}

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

/** Creates `renderInfo.featureStyle` from the source collection used by the layer. */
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
