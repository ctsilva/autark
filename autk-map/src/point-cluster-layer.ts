/**
 * @module PointClusterLayer
 * Groups geographic points into clusters on screen and draws them as a points layer.
 *
 * `PointClusterLayer` owns an ordinary points layer that it loads into the map
 * under its id. Points are grouped greedily in source order: each point joins
 * the nearest cluster whose first point lies within the radius on screen, or
 * starts a new cluster. A grid of radius-sized screen cells limits that search
 * to the neighbouring cells. Each cluster is drawn at the mean position of its
 * points, larger than a single point, and can be labelled with its count.
 *
 * Grouping depends on the view, so it runs again in an animation frame after
 * the view settles, or after a short quiet period following a view change. The
 * map layer is only replaced when the groups change. Points that cannot be
 * projected to the screen keep their own group until the next grouping. If the map
 * layer under the id is removed or replaced by another, the instance destroys
 * itself at the next regroup.
 */

import { lonLatToCrs } from '@urban-toolkit/autk-core';
import type { Feature, FeatureCollection, Point } from 'geojson';

import type { Layer } from './layer';
import type { LayerLabelStyle } from './label-overlay';
import type { AutkMap } from './map';
import { MapRuntimeEvent } from './types-events';

/** Options for {@link PointClusterLayer}. */
export interface PointClusterOptions {
    /** Maximum displayed distance from a cluster's first point. Defaults to 40 CSS pixels. */
    radius?: number;
    /** Style of the count shown on clusters. Pass false to hide counts. */
    label?: Omit<LayerLabelStyle, 'property'> | false;
    /** Display size of a singleton symbol in CSS pixels. Defaults to 12. */
    pointSize?: number;
    /** Display size of a cluster symbol in CSS pixels. Defaults to 27. */
    clusterSize?: number;
}

/** A screen position in CSS pixels. */
type XY = [number, number];
/** A cluster being built: screen position of its first point and the source indices of its members. */
interface Group { anchor: XY; indices: number[] }
// Cells are one radius wide, so any first point within the radius lies in the 3x3 block of cells around the point.
const neighborOffsets = [-1, 0, 1];
/** Delay after the last view change before regrouping when no settle event arrives. */
const viewQuietMs = 120;

/** Groups a geographic point collection in screen space and draws it as an ordinary point layer. */
export class PointClusterLayer {
    private points: Feature<Point>[];
    /** Source points in the workspace CRS, projected once so each regroup only applies the camera. */
    private projected: XY[];
    /** Source point indices of each displayed feature, in feature order. */
    private members: number[][] = [];
    /** The map layer this instance loaded. A different layer under the id means it was removed or replaced. */
    private layer: Layer;
    private radius: number;
    private readonly pointSize: number;
    private readonly clusterSize: number;
    /** Selected source point indices. */
    private selected = new Set<number>();
    private label?: LayerLabelStyle;
    /** Pending regroup animation frame. */
    private frame: number | undefined;
    /** Fallback regroup timer started by view changes. */
    private viewTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly removeDestroyListener: () => void;
    private destroyed = false;
    private replaced = false;

    /**
     * Initialize the map before creating this layer. Grouping starts once the view is available.
     *
     * Loads a points layer under `id` and keeps it grouped as the view changes.
     * The instance destroys itself when the map is destroyed.
     *
     * @param map Initialized map that will hold the layer.
     * @param id Layer id for the map layer.
     * @param collection Source points in WGS 84 longitude/latitude. The features are copied.
     * @param options Clustering radius, symbol sizes and count label style.
     * @throws When the map is not initialized, the radius is negative or not
     * finite, a feature is not a finite geographic Point, or the map cannot
     * load the layer.
     */
    constructor(
        private readonly map: AutkMap,
        private readonly id: string,
        collection: FeatureCollection<Point>,
        { radius = 40, label, pointSize = 12, clusterSize = 27 }: PointClusterOptions = {},
    ) {
        if (!map.isInitialized) throw new Error('Initialize the map before clustering points.');
        if (![pointSize, clusterSize].every(size => Number.isFinite(Math.fround(size)) && size > 0)) {
            throw new Error('Point and cluster sizes must be positive, finite numbers.');
        }
        this.points = copyPoints(collection);
        this.projected = this.projectPoints(this.points);
        this.radius = validateRadius(radius);
        this.pointSize = pointSize;
        this.clusterSize = clusterSize;
        this.members = this.groups();
        const clustered = this.collection(this.members);
        map.loadCollection(id, { type: 'points', sourceCrs: 'EPSG:4326', collection: clustered });
        this.layer = map.layerManager.searchByLayerId(id)!;
        map.updateRenderInfo(id, { sizeUnits: 'pixels', pointSize, featureStyle: this.sizes(this.members) });
        if (label !== false) {
            this.label = { fontSize: 11, fillColor: '#ffffff', ...label, property: 'point_count_label' };
            this.prepareLabels(clustered);
        }
        map.events.on(MapRuntimeEvent.VIEW_CHANGE, this.onViewChange);
        map.events.on(MapRuntimeEvent.VIEW_SETTLED, this.onViewSettled);
        this.removeDestroyListener = map.onDestroy(() => this.destroy());
    }

