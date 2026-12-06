/**
 * @module LabelOverlay
 * Text labels for vector layers, drawn on a 2D canvas above the map.
 *
 * The map creates one `LabelOverlay` the first time a layer asks for labels
 * (the module is loaded on demand), and calls `render` after each frame. For
 * every feature the overlay reads the label text from a property and picks one
 * anchor: the point itself, the middle of the longest line, or an interior
 * point of the largest polygon. The anchors are computed once when a layer's
 * labels are set; each render only projects them with the current camera.
 *
 * Labels go on a separate transparent canvas placed over the map canvas, which
 * ignores pointer events and is created only while some layer has labels. A
 * label is skipped when its box overlaps one already drawn in the same frame.
 * Labels on lines are drawn glyph by glyph along the projected line, unless the
 * layer asks for horizontal placement.
 */

import type { Camera } from '@urban-toolkit/autk-core';
import type { FeatureCollection, Geometry, Position } from 'geojson';
import type { LayerClipBounds } from './api';
import { featureProperty } from './feature-style';
import { clipSegmentToBounds, screenProjector } from './screen-projection';

/** Text drawn at a feature's point, polygon center, or line midpoint. */
export interface LayerLabelStyle {
    /** Property name from which to read each label's text. */
    property: string;
    /** A CSS font family. Defaults to sans-serif. */
    fontFamily?: string;
    /** CSS font shorthand. Explicit fontFamily and fontSize override its corresponding parts. */
    font?: string;
    /** Font size in CSS pixels. Defaults to 13. */
    fontSize?: number;
    /** CSS text color. Defaults to `#222`. */
    fillColor?: string;
    /** CSS color of an outline drawn around each glyph. No outline when omitted. */
    haloColor?: string;
    /** Thickness outside each glyph in CSS pixels. Defaults to 2 when a halo color is supplied. */
    haloWidth?: number;
    /** Horizontal alignment of horizontal labels at their anchor. Defaults to `center`. */
    align?: CanvasTextAlign;
    /** Vertical alignment at the anchor. Defaults to `middle`. */
    baseline?: CanvasTextBaseline;
    /** By default line labels follow the line, and other labels are horizontal. */
    placement?: 'point' | 'line';
}

/** Per-frame state of a labeled layer, supplied by the map for each render. */
export interface LabelRenderState {
    /** Fractions of the viewport, `[left, top, right, bottom]`, outside which no label is drawn. */
    clip?: LayerClipBounds;
    /** `false` skips the layer's labels for this frame. */
    visible: boolean;
    /** Text opacity, clamped to 0..1. Labels are skipped at 0 or below. */
    opacity: number;
    /** Returns `true` for a source feature index whose label should not be drawn. */
    isFeatureHidden?: (index: number) => boolean;
}

type Point = readonly [x: number, y: number];
/** Axis-aligned screen rectangle in CSS pixels. */
type Box = readonly [left: number, top: number, right: number, bottom: number];
/**
 * Where a label goes. `path` is set for lines so the text can follow them;
 * `weight` (line length or polygon area) picks the largest part of a multi-geometry.
 */
interface Anchor { point: Point; path?: Position[]; weight: number }
/** A placed label. `sourceIndex` is the feature's index in the source collection. */
interface Label extends Anchor { sourceIndex: number; text: string }

/** Anchors a label at the point halfway along the line's length. */
function lineAnchor(line: Position[]): Anchor | undefined {
    const lengths = line.slice(1).map(([x, y], i) => Math.hypot(x - line[i][0], y - line[i][1]));
    const total = lengths.reduce((sum, length) => sum + length, 0);
    if (!(total > 0)) return undefined;
    let remaining = total / 2;
    for (const [index, length] of lengths.entries()) {
        if (length > 0 && remaining <= length) {
            const [x, y] = line[index];
            const [nextX, nextY] = line[index + 1];
            const dx = nextX - x, dy = nextY - y;
            return { point: [x + dx * remaining / length, y + dy * remaining / length], path: line, weight: total };
        }
        remaining -= length;
    }
    return undefined;
}

/**
 * Anchors a label inside a polygon: at its area centroid when that lies inside,
 * otherwise at the middle of the widest of a few horizontal sections.
 */
