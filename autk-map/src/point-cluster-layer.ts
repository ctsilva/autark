import type { Feature, FeatureCollection, Point } from 'geojson';

import type { Layer } from './layer';
import type { LayerLabelStyle } from './label-overlay';
import type { AutkMap } from './map';
import { MapRuntimeEvent } from './types-events';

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

type XY = [number, number];
interface Group { anchor: XY; indices: number[] }
const neighborOffsets = [-1, 0, 1];
const viewQuietMs = 120;

/** Groups a geographic point collection in screen space and draws it as an ordinary point layer. */
export class PointClusterLayer {
    private points: Feature<Point>[];
    private members: number[][] = [];
    private layer: Layer;
    private radius: number;
    private readonly pointSize: number;
    private readonly clusterSize: number;
    private selected = new Set<number>();
    private label?: LayerLabelStyle;
    private frame: number | undefined;
    private viewTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly removeDestroyListener: () => void;
    private destroyed = false;

    /** Initialize the map before creating this layer. Grouping starts once the view is available. */
    constructor(
        private readonly map: AutkMap,
        private readonly id: string,
        collection: FeatureCollection<Point>,
        { radius = 40, label, pointSize = 12, clusterSize = 27 }: PointClusterOptions = {},
    ) {
        if (!map.isInitialized) throw new Error('Initialize the map before clustering points.');
        this.points = copyPoints(collection);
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

    /** Replaces the geographic source features while keeping the map layer ID and style. */
    setData(collection: FeatureCollection<Point>): void {
        if (this.destroyed) return;
        const points = copyPoints(collection);
        const previous = this.points;
        const previousSelection = this.selected;
        this.points = points;
        this.selected = new Set();
        try {
            this.update(true);
        } catch (error) {
            this.points = previous;
            this.selected = previousSelection;
            throw error;
        }
    }

    /** Sets the clustering radius in displayed pixels. Zero draws each point separately. */
    setRadius(radius: number): void {
        if (this.destroyed) return;
        this.radius = validateRadius(radius);
        this.update();
    }

    /** Resolves a feature index from queryFeatures to the original points in that symbol. */
    getMembers(featureIndex: number): Feature<Point>[] {
        return (this.members[featureIndex] ?? []).map(index => structuredClone(this.points[index]));
    }

    /** Resolves a displayed symbol to indices in the current source point collection. */
    getMemberIndices(featureIndex: number): readonly number[] {
        return this.members[featureIndex]?.slice() ?? [];
    }

    /** Highlights clusters containing the given source indices, including after reclustering. */
    setSelection(members: readonly number[]): void {
        if (this.destroyed) return;
        this.selected = new Set(members);
        this.applySelection();
    }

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

    private prepareLabels(collection: FeatureCollection<Point>): void {
        if (!this.label) return;
        const current = this.members;
        void this.map.setLayerLabels(this.id, { collection, sourceCrs: 'EPSG:4326', style: this.label }).then(() => {
            if (!this.destroyed && this.layer === this.map.layerManager.searchByLayerId(this.id) && current !== this.members) {
                this.prepareLabels(this.collection(this.members));
            }
        }).catch(error => console.warn('Could not display point cluster counts.', error));
    }

    private update(force = false): void {
        if (this.map.layerManager.searchByLayerId(this.id) !== this.layer) {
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

    private groups(): number[][] {
        if (this.radius === 0) return this.points.map((_, index) => [index]);
        const cells = new Map<string, Group[]>();
        const groups: Group[] = [];
        const radiusSquared = this.radius ** 2;
        for (const [index, feature] of this.points.entries()) {
            const [longitude, latitude] = feature.geometry.coordinates;
            const point = this.map.lonLatToScreen(longitude, latitude);
            if (!point) continue;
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

    private collection(members: number[][]): FeatureCollection<Point> {
        return {
            type: 'FeatureCollection',
            features: members.map(indices => {
                const anchor = this.points[indices[0]];
                const origin = anchor.geometry.coordinates[0];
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

    private sizes(members: number[][]) {
        return { pointSize: Float32Array.from(members, indices => indices.length > 1 ? this.clusterSize : this.pointSize) };
    }
}

function validateRadius(radius: number): number {
    if (!Number.isFinite(radius) || radius < 0) throw new Error('Cluster radius must be finite and nonnegative.');
    return radius;
}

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
