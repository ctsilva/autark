/**
 * @module GeometryEditor
 * Interactive drawing and vertex editing of points, lines and polygons on a map.
 *
 * `GeometryEditor` places an SVG overlay over the map canvas. With a drawing
 * tool active the overlay takes the pointer: a click adds a vertex, and Enter,
 * a double click or a click on a polygon's first vertex finishes the geometry
 * and emits a `draw` event. In edit mode only the vertex handles take the
 * pointer, so the map still responds elsewhere; dragging a handle moves that
 * vertex and emits an `edit` event when the result is valid. Escape clears the
 * draft or reverts a drag.
 *
 * Vertices are stored in longitude/latitude and projected to the screen again
 * on every map view change, so the overlay follows the camera; redraws are
 * coalesced to one per animation frame. Positions snap to the nearest snap
 * target within `snapDistance` pixels, the same distance used to grab a vertex
 * and to close a polygon. Wheel events on the overlay are forwarded to the
 * canvas so the map can still zoom while drawing, and holding Space lets
 * pointer events through to the map so it can be panned mid-drawing. Committed
 * polygons have a counterclockwise outer ring and clockwise holes, as RFC 7946
 * recommends.
 */

import { EventEmitter, lonLatToCrs, type LonLat } from '@urban-toolkit/autk-core';
import type { LineString, Point, Polygon, Position } from 'geojson';

import { DOUBLE_CLICK_DISTANCE, forwardDrawingWheel, isEditableTarget, projectDrawingPath } from './drawing-input';
import type { AutkMap } from './map';
import { MapRuntimeEvent } from './types-events';

/** GeoJSON geometry types the editor can draw and edit. */
export type EditableGeometry = Point | LineString | Polygon;
/** Active drawing tool: a geometry type to draw, or `'none'` when not drawing. */
export type GeometryEditorTool = 'none' | EditableGeometry['type'];

/** Options for {@link GeometryEditor}. */
export interface GeometryEditorOptions {
    /** Hit distance in displayed pixels for snapping, grabbing a vertex, and closing the ring. Defaults to 8. */
    snapDistance?: number;
}

/** Events emitted by {@link GeometryEditor.events}. */
export interface GeometryEditorEvents extends Record<string, unknown> {
    /** A drawing was finished. Polygon rings are closed. */
    draw: { geometry: EditableGeometry };
    /** A vertex drag ended with a valid geometry. Polygon rings are closed. */
    edit: { geometry: EditableGeometry };
}

/** A vertex reference: index of the line or ring in `paths`, and index of the vertex in it. */
type Vertex = { path: number; index: number };
/** A pointer press in progress. For a vertex drag it holds the vertex and its position before the drag. */
type Gesture = { id: number; start: LonLat; vertex?: Vertex; original?: Position };

const svgNamespace = 'http://www.w3.org/2000/svg';
const sameLocation = (a: Position, b: Position) => a[0] === b[0] && a[1] === b[1];

/** Draws geographic GeoJSON and moves vertices of an existing geometry on a map. */
export class GeometryEditor {
    /** Emits `draw` and `edit` events. */
    readonly events = new EventEmitter<GeometryEditorEvents>();
    private readonly overlay: SVGSVGElement;
    private readonly shape: SVGPathElement;
    private readonly handles: SVGGElement;
    private readonly snapDistance: number;
    private readonly removeDestroyListener: () => void;
    private tool: GeometryEditorTool = 'none';
    /** Type of the geometry open in edit mode, or null when not editing. */
    private editing: EditableGeometry['type'] | null = null;
    /** Vertices in longitude/latitude, one array per line or ring. Rings are stored without the closing vertex. */
    private paths: Position[][] = [];
    private snapTargets: { coordinate: LonLat; projected: LonLat }[] = [];
    /** Ground position under the pointer while drawing, drawn as a preview of the next vertex. */
    private cursor: LonLat | null = null;
    private gesture: Gesture | null = null;
    /** Time and position of the last vertex click, used to ignore the second click of a double-click. */
    private lastClick?: { time: number; point: LonLat };
    /** Whether Space is held, letting pointer events through to the map so it can be panned. */
    private panning = false;
    /** Pending animation frame for a coalesced redraw, or 0. */
    private frame = 0;
    private destroyed = false;

