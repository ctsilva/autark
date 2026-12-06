import { EventEmitter, type LonLat } from '@urban-toolkit/autk-core';
import type { LineString, Point, Polygon, Position } from 'geojson';

import type { AutkMap } from './map';
import { MapRuntimeEvent } from './types-events';

export type EditableGeometry = Point | LineString | Polygon;
export type GeometryEditorTool = 'none' | EditableGeometry['type'];

export interface GeometryEditorOptions {
    /** Maximum distance in displayed pixels for snapping to a target vertex. Defaults to 8. */
    snapDistance?: number;
}

export interface GeometryEditorEvents extends Record<string, unknown> {
    draw: { geometry: EditableGeometry };
    edit: { geometry: EditableGeometry };
}

type Vertex = { path: number; index: number };
type Gesture = { id: number; start: LonLat; vertex?: Vertex; original?: Position };

const svgNamespace = 'http://www.w3.org/2000/svg';
const sameLocation = (a: Position, b: Position) => a[0] === b[0] && a[1] === b[1];

/** Draws geographic GeoJSON and moves vertices of an existing geometry on a map. */
export class GeometryEditor {
    readonly events = new EventEmitter<GeometryEditorEvents>();
    private readonly overlay: SVGSVGElement;
    private readonly shape: SVGPathElement;
    private readonly handles: SVGGElement;
    private readonly snapDistance: number;
    private readonly removeDestroyListener: () => void;
    private tool: GeometryEditorTool = 'none';
    private editing: EditableGeometry['type'] | null = null;
    private paths: Position[][] = [];
    private snapTargets: LonLat[] = [];
    private cursor: LonLat | null = null;
    private gesture: Gesture | null = null;
    private destroyed = false;

