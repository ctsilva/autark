/**
 * @module ResizeEvents
 * Canvas layout and device pixel ratio controller.
 *
 * This module defines the `ResizeEvents` class, which keeps the map viewport in
 * sync with the canvas layout size. It updates the camera and renderer using the
 * canvas's current CSS dimensions and the active device pixel ratio, then notifies
 * the map UI so overlay layout can react to the new viewport size.
 */

import { AutkMap } from './map';

/**
 * Keeps a map sized to its own canvas, including when a parent tab is revealed.
 */
export class ResizeEvents {
    /** Reference to the owning map instance. */
    private _map: AutkMap;

    /** Bound resize handler stored for add/remove listener symmetry. */
    private _onResize: () => void;
    private _observer?: ResizeObserver;
    private _lastSize?: [number, number, number];

    /**
     * Creates a resize interaction controller for a map instance.
     *
     * @param map Target map instance.
     */
    constructor(map: AutkMap) {
        this._map = map;
        this._onResize = () => this.resize(true);
    }

    /**
     * Observes canvas layout and listens for window changes that can change pixel ratio.
     */
    bindEvents(): void {
        window.addEventListener('resize', this._onResize);
        if (!this._observer && typeof ResizeObserver !== 'undefined') {
            this._observer = new ResizeObserver(() => this.resize());
            this._observer.observe(this._map.canvas);
        }
    }

    /**
     * Removes the resize listener from the window.
     *
     * This only removes the handler previously registered by
     * {@link ResizeEvents.bindEvents}.
     *
     * @returns Nothing. The bound window resize listener is detached.
     */
    destroyEvents(): void {
        window.removeEventListener('resize', this._onResize);
        this._observer?.disconnect();
        this._observer = undefined;
        this._lastSize = undefined;
    }

    /**
     * Synchronizes the map viewport with the canvas's current layout size.
     *
     * The method reads the canvas element's `clientWidth` and `clientHeight`,
     * uses `window.devicePixelRatio` with a fallback of `1`, then propagates the
     * updated dimensions to the camera, renderer, and UI. It does not modify the
     * canvas size directly in this class; resizing is delegated to the renderer.
     *
     * @returns Nothing. The camera, renderer, and UI are updated for the current viewport size.
     */
    resize(force = false): void {
        const canvas = this._map.canvas;
        const width = canvas.clientWidth;
        const height = canvas.clientHeight;
        const devicePixelRatio = window.devicePixelRatio || 1;
        if (!(width > 0 && height > 0)) {
            // A reveal at the previous size must still apply a view requested while hidden.
            this._lastSize = undefined;
            return;
        }
        const last = this._lastSize;
        if (!force && last && last[0] === width && last[1] === height && last[2] === devicePixelRatio) return;
        this._lastSize = [width, height, devicePixelRatio];
        this._map.resizeViewport(width, height, devicePixelRatio);
    }
}