    /**
     * Creates the overlay and appends it to `host`. The editor starts inactive.
     *
     * @param map Map whose canvas the overlay covers. The editor destroys itself when the map is destroyed.
     * @param host The host is the positioned element containing the map canvas.
     * @param options Editor options.
     */
    constructor(private readonly map: AutkMap, host: HTMLElement, options: GeometryEditorOptions = {}) {
        this.snapDistance = Math.max(0, options.snapDistance ?? 8);
        this.overlay = document.createElementNS(svgNamespace, 'svg');
        this.overlay.setAttribute('aria-label', 'Map geometry editor');
        this.overlay.setAttribute('tabindex', '-1');
        this.overlay.style.cssText = 'position:absolute;display:none;pointer-events:none;touch-action:none;z-index:2;outline:none';
        this.shape = document.createElementNS(svgNamespace, 'path');
        this.shape.setAttribute('stroke', '#1671c9');
        this.shape.setAttribute('stroke-width', '2');
        this.shape.setAttribute('fill-rule', 'evenodd');
        this.handles = document.createElementNS(svgNamespace, 'g');
        this.overlay.append(this.shape, this.handles);
        host.append(this.overlay);
        this.overlay.addEventListener('pointerdown', this.onDown);
        this.overlay.addEventListener('pointermove', this.onMove);
        this.overlay.addEventListener('pointerup', this.onUp);
        this.overlay.addEventListener('pointercancel', this.onCancel);
        this.overlay.addEventListener('lostpointercapture', this.onCancel);
        this.overlay.addEventListener('pointerleave', () => {
            this.cursor = null;
            this.render();
        });
        this.overlay.addEventListener('keydown', this.onKey);
        this.overlay.addEventListener('dblclick', event => {
            event.preventDefault();
            this.finish();
        });
        this.overlay.addEventListener('wheel', this.onWheel, { passive: false });
        window.addEventListener('keyup', this.onKeyUp);
        window.addEventListener('blur', this.stopPanning);
        this.map.events.on(MapRuntimeEvent.VIEW_CHANGE, this.scheduleRender);
        this.removeDestroyListener = map.onDestroy(() => this.destroy());
    }

    /**
     * Starts a drawing tool or returns the pointer to the map.
     *
     * Leaves edit mode and discards any draft.
     *
     * @param tool Geometry type to draw, or `'none'` to stop drawing.
     */
    setTool(tool: GeometryEditorTool): void {
        if (this.destroyed) return;
        this.editing = null;
        this.cancel();
        this.tool = tool;
        this.activate();
    }

    /**
     * Opens a copy of a geographic geometry for vertex dragging, including polygon holes.
     *
     * Turns off the drawing tool. The input geometry is not modified.
     *
     * @param geometry Geometry in longitude/latitude to edit.
     */
    edit(geometry: EditableGeometry): void {
        if (this.destroyed) return;
        this.cancel();
        this.tool = 'none';
        this.editing = geometry.type;
        const paths = geometry.type === 'Point' ? [[geometry.coordinates]]
            : geometry.type === 'LineString' ? [geometry.coordinates] : geometry.coordinates;
        this.paths = paths.map(path => {
            const vertices = geometry.type === 'Polygon' && path.length > 1 && sameLocation(path[0], path[path.length - 1])
                ? path.slice(0, -1) : path;
            return vertices.map(position => [...position]);
        });
        this.activate();
    }

    /**
     * Replaces the geographic vertices available for snapping.
     *
     * @param targets Snap positions in longitude/latitude.
     */
    setSnapTargets(targets: readonly LonLat[]): void {
        this.snapTargets = targets.flatMap(([longitude, latitude]) => {
            try {
                const projected = lonLatToCrs(this.map.workspaceCrs, longitude, latitude);
                return [{ coordinate: [longitude, latitude], projected }];
            } catch {
                return [];
            }
        });
    }

