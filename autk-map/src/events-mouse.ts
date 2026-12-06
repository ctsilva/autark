/**
 * @module MouseEvents
 * Pointer and mouse interaction controller for the map canvas.
 *
 * This module defines the `MouseEvents` class, which translates DOM pointer,
 * wheel, and double-click input into camera navigation and picking behavior
 * for an `AutkMap` instance. It coordinates drag state, pointer-position
 * tracking, and pointer capture so drags continue outside the canvas.
 */

import { AutkMap } from './map';

/**
 * Handles pointer interactions for the map canvas.
 *
 * This controller binds DOM pointer, wheel, and double-click events to the
 * map camera and active picking layer. It is responsible for panning,
 * orbit-style rotation, scroll-wheel zooming, and forwarding double-click
 * positions to the currently pick-enabled layer.
 *
 * Each map listens on its canvas and captures only pointers that start on it.
 */
export class MouseEvents {
    /** Reference to the owning map instance. */
    private _map!: AutkMap;
    /** Last recorded pointer position in canvas-local CSS pixels. */
    private _lastPoint: number[];
    /** Mouse or pen pointer currently dragging, separate from touch gestures. */
    private _dragPointer: number | null = null;
    private _dragMoved = false;
    private _suppressClick = false;
    private _wheelSettle: ReturnType<typeof setTimeout> | undefined;
    /** Active touch pointers keyed by pointer id, stored in canvas-local CSS pixels. */
    private _activePointers: Map<number, number[]> = new Map();
    /** Previous two-finger gesture center in canvas-local CSS pixels. */
    private _lastGestureCenter: number[] | null = null;
    /** Previous two-finger distance in canvas-local CSS pixels. */
    private _lastGestureDistance: number | null = null;

    /** Bound wheel handler reference used for safe add/remove listener calls. */
    private _onWheel: (e: WheelEvent) => void;
    /** Bound pointerdown handler reference used for safe add/remove listener calls. */
    private _onPointerDown: (e: PointerEvent) => void;
    /** Bound pointerup handler reference used for safe add/remove listener calls. */
    private _onPointerUp: (e: PointerEvent) => void;
    /** Bound pointercancel handler reference used for safe add/remove listener calls. */
    private _onPointerCancel: (e: PointerEvent) => void;
    /** Bound contextmenu handler reference used for safe add/remove listener calls. */
    private _onContextMenu: (e: MouseEvent) => void;
    /** Bound pointermove handler reference used for safe add/remove listener calls. */
    private _onPointerMove: (e: PointerEvent) => void;
    /** Bound double-click handler reference used for safe add/remove listener calls. */
    private _onDblClick: (e: MouseEvent) => void;
    private _onClick: (e: MouseEvent) => void;
    /** Previous inline touch-action value restored during teardown. */
    private _previousTouchAction: string = '';
    /** Previous inline iOS touch callout value restored during teardown. */
    private _previousWebkitTouchCallout: string = '';
    private hoverTimer: ReturnType<typeof setTimeout> | null = null;
    private lastHoverAt = -Infinity;
    private hoverPoint: [number, number, number, number] | null = null;
    private readonly onHoverLeave = () => this.endHover();

    /**
     * Creates a mouse and pointer interaction controller for a map instance.
     *
     * @param map Map instance whose camera navigation and picking behavior are controlled by pointer input.
     */
    constructor(map: AutkMap) {
        this._map = map;
        this._lastPoint = [0, 0];

        this._onWheel = this.mouseWheel.bind(this);
        this._onPointerDown = this.pointerDown.bind(this);
        this._onPointerUp = this.pointerUp.bind(this);
        this._onPointerCancel = this.pointerUp.bind(this);
        this._onContextMenu = this.contextMenu.bind(this);
        this._onPointerMove = this.pointerMove.bind(this);
        this._onDblClick = this.mouseDoubleClick.bind(this);
        this._onClick = this.mouseClick.bind(this);
    }

    /**
     * Attaches all pointer listeners.
     *
     * Pointer capture keeps an active drag on the canvas through release or cancellation.
     *
     * @returns Attaches the bound event handlers to the canvas and document.
     */
    bindEvents(): void {
        const canvas = this._map.renderer.canvas;
        const canvasStyle = canvas.style;

        this._previousTouchAction = canvasStyle.touchAction;
        this._previousWebkitTouchCallout = canvasStyle.getPropertyValue('-webkit-touch-callout');

        this.updateTouchAction();
        canvasStyle.setProperty('-webkit-touch-callout', 'none');

        canvas.addEventListener('wheel', this._onWheel, { passive: false });
        canvas.addEventListener('contextmenu', this._onContextMenu);
        canvas.addEventListener('dblclick', this._onDblClick, false);
        canvas.addEventListener('click', this._onClick);
        canvas.addEventListener('pointerleave', this.onHoverLeave);
        canvas.addEventListener('pointerdown', this._onPointerDown);
        canvas.addEventListener('pointermove', this._onPointerMove);
        canvas.addEventListener('pointerup', this._onPointerUp);
        canvas.addEventListener('pointercancel', this._onPointerCancel);
        canvas.addEventListener('lostpointercapture', this._onPointerCancel);
        const view = canvas.ownerDocument?.defaultView;
        view?.addEventListener('pointerup', this._onOutsideRelease, true);
        view?.addEventListener('pointercancel', this._onOutsideRelease, true);
        view?.addEventListener('blur', this._onWindowBlur);
    }