function polygonAnchor(rings: Position[][]): Anchor | undefined {
    const outer = rings[0];
    if (!outer?.length) return undefined;
    // Coordinates are taken relative to the first vertex to limit precision loss
    // with large projected values.
    const [x0, y0] = outer[0];
    let twiceArea = 0, sumX = 0, sumY = 0, minY = y0, maxY = y0;
    for (let index = 0; index < outer.length; index++) {
        const [a, b] = outer[index];
        const [c, d] = outer[(index + 1) % outer.length];
        const x = a - x0, y = b - y0;
        const nextX = c - x0, nextY = d - y0;
        const cross = x * nextY - nextX * y;
        twiceArea += cross;
        sumX += (x + nextX) * cross;
        sumY += (y + nextY) * cross;
        minY = Math.min(minY, b);
        maxY = Math.max(maxY, b);
    }
    if (twiceArea === 0) return undefined;
    const weight = Math.abs(twiceArea);
    const centroid: Point = [x0 + sumX / (3 * twiceArea), y0 + sumY / (3 * twiceArea)];

    // Horizontal sections through the polygon exclude holes by the even-odd rule.
    // If a concave polygon's area centroid is outside, pick the widest section.
    let best: { point: Point; width: number } | undefined;
    for (const y of [centroid[1], minY + 0.25 * (maxY - minY), (minY + maxY) / 2, maxY - 0.25 * (maxY - minY)]) {
        const intersections: number[] = [];
        for (const ring of rings) {
            for (let index = 0; index < ring.length; index++) {
                const [x1, y1] = ring[index];
                const [x2, y2] = ring[(index + 1) % ring.length];
                if ((y1 > y) !== (y2 > y)) intersections.push(x1 + (y - y1) * (x2 - x1) / (y2 - y1));
            }
        }
        intersections.sort((a, b) => a - b);
        for (let index = 0; index + 1 < intersections.length; index += 2) {
            const left = intersections[index], right = intersections[index + 1];
            if (y === centroid[1] && centroid[0] > left && centroid[0] < right) return { point: centroid, weight };
            const width = right - left;
            if (width > (best?.width ?? 0)) best = { point: [(left + right) / 2, y], width };
        }
    }
    return best && { point: best.point, weight };
}

/** Returns the candidate anchor with the largest weight. */
function bestAnchor<T>(values: readonly T[], evaluate: (value: T) => Anchor | undefined): Anchor | undefined {
    let best: Anchor | undefined;
    for (const value of values) {
        const candidate = evaluate(value);
        if (candidate && (!best || candidate.weight > best.weight)) best = candidate;
    }
    return best;
}

function pointAnchor([x, y]: Position): Anchor | undefined {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return undefined;
    return { point: [x, y], weight: 1 };
}

/** Picks one label anchor for any GeoJSON geometry, or `undefined` when none fits. */
function geometryAnchor(geometry: Geometry | null): Anchor | undefined {
    switch (geometry?.type) {
        case 'Point': return pointAnchor(geometry.coordinates);
        case 'MultiPoint': return bestAnchor(geometry.coordinates, pointAnchor);
        case 'LineString': return lineAnchor(geometry.coordinates);
        case 'MultiLineString': return bestAnchor(geometry.coordinates, lineAnchor);
        case 'Polygon': return polygonAnchor(geometry.coordinates);
        case 'MultiPolygon': return bestAnchor(geometry.coordinates, polygonAnchor);
        case 'GeometryCollection': return bestAnchor(geometry.geometries, geometryAnchor);
    }
}