    /**
     * Commits a valid draft, leaving the drawing tool active for the next geometry.
     *
     * Emits `draw` with the geometry and clears the draft.
     *
     * @returns `true` when a geometry was emitted; `false` when no drawing tool
     * is active, a pointer press is in progress, or the draft has too few
     * distinct vertices (1 for a point, 2 for a line, 3 for a polygon).
     */
    finish(): boolean {
        const points = this.paths[0] ?? [];
        if (this.tool === 'none' || this.gesture) return false;
        const minimum = this.tool === 'Point' ? 1 : this.tool === 'LineString' ? 2 : 3;
        if (new Set(points.map(([x, y]) => `${x},${y}`)).size < minimum) return false;
        const geometry = this.toGeometry(this.tool);
        this.paths = [[]];
        this.cursor = null;
        this.render();
        this.events.emit('draw', { geometry });
        return true;
    }

    /**
     * Clears the draft or reverts the current drag.
     *
     * In edit mode the geometry is kept; only an unfinished vertex drag is undone.
     */
    cancel(): void {
        this.revertDrag();
        this.lastClick = undefined;
        this.stopPanning();
        if (!this.editing) this.paths = [[]];
        this.cursor = null;
        this.render();
    }

    /** Removes the overlay and stops listening to the map. Later calls do nothing. */
    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.map.events.off(MapRuntimeEvent.VIEW_CHANGE, this.scheduleRender);
        window.removeEventListener('keyup', this.onKeyUp);
        window.removeEventListener('blur', this.stopPanning);
        cancelAnimationFrame(this.frame);
        this.removeDestroyListener?.();
        this.overlay.remove();
    }

    /** Shows or hides the overlay and sets whether it takes pointer events for the current mode. */
    private activate(): void {
        const active = this.tool !== 'none' || this.editing !== null;
        this.overlay.style.display = active ? 'block' : 'none';
        this.overlay.style.pointerEvents = this.tool === 'none' ? 'none' : 'all';
        this.overlay.style.cursor = this.editing ? 'grab' : 'crosshair';
        this.render();
        if (this.tool !== 'none') this.overlay.focus({ preventScroll: true });
    }

    /** Pointer position in CSS pixels relative to the map canvas. */
    private screen(event: PointerEvent): LonLat {
        const rect = this.map.canvas.getBoundingClientRect();
        return [event.clientX - rect.left, event.clientY - rect.top];
    }

    /** Returns the entry whose screen position is nearest to `at` and within `limit` pixels. Ties keep the earlier entry. */
    private closest<T>(at: LonLat, entries: Iterable<T>, pixelFor: (entry: T) => LonLat | null | undefined,
        limit = this.snapDistance): T | undefined {
        let nearest: T | undefined;
        let distance = limit;
        for (const entry of entries) {
            const pixel = pixelFor(entry);
            if (!pixel) continue;
            const candidate = Math.hypot(pixel[0] - at[0], pixel[1] - at[1]);
            if (candidate > distance || (candidate === distance && nearest !== undefined)) continue;
            nearest = entry;
            distance = candidate;
        }
        return nearest;
    }

    /** Converts a screen position to longitude/latitude, snapped to the nearest snap target within `snapDistance`. */
    private ground(at: LonLat): LonLat | null {
        const ground = this.map.screenToLonLat(...at);
        if (!ground) return null;
        const project = this.map.workspaceToScreen();
        return this.closest(at, this.snapTargets, target => project?.(...target.projected))?.coordinate ?? ground;
    }

    private onDown = (event: PointerEvent): void => {
        if (this.gesture || event.button !== 0 || !event.isPrimary) return;
        this.overlay.focus({ preventScroll: true });
        const start = this.screen(event);
        if (this.editing) {
            const vertices = this.paths.flatMap((path, ring) =>
                path.map((_, index) => ({ path: ring, index })));
            const vertex = this.closest(start, vertices, ref => {
                const [longitude, latitude] = this.vertex(ref);
                return this.map.lonLatToScreen(longitude, latitude);
            });
            if (!vertex) return;
            this.gesture = { id: event.pointerId, start, vertex, original: this.vertex(vertex) };
        } else {
            // A drawing press adds its vertex on release, in onUp.
            this.gesture = { id: event.pointerId, start };
        }
        this.overlay.setPointerCapture(event.pointerId);
    };

    private onMove = (event: PointerEvent): void => {
        if (this.gesture && this.gesture.id !== event.pointerId) return;
        const position = this.ground(this.screen(event));
        if (this.gesture?.vertex && position) this.moveVertex(this.gesture, position);
        if (this.tool !== 'none') this.cursor = position;
        this.scheduleRender();
    };

    private onUp = (event: PointerEvent): void => {
        const gesture = this.gesture;
        if (!gesture || gesture.id !== event.pointerId) return;
        this.gesture = null;
        const at = this.screen(event);
        const position = this.ground(at);
        const distance = Math.hypot(at[0] - gesture.start[0], at[1] - gesture.start[1]);
        if (gesture.vertex && this.editing) {
            if (position && distance > 0) this.moveVertex(gesture, position);
            if (!sameLocation(this.vertex(gesture.vertex), gesture.original!)) {
                if (this.validPaths(this.editing)) {
                    this.render();
                    this.events.emit('edit', { geometry: this.toGeometry(this.editing) });
                    return;
                }
                // The drag left too few distinct vertices, so undo it.
                this.paths[gesture.vertex.path][gesture.vertex.index] = gesture.original!;
            }
        // While drawing, a press that moves more than 6 px is not a click and adds no vertex.
        } else if (position && distance <= 6 && this.tool !== 'none') {
            const previous = this.lastClick;
            if (previous && event.timeStamp - previous.time < 500 &&
                Math.hypot(at[0] - previous.point[0], at[1] - previous.point[1]) <= DOUBLE_CLICK_DISTANCE) return;
            this.lastClick = { time: event.timeStamp, point: at };
            const path = this.paths[0];
            // A click on the first vertex closes the polygon.
            if (this.tool === 'Polygon' && path.length >= 3 &&
                this.closest(at, [path[0]], ([longitude, latitude]) => this.map.lonLatToScreen(longitude, latitude))) {
                this.finish();
                return;
            }
            if (!path.length || !sameLocation(path[path.length - 1], position)) path.push(position);
            if (this.tool === 'Point') this.finish();
        }
        this.render();
    };

    /** Whether every path has the minimum number of distinct vertices for the geometry type. */
    private validPaths(type: EditableGeometry['type']): boolean {
        const minimum = type === 'Point' ? 1 : type === 'LineString' ? 2 : 3;
        return this.paths.every(path => new Set(path.map(([x, y]) => `${x},${y}`)).size >= minimum);
    }

    private vertex({ path, index }: Vertex): Position {
        return this.paths[path][index];
    }

    /** Moves the dragged vertex, keeping any coordinates after longitude and latitude, such as elevation. */
    private moveVertex(gesture: Gesture, position: LonLat): void {
        const { path, index } = gesture.vertex!;
        this.paths[path][index] = [...position, ...gesture.original!.slice(2)];
    }

    /** Ends any gesture and restores a dragged vertex to its position before the drag. */
    private revertDrag(): void {
        const gesture = this.gesture;
        this.gesture = null;
        if (gesture?.vertex) this.paths[gesture.vertex.path][gesture.vertex.index] = gesture.original!;
        if (gesture && this.overlay.hasPointerCapture(gesture.id)) this.overlay.releasePointerCapture(gesture.id);
    }

    private onCancel = (event: PointerEvent): void => {
        if (event.pointerId === this.gesture?.id) this.cancel();
    };

    private onKey = (event: KeyboardEvent): void => {
        if (event.defaultPrevented || isEditableTarget(event.target)) return;
        if (event.code === 'Space' && this.tool !== 'none' && !this.gesture) {
            event.preventDefault();
            this.panning = true;
            this.overlay.style.pointerEvents = 'none';
            this.cursor = null;
            this.render();
        }
        if (event.key === 'Enter' && this.finish()) event.preventDefault();
        if (event.key === 'Escape') {
            event.preventDefault();
            this.cancel();
        }
    };

    /** Ends Space panning. Listens on the window, since the overlay can lose focus while the map is dragged. */
    private onKeyUp = (event: KeyboardEvent): void => {
        if (event.code === 'Space') this.stopPanning();
    };

    /** Returns the pointer to the drawing tool and refocuses the overlay. Also runs when the window loses focus. */
    private stopPanning = (): void => {
        if (!this.panning) return;
        this.panning = false;
        this.overlay.style.pointerEvents = this.tool === 'none' ? 'none' : 'all';
        if (this.tool !== 'none' && document.hasFocus()) this.overlay.focus({ preventScroll: true });
    };

    /** Forwards wheel events to the canvas below, so the map still zooms. */
    private onWheel = (event: WheelEvent): void => {
        forwardDrawingWheel(event, this.map.canvas);
    };

    /** Builds a GeoJSON copy of the paths. Polygon rings get their closing vertex back. */
    private toGeometry(type: EditableGeometry['type']): EditableGeometry {
        const paths = this.paths.map(path => path.map(position => [...position]));
        if (type === 'Point') return { type, coordinates: paths[0][0] };
        if (type === 'LineString') return { type, coordinates: paths[0] };
        return { type, coordinates: paths.map((path, index) => {
            const area = path.reduce((sum, [x, y], vertex) => {
                const [nextX, nextY] = path[(vertex + 1) % path.length];
                const dx = ((nextX - x + 540) % 360) - 180;
                return sum - dx * (nextY + y);
            }, 0);
            if (area !== 0 && (area > 0) !== (index === 0)) path.reverse();
            return [...path, [...path[0]]];
        }) };
    }

    /** Redraws in the next animation frame, at most once per frame. */
    private scheduleRender = (): void => {
        if (this.frame) return;
        this.frame = requestAnimationFrame(() => {
            this.frame = 0;
            this.render();
        });
    };

    /** Positions the overlay on the canvas and redraws the shape and vertex handles for the current view. */
    private render = (): void => {
        if (this.destroyed || (this.tool === 'none' && !this.editing)) return;
        const canvas = this.map.canvas;
        const rect = canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        this.overlay.style.left = `${canvas.offsetLeft}px`;
        this.overlay.style.top = `${canvas.offsetTop}px`;
        this.overlay.style.width = `${canvas.offsetWidth}px`;
        this.overlay.style.height = `${canvas.offsetHeight}px`;
        this.overlay.setAttribute('viewBox', `0 0 ${rect.width} ${rect.height}`);
        const isPolygon = (this.editing ?? this.tool) === 'Polygon';
        const screen = ([x, y]: LonLat) => this.map.lonLatToScreen(x, y);
        const vertices = this.paths.flatMap(path => path.map(([x, y]) => screen([x, y])))
            .filter(point => point !== null);
        // The pointer position previews the next segment.
        const paths = this.paths.map(path => path.map(([x, y]): LonLat => [x, y]));
        if (this.cursor && this.tool !== 'Point') paths[0]?.push(this.cursor);
        this.shape.setAttribute('fill', isPolygon ? '#1671c938' : 'none');
        this.shape.setAttribute('d', paths.map(vertices => {
            const closed = isPolygon && vertices.length >= 3;
            const path = projectDrawingPath(vertices, closed, this.map.hasTerrain ? 12 : 1, screen);
            // A vertex that cannot be projected breaks the path; the next one starts a new subpath.
            const visible = path.map((point, index) => point
                ? `${index && path[index - 1] ? 'L' : 'M'}${point[0]} ${point[1]}` : '').join(' ');
            return closed && path.every(Boolean) ? `${visible} Z` : visible;
        }).join(' '));
        for (const [index, [x, y]] of vertices.entries()) {
            let handle = this.handles.children[index];
            if (!handle) {
                const circle = document.createElementNS(svgNamespace, 'circle');
                circle.setAttribute('r', '4');
                circle.setAttribute('fill', 'white');
                circle.setAttribute('stroke', '#1671c9');
                this.handles.append(circle);
                handle = circle;
            }
            handle.setAttribute('cx', String(x));
            handle.setAttribute('cy', String(y));
            handle.setAttribute('pointer-events', this.panning ? 'none' : 'all');
        }
        while (this.handles.children.length > vertices.length) this.handles.lastElementChild?.remove();
    };
}
