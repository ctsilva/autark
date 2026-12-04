/**
 * @module triangulator-buildings
 * Triangulates OSM-style building features into extruded mesh geometry.
 *
 * This module converts building `GeometryCollection` features into local-space
 * mesh chunks that can be consumed by the WebGPU layer pipeline. It aligns
 * part geometries with `feature.properties.parts`, resolves wall base and top
 * heights from common OSM tags, and delegates roof generation to
 * `triangulator-roofs`.
 */

import type { FeatureCollection, GeoJsonProperties, Polygon, MultiPolygon } from 'geojson';

import { LayerComponent, LayerGeometry } from "./types-mesh";

import { buildBuildingPartMesh, flatRoof, MeshData } from "./triangulator-roofs";
import { getBuildingParts } from './building-feature';

/**
 * Builds extruded mesh geometry for OSM-style buildings.
 *
 * Each feature contains original component geometries associated with
 * `properties.parts[].geometryIndex`.
 * Parts inherit building attributes and override them individually. For every supported part
 * geometry, the triangulator converts world coordinates into local XY space,
 * resolves wall heights from part metadata, and emits mesh chunks with feature
 * component counts. Roof geometry is delegated to `triangulator-roofs`.
 *
 * @example
 * const [mesh, components] = TriangulatorBuildings.buildMesh(buildings, origin);
 */
export class TriangulatorBuildings {
    /**
     * Packs ground-level flat polygon extrusions as roof triangles and one wall end per roof vertex.
     * Returns undefined for a mixed or ineligible collection so its original mesh path handles every feature.
     */
    static tryBuildInstancedWalls(collection: FeatureCollection, origin: number[], randomizeMissing = false): {
        geometry: LayerGeometry[]; components: LayerComponent[]; wallEnds: Float32Array<ArrayBuffer>;
    } | undefined {
        const heights = new Float64Array(collection.features.length);
        for (const [id, feature] of collection.features.entries()) {
            const { geometry, properties } = feature;
            if ((geometry?.type !== 'Polygon' && geometry?.type !== 'MultiPolygon') || properties?.parts !== undefined
                || (properties?.['roof:shape'] ?? 'flat') !== 'flat') return undefined;
            if (randomizeMissing && !['height', 'building:height', 'levels', 'building:levels'].some(k => k in (properties ?? {}))) return undefined;
            const [bottom, top] = this.computeBuildingHeights(properties);
            if (bottom !== 0 || !Number.isFinite(top) || !Number.isFinite(Math.fround(top))) return undefined;
            heights[id] = top;
        }

        const geometry: LayerGeometry[] = [];
        const components: LayerComponent[] = [];
        const ends: number[] = [];
        for (const [featureIndex, feature] of collection.features.entries()) {
            const footprint = feature.geometry as Polygon | MultiPolygon;
            const polygons = footprint.type === 'Polygon' ? [footprint.coordinates] : footprint.coordinates;
            let nPoints = 0, nTriangles = 0;
            for (const polygon of polygons) {
                const footprintOnly = heights[featureIndex] === 0;
                if (footprintOnly && !polygon[0]?.length) continue;
                if (!footprintOnly && (!polygon.length || polygon.some(ring => ring.length < 3))) return undefined;
                const rings = polygon.map(ring => ring.map(point => this.toLocal(point, origin)));
                const roof = flatRoof(rings, heights[featureIndex], footprintOnly ? undefined : ends);
                if (footprintOnly) {
                    if (!roof.flatIds.length) continue;
                    // Keep per-instance buffers aligned with roof positions. The draw skips these slots.
                    for (let i = 0; i < roof.flatCoords.length; i += 3) ends.push(0, 0);
                }
                const position = new Float32Array(roof.flatCoords);
                const indices = new Uint32Array(roof.flatIds);
                geometry.push({ position, indices, featureIndex });
                nPoints += position.length / 3;
                nTriangles += indices.length / 3;
            }
            components.push({ nPoints, nTriangles, featureIndex, featureId: feature.id });
        }
        return { geometry, components, wallEnds: new Float32Array(ends) };
    }