/** Screen bounds of text drawn at `(x, y)` and rotated by `angle`, grown by `padding` on each side. */
function labelBox(metrics: TextMetrics, x: number, y: number, angle: number, padding: number): Box {
    const left = -metrics.actualBoundingBoxLeft - padding, right = metrics.actualBoundingBoxRight + padding;
    const top = -metrics.actualBoundingBoxAscent - padding, bottom = metrics.actualBoundingBoxDescent + padding;
    const cos = Math.cos(angle), sin = Math.sin(angle);
    const corners: Point[] = [[left, top], [right, top], [right, bottom], [left, bottom]];
    const xs = corners.map(([a, b]) => x + a * cos - b * sin);
    const ys = corners.map(([a, b]) => y + a * sin + b * cos);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

/**
 * Draws text glyph by glyph along a projected line, centered on its length.
 * Uses the longest visible path. Draws nothing when the text is longer than the
 * line, adjacent glyphs would turn by more than 45 degrees, or the label's
 * bounds collide with an earlier label.
 */
function curvedLabel(context: CanvasRenderingContext2D, text: string, points: Point[],
    halo: number, collisions: LabelCollisions): void {
    if (points.length < 2) return;
    // Run left to right so the text is not drawn upside down.
    if (points[0][0] > points[points.length - 1][0]) points.reverse();
    const lengths = points.slice(1).map(([x, y], i) => Math.hypot(x - points[i][0], y - points[i][1]));
    const total = lengths.reduce((sum, length) => sum + length, 0);
    // Split into characters, keeping combining marks with their base character.
    const glyphs = text.match(/\P{Mark}\p{Mark}*|\p{Mark}+/gu) ?? [];
    context.save();
    context.textAlign = 'center';
    const metrics = glyphs.map(glyph => context.measureText(glyph));
    const textWidth = metrics.reduce((sum, glyph) => sum + glyph.width, 0);
    if (textWidth > total) { context.restore(); return; }

    const placements: Array<{ text: string; x: number; y: number; angle: number }> = [];
    let start = (total - textWidth) / 2;
    let index = 0;
    let traversed = 0;
    let box: Box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const [i, character] of glyphs.entries()) {
        const distance = start + metrics[i].width / 2;
        start += metrics[i].width;
        while (index < lengths.length - 1 && distance > traversed + lengths[index]) traversed += lengths[index++];
        const [x0, y0] = points[index], [x1, y1] = points[index + 1];
        const fraction = (distance - traversed) / lengths[index];
        const x = x0 + (x1 - x0) * fraction, y = y0 + (y1 - y0) * fraction;
        const angle = Math.atan2(y1 - y0, x1 - x0);
        const previous = placements[placements.length - 1];
        if (previous && Math.abs(Math.atan2(Math.sin(angle - previous.angle), Math.cos(angle - previous.angle))) > Math.PI / 4) {
            context.restore();
            return;
        }
        const bounds = labelBox(metrics[i], x, y, angle, halo + 2);
        box = [Math.min(box[0], bounds[0]), Math.min(box[1], bounds[1]), Math.max(box[2], bounds[2]), Math.max(box[3], bounds[3])];
        placements.push({ text: character, x, y, angle });
    }
    if (placements.length && collisions.add(box)) {
        for (const placement of placements) {
            context.save();
            context.translate(placement.x, placement.y);
            context.rotate(placement.angle);
            if (halo > 0) context.strokeText(placement.text, 0, 0);
            context.fillText(placement.text, 0, 0);
            context.restore();
        }
    }
    context.restore();
}

/** Finds the longest contiguous line within the camera's depth range and the label clip. */
function visibleLabelPath(path: Position[], project: (x: number, y: number) => Point | null, clip: Box): Point[] {
    let best: Point[] = [], current: Point[] = [];
    let bestLength = 0, length = 0;
    let previous = path[0];
    if (!previous) return best;
    let start = project(previous[0], previous[1]);
    const toDepthEdge = (inside: Position, outside: Position, point: Point): Point => {
        for (let step = 0; step < 12; step++) {
            const midpoint = [(inside[0] + outside[0]) / 2, (inside[1] + outside[1]) / 2];
            const projected = project(midpoint[0], midpoint[1]);
            if (projected) {
                inside = midpoint;
                point = projected;
            } else outside = midpoint;
        }
        return point;
    };
    for (let index = 1; index < path.length; index++) {
        const coordinate = path[index];
        const end = project(coordinate[0], coordinate[1]);
        const from = start ?? (end && toDepthEdge(coordinate, previous, end));
        const to = end ?? (start && toDepthEdge(previous, coordinate, start));
        const segment = from && to && clipSegmentToBounds(from, to, clip);
        previous = coordinate;
        start = end;
        if (!segment) {
            current = [];
            length = 0;
            continue;
        }
        const [a, b] = segment;
        const last = current[current.length - 1];
        if (!last || last[0] !== a[0] || last[1] !== a[1]) {
            current = [a];
            length = 0;
        }
        current.push(b);
        length += Math.hypot(a[0] - b[0], a[1] - b[1]);
        if (length > bestLength) {
            best = current;
            bestLength = length;
        }
    }
    return best;
}

/** Square buckets bound the collision search to labels near the new candidate. */
class LabelCollisions {
    private readonly buckets = new Map<number, Box[]>();
    private readonly columns: number;