    /** The host is the positioned element containing the map canvas. */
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
        this.overlay.addEventListener('dblclick', () => this.finish());
        this.overlay.addEventListener('wheel', this.onWheel, { passive: false });
        this.map.events.on(MapRuntimeEvent.VIEW_CHANGE, this.render);
        this.removeDestroyListener = map.onDestroy(() => this.destroy());
    }

    /** Starts a drawing tool or returns the pointer to the map. */
    setTool(tool: GeometryEditorTool): void {
        if (this.destroyed) return;
        this.editing = null;
        this.cancel();
        this.tool = tool;
        this.activate();
    }

    /** Opens a copy of a geographic geometry for vertex dragging, including polygon holes. */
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

    /** Replaces the geographic vertices available for snapping. */
    setSnapTargets(targets: readonly LonLat[]): void {
        this.snapTargets = targets.map(([longitude, latitude]) => [longitude, latitude]);
    }

    /** Commits a valid draft, leaving the drawing tool active for the next geometry. */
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

    /** Clears the draft or reverts the current drag. */
    cancel(): void {
        this.revertDrag();
        if (!this.editing) this.paths = [[]];
        this.cursor = null;
        this.render();
    }

    destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;
        this.map.events.off(MapRuntimeEvent.VIEW_CHANGE, this.render);
        this.removeDestroyListener?.();
        this.overlay.remove();
    }

    private activate(): void {
        const active = this.tool !== 'none' || this.editing !== null;
        this.overlay.style.display = active ? 'block' : 'none';
        this.overlay.style.pointerEvents = this.tool === 'none' ? 'none' : 'all';
        this.overlay.style.cursor = this.editing ? 'grab' : 'crosshair';
        this.render();
        if (this.tool !== 'none') this.overlay.focus({ preventScroll: true });
    }

    private screen(event: PointerEvent): LonLat {
        const rect = this.map.canvas.getBoundingClientRect();
        return [event.clientX - rect.left, event.clientY - rect.top];
    }

    private closest<T>(at: LonLat, entries: Iterable<T>, position: (entry: T) => Position, limit = this.snapDistance): T | undefined {
        let nearest: T | undefined;
        let distance = limit;
        for (const entry of entries) {
            const [longitude, latitude] = position(entry);
            const pixel = this.map.lonLatToScreen(longitude, latitude);
            if (!pixel) continue;
            const candidate = Math.hypot(pixel[0] - at[0], pixel[1] - at[1]);
            if (candidate > distance || (candidate === distance && nearest !== undefined)) continue;
            nearest = entry;
            distance = candidate;
        }
        return nearest;
    }

    private ground(at: LonLat): LonLat | null {
        const ground = this.map.screenToLonLat(...at);
        if (!ground) return null;
        return this.closest(at, this.snapTargets, vertex => vertex) ?? ground;
    }

    private onDown = (event: PointerEvent): void => {
        if (this.gesture || event.button !== 0 || !event.isPrimary) return;
        this.overlay.focus({ preventScroll: true });
        const start = this.screen(event);
        if (this.editing) {
            const vertices = this.paths.flatMap((path, ring) =>
                path.map((_, index) => ({ path: ring, index })));
            const vertex = this.closest(start, vertices, ref => this.vertex(ref), 8);
            if (!vertex) return;
            this.gesture = { id: event.pointerId, start, vertex, original: this.vertex(vertex) };
        } else {
            this.gesture = { id: event.pointerId, start };
        }
        this.overlay.setPointerCapture(event.pointerId);
    };

    private onMove = (event: PointerEvent): void => {
        if (this.gesture && this.gesture.id !== event.pointerId) return;
        const position = this.ground(this.screen(event));
        if (this.gesture?.vertex && position) this.moveVertex(this.gesture, position);
        if (this.tool !== 'none') this.cursor = position;
        this.render();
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
                this.paths[gesture.vertex.path][gesture.vertex.index] = gesture.original!;
            }
        } else if (position && distance <= 6 && this.tool !== 'none') {
            const path = this.paths[0];
            if (this.tool === 'Polygon' && path.length >= 3 &&
                this.closest(at, [path[0]], vertex => vertex, 8)) {
                this.finish();
                return;
            }
            if (!path.length || !sameLocation(path[path.length - 1], position)) path.push(position);
            if (this.tool === 'Point') this.finish();
        }
        this.render();
    };

    private validPaths(type: EditableGeometry['type']): boolean {
        const minimum = type === 'Point' ? 1 : type === 'LineString' ? 2 : 3;
        return this.paths.every(path => new Set(path.map(([x, y]) => `${x},${y}`)).size >= minimum);
    }

    private vertex({ path, index }: Vertex): Position {
        return this.paths[path][index];
    }

    private moveVertex(gesture: Gesture, position: LonLat): void {
        const { path, index } = gesture.vertex!;
        this.paths[path][index] = [...position, ...gesture.original!.slice(2)];
    }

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
        if (event.key === 'Enter' && this.finish()) event.preventDefault();
        if (event.key === 'Escape') {
            event.preventDefault();
            this.cancel();
        }
    };

    private onWheel = (event: WheelEvent): void => {
        event.preventDefault();
        this.map.canvas.dispatchEvent(new WheelEvent('wheel', {
            deltaX: event.deltaX, deltaY: event.deltaY, deltaMode: event.deltaMode,
            clientX: event.clientX, clientY: event.clientY, cancelable: true,
            ctrlKey: event.ctrlKey, shiftKey: event.shiftKey,
        }));
    };

    private toGeometry(type: EditableGeometry['type']): EditableGeometry {
        const paths = this.paths.map(path => path.map(position => [...position]));
        if (type === 'Point') return { type, coordinates: paths[0][0] };
        if (type === 'LineString') return { type, coordinates: paths[0] };
        return { type, coordinates: paths.map(path => [...path, [...path[0]]]) };
    }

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
        const paths = this.paths.map(path => path.map(([x, y]) => this.map.lonLatToScreen(x, y)));
        const vertices = paths.flat().filter(point => point !== null);
        if (this.cursor && this.tool !== 'Point') paths[0]?.push(this.map.lonLatToScreen(...this.cursor));
        this.shape.setAttribute('fill', isPolygon ? '#1671c938' : 'none');
        this.shape.setAttribute('d', paths.map(path => {
            const visible = path.map((point, index) => point
                ? `${index && path[index - 1] ? 'L' : 'M'}${point[0]} ${point[1]}` : '').join(' ');
            return isPolygon && path.length >= 3 && path.every(Boolean) ? `${visible} Z` : visible;
        }).join(' '));
        this.handles.replaceChildren(...vertices.map(([x, y]) => {
            const handle = document.createElementNS(svgNamespace, 'circle');
            handle.setAttribute('cx', String(x));
            handle.setAttribute('cy', String(y));
            handle.setAttribute('r', '4');
            handle.setAttribute('fill', 'white');
            handle.setAttribute('stroke', '#1671c9');
            handle.style.pointerEvents = 'all';
            return handle;
        }));
    };
}