    /**
     * Replaces the geographic source features while keeping the map layer ID and style.
     *
     * Clears the selection. Does nothing after `destroy`.
     *
     * @param collection New source points in WGS 84 longitude/latitude. The features are copied.
     * @throws When a feature is not a finite geographic Point, or the map
     * layer update fails. The previous points and selection are kept.
     */
    setData(collection: FeatureCollection<Point>): void {
        this.checkReplacement();
        if (this.destroyed) return;
        const points = copyPoints(collection);
        const projected = this.projectPoints(points);
        const previous = this.points;
        const previousProjected = this.projected;
        const previousSelection = this.selected;
        this.points = points;
        this.projected = projected;
        this.selected = new Set();
        try {
            this.update(true);
        } catch (error) {
            this.points = previous;
            this.projected = previousProjected;
            this.selected = previousSelection;
            throw error;
        }
    }

    /**
     * Sets the clustering radius in displayed pixels. Zero draws each point separately.
     *
     * @param radius Radius in CSS pixels.
     * @throws When the radius is negative or not finite.
     */
    setRadius(radius: number): void {
        this.checkReplacement();
        if (this.destroyed) return;
        this.radius = validateRadius(radius);
        this.update();
    }

    /**
     * Resolves a feature index from queryFeatures to the original points in that symbol.
     *
     * @param featureIndex Index of the displayed feature.
     * @returns Copies of the source points, or an empty array for an unknown index.
     */
    getMembers(featureIndex: number): Feature<Point>[] {
        return (this.members[featureIndex] ?? []).map(index => structuredClone(this.points[index]));
    }

    /**
     * Resolves a displayed symbol to indices in the current source point collection.
     *
     * @param featureIndex Index of the displayed feature.
     * @returns A copy of the source indices, or an empty array for an unknown index.
     */
    getMemberIndices(featureIndex: number): readonly number[] {
        return this.members[featureIndex]?.slice() ?? [];
    }

    /**
     * Highlights clusters containing the given source indices, including after reclustering.
     *
     * @param members Indices into the current source point collection. An empty list clears the selection.
     */
    setSelection(members: readonly number[]): void {
        if (this.destroyed) return;
        this.selected = new Set(members);
        this.applySelection();
    }

