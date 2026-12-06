/**
 * @module AutkMapEvents
 * Typed event definitions for `@urban-toolkit/autk-map` interaction and picking signals.
 *
 * This module defines the event names, payload shapes, and event-bus record
 * used by the map's public interaction API. It covers pointer-driven picking
 * notifications and the mouse state values used by event controllers to track
 * drag lifecycle.
 */

/**
 * Event names emitted by the map interaction bus.
 */
export enum MapEvent {
  /** Selection after a double-click on the active pick layer. */
  CLICK = 'click',
  /** One hovered feature index, or an empty selection when hover clears. */
  HOVER = 'hover',
  /** Named selection group added, switched, removed, or edited (places/flows/name/color). */
  NAMED_SELECTION = 'namedSelection',
}

/** View, rendering, and resource events emitted by the map runtime. */
export enum MapRuntimeEvent {
  /** A user gesture or view API call moved the camera. */
  VIEW_CHANGE = 'viewChange',
  /** A navigation gesture or view API call finished moving the camera. */
  VIEW_SETTLED = 'viewSettled',
  /** A primary click on the canvas, independent of the active picking layer. */
  POINTER_CLICK = 'pointerClick',
  /** The WebGPU device backing this map became unavailable. */
  DEVICE_LOST = 'deviceLost',
  /** The visible raster tile selection changed or finished loading. */
  TILE_PROGRESS = 'tileProgress',
  /** A tile load failed after its immediate retries. Other tiles can still draw. */
  LAYER_ERROR = 'layerError',
  /** A visible scene frame was submitted. */
  RENDER = 'render',
}

/**
 * Mouse interaction states tracked by map event handlers.
 */
export enum MouseStatus {
  /** Pointer input is idle and not dragging the map. */
  IDLE = 'mouseIdle',
  /** Pointer input is actively dragging the map. */
  DRAG = 'mouseDrag',
}

import type { NamedSelection, SelectionData } from '@urban-toolkit/autk-core';

/**
 * Payload emitted for feature picking and hover events.
 *
 * The payload extends the shared selection data shape with the identifier of
 * the layer that produced the hit results.
 */
export interface MapEventData extends SelectionData {
    /** Identifier of the layer that emitted the event. */
    layerId: string;
    /**
     * Where a HOVER event came from: pointer movement or `setHover`.
     * Consumers that mirror pointer hover should ignore `api` echoes.
     */
    source?: 'pointer' | 'api';
}

/**
 * Payload emitted when named selection groups or their contents change on the map.
 */
export interface NamedSelectionEventData {
    /** Currently active named selection, or `null` when none is active. */
    active: NamedSelection | null;
    /** All named selections currently registered on the map. */
    selections: readonly NamedSelection[];
    /** Selection that triggered the event, or `null` when only the active selection changed. */
    changed: NamedSelection | null;
}

/**
 * Typed event-bus payload map for `MapEvent` listeners.
 */
export interface MapEventRecord extends Record<string, unknown> {
    [MapEvent.CLICK]: MapEventData;
    [MapEvent.HOVER]: MapEventData;
    [MapEvent.NAMED_SELECTION]: NamedSelectionEventData;
}

/** Payloads supplied by the map for its runtime events. */
export interface MapRuntimeEventRecord extends Record<string, unknown> {
    /** Whether the user or an API call moved the camera. */
    [MapRuntimeEvent.VIEW_CHANGE]: MapViewEventData;
    /** Whether the user or an API call finished moving the camera. */
    [MapRuntimeEvent.VIEW_SETTLED]: MapViewEventData;
    /** Click position in canvas CSS pixels from the top-left corner. */
    [MapRuntimeEvent.POINTER_CLICK]: { x: number; y: number };
    /** Reason and message reported by the WebGPU device-lost promise. */
    [MapRuntimeEvent.DEVICE_LOST]: { reason: GPUDeviceLostReason; message: string };
    /** One entry per raster tile layer that is not skipped, in layer order. */
    [MapRuntimeEvent.TILE_PROGRESS]: readonly TileProgress[];
    /** Failing layer, error message, and whether the tile will not be retried. */
    [MapRuntimeEvent.LAYER_ERROR]: { layerId: string; message: string; permanent: boolean };
    /** Number of frames rendered so far. */
    [MapRuntimeEvent.RENDER]: { frameCount: number };
}

/** Current raster tile coverage for one visible layer. */
export interface TileProgress {
    /** ID of the raster tile layer. */
    layerId: string;
    /** Tiles in the layer's current selection. */
    total: number;
    /** Selected tiles drawn with their own image. */
    ready: number;
    /** Selected tiles drawn with an ancestor's image while their own loads. */
    fallback: number;
    /** True when no tile requests are active, queued, or waiting to retry. */
    idle: boolean;
}

/** The origin of a view change, for consumers that synchronize multiple maps. */
export interface MapViewEventData {
    /** `'user'` for pointer, wheel, and keyboard navigation; `'api'` for view method calls and viewport resizes. */
    source: 'user' | 'api';
}