    constructor(private readonly width: number, private readonly height: number) {
        this.columns = Math.ceil(width / 64) + 1;
    }

    /** Records the box and returns `true` unless it overlaps a box already added. */
    add(box: Box): boolean {
        const [left, top, right, bottom] = box;
        if (right <= 0 || bottom <= 0 || left >= this.width || top >= this.height) return false;
        const startX = Math.floor(Math.max(0, left) / 64), endX = Math.floor(Math.min(this.width, right) / 64);
        const startY = Math.floor(Math.max(0, top) / 64), endY = Math.floor(Math.min(this.height, bottom) / 64);
        for (let row = startY; row <= endY; row++) {
            for (let col = startX; col <= endX; col++) {
                if (this.buckets.get(row * this.columns + col)?.some(other =>
                    left < other[2] && right > other[0] && top < other[3] && bottom > other[1])) return false;
            }
        }
        for (let row = startY; row <= endY; row++) {
            for (let col = startX; col <= endX; col++) {
                const key = row * this.columns + col;
                const entries = this.buckets.get(key) ?? [];
                entries.push(box);
                this.buckets.set(key, entries);
            }
        }
        return true;
    }
}

/** Draws ready-to-place text above the map on a transparent, noninteractive canvas. */
export class LabelOverlay {
    private readonly labels = new Map<string, { style: LayerLabelStyle; features: Label[]; font: string }>();
    private canvas?: HTMLCanvasElement;
    private context?: CanvasRenderingContext2D;

    constructor(private readonly mapCanvas: HTMLCanvasElement) {}

    /** Whether any layer has at least one label to draw. */
    get hasLabels(): boolean { return [...this.labels.values()].some(layer => layer.features.length > 0); }

    /**
     * Whether labels were set for a layer.
     * @param id Layer id.
     * @returns `true` when the layer has a label entry, even an empty one.
     */
    hasLayer(id: string): boolean { return this.labels.has(id); }

    /**
     * Rebuilds a layer's labels from new features, keeping its style.
     * Does nothing when the layer has no labels.
     * @param id Layer id.
     * @param collection Features in workspace coordinates.
     */
    updateCollection(id: string, collection: FeatureCollection<Geometry | null>): void {
        const layer = this.labels.get(id);
        if (layer) this.set(id, collection, layer.style);
    }

    /**
     * Sets or replaces a layer's labels. Features whose property is not a
     * non-blank string or number, or whose geometry has no anchor, get no label.
     * @param id Layer id.
     * @param collection Features in workspace coordinates.
     * @param style Text style and the property to read.
     */
    set(id: string, collection: FeatureCollection<Geometry | null>, style: LayerLabelStyle): void {
        const features: Label[] = [];
        for (const [sourceIndex, feature] of collection.features.entries()) {
            const value = featureProperty(feature, style.property);
            if ((typeof value !== 'string' && typeof value !== 'number') || String(value).trim().length === 0) continue;
            const anchor = geometryAnchor(feature.geometry);
            if (anchor) features.push({ ...anchor, text: String(value), sourceIndex });
        }
        const font = (typeof document === 'undefined' ? undefined : document.createElement('span').style);
        if (font && style.font) {
            font.font = style.font;
            if (style.fontSize !== undefined) font.fontSize = `${style.fontSize}px`;
            if (style.fontFamily !== undefined) font.fontFamily = style.fontFamily;
        }
        this.labels.set(id, { style, features, font: font?.font || `${style.fontSize ?? 13}px ${style.fontFamily ?? 'sans-serif'}` });
        if (!this.hasLabels) this.releaseCanvas();
    }

    /**
     * Removes a layer's labels. The canvas is released when no labels remain.
     * @param id Layer id.
     */
    remove(id: string): void {
        this.labels.delete(id);
        if (!this.hasLabels) this.releaseCanvas();
    }

    /** Removes all labels and the overlay canvas. */
    destroy(): void {
        this.labels.clear();
        this.releaseCanvas();
    }

    private releaseCanvas(): void {
        this.canvas?.remove();
        this.canvas = undefined;
        this.context = undefined;
    }

