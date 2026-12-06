import {
    PolylineBuilder, TriangulatorPoints, TriangulatorPolygons, reprojectFeatureCollection,
} from '@urban-toolkit/autk-core';
import type { ColorMapConfig } from '@urban-toolkit/autk-core';
import type { Feature, FeatureCollection, Geometry } from 'geojson';

import type { GeometryHighlightOptions } from './api';
import type { Layer } from './layer';
import { PolylineLayer } from './layer-polyline';
import { SpriteLayer } from './layer-sprite';
import { Triangles2DLayer } from './layer-triangles2D';
import type { Renderer } from './renderer';
import type { LayerRenderInfo } from './types-layers';

/** Builds unregistered layers that can share the flat and terrain overlay passes. */
export function buildGeometryHighlight(
    geometry: Geometry, options: GeometryHighlightOptions, workspaceCrs: string, origin: number[],
    colormap: ColorMapConfig, renderer: Renderer,
): Layer[] {
    const collection: FeatureCollection = { type: 'FeatureCollection', features: [] };
    const flatten = (part: Geometry) => {
        if (part.type === 'GeometryCollection') part.geometries.forEach(flatten);
        else collection.features.push({ type: 'Feature', properties: {}, geometry: part });
    };
    flatten(geometry);
    const projected = options.sourceCrs === undefined ? collection
        : reprojectFeatureCollection(collection, options.sourceCrs, workspaceCrs);
    const select = (...types: Geometry['type'][]): FeatureCollection => ({
        type: 'FeatureCollection',
        features: projected.features.filter((feature): feature is Feature<Geometry> =>
            feature.geometry !== null && types.includes(feature.geometry.type)),
    });
    const { color = { r: 23, g: 104, b: 221, alpha: 1 } } = options;
    const style: LayerRenderInfo = {
        color, opacity: color.alpha ?? 1, sizeUnits: 'pixels',
        isColorMap: false, colormap: { config: colormap },
    };
    const layers: Layer[] = [];
    try {
        const polygons = select('Polygon', 'MultiPolygon');
        if (polygons.features.length) {
            const [vertices, components] = TriangulatorPolygons.buildMesh(polygons, origin);
            const [border, borderComponents] = TriangulatorPolygons.buildBorder(polygons, origin);
            if (components.length) layers.push(new Triangles2DLayer(
                { id: '__autk_geometry_highlight_fill', typeLayer: 'polygons' },
                { ...style, fillOpacity: 0.24, showBorders: true, strokeColor: color, strokeOpacity: 1, borderWidth: 3 },
                { geometry: vertices, components, border, borderComponents },
            ));
        }
        const lines = select('LineString', 'MultiLineString');
        if (lines.features.length) {
            const mesh = PolylineBuilder.build(lines, origin);
            if (mesh.components.length) layers.push(new PolylineLayer(
                { id: '__autk_geometry_highlight_line', typeLayer: 'polylines' },
                { ...style, polylinesWidth: 3 },
                { geometry: mesh.geometry, components: mesh.components, polylineAttributes: mesh.attributes },
            ));
        }
        const points = select('Point', 'MultiPoint');
        if (points.features.length) {
            const { instances, components } = TriangulatorPoints.buildInstances(points, origin);
            if (components.length) layers.push(new SpriteLayer(
                { id: '__autk_geometry_highlight_point', typeLayer: 'points' },
                { ...style, pointSize: 7, pointStrokeWidth: 2, strokeColor: { r: 255, g: 255, b: 255, alpha: 1 } },
                { geometry: [], components, pointInstances: instances, pointInstanceCount: instances.length / 2 },
            ));
        }
        for (const layer of layers) layer.createPipeline(renderer);
        return layers;
    } catch (error) {
        for (const layer of layers) layer.destroy();
        throw error;
    }
}