    /** Stops regrouping and removes the map layer if it is still the one this instance loaded. Later calls do nothing. */
    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        clearTimeout(this.viewTimer);
        this.map.events.off(MapRuntimeEvent.VIEW_CHANGE, this.onViewChange);
        this.map.events.off(MapRuntimeEvent.VIEW_SETTLED, this.onViewSettled);
        this.removeDestroyListener();
        if (this.map.layerManager.searchByLayerId(this.id) === this.layer) this.map.removeLayer(this.id);
    }

    private onViewChange = () => {
        if (this.frame !== undefined) cancelAnimationFrame(this.frame);
        this.frame = undefined;
        clearTimeout(this.viewTimer);
        // Resize and interrupted movements can publish changes without a settle event.
        this.viewTimer = setTimeout(this.onViewSettled, viewQuietMs);
    };

    private onViewSettled = () => {
        clearTimeout(this.viewTimer);
        if (this.frame !== undefined) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = undefined;
            this.update();
        });
    };

    /** Sets the count labels. Label setup is asynchronous; if the groups changed meanwhile, the labels are set again. */
    private prepareLabels(collection: FeatureCollection<Point>): void {
        if (!this.label) return;
        const current = this.members;
        void this.map.setLayerLabels(this.id, { collection, sourceCrs: 'EPSG:4326', style: this.label }).then(() => {
            if (!this.destroyed && this.layer === this.map.layerManager.searchByLayerId(this.id) && current !== this.members) {
                this.prepareLabels(this.collection(this.members));
            }
        }).catch(error => console.warn('Could not display point cluster counts.', error));
    }

    /** Regroups the points and replaces the layer's features when the groups changed or `force` is set. */
    private update(force = false): void {
        if (this.map.layerManager.searchByLayerId(this.id) !== this.layer) {
            this.replaced = true;
            this.destroy();
            return;
        }
        const members = this.groups();
        if (!force && members.length === this.members.length && members.every((group, index) =>
            group.length === this.members[index].length && group.every((member, position) => member === this.members[index][position]),
        )) return;
        this.map.updateCollection(this.id, this.collection(members), { featureStyle: this.sizes(members) });
        this.layer = this.map.layerManager.searchByLayerId(this.id)!;
        this.members = members;
        if (this.selected.size) this.applySelection();
    }

    /**
     * Destroys this instance if its map layer was removed or replaced.
     * @throws Once the layer has been replaced, so public updates fail instead of doing nothing.
     */
    private checkReplacement(): void {
        if (!this.destroyed && this.map.layerManager.searchByLayerId(this.id) !== this.layer) {
            this.replaced = true;
            this.destroy();
        }
        if (this.replaced) throw new Error(`Point cluster layer "${this.id}" was replaced or removed.`);
    }

    /** Converts source points from longitude and latitude to the map's workspace CRS. */
    private projectPoints(points: readonly Feature<Point>[]): XY[] {
        return points.map(({ geometry }) =>
            lonLatToCrs(this.map.workspaceCrs, geometry.coordinates[0], geometry.coordinates[1]));
    }

    /** Selects every displayed feature that contains a selected source point. */
    private applySelection(): void {
        if (this.map.layerManager.searchByLayerId(this.id) !== this.layer) return;
        const selected: number[] = [];
        if (this.selected.size) {
            for (const [index, members] of this.members.entries()) {
                if (members.some(member => this.selected.has(member))) selected.push(index);
            }
        }
        this.map.setFeatureSelection(this.id, selected);
    }

    /** Groups the projected points in source order. Returns the source indices of each group. */
    private groups(): number[][] {
        if (this.radius === 0) return this.points.map((_, index) => [index]);
        const cells = new Map<string, Group[]>();
        const groups: Group[] = [];
        const radiusSquared = this.radius ** 2;
        const project = this.map.workspaceToScreen();
        for (const [index, coordinate] of this.projected.entries()) {
            const point = project?.(...coordinate);
            if (!point) {
                groups.push({ anchor: [0, 0], indices: [index] });
                continue;
            }
            const column = Math.floor(point[0] / this.radius);
            const row = Math.floor(point[1] / this.radius);
            let nearest: Group | undefined;
            let closest = radiusSquared;
            for (const dy of neighborOffsets) {
                for (const dx of neighborOffsets) {
                    for (const candidate of cells.get(`${column + dx},${row + dy}`) ?? []) {
                        const distance = (candidate.anchor[0] - point[0]) ** 2 + (candidate.anchor[1] - point[1]) ** 2;
                        if (distance > closest || (distance === closest && nearest)) continue;
                        nearest = candidate;
                        closest = distance;
                    }
                }
            }
            if (nearest) {
                nearest.indices.push(index);
            } else {
                const group = { anchor: point, indices: [index] };
                groups.push(group);
                const cell = `${column},${row}`;
                const anchors = cells.get(cell);
                if (anchors) anchors.push(group);
                else cells.set(cell, [group]);
            }
        }
        return groups.map(group => group.indices);
    }

    /** Builds the displayed features. Singletons keep their source properties and position; clusters are placed at the mean of their members. */
    private collection(members: number[][]): FeatureCollection<Point> {
        return {
            type: 'FeatureCollection',
            features: members.map(indices => {
                const anchor = this.points[indices[0]];
                const origin = anchor.geometry.coordinates[0];
                // Longitudes are averaged as offsets from the first point so a cluster across the antimeridian is not placed on the far side of the globe.
                const [lon, lat] = indices.reduce(([x, y], index) => {
                    const [longitude, latitude] = this.points[index].geometry.coordinates;
                    const delta = ((longitude - origin + 540) % 360) - 180;
                    return [x + delta, y + latitude];
                }, [0, 0]).map(value => value / indices.length);
                const longitude = ((origin + lon + 540) % 360) - 180;
                return {
                    type: 'Feature',
                    id: indices[0],
                    properties: {
                        ...(indices.length === 1 ? anchor.properties : {}),
                        point_count: indices.length,
                        point_count_label: indices.length > 1 ? String(indices.length) : '',
                    },
                    geometry: { type: 'Point', coordinates: indices.length === 1 ? anchor.geometry.coordinates : [longitude, lat] },
                };
            }),
        };
    }

    /** Per-feature point sizes: `clusterSize` for clusters, `pointSize` for singletons. */
    private sizes(members: number[][]) {
        return { pointSize: Float32Array.from(members, indices => indices.length > 1 ? this.clusterSize : this.pointSize) };
    }
}

/** Returns the radius, or throws when it is negative or not finite. */
function validateRadius(radius: number): number {
    if (!Number.isFinite(radius) || radius < 0) throw new Error('Cluster radius must be finite and nonnegative.');
    return radius;
}

/** Deep-copies the features. Throws unless each is a Point with finite longitude within ±180 and latitude within ±90. */
function copyPoints({ features }: FeatureCollection<Point>): Feature<Point>[] {
    return features.map(feature => {
        const coordinates = feature.geometry?.coordinates;
        if (feature.geometry?.type !== 'Point' || !coordinates?.every(Number.isFinite) ||
            !(Math.abs(coordinates[0]) <= 180) || !(Math.abs(coordinates[1]) <= 90)) {
            throw new Error('A point cluster requires finite geographic Point coordinates.');
        }
        return structuredClone(feature);
    });
}