    /**
     * Builds extruded building geometry for an OSM-style building collection.
     *
     * @param geojson Source building feature collection.
     * @param origin World-space origin used to convert coordinates into local XY space.
     * @param allowZeroHeightBuildings When `true`, parts with missing height tags get a random fallback height.
     * Explicit zero or invalid height tags are never replaced by that fallback.
     * @returns A tuple of mesh chunks and per-feature component metadata.
     * @throws If building geometries or part indices are unsupported or ambiguous.
     * Ground-level polygon parts with an unknown or zero height get a single filled footprint.
     * @example
     * const [meshes, comps] = TriangulatorBuildings.buildMesh(buildingsFC, origin);
     */
    static buildMesh(geojson: FeatureCollection, origin: number[], allowZeroHeightBuildings: boolean = false): [LayerGeometry[], LayerComponent[]] {
        const mesh: LayerGeometry[] = [];
        const comps: LayerComponent[] = [];
        let skippedNoHeight = 0;

        for (let fId = 0; fId < geojson.features.length; fId++) {
            const feature = geojson.features[fId];
            const parts = getBuildingParts(feature);

            let nPoints = 0;
            let nTriangles = 0;

            for (const part of parts) {
                const partGeom = part.geometry;
                const partProps = part.properties;

                const [bottom, top] = this.computeBuildingHeights(partProps, allowZeroHeightBuildings);
                const isPolygon = partGeom.type === 'Polygon' || partGeom.type === 'MultiPolygon';
                const footprintOnly = bottom === 0 && top === 0;
                if (top === undefined || (footprintOnly && !isPolygon)) {
                    skippedNoHeight++;
                    continue;
                }

                const chunks: MeshData[] = [];
                if (isPolygon) {
                    const polygons = partGeom.type === 'Polygon' ? [partGeom.coordinates] : partGeom.coordinates;
                    for (const polygon of polygons) {
                        const rings = polygon.map(ring => ring.map(c => this.toLocal(c, origin)));
                        if (footprintOnly) {
                            if (!rings[0]?.length) continue;
                            const surface = flatRoof(rings, 0);
                            if (surface.flatIds.length) chunks.push(surface);
                        } else {
                            chunks.push(...buildBuildingPartMesh(rings, bottom, top, partProps));
                        }
                    }
                } else if (partGeom.type === 'LineString' || partGeom.type === 'MultiLineString') {
                    const lines = partGeom.type === 'LineString' ? [partGeom.coordinates] : partGeom.coordinates;
                    for (const line of lines) {
                        const ring = line.map(c => this.toLocal(c, origin));
                        chunks.push(...buildBuildingPartMesh([ring], bottom, top, partProps));
                    }
                }

                for (const chunk of chunks) {
                    mesh.push({ 
                        position: new Float32Array(chunk.flatCoords), 
                        indices: new Uint32Array(chunk.flatIds),
                        featureIndex: fId,
                    });
                    nPoints += chunk.flatCoords.length / 3;
                    nTriangles += chunk.flatIds.length / 3;
                }
            }

            comps.push({ nPoints, nTriangles, featureIndex: fId, featureId: feature.id });
        }

        if (skippedNoHeight > 0) {
            console.warn(`[TriangulatorBuildings] ${skippedNoHeight} parts: no valid height metadata`);
        }

        return [mesh, comps];
    }

    /**
     * Resolves wall base and top heights from OSM-style building properties.
     *
     * A zero range at ground level represents a footprint. An empty range
     * represents unusable metadata, such as a top below a raised base.
     */
    private static computeBuildingHeights(props: GeoJsonProperties, randomizeMissing = false): number[] {
        const floorHeight = 3.4;
        const tags = props ?? {};
        const meters = tags.height ?? tags['building:height'];
        const levels = tags.levels ?? tags['building:levels'];
        const number = (v: unknown) => typeof v === 'number' ? v : parseFloat(String(v));
        let top = meters != null ? number(meters) : floorHeight * number(levels ?? 0);

        let bottom = 0;
        if (tags.min_height != null) bottom = number(tags.min_height);
        else if (tags.min_level != null && number(tags.min_level) >= 0) bottom = floorHeight * number(tags.min_level);
        else if (tags['building:min_level'] != null) bottom = floorHeight * number(tags['building:min_level']);

        if (randomizeMissing && top <= bottom &&
            !['height', 'building:height', 'levels', 'building:levels'].some(key => key in tags)) {
            // Keep the existing opt-in synthetic height for untagged parts.
            top = (3 + 4 * Math.random()) * floorHeight;
            return [0, top];
        }
        if (!Number.isFinite(top) || !Number.isFinite(bottom)) return [];
        if (bottom === 0 && top === 0) return [0, 0];
        return top > bottom ? [bottom, top] : [];
    }

    /**
     * Converts a world-space coordinate into local planar coordinates.
     *
     * @param coord World-space coordinate with at least XY components.
     * @param origin World-space origin used as the local offset basis.
     * @returns Local planar coordinate `[x, y]` relative to `origin`.
     * @throws Never throws.
     */
    private static toLocal(coord: number[], origin: number[]): [number, number] {
        return [coord[0] - origin[0], coord[1] - origin[1]];
    }
}
