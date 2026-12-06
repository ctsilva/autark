/**
 * @module AutkMapLayerTypes
 * Shared layer metadata and render payload types for `@urban-toolkit/autk-map`.
 *
 * This module groups the data shapes passed between layer loaders, render
 * controllers, and GPU-backed layer implementations. It describes the static
 * layer identity used to order the stack, the mutable render and colormap
 * state, and the render-ready geometry, border, raster, and thematic payloads
 * consumed by the different layer pipelines.
 */

import type {
    ColorMapConfig,
    ColorRGB,
    ResolvedDomain,
    LayerBorder,
    LayerBorderComponent,
    LayerComponent,
    LayerGeometry,
    LayerType,
} from '@urban-toolkit/autk-core';

/** Default point radius in local planar units. */
export const DEFAULT_POINT_SIZE = 64;

/** Default full width of generic polylines in local planar units. */
export const DEFAULT_LINE_WIDTH = 12;

/** Static metadata used to identify and order a layer in the map stack. */
export interface LayerInfo {
    /** Stable layer identifier used for lookup and updates. */
    id: string;
    /** Semantic layer type and geometry family handled by the layer. */
    typeLayer: LayerType;
}

/** Runtime colormap state associated with a layer. */
export interface LayerColormap {
    /** User colormap configuration used for thematic styling. */
    config: ColorMapConfig;
    /** Domain resolved from the current thematic or raster data, if available. */
    computedDomain?: ResolvedDomain;
    /** Legend labels derived from the resolved domain, if available. */
    computedLabels?: string[];
}

/** Mutable render state associated with a layer. */
export interface LayerRenderInfo {
    /** Optional overrides indexed by source feature in the layer's collection. */
    featureStyle?: LayerFeatureStyle;
    /** Units for point radius and line width. Defaults to local planar meters. */
    sizeUnits?: 'meters' | 'pixels';
    /** Point radius. Defaults to DEFAULT_POINT_SIZE (64). */
    pointSize?: number;
    /** Full circular point outline width in CSS pixels. Defaults to zero. */
    pointStrokeWidth?: number;
    /** An optional image-backed symbol for every point in the layer. */
    pointMarker?: PointMarkerStyle;
    /** Full polyline/road width. Defaults to DEFAULT_LINE_WIDTH (12) for polylines; overrides road category widths when set. */
    polylinesWidth?: number;
    /** Default full widths per component, used for OSM road styling when polylinesWidth is omitted. */
    polylinesWidthByComponent?: Float32Array;
    /** Optional fixed layer color used when thematic color mapping is disabled. */
    color?: ColorRGB;
    /** Optional fixed border/outline color used by layers with a border pass. */
    strokeColor?: ColorRGB;
    /** Draws available polygon borders unless false. Can be toggled through updateRenderInfo without rebuilding geometry. */
    showBorders?: boolean;
    /** Units for polygon border widths. Defaults to CSS pixels. */
    borderUnits?: 'meters' | 'pixels';
    /** Full polygon outline width. Omit for the default one-device-pixel line. */
    borderWidth?: number;
    /** Layer opacity in the range `[0, 1]`. */
    opacity: number;
    /** Optional multiplier for the layer's fill opacity. Defaults to 1. */
    fillOpacity?: number;
    /** Optional multiplier for the layer's outline opacity. Defaults to 1. */
    strokeOpacity?: number;
    /** Enables thematic color interpolation when `true`. */
    isColorMap?: boolean;
    /** Skips rendering work for this layer when `true`. */
    isSkip?: boolean;
    /** Smallest geographic zoom at which this layer is visible, inclusive. */
    minZoom?: number;
    /** Largest geographic zoom at which this layer is visible, inclusive. */
    maxZoom?: number;
    /** Draws 3D triangle edges for a buildings layer. Defaults to false. */
    wireframe?: boolean;
    /** Enables click and double-click picking for this layer when `true`. Only one layer is the click layer. */
    isClick?: boolean;
    /** Enables pointer hover for this layer when `true`. Only one layer is the hover layer. */
    isHover?: boolean;
    /** Current colormap configuration and derived runtime domain or label state. */
    colormap: LayerColormap;
    /** Pending canvas-relative pick coordinates `[x, y]` in CSS pixels, if any. */
    pickedComps?: number[];
}