    /**
     * Removes all pointer listeners.
     *
     * This should be called during map teardown to prevent further pointer
     * handling and to release the listener references registered by
     * `bindEvents()`.
     *
     * @returns Detaches the registered event handlers from the canvas.
     */
    destroyEvents(): void {
        const canvas = this._map.renderer.canvas;
        const canvasStyle = canvas.style;

        canvasStyle.touchAction = this._previousTouchAction;
        canvasStyle.setProperty('-webkit-touch-callout', this._previousWebkitTouchCallout);

        canvas.removeEventListener('wheel', this._onWheel);
        canvas.removeEventListener('contextmenu', this._onContextMenu);
        canvas.removeEventListener('dblclick', this._onDblClick);
        canvas.removeEventListener('click', this._onClick);
        canvas.removeEventListener('pointerleave', this.onHoverLeave);
        this.endHover();
        canvas.removeEventListener('pointerdown', this._onPointerDown);
        canvas.removeEventListener('pointermove', this._onPointerMove);
        canvas.removeEventListener('pointerup', this._onPointerUp);
        canvas.removeEventListener('pointercancel', this._onPointerCancel);
        canvas.removeEventListener('lostpointercapture', this._onPointerCancel);
        const view = canvas.ownerDocument?.defaultView;
        view?.removeEventListener('pointerup', this._onOutsideRelease, true);
        view?.removeEventListener('pointercancel', this._onOutsideRelease, true);
        view?.removeEventListener('blur', this._onWindowBlur);
        this.cancelNavigation();
    }

    private readonly _onOutsideRelease = (event: PointerEvent): void => {
        if (event.target === this._map.canvas || this._map.canvas.hasPointerCapture?.(event.pointerId)) return;
        this.finishPointer(event, false);
    };

    private readonly _onWindowBlur = (): void => {
        this.cancelNavigation();
    };

    /** Suppresses the browser menu while allowing the host to handle the event. */
    contextMenu(event: MouseEvent): void {
        event.preventDefault();
    }

    /** Restores the host's touch action while map navigation is disabled. */
    updateTouchAction(): void {
        this._map.canvas.style.touchAction = this._map.navigationEnabled ? 'none' : this._previousTouchAction;
    }

    /** Releases pointers when navigation is disabled or the map is destroyed. */
    cancelNavigation(): void {
        const canvas = this._map.canvas;
        const pointers = [...this._activePointers.keys()];
        if (this._dragPointer !== null) pointers.push(this._dragPointer);
        this._dragPointer = null;
        this._activePointers.clear();
        this._clearGestureState();
        for (const id of pointers) {
            if (canvas.hasPointerCapture?.(id)) canvas.releasePointerCapture(id);
        }
        this.finishDrag();
        if (this._wheelSettle !== undefined) {
            clearTimeout(this._wheelSettle);
            this._wheelSettle = undefined;
        }
    }

    /**
     * Starts a drag when the pointer goes down over the canvas.
     *
     * Primary-button and middle-button presses begin a drag and focus the canvas.
     *
     * @param event Pointer event raised on press.
     * @returns Records the drag start position and switches the interaction state to drag when the event targets the canvas.
     */
    pointerDown(event: PointerEvent): void {
        const canvas = this._map.renderer.canvas;
        this._suppressClick = false;
        canvas.focus({ preventScroll: true });
        if (this._map.handleSelectionPointerDown?.(event)) return;
        if (!this._map.navigationEnabled || (event.button !== 0 && event.button !== 1)) return;
        const touch = event.pointerType === 'touch';
        if (this._dragPointer !== null || (!touch && this._activePointers.size > 0)) return;

        event.preventDefault();
        this._lastPoint = this._getPoint(event);
        if (event.isTrusted) canvas.setPointerCapture(event.pointerId);

        if (touch) {
            this.endHover();
            this._activePointers.set(event.pointerId, this._lastPoint);
            if (this._activePointers.size >= 2) this._updateGestureState();
        } else {
            this._dragPointer = event.pointerId;
        }
    }