    /**
     * Redraws all labels for the current view. The overlay canvas is created
     * and attached to the map canvas's parent on first use.
     * @param camera Map camera.
     * @param origin Workspace origin subtracted from label coordinates before projection.
     * @param width Viewport width in CSS pixels.
     * @param height Viewport height in CSS pixels.
     * @param pixelRatio Device pixels per CSS pixel.
     * @param orderedLayers Layer ids in draw order. Later layers place their labels first.
     * @param resolveState Returns a layer's state for this frame, or `undefined` to skip it.
     * @param heightAt Terrain height at a point relative to `origin`. Labels sit at height 0 when omitted.
     */
    render(
        camera: Camera, origin: readonly number[], width: number, height: number, pixelRatio: number,
        orderedLayers: readonly string[], resolveState: (id: string) => LabelRenderState | undefined,
        heightAt?: (x: number, y: number) => number,
    ): void {
        const host = this.mapCanvas.parentElement;
        if (!this.hasLabels || !host || !(width > 0 && height > 0)) return;
        if (!this.canvas) {
            const canvas = this.mapCanvas.ownerDocument.createElement('canvas');
            const context = canvas.getContext('2d');
            if (!context) return;
            canvas.dataset.autkLabels = '';
            canvas.setAttribute('aria-hidden', 'true');
            canvas.style.cssText = 'position:absolute;pointer-events:none;z-index:1';
            this.canvas = canvas;
            this.context = context;
        }
        const canvas = this.canvas;
        const context = this.context!;
        if (canvas.parentElement !== host) host.appendChild(canvas);
        const canvasWidth = Math.max(1, Math.round(width * pixelRatio));
        const canvasHeight = Math.max(1, Math.round(height * pixelRatio));
        if (canvas.width !== canvasWidth) canvas.width = canvasWidth;
        if (canvas.height !== canvasHeight) canvas.height = canvasHeight;
        Object.assign(canvas.style, { width: `${width}px`, height: `${height}px`,
            left: `${this.mapCanvas.offsetLeft}px`, top: `${this.mapCanvas.offsetTop}px` });
        context.setTransform(canvasWidth / width, 0, 0, canvasHeight / height, 0, 0);
        context.clearRect(0, 0, width, height);
        const project = screenProjector(camera.getViewProjectionMatrix(), origin, width, height, heightAt, true);

        const collisions = new LabelCollisions(width, height);
        // Walk from the last layer so later layers' labels win collisions.
        for (let index = orderedLayers.length - 1; index >= 0; index--) {
            const id = orderedLayers[index];
            const layer = this.labels.get(id);
            const state = layer && resolveState(id);
            if (!layer || !state?.visible || state.opacity <= 0) continue;
            const { style } = layer;
            const size = style.fontSize ?? 13;
            if (!(size > 0) || !Number.isFinite(size)) continue;
            const [left, top, right, bottom] = state.clip ?? [0, 0, 1, 1];
            if (left === right || top === bottom) continue;
            if (state.clip) {
                context.save();
                context.beginPath();
                context.rect(left * width, top * height, (right - left) * width, (bottom - top) * height);
                context.clip();
            }
            const halo = style.haloColor ? Math.max(style.haloWidth ?? 2, 0) : 0;
            context.globalAlpha = Math.max(0, Math.min(state.opacity, 1));
            context.font = layer.font;
            context.fillStyle = style.fillColor ?? '#222';
            context.textAlign = style.align ?? 'center';
            context.textBaseline = style.baseline ?? 'middle';
            if (halo > 0) {
                context.strokeStyle = style.haloColor!;
                context.lineWidth = halo * 2;
                context.lineJoin = 'round';
            }
            for (const label of layer.features) {
                if (state.isFeatureHidden?.(label.sourceIndex)) continue;
                if (label.path && style.placement !== 'point') {
                    const points = visibleLabelPath(label.path, project, [left * width, top * height, right * width, bottom * height]);
                    curvedLabel(context, label.text, points, halo, collisions);
                    continue;
                }
                const center = project(...label.point);
                if (!center || center[0] < left * width || center[1] < top * height
                    || center[0] > right * width || center[1] > bottom * height) continue;
                const [x, y] = center;
                const box = labelBox(context.measureText(label.text), x, y, 0, halo + 2);
                if (!collisions.add(box)) continue;
                context.save();
                context.translate(x, y);
                if (halo > 0) context.strokeText(label.text, 0, 0);
                context.fillText(label.text, 0, 0);
                context.restore();
            }
            if (state.clip) context.restore();
        }
    }
}