/** Default point marker width and height in CSS pixels. */
export const DEFAULT_POINT_MARKER_SIZE = [24, 24] as const;

/** A bitmap point symbol with dimensions in CSS pixels. */
export interface PointMarkerStyle {
    /** A decoded image. The caller retains ownership. Defaults to a built-in pin. */
    image?: ImageBitmap;
    /** Full width and height. Defaults to 24 × 24 CSS pixels. */
    size?: readonly [width: number, height: number];
    /** Relative anchor, with `[0,0]` at the top left. Defaults to the center of a custom image or the pin's tip. */
    anchor?: readonly [x: number, y: number];
}

/** Resolved, per-feature symbols. Missing entries inherit the layer's render style. */
export interface LayerFeatureStyle {
    /** Point radius per feature, in the layer's size units. */
    pointSize?: ArrayLike<number>;
    /** Full point outline width per feature, in CSS pixels. */
    pointStrokeWidth?: ArrayLike<number>;
    /** Full line width per feature, in the layer's size units. */
    polylinesWidth?: ArrayLike<number>;
    /** Full polygon outline width per feature, in the layer's border units. */
    borderWidth?: ArrayLike<number>;
    /** Opacity per feature. */
    opacity?: ArrayLike<number>;
    /** Fill color per feature. */
    color?: readonly (ColorRGB | undefined)[];
    /** Outline color per feature. */
    strokeColor?: readonly (ColorRGB | undefined)[];
}

/**
 * Whether a layer is visible in the current geographic view.
 *
 * @param renderInfo Render state with the layer's skip flag and zoom range.
 * @param zoom Current geographic zoom. `null` or omitted ignores the zoom range.
 * @returns False when the layer is skipped or the zoom is outside `[minZoom, maxZoom]`.
 */
export function isLayerVisible(renderInfo: LayerRenderInfo, zoom?: number | null): boolean {
    if (renderInfo.isSkip) return false;
    return zoom == null || (zoom >= (renderInfo.minZoom ?? -Infinity) && zoom <= (renderInfo.maxZoom ?? Infinity));
}

/** Render-ready layer payload produced by loaders and triangulation steps. */
export interface LayerData {
    /** Geometry buffers for the layer primitives. */
    geometry: LayerGeometry[];
    /** Per-primitive component metadata aligned with `geometry`. */
    components: LayerComponent[];
    /** Optional border geometry for outlined 2D triangle layers. */
    border?: LayerBorder[];
    /** Cumulative border-component metadata aligned with `border`. */
    borderComponents?: LayerBorderComponent[];
    /** Packed point-instance centers `[x, y, ...]` for instanced point rendering. */
    pointInstances?: Float32Array;
    /** Number of point instances stored in `pointInstances`. */
    pointInstanceCount?: number;
    /** Width-independent polyline adjacency: previous XY and next XY per node (five topology vertices per node). */
    polylineAttributes?: Float32Array;
    /** Raster grid width in cells, for raster layers only. */
    rasterResX?: number;
    /** Raster grid height in cells, for raster layers only. */
    rasterResY?: number;
    /** Raster scalar values, for raster layers only. */
    raster?: Float32Array;
    /** Per-component or per-cell thematic values used for color mapping. */
    thematic?: LayerThematic[];
}

/** Numeric thematic payload associated with a layer. */
export interface LayerThematic {
    /** Scalar value aligned with one rendered component or raster cell. */
    value: number;
    /** Numeric validity flag propagated with the thematic value. */
    valid: number;
}