    /**
     * Applies camera pan or orbit while dragging.
     *
     * During a drag, `Shift` + primary button rotates the camera by updating
     * yaw and pitch; all other supported drags translate the camera.
     *
     * Movement deltas are normalized by the renderer's CSS width and height
     * before being passed to the camera.
     *
     * @param event Pointer event raised on move.
     * @returns Updates the camera and the stored pointer position while an active drag is in progress.
     */
    pointerMove(event: PointerEvent): void {
        if (this._map.handleSelectionPointerMove?.(event)) return;

        const activeTouch = this._activePointers.has(event.pointerId);
        if (activeTouch) {
            this._activePointers.set(event.pointerId, this._getPoint(event));
            if (this._activePointers.size >= 2) {
                this._handleMultiTouchMove(event);
                return;
            }
        }

        if (!activeTouch && event.pointerId !== this._dragPointer) {
            if (this._map.tracksHover && event.pointerType !== 'touch' && event.target === this._map.renderer.canvas) {
                this.hoverPoint = [...this._getPoint(event), event.clientX, event.clientY];
                if (this.hoverTimer === null) {
                    const read = () => {
                        this.hoverTimer = null;
                        if (!this.hoverPoint || !this._map.tracksHover) return;
                        this.lastHoverAt = performance.now();
                        this._map.queueHover(...this.hoverPoint);
                    };
                    const wait = this.lastHoverAt + this._map.hoverSampleInterval - performance.now();
                    if (wait <= 0) read();
                    else this.hoverTimer = setTimeout(read, wait);
                }
            } else {
                this.endHover();
            }
            return;
        }

        const cssWidth = this._map.renderer.cssWidth;
        const cssHeight = this._map.renderer.cssHeight;
        event.preventDefault();

        const point = this._getPoint(event);
        const dx = -point[0] + this._lastPoint[0];
        const dy =  point[1] - this._lastPoint[1];
        if (dx === 0 && dy === 0) return;
        this.endHover();

        if ((event.buttons & 1) === 1 && event.shiftKey) {
            this._map.camera.yaw(dx / cssWidth);
            this._map.camera.pitch(dy / cssHeight);
        } else {
            this._map.camera.translate(dx / cssWidth, dy / cssHeight);
        }

        this._lastPoint = point;
        this._dragMoved = true;
        this._map.notifyViewChange('user');
    }

    /**
     * Ends the current drag interaction.
     *
     * Calls received while the controller is not in drag mode are ignored.
     *
     * @param event Pointer event raised on release.
     * @returns Resets the interaction state to idle and suppresses the handled release event.
     */
    pointerUp(event: PointerEvent): void {
        const consumed = event.type === 'pointercancel' || event.type === 'lostpointercapture'
            ? this._map.handleSelectionPointerCancel?.(event)
            : this._map.handleSelectionPointerUp?.(event);
        if (consumed) return;
        this.finishPointer(event);
    }

    private finishPointer(event: PointerEvent, preventDefault = true): void {
        const canvas = this._map.renderer.canvas;
        const wasTouchPointer = this._activePointers.delete(event.pointerId);
        if (this._dragPointer === event.pointerId) this._dragPointer = null;
        else if (!wasTouchPointer) return;
        if (canvas.hasPointerCapture?.(event.pointerId)) {
            canvas.releasePointerCapture(event.pointerId);
        }

        if (wasTouchPointer) {
            if (this._activePointers.size >= 2) {
                this._updateGestureState();
            } else if (this._activePointers.size === 1) {
                this._lastPoint = Array.from(this._activePointers.values())[0];
                this._clearGestureState();
            } else {
                this._clearGestureState();
            }
        }
        if (preventDefault) event.preventDefault();
        if (this._activePointers.size === 0) this.finishDrag();
    }

    private finishDrag(): void {
        if (!this._dragMoved) return;
        this._dragMoved = false;
        this._suppressClick = true;
        this._map.notifyViewSettled('user');
    }

    private mouseClick(event: MouseEvent): void {
        if (this._suppressClick || event.button !== 0) return;
        const [x, y] = this._getPoint(event);
        this._map.notifyPointerClick(x, y);
    }

    /**
     * Applies scroll-wheel zoom centered on the pointer position.
     *
     * The wheel position is converted into normalized canvas coordinates so
     * zooming can be anchored to the current pointer location.
     *
     * @param event Wheel event raised over the canvas.
     * @returns Updates the camera zoom and suppresses the browser's default scroll handling.
     */
    mouseWheel(event: WheelEvent) {
        if (!this._map.navigationEnabled) return;
        this.endHover();
        event.preventDefault();

        const [px, py] = this._getPoint(event);
        const x = px / this._map.renderer.cssWidth;
        const y = 1.0 - py / this._map.renderer.cssHeight;

        this._map.camera.zoom(event.deltaY * 0.01, x, y);
        this._map.notifyViewChange('user');
        clearTimeout(this._wheelSettle);
        this._wheelSettle = setTimeout(() => {
            this._wheelSettle = undefined;
            this._map.notifyViewSettled('user');
        }, 120);
    }

