/**
 * @module DrawingInput
 * Input handling shared by the map's drawing tools.
 *
 * `GeometryEditor` and `RegionDrawer` both draw on an SVG overlay placed over
 * the map canvas. This module holds the input rules they share: how close the
 * second click of a double-click must land to add no vertex, which keyboard
 * targets the tools leave alone, how wheel events reach the canvas below the
 * overlay so the map can still zoom, and how a geographic path is projected for
 * a preview. Keeping these in one place stops the two tools from drifting apart.
 */

import type { LonLat } from '@urban-toolkit/autk-core';

/** Pixels: a second click this close to the previous one is part of a double-click and adds no vertex. */
export const DOUBLE_CLICK_DISTANCE = 4;

/**
 * Whether a keyboard event comes from a text input, text area, select, or editable element.
 * Drawing shortcuts such as Enter, Escape and Space ignore these targets.
 *
 * @param target The event target.
 * @returns `true` when the target accepts typed text or a selection.
 */
export function isEditableTarget(target: EventTarget | null): boolean {
    const element = target as { tagName?: string; isContentEditable?: boolean } | null;
    return Boolean(element?.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/i.test(element?.tagName ?? ''));
}

/**
 * Forwards a wheel gesture from a drawing overlay to the canvas beneath it, so the map still zooms.
 * The original event's default action is prevented.
 *
 * @param event Wheel event received by the overlay.
 * @param canvas Map canvas that receives the copy.
 * @param bubbles Whether the copy bubbles from the canvas.
 */
export function forwardDrawingWheel(event: WheelEvent, canvas: HTMLCanvasElement, bubbles = false): void {
    event.preventDefault();
    canvas.dispatchEvent(new WheelEvent('wheel', {
        deltaX: event.deltaX, deltaY: event.deltaY, deltaMode: event.deltaMode,
        clientX: event.clientX, clientY: event.clientY, cancelable: true, bubbles,
        ctrlKey: event.ctrlKey, shiftKey: event.shiftKey, altKey: event.altKey, metaKey: event.metaKey,
    }));
}

/**
 * Projects a geographic path to the screen, sampling each edge so a preview can follow terrain.
 * Edges are interpolated in longitude and latitude before projection. A closed path includes the
 * edge back to its first vertex but does not repeat that vertex.
 *
 * @param path Vertices in longitude and latitude.
 * @param closed Whether to include the edge from the last vertex to the first.
 * @param steps Samples per edge. 1 projects only the vertices.
 * @param project Converts longitude and latitude to canvas pixels, or returns `null` when the point cannot be shown.
 * @returns Canvas positions in path order, with `null` where a sample could not be projected.
 * A path with fewer than two vertices is projected vertex by vertex.
 */
export function projectDrawingPath(
    path: readonly LonLat[], closed: boolean, steps: number,
    project: (point: LonLat) => LonLat | null,
): (LonLat | null)[] {
    if (path.length < 2) return path.map(project);
    const result: (LonLat | null)[] = [];
    const edges = closed ? path.length : path.length - 1;
    for (let edge = 0; edge < edges; edge++) {
        const [ax, ay] = path[edge];
        const [bx, by] = path[(edge + 1) % path.length];
        for (let index = 0; index < steps; index++) {
            const t = index / steps;
            result.push(project([ax + (bx - ax) * t, ay + (by - ay) * t]));
        }
    }
    if (!closed) result.push(project(path[path.length - 1]));
    return result;
}