    /**
     * Triggers picking on double click for the currently active pick-enabled layer.
     *
     * If no active picking layer is available, or the active layer is not
     * currently configured for picking, the event is ignored after its default
     * browser behavior is suppressed.
     *
     * @param event Mouse event raised on double click.
     * @returns Stores the canvas-relative click position on the active picking layer when picking is enabled,
     * and requests the frame whose picking pass resolves it.
     */
    mouseDoubleClick(event: MouseEvent) {
        event.preventDefault();
        event.stopPropagation();

        const [mouseX, mouseY] = this._getPoint(event);

        const activeClickLayer = this._map.activeClickLayer;
        if (activeClickLayer?.layerRenderInfo.isClick) {
            activeClickLayer.layerRenderInfo.pickedComps = [mouseX, mouseY];
            this._map.requestPickingFrame();
        }
    }

    /**
     * Applies pinch zoom and two-finger orbit/tilt from active touch pointers.
     *
     * Distance changes drive zoom around the gesture midpoint. When the
     * distance is stable, midpoint movement maps to the same yaw/pitch path as
     * desktop Shift-drag.
     *
     * @param event Pointer move event for one of the active touch pointers.
     * @returns Updates the camera and cached two-finger gesture state.
     */
    private _handleMultiTouchMove(event: PointerEvent): void {
        event.preventDefault();

        const gesture = this._getGesture();
        if (!gesture) return;

        const { center, distance } = gesture;
        const cssWidth = this._map.renderer.cssWidth;
        const cssHeight = this._map.renderer.cssHeight;

        if (this._lastGestureCenter && this._lastGestureDistance !== null) {
            const distanceDelta = distance - this._lastGestureDistance;
            const centerDx = -center[0] + this._lastGestureCenter[0];
            const centerDy = center[1] - this._lastGestureCenter[1];

            if (Math.abs(distanceDelta) > 1) {
                this._map.camera.zoom(-distanceDelta * 0.01, center[0] / cssWidth, 1.0 - center[1] / cssHeight);
            } else {
                this._map.camera.yaw(centerDx / cssWidth);
                this._map.camera.pitch(centerDy / cssHeight);
            }
            this._dragMoved = true;
            this._map.notifyViewChange('user');
        }

        this._lastGestureCenter = center;
        this._lastGestureDistance = distance;
    }

    /**
     * Initializes cached center and distance for the current two-finger gesture.
     */
    private _updateGestureState(): void {
        const gesture = this._getGesture();
        this._lastGestureCenter = gesture?.center ?? null;
        this._lastGestureDistance = gesture?.distance ?? null;
    }

    /**
     * Clears cached two-finger gesture state.
     */
    private _clearGestureState(): void {
        this._lastGestureCenter = null;
        this._lastGestureDistance = null;
    }

    /**
     * Computes the midpoint and distance for the first two active touch pointers.
     */
    private _getGesture(): { center: number[], distance: number } | null {
        const points = Array.from(this._activePointers.values());
        if (points.length < 2) return null;

        const [a, b] = points;
        const dx = b[0] - a[0];
        const dy = b[1] - a[1];

        return {
            center: [(a[0] + b[0]) * 0.5, (a[1] + b[1]) * 0.5],
            distance: Math.hypot(dx, dy),
        };
    }

    private endHover(): void {
        if (this.hoverTimer !== null) clearTimeout(this.hoverTimer);
        this.hoverTimer = null;
        if (this.hoverPoint) this._map.resetHover();
        this.hoverPoint = null;
        this.lastHoverAt = -Infinity;
    }

    /**
     * Computes pointer coordinates in canvas-local CSS pixels.
     *
     * The bounding box includes CSS translation and scaling applied to the canvas or
     * its ancestors. Subtract its origin and undo the scale to recover local CSS
     * pixels. This does not invert rotation, skew, or perspective.
     *
     * @param event Pointer or mouse event containing viewport coordinates.
     * @returns `[x, y]` relative to the canvas's top-left corner in local CSS pixels.
     */
    private _getPoint(event: MouseEvent): [number, number] {
        const { canvas, cssWidth, cssHeight } = this._map.renderer;
        const rect = canvas.getBoundingClientRect();
        const sx = rect.width > 0 ? cssWidth / rect.width : 1;
        const sy = rect.height > 0 ? cssHeight / rect.height : 1;
        return [(event.clientX - rect.left) * sx, (event.clientY - rect.top) * sy];
    }
}
