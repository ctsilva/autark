/**
 * @module AutkMap
 * A WebGPU-based map rendering engine for GeoJSON data.
 *
 * This module defines the `AutkMap` class, which serves as the main controller
 * for rendering, interaction, and layer lifecycle management. It provides
 * high-level APIs for loading GeoJSON feature collections and prebuilt meshes,
 * updating thematic mappings and color configurations, and handling user
 * interactions such as picking and highlighting.
 *
 * The `AutkMap` class integrates a WebGPU renderer, a camera system, a layer
 * manager, and event controllers for keyboard, mouse, and resize events. It
 * also exposes a public event bus for map events (e.g., picking) and a UI
 * controller for managing the map's user interface components.
 */

/// <reference types="@webgpu/types" />

// Keep definitions independent of the map controller to avoid circular layer imports.
import { DEFAULT_LINE_WIDTH } from './types-layers';

import {
    FeatureCollection,
    Geometry,
} from 'geojson';

import {
    Camera,
    DEFAULT_WORKSPACE_CRS,
    ColorMapDomainStrategy,
    ColorMapConfig,
    ColorMap,
    ColorMapInterpolator,
    EventEmitter,
    NamedSelection,
    SelectionEvent,
    isNumericLike,
    TriangulatorPoints,
    PolylineBuilder,
    TriangulatorPolygons,
    TriangulatorPolylines,
    TriangulatorBuildings,
    TriangulatorRaster,
    heightfieldFromRaster,
    computeOrigin,
    reprojectFeatureCollection,
    crsMetresPerUnit,
    crsScaleAt,
    resolveElevationValidation,
    validateElevationGrid,
    valueAtPath,
    LayerType,
    ResolvedDomain,
    mapGeometryTypeToLayerType,
} from '@urban-toolkit/autk-core';

import type { ColorRGB, ElevationValidationStats, LonLat } from '@urban-toolkit/autk-core';
import { MapEvent, MapRuntimeEvent, type MapEventRecord, type MapRuntimeEventRecord, type MapViewEventData, type TileProgress } from './types-events';

import {
    LayerData,
    LayerInfo,
    LayerRenderInfo,
    LayerThematic,
    isLayerVisible,
} from './types-layers';

import {
    LoadCollectionParams,
    LoadCollectionConfig,
    SetViewParams,
    LoadMeshParams,
    MapBounds,
    MapDrawOptions,
    UpdateColorMapParams,
    UpdateRenderInfoParams,
    UpdateRasterParams,
    UpdateThematicParams,
    LoadTilesParams,
    LoadImageParams,
    SetLayerLabelsParams,
    GeometryHighlightOptions,
    LayerClipBounds,
    LoadTerrainParams,
    MapOptions,
    MapView,
    FlyToOptions,
    QueryFeaturesOptions,
    UpdateCollectionOptions,
    MapUiConfig,
} from './api';

import { KeyEvents } from './events-key';
import { MouseEvents } from './events-mouse';
import { ResizeEvents } from './events-resize';

import { Renderer } from './renderer';
import { HeatmapLayer, type LoadHeatmapParams } from './layer-heatmap';
import { featureProperty } from './feature-style';
import { screenProjector } from './screen-projection';

import { Layer } from './layer';
import { LayerManager } from './layer-manager';
import { initialTileView, tileWorldWidth } from './tile-view';
import { MAX_TILE_ZOOM } from './tile-index';
import { crsToLonLat, isSupportedCrs, lonLatToCrs, WEB_MERCATOR_MAX_LAT } from '@urban-toolkit/autk-core';
import { FrameStats } from './frame-stats';
import type { FrameStatsSnapshot } from './frame-stats';
import { TileLayer } from './layer-tiles';
import type { LabelOverlay, LabelRenderState } from './label-overlay';
import type { TileLayerStats } from './layer-tiles';
import type { RasterColorStyle } from './raster-color-style';
import type { RasterTileSource } from './tile-source';
import type { RasterTileSample } from './raster-tile-samples';
import { VectorTileLayer } from './layer-vector-tiles';
import { ADVANCED_TILE_SOURCES } from './advanced-tile-sources';
import type { LoadVectorTilesParams, VectorTileFeatureHit, VectorTileFeatureId, VectorTileFeatureOverrides } from './vector-tile-source';
import { VectorLayer } from './layer-vector';
import { RasterLayer } from './layer-raster';
import { Triangles2DLayer } from './layer-triangles2D';
import { Triangles3DLayer } from './layer-triangles3D';
import { PolylineLayer } from './layer-polyline';
import { composeRgbRaster, isRgbBands, toFloat32Band } from './raster-rgb';
import type { RasterRgbBands, RasterRgbRange } from './raster-rgb';
import { SpriteLayer } from './layer-sprite';
import { AutkMapUi, resolveMapUiConfig } from './map-ui';
import { SelectionOverlay } from './selection-overlay';
import { buildGeometryHighlight } from './geometry-highlight';
import type { SelectionTool } from './selection-overlay';
import { MapStyle } from './map-style';
import { MapCamera } from './map-camera';
import { FlatMapRenderPath } from './map-flat';
import { PipelineBuildingSSAO } from './pipeline-triangle-ssao';
import { MapPickingController, type PickableLayer } from './map-picking';
import type { TooltipProvider } from './api';
import { TerrainMapRenderPath } from './map-terrain';
import { TileHeightSource } from './height-source-tiles';
import { StaticHeightSource } from './height-source';
import type { TerrainTileStats } from './height-source-tiles';
import { resolveTerrainTileSource } from './terrain-tile-source';
import { mergeCredits } from './attribution';
import type { TileCredit } from './attribution';
import type { TerrainDebugOptions } from './renderer-terrain';

/** Elevation tile failures written to the console before further ones are muted. */
const MAX_REPORTED_TERRAIN_ERRORS = 5;
/** Minimum time between layer error events for one layer, unless a permanent error follows a transient one. */
const TILE_ERROR_INTERVAL_MS = 1000;
/** Clip for unlisted layers while any layer clip is set: the whole canvas. */
const FULL_LAYER_CLIP: LayerClipBounds = [0, 0, 1, 1];

/**
 * Main map controller for rendering, interaction, and layer lifecycle.
 *
 * `AutkMap` initializes the renderer, camera, layer manager, and interaction
 * controllers, and exposes high-level APIs for loading and updating layers.
 * 
 * @example
 * const canvas = document.getElementById('map-canvas') as HTMLCanvasElement;
 *
 * const map = new AutkMap(canvas);
 * await map.init();
 * 
 * const geojsonData = { \/* GeoJSON data *\/ };
 * map.loadCollection('my_data', { collection: geojsonData });
 */
export class AutkMap {
    /** Pointer input uses local CSS coordinates when the canvas has positive CSS scale. */
    static readonly supportsCssScaledCanvas = true;
    /** Whether extruded polygon layers accept per-feature colors and opacity. */
    static readonly supportsBuildingFeatureStyle = true;
    /** Whether raster sources can select nearest or linear texture filtering. */
    static readonly supportsRasterTileSampling = true;
    /**
     * Whether the browser can supply a WebGPU adapter. Canvas and device setup happen in init().
     *
     * @returns True when `navigator.gpu.requestAdapter()` returns an adapter; false when it
     * returns none, throws, or WebGPU is missing.
     */
    static async isSupported(): Promise<boolean> {
        try {
            return !!(await globalThis.navigator?.gpu?.requestAdapter());
        } catch {
            return false;
        }
    }

    /** Whether initialization completed and this map's renderer is ready. */
    get isInitialized(): boolean {
        return this._isInitialized && this._renderer.isInitialized;
    }

    /** View and projection camera. */
    protected _camera!: Camera;
    /** WebGPU renderer. */
    protected _renderer!: Renderer;
    /** Instance-specific semantic map style. */
    protected _style!: MapStyle;
    /** Manages the ordered layer stack. */
    protected _layerManager!: LayerManager;

    /** Keyboard interaction handler. */
    protected _keyEvents!: KeyEvents;
    /** Mouse interaction handler. */
    protected _mouseEvents!: MouseEvents;
    /** Canvas resize handler. */
    protected _resizeEvents!: ResizeEvents;
    /** Public event bus for map events. */
    protected _mapEvents!: EventEmitter<MapEventRecord & MapRuntimeEventRecord>;
    private hoverVersion = 0;
    private hovered: { layer: PickableLayer; ids: number[] } | null = null;
    private tooltip: { layerId: string; provider: TooltipProvider } | null = null;
    private tooltipElement: HTMLDivElement | null = null;

    /** Map UI controller. */
    protected _ui!: AutkMapUi;
    /** Whether floating UI elements should be built during initialization. */
    protected _showUi: boolean = true;
    /** Resolved per-element UI visibility configuration. */
    protected _uiConfig: Required<MapUiConfig> = { menu: true, legend: true, selection: false };
    /** Backing WebGPU canvas. */
    protected _canvas!: HTMLCanvasElement;
    /** Active requestAnimationFrame id: the continuous loop's next frame, or the frame requested in on-demand mode. */
    protected _animationFrameId: number | null = null;
    /** Whether rendering has started in on-demand mode. */
    protected _onDemand: boolean = false;
    private _sceneRenderPending = false;
    private _isInitialized = false;
    private _deviceLost = false;
    private _removeDeviceLossListener?: () => void;
    private _inputSetupStarted = false;
    private _navigationEnabled = true;
    /** Latest view requested while the canvas had no size, applied on the next resize. */
    private _pendingView?: SetViewParams;
    /** Whether a geographic view was applied, so resizes keep its center and zoom. */
    private _hasGeographicView = false;
    /** Animation frame and resolver of the running flyTo, if any. */
    private _flight?: { frame: number; resolve: () => void };
    /** Indicates whether this map instance has been destroyed. */
    protected _isDestroyed: boolean = false;
    private _namedSelections: NamedSelection[] = [];
    private _activeNamedSelection: NamedSelection | null = null;
    private _namedSelectionUnsubs = new Map<NamedSelection, () => void>();
    private _selectionOverlay: SelectionOverlay | null = null;
    private _selectionLayers: Layer[] = [];
    private _geometryHighlight: Layer[] = [];
    private _layerClips = new Map<string, LayerClipBounds>();
    private _selectionLayersDirty = false;
    private _selectionTool: SelectionTool = 'none';
    private _nextSelectionIndex = 0;
    private readonly _selectionColor?: string;
    /** Set after the first render-loop error to deduplicate repeated frame failures. */
    protected _renderErrorLogged: boolean = false;
    /** CPU time and rate of the frames rendered so far. */
    protected _frameStats: FrameStats = new FrameStats();
    private _tileProgress: TileProgress[] = [];
    /** Flat render path used when terrain mode is disabled. */
    private _flatRenderPath!: FlatMapRenderPath;
    /** Active terrain render path, or `null` while using flat rendering. */
    private _terrainRenderPath: TerrainMapRenderPath | null = null;
    /** Streaming terrain heights of the active terrain path, when it uses tiles. */
    private _terrainTiles: TileHeightSource | null = null;
    /** Credits of the terrain tile source, shown while terrain tiles are active. */
    private _terrainCredits: readonly TileCredit[] = [];
    /** Elevation tile failures reported so far. */
    private _reportedTerrainErrors = 0;
    private _terrainValidation: ElevationValidationStats | null = null;
    /** Shared workspace CRS for normalized data, imagery, and terrain. */
    private _workspaceCrs: string = DEFAULT_WORKSPACE_CRS;
    /** Shared picking coordinator used by both render paths. */
    private _picking!: MapPickingController;
    private _labels?: LabelOverlay;
    /** Latest pending setLayerLabels request per layer, used to drop superseded calls. */
    private readonly _labelRequests = new Map<string, object>();
    /** Cached visible feature indices per layer, keyed by picking revision, for hiding labels of skipped features. */
    private readonly _labelMasks = new WeakMap<Layer, { revision: number; visible?: Set<number> }>();
    /** Time and kind of the last layer error event per layer, for rate limiting. */
    private readonly _tileErrorTimes = new WeakMap<Layer, { time: number; permanent: boolean }>();
    /** Thematic source used to re-encode vector values when a colormap's domain or kind changes. */
    private _thematicSources?: WeakMap<VectorLayer | SpriteLayer, UpdateThematicParams>;
    /** Load options of vector collections, reused by updateCollection. */
    private _collectionOptions?: Map<string, UpdateCollectionOptions>;

    /**
     * Creates an AutkMap instance bound to a canvas element.
     *
     * @param canvas Canvas element used as the WebGPU drawing surface.
     * @param options Workspace CRS and whether floating UI elements are shown.
     * @throws If the workspace CRS is unsupported.
     * @example
     * new AutkMap(canvas, { crs: 'EPSG:3857', showUi: false });
     */
    constructor(canvas: HTMLCanvasElement, options: MapOptions = {}) {
        this._selectionColor = options.selectionColor;
        if (options.crs !== undefined && !isSupportedCrs(options.crs)) throw new Error("Unsupported workspace CRS.");
        this._workspaceCrs = options.crs ?? DEFAULT_WORKSPACE_CRS;
        this._canvas = canvas;
        this._uiConfig = resolveMapUiConfig(options.showUi);
        this._showUi = this._uiConfig.menu || this._uiConfig.legend || this._uiConfig.selection;
        this._style = new MapStyle();
        this._style.setChangeListener(() => {
            for (const layer of this._layerManager.layers) {
                layer.makeLayerRenderInfoDirty();
            }
            this.requestRender();
        });
        this._renderer = new Renderer(canvas, this._style);

        this._camera = new MapCamera(() => {
            this.resetHover()
            this.requestRender();
        }, () => this._terrainRenderPath?.maxHeight ?? 0);
        this._layerManager = new LayerManager();

        this._keyEvents = new KeyEvents(this);
        this._mouseEvents = new MouseEvents(this);
        this._resizeEvents = new ResizeEvents(this);
        this._mapEvents = new EventEmitter<MapEventRecord & MapRuntimeEventRecord>();
        this._picking = new MapPickingController(this._renderer, this._layerManager, this._mapEvents, () => this.requestPickingFrame());
        this._flatRenderPath = new FlatMapRenderPath(
            this._renderer,
            this._camera,
            this._layerManager,
            this._picking,
            (outlineWidth) => this.getSceneOverlayLayers(outlineWidth),
            () => this.visibilityZoom(),
            (id) => this._layerClips.size ? (id ? this._layerClips.get(id) : undefined) ?? FULL_LAYER_CLIP : undefined,
        );

        this._ui = new AutkMapUi(this);
    }

    /** Coordinate system shared by normalized data, imagery, and terrain. */
    get workspaceCrs(): string { return this._workspaceCrs; }

    /** Whether the canvas accepts camera drags, wheel zoom, and the reset shortcut. */
    get navigationEnabled(): boolean { return this._navigationEnabled; }

    /**
     * Enables or disables user navigation, leaving view APIs and picking available.
     *
     * Disabling navigation cancels a drag or gesture in progress.
     *
     * @param enabled Whether camera drags, wheel zoom, and the reset shortcut are accepted.
     */
    setNavigationEnabled(enabled: boolean): void {
        if (this._navigationEnabled === enabled) return;
        this._navigationEnabled = enabled;
        if (!enabled) this._mouseEvents.cancelNavigation();
        if (this._inputSetupStarted) this._mouseEvents.updateTouchAction();
    }

    /**
     * Sets a geographic center and zoom without loading data or changing an existing origin.
     * On an empty map the projected center establishes the shared origin.
     * Omitting the projection keeps the camera's persistent projection.
     * A hidden canvas applies the latest requested view once its layout is available.
     * The call stops a running {@link AutkMap.flyTo} and cancels in-progress navigation.
     * Does nothing after the map is destroyed.
     *
     * @param params View parameters.
     * @param params.center Longitude and latitude of the view center.
     * @param params.zoom Web Mercator zoom from 0 to the maximum tile zoom. Defaults to 12.
     * @param params.bearing Clockwise angle from grid north in degrees. Defaults to 0.
     * @param params.pitch Tilt from straight down in degrees, strictly between -90 and 90. Defaults to 0.
     * @param params.projection Camera projection. Omit to keep the current one.
     * @throws If the center, zoom, bearing, pitch, or projection is invalid.
     */
    setView(params: SetViewParams): void {
        if (this._isDestroyed) return;
        const visible = this.canvas.clientWidth > 0 && this.canvas.clientHeight > 0;
        const prepared = this.prepareView(params, visible ? this.canvas.clientHeight : 1);
        this.stopFlight();
        this._mouseEvents.cancelNavigation();
        this.ensureViewOrigin(prepared.view.point);
        this._pendingView = visible ? undefined : { ...params, center: { ...params.center } };
        if (!visible) return;
        this.applyView(prepared);
        this.notifyViewChange('api');
        this.notifyViewSettled('api');
    }

    /** Validates view parameters and computes the camera placement without applying it. */
    private prepareView({ center, zoom = 12, bearing = 0, pitch = 0, projection }: SetViewParams, height = this.canvas.clientHeight) {
        if (projection !== undefined && projection !== 'perspective' && projection !== 'orthographic') {
            throw new Error('Unsupported camera projection.');
        }
        if (!Number.isFinite(bearing) || !Number.isFinite(pitch) || Math.abs(pitch) >= 90) {
            throw new Error('View bearing must be finite and pitch must be between -90 and 90 degrees.');
        }
        const view = initialTileView(center, zoom, this._workspaceCrs, height, this._camera.getFovyRadians(), 256);
        return { view, bearing, pitch, projection };
    }

    /** Sets the map origin at the view point when no layer has set it. */
    private ensureViewOrigin([x, y]: readonly [number, number]): void {
        if (!this._layerManager.hasOrigin) {
            this._layerManager.initializeOrigin({ type: 'FeatureCollection', features: [], bbox: [x, y, x, y] });
        }
    }

    private applyView({ view, bearing, pitch, projection }: ReturnType<AutkMap['prepareView']>): void {
        this._hasGeographicView = true;
        const origin = this._layerManager.origin;
        const target = [view.point[0] - origin[0], view.point[1] - origin[1], 0];
        const angle = bearing * Math.PI / 180;
        const tilt = pitch * Math.PI / 180;
        const northX = Math.sin(angle), northY = Math.cos(angle);
        const horizontal = view.distance * Math.sin(tilt);
        const vertical = Math.cos(tilt);
        const eye = [target[0] - northX * horizontal, target[1] - northY * horizontal, view.distance * vertical];
        const up = [northX * vertical, northY * vertical, Math.sin(tilt)];
        this._camera.resetCamera(up, target, eye, view.far, view.near);
        if (projection !== undefined) this._camera.setProjection(projection);
        this._camera.update();
    }

    /**
     * @internal Updates render targets and applies a view deferred while the canvas was hidden.
     *
     * When the height of a geographic view changes and no flight is running, the view is
     * reapplied so the map keeps its center and zoom. Without a pending view, an `'api'`
     * view change is published.
     * Does nothing after destruction or device loss.
     *
     * @param width Canvas width in CSS pixels.
     * @param height Canvas height in CSS pixels.
     * @param devicePixelRatio Device pixels per CSS pixel.
     */
    resizeViewport(width: number, height: number, devicePixelRatio: number): void {
        if (this._isDestroyed || this._deviceLost) return;
        const previousHeight = this._camera.getViewportHeight();
        const preserveScale = this._hasGeographicView && !this._flight
            && previousHeight > 0 && previousHeight !== height;
        const view = preserveScale && !this._pendingView ? this.getView() : null;
        this._camera.resize(width, height);
        this._renderer.resize(width, height, devicePixelRatio);
        this._ui.handleResize();
        if (this._pendingView) {
            this.setView(this._pendingView);
        } else {
            if (view && view.zoom >= 0 && view.zoom <= MAX_TILE_ZOOM
                && Math.abs(view.center.longitude) <= 180 && Math.abs(view.center.latitude) <= WEB_MERCATOR_MAX_LAT) {
                this.applyView(this.prepareView(view));
            }
            this.notifyViewChange('api');
        }
    }

    /**
     * Animates to a geographic view. The promise resolves at the destination
     * or when navigation, another view call, or destruction interrupts it.
     *
     * Center, zoom, and pitch are interpolated linearly by the eased progress; bearing
     * turns the shorter way. Without a current view, or with a zero duration, this
     * calls {@link AutkMap.setView} instead. A canvas that becomes hidden mid-flight
     * also ends the flight through `setView`.
     *
     * @param params Destination view, with the same fields and defaults as {@link AutkMap.setView}.
     * @param options Animation options.
     * @param options.duration Duration in milliseconds. Defaults to 300.
     * @param options.easing Maps normalized time to progress; results are clamped to `[0, 1]`. Defaults to smoothstep.
     * @returns A promise that settles when the flight ends.
     * @throws The promise rejects if the duration is negative or not finite, or the destination view is invalid.
     */
    async flyTo(params: SetViewParams, {
        duration = 300,
        easing = progress => progress * progress * (3 - 2 * progress),
    }: FlyToOptions = {}): Promise<void> {
        if (this._isDestroyed) return;
        if (!(duration >= 0) || !Number.isFinite(duration)) throw new Error('Flight duration must be finite and nonnegative.');
        const start = this.getView();
        if (!start || duration === 0) {
            this.setView(params);
            return;
        }
        this.prepareView(params);
        const { center, zoom = 12, bearing = 0, pitch = 0, projection } = params;
        const bearingDelta = (((bearing - start.bearing + 180) % 360) + 360) % 360 - 180;
        const interpolate = (from: number, to: number, weight: number) => from + (to - from) * weight;
        this.stopFlight();
        this._mouseEvents.cancelNavigation();
        await new Promise<void>((resolve, reject) => {
            let startTime: number | undefined;
            const flight = { frame: 0, resolve };
            const step = (time: number) => {
                if (this._flight !== flight) return;
                startTime ??= time;
                const progress = (time - startTime) / duration;
                try {
                    if (!this.canvas.clientWidth || !this.canvas.clientHeight) {
                        this.setView(params);
                        return;
                    }
                    if (progress >= 1) {
                        // Re-evaluate the target if the viewport changed during flight.
                        this.applyView(this.prepareView(params));
                        this.notifyViewChange('api');
                        if (this._flight !== flight) return;
                        this._flight = undefined;
                        this.notifyViewSettled('api');
                        resolve();
                        return;
                    }
                    const weight = Math.max(0, Math.min(1, easing(progress)));
                    this.applyView(this.prepareView({
                        center: {
                            latitude: interpolate(start.center.latitude, center.latitude, weight),
                            longitude: interpolate(start.center.longitude, center.longitude, weight),
                        },
                        zoom: interpolate(Math.max(0, Math.min(MAX_TILE_ZOOM, start.zoom)), zoom, weight),
                        bearing: start.bearing + bearingDelta * weight,
                        pitch: interpolate(start.pitch, pitch, weight),
                        projection,
                    }));
                    this.notifyViewChange('api');
                    if (this._flight === flight) flight.frame = requestAnimationFrame(step);
                } catch (error) {
                    if (this._flight === flight) this._flight = undefined;
                    reject(error);
                }
            };
            this._flight = flight;
            flight.frame = requestAnimationFrame(step);
        });
    }

    private stopFlight(): void {
        const flight = this._flight;
        if (!flight) return;
        this._flight = undefined;
        cancelAnimationFrame(flight.frame);
        flight.resolve();
    }

    /**
     * Returns the current geographic camera pose, or null when the center ray misses the reference plane.
     *
     * Zoom is derived from the resolution at the view center, so it can be fractional.
     *
     * @returns The center, zoom, bearing, and pitch, or null when the map has no origin, a view
     * is pending, the canvas has no size, or the pose cannot be computed.
     */
    getView(): MapView | null {
        const point = this.viewGroundPoint(0.5, 0.5);
        const resolution = this.getResolution();
        if (!point || resolution === null) return null;
        try {
            const [longitude, latitude] = crsToLonLat(this._workspaceCrs, ...point);
            const zoom = Math.log2(tileWorldWidth(this._workspaceCrs, point) / (256 * resolution));
            if (![longitude, latitude, zoom].every(Number.isFinite)) return null;
            const { up, direction } = this._camera.saveState();
            return {
                center: { longitude, latitude },
                zoom,
                bearing: Math.atan2(up[0], up[1]) * 180 / Math.PI,
                pitch: Math.atan2(up[2], -direction[2]) * 180 / Math.PI,
            };
        } catch {
            return null;
        }
    }

    /**
     * Returns projected units per CSS pixel across the center of the view.
     *
     * @returns Workspace CRS units per CSS pixel, or null when the map has no origin, a view is
     * pending, the canvas has no size, or the camera does not look down at the reference plane from above.
     */
    getResolution(): number | null {
        const { direction, eye, projection, framingDistance, orthographicBounds } = this._camera.saveState();
        const height = this._camera.getViewportHeight() || this._canvas.clientHeight;
        if (!this._layerManager.hasOrigin || this._pendingView || !this._canvas.clientWidth
            || !this._canvas.clientHeight || !(height > 0) || direction[2] >= -1e-6 || eye[2] <= 0) return null;
        if (orthographicBounds) return (orthographicBounds.right - orthographicBounds.left) / this._canvas.clientWidth;
        const distance = projection === 'orthographic' ? framingDistance : -eye[2] / direction[2];
        return 2 * distance * Math.tan(this._camera.getFovyRadians() / 2) / height;
    }

    /** Current geographic zoom when any layer has a zoom range, otherwise null to skip zoom checks. */
    private visibilityZoom(): number | null {
        const hasZoomRange = this._layerManager.layers.some(({ layerRenderInfo }) =>
            layerRenderInfo.minZoom !== undefined || layerRenderInfo.maxZoom !== undefined);
        return hasZoomRange ? this.getView()?.zoom ?? null : null;
    }

    /**
     * Returns the bounds of the reference plane in the workspace CRS, or null if a corner misses it.
     *
     * @returns The `[minX, minY, maxX, maxY]` box around the four canvas corners on the
     * reference plane, or null when the map has no origin, a view is pending, or the canvas has no size.
     */
    getBounds(): MapBounds | null {
        const corners = [this.viewGroundPoint(0, 0), this.viewGroundPoint(0, 1),
            this.viewGroundPoint(1, 0), this.viewGroundPoint(1, 1)];
        if (!corners.every(point => point !== null)) return null;
        const x = corners.map(point => point[0]), y = corners.map(point => point[1]);
        return [Math.min(...x), Math.min(...y), Math.max(...x), Math.max(...y)];
    }

    /** Workspace CRS point where the ray through normalized canvas coordinates meets the reference plane. */
    private viewGroundPoint(x: number, y: number): [number, number] | null {
        if (!this._layerManager.hasOrigin || this._pendingView || !this._canvas.clientHeight || !this._canvas.clientWidth) return null;
        if (this._camera.getWorldRayDirection(x, y)[2] >= -1e-6 || this._camera.getEye()[2] <= 0) return null;
        const [gx, gy] = this._camera.getGroundPoint(x, y, Number.MAX_VALUE);
        const [ox, oy] = this._layerManager.origin;
        return Number.isFinite(gx + gy) ? [gx + ox, gy + oy] : null;
    }

    /**
     * @internal Publishes a view change from the input controller and schedules its redraw.
     *
     * A `'user'` change stops a running {@link AutkMap.flyTo}.
     *
     * @param source Whether user navigation or an API call changed the view.
     */
    notifyViewChange(source: MapViewEventData['source']): void {
        if (this._isDestroyed) return;
        if (source === 'user') this.stopFlight();
        this.requestRender();
        this._mapEvents.emit(MapRuntimeEvent.VIEW_CHANGE, { source });
    }

    /**
     * @internal Publishes the end of a view change.
     *
     * @param source Whether user navigation or an API call changed the view.
     */
    notifyViewSettled(source: MapViewEventData['source']): void {
        if (!this._isDestroyed) this._mapEvents.emit(MapRuntimeEvent.VIEW_SETTLED, { source });
    }

    /**
     * @internal Publishes a primary click that did not end a drag.
     *
     * @param x Canvas x in CSS pixels.
     * @param y Canvas y in CSS pixels.
     */
    notifyPointerClick(x: number, y: number): void {
        if (!this._isDestroyed) this._mapEvents.emit(MapRuntimeEvent.POINTER_CLICK, { x, y });
    }

    /** View and projection camera. */
    get camera(): Camera {
        return this._camera;
    }

    /** Instance-specific semantic map style. */
    get style(): MapStyle {
        return this._style;
    }

    /** WebGPU renderer. */
    get renderer(): Renderer {
        return this._renderer;
    }

    /** Ordered layer stack manager. */
    get layerManager(): LayerManager {
        return this._layerManager;
    }

    /** Backing WebGPU canvas element. */
    get canvas(): HTMLCanvasElement {
        return this._canvas;
    }

    /**
     * The longitude and latitude under a position on the canvas, where the view ray meets the ground plane
     * (elevation 0) or the loaded terrain surface. For tools that work on the map, such as drawing a region.
     *
     * @param px - Pixels from the canvas's left edge as displayed (`clientX - rect.left`).
     * @param py - Pixels from the canvas's top edge as displayed (`clientY - rect.top`).
     * @returns `[longitude, latitude]` in degrees, or `null` where the ray misses the ground: above the horizon of a
     *   tilted view, or past the far plane.
     * @example
     * canvas.addEventListener('click', event => {
     *     const rect = canvas.getBoundingClientRect();
     *     console.log(map.screenToLonLat(event.clientX - rect.left, event.clientY - rect.top) ?? 'sky');
     * });
     */
    screenToLonLat(px: number, py: number): [number, number] | null {
        if (!this._layerManager.hasOrigin) return null;
        const rect = this._canvas.getBoundingClientRect();
        if (!rect.width || !rect.height) return null;
        const x = px / rect.width, y = 1 - py / rect.height;
        const direction = this._camera.getWorldRayDirection(x, y);
        const [ox, oy] = this._layerManager.origin;

        if (this._terrainRenderPath) {
            const hit = this._terrainRenderPath.raycast(this._camera.getEye(), direction, this._camera.getFar());
            if (hit) {
                try {
                    const lonLat = crsToLonLat(this._workspaceCrs, hit[0] + ox, hit[1] + oy);
                    if (lonLat.every(Number.isFinite)) return lonLat;
                } catch {
                    return null;
                }
            }
        }

        // A ray that does not point down never meets the ground; getGroundPoint would return a capped point instead.
        if (!(direction[2] < -1e-6)) return null;
        if (this._camera.getProjection() === 'perspective' && -this._camera.getEye()[2] / direction[2] > this._camera.getFar()) return null;
        const [gx, gy] = this._camera.getGroundPoint(x, y, Number.MAX_VALUE);
        try {
            const lonLat = crsToLonLat(this._workspaceCrs, gx + ox, gy + oy);
            return lonLat.every(Number.isFinite) ? lonLat : null;
        } catch {
            return null;
        }
    }

    /**
     * The position on the canvas of a longitude and latitude on the terrain surface (when terrain is active)
     * or ground plane (`z = 0`): the inverse of {@link screenToLonLat}. Tools use it to draw geographic
     * points over the map as the view changes.
     *
     * @param longitude - Degrees.
     * @param latitude - Degrees.
     * @returns `[px, py]` in pixels from the canvas's top-left corner as displayed, possibly outside the canvas, or
     *   `null` when the map has no origin, the canvas is empty, the coordinates are out of CRS domain, or the point is behind the camera.
     */
    lonLatToScreen(longitude: number, latitude: number): [number, number] | null {
        const project = this.workspaceToScreen();
        if (!project) return null;
        try {
            return project(...lonLatToCrs(this._workspaceCrs, longitude, latitude));
        } catch {
            return null;
        }
    }

    /** @internal Captures a screen projection for a batch of coordinates in the workspace CRS. */
    workspaceToScreen(): ((x: number, y: number) => LonLat | null) | null {
        if (!this._layerManager.hasOrigin) return null;
        const { width, height } = this._canvas.getBoundingClientRect();
        if (!width || !height) return null;
        const terrain = this._terrainRenderPath;
        return screenProjector(this._camera.getViewProjectionMatrix(), this._layerManager.origin, width, height,
            terrain ? (x, y) => terrain.sampleHeight(x, y) : undefined, this._camera.getProjection() === 'orthographic');
    }

    /** Whether 3D terrain mode is currently active on this map. */
    get hasTerrain(): boolean {
        return Boolean(this._terrainRenderPath);
    }

    /** Map UI controller. */
    get ui(): AutkMapUi {
        return this._ui;
    }

    /** Whether any optional floating map control is enabled; the watermark remains visible. */
    get showUi(): boolean {
        return this._showUi;
    }

    /** Resolved per-element visibility of the map's optional floating UI controls. */
    get uiConfig(): Readonly<Required<MapUiConfig>> {
        return { ...this._uiConfig };
    }

    /**
     * Dynamically updates the visibility of individual floating UI elements.
     *
     * Pass a boolean (`true` = menu + legend, `false` = hide all optional controls)
     * or a partial {@link MapUiConfig} patch to toggle specific elements without affecting others.
     *
     * @example
     * map.updateUi({ selection: true });
     * map.updateUi({ legend: false });
     */
    updateUi(config: boolean | Partial<MapUiConfig>): void {
        if (this._isDestroyed) return;
        if (typeof config === 'boolean') {
            this._uiConfig = resolveMapUiConfig(config);
        } else {
            this._uiConfig = {
                menu: config.menu ?? this._uiConfig.menu,
                legend: config.legend ?? this._uiConfig.legend,
                selection: config.selection ?? this._uiConfig.selection,
            };
        }
        this._showUi = this._uiConfig.menu || this._uiConfig.legend || this._uiConfig.selection;
        if (this._isInitialized) {
            if (this._uiConfig.selection) {
                this.ensureSelectionOverlay();
            }
            this._ui.applyConfig(this._uiConfig);
        }
    }

    /** All named selection groups currently managed by the map. */
    get namedSelections(): readonly NamedSelection[] {
        return this._namedSelections;
    }

    /** Active named selection edited by the native selection UI, or `null` when none is selected. */
    get activeNamedSelection(): NamedSelection | null {
        return this._activeNamedSelection;
    }

    /** Currently active tool of the native selection editor (`'none'` = normal map pan/zoom). */
    get selectionTool(): SelectionTool {
        return this._selectionTool;
    }

    /** Sets the active tool of the native selection editor. */
    setSelectionTool(tool: SelectionTool): void {
        if (this._isDestroyed) return;
        this._selectionTool = tool;
        if (this._isInitialized && tool !== 'none') {
            this.ensureSelectionOverlay();
        }
        this._selectionOverlay?.setTool(tool);
        this._ui.refreshSelectionUi();
    }

    private static readonly SELECTION_PALETTE = [
        '#126a82', '#ad501f', '#6d28d9', '#15803d', '#be123c', '#b45309',
    ] as const;

    private allocateSelectionIdentity(name?: string, color?: string): { name: string; color: string } {
        const existingNames = new Set(this._namedSelections.map((s) => s.name));
        let resolvedName = name;
        if (!resolvedName) {
            let idx = 0;
            do {
                const suffix = idx < 26 ? String.fromCharCode(65 + idx) : String(idx + 1);
                resolvedName = `Selection ${suffix}`;
                idx++;
            } while (existingNames.has(resolvedName));
        }
        const palette = AutkMap.SELECTION_PALETTE;
        const resolvedColor = color ?? this._selectionColor ?? palette[this._nextSelectionIndex++ % palette.length];
        return { name: resolvedName, color: resolvedColor };
    }

    /**
     * Creates a new named selection with an automatic label and configured or palette color,
     * registers it on the map, and makes it the active selection.
     */
    createNamedSelection(name?: string, color?: string): NamedSelection {
        const identity = this.allocateSelectionIdentity(name, color);
        return this.addNamedSelection(new NamedSelection(identity.name, identity.color), true);
    }

    /**
     * Registers an existing `NamedSelection` on the map so its regions and flow arrows
     * render natively and stay synchronized with the selection editor UI.
     */
    addNamedSelection(selection: NamedSelection, activate = true): NamedSelection {
        if (this._isDestroyed) return selection;
        const alreadyRegistered = this._namedSelections.includes(selection);
        if (!alreadyRegistered) {
            this._namedSelections.push(selection);
            const onChange = (changed: NamedSelection) => {
                this.invalidateSelectionLayers();
                this._ui.refreshSelectionUi();
                this._selectionOverlay?.scheduleRender();
                this.emitNamedSelection(changed);
            };
            selection.events.on(SelectionEvent.CHANGE, onChange);
            this._namedSelectionUnsubs.set(selection, () => {
                selection.events.off(SelectionEvent.CHANGE, onChange);
            });
        }
        if (activate || this._activeNamedSelection === null) {
            this._activeNamedSelection = selection;
        }
        if (this._isInitialized) {
            this.ensureSelectionOverlay();
        }
        this.invalidateSelectionLayers();
        this._ui.refreshSelectionUi();
        this._selectionOverlay?.scheduleRender();
        this.emitNamedSelection(selection);
        return selection;
    }

    /** Switches the active named selection (registering it first if needed). */
    setActiveNamedSelection(selection: NamedSelection | null): void {
        if (this._isDestroyed) return;
        if (selection !== null && !this._namedSelections.includes(selection)) {
            this.addNamedSelection(selection, true);
            return;
        }
        if (this._activeNamedSelection === selection) return;
        this._activeNamedSelection = selection;
        this._ui.refreshSelectionUi();
        this._selectionOverlay?.scheduleRender();
        this.emitNamedSelection(null);
    }

    /** Removes a named selection group from the map and switches active selection if needed. */
    removeNamedSelection(selection: NamedSelection): boolean {
        const index = this._namedSelections.indexOf(selection);
        if (index < 0) return false;
        this._namedSelections.splice(index, 1);
        this._namedSelectionUnsubs.get(selection)?.();
        this._namedSelectionUnsubs.delete(selection);
        if (this._activeNamedSelection === selection) {
            this._activeNamedSelection = this._namedSelections[Math.max(0, index - 1)] ?? this._namedSelections[0] ?? null;
        }
        this.invalidateSelectionLayers();
        this._ui.refreshSelectionUi();
        this._selectionOverlay?.scheduleRender();
        this.emitNamedSelection(selection);
        return true;
    }

    private emitNamedSelection(changed: NamedSelection | null): void {
        this._mapEvents.emit(MapEvent.NAMED_SELECTION, {
            active: this._activeNamedSelection,
            selections: this._namedSelections,
            changed,
        });
    }

    private invalidateSelectionLayers(): void {
        this._selectionLayersDirty = true;
        this.requestRender();
    }

    private destroySelectionLayers(): void {
        for (const layer of this._selectionLayers) {
            layer.destroy();
        }
        this._selectionLayers = [];
    }

    /** Selection overlay layers followed by any geometry highlight layers. */
    private getSceneOverlayLayers(outlineWidthWorld: number): readonly Layer[] {
        const selection = this.getSelectionOverlayLayers(outlineWidthWorld);
        return this._geometryHighlight.length ? [...selection, ...this._geometryHighlight] : selection;
    }

    private getSelectionOverlayLayers(outlineWidthWorld: number): readonly Layer[] {
        if (this._selectionLayersDirty) {
            this.destroySelectionLayers();
            if (!this._isInitialized || !this._renderer.device || !this._layerManager.hasOrigin) {
                return this._selectionLayers;
            }
            this._selectionLayersDirty = false;
            const origin = this._layerManager.origin;
            let regionIndex = 0;

            for (const selection of this._namedSelections) {
                for (const place of selection.places) {
                    if (place.kind !== 'region') continue;
                    const visual = this._selectionOverlay?.getRegionVisualState(selection, place.ring) ?? {
                        delta: [0, 0] as LonLat,
                        isDragged: false,
                        isHoveredDelete: false,
                    };
                    const [dLon, dLat] = visual.delta;
                    const projected: [number, number][] = [];
                    let valid = true;
                    for (const [lon, lat] of place.ring) {
                        try {
                            const pt = lonLatToCrs(this._workspaceCrs, lon + dLon, lat + dLat);
                            if (!Number.isFinite(pt[0]) || !Number.isFinite(pt[1])) {
                                valid = false;
                                break;
                            }
                            projected.push(pt);
                        } catch {
                            valid = false;
                            break;
                        }
                    }
                    if (!valid || projected.length < 4) continue;

                    const colorRgb = parseCssColorToRgb(visual.isHoveredDelete ? '#dc2626' : (selection.color || '#126a82'));
                    const fillOpacity = visual.isHoveredDelete || visual.isDragged ? 0.34 : 0.24;
                    const polygonGeoJson: FeatureCollection = {
                        type: 'FeatureCollection',
                        features: [{
                            type: 'Feature',
                            properties: {},
                            geometry: { type: 'Polygon', coordinates: [projected] },
                        }],
                    };
                    const mesh = TriangulatorPolygons.buildMesh(polygonGeoJson, origin);
                    if (mesh[0].length > 0 && mesh[1].length > 0) {
                        const fillLayer = new Triangles2DLayer(
                            { id: `__autk_selection_fill_${regionIndex}`, typeLayer: 'polygons' },
                            {
                                color: colorRgb,
                                opacity: fillOpacity,
                                showBorders: false,
                                colormap: { config: this.defaultColorMap() },
                                isColorMap: false,
                                isClick: false,
                                isSkip: false,
                            },
                            {
                                geometry: mesh[0],
                                components: mesh[1],
                                border: [],
                                borderComponents: [],
                                thematic: mesh[1].map(() => ({ value: 0, valid: 1 })),
                            },
                        );
                        fillLayer.createPipeline(this._renderer);
                        this._selectionLayers.push(fillLayer);
                    }

                    const lineGeoJson: FeatureCollection = {
                        type: 'FeatureCollection',
                        features: [{
                            type: 'Feature',
                            properties: {},
                            geometry: { type: 'LineString', coordinates: projected },
                        }],
                    };
                    const lines = PolylineBuilder.build(lineGeoJson, origin);
                    if (lines.geometry.length > 0 && lines.components.length > 0) {
                        const outlineLayer = new PolylineLayer(
                            { id: `__autk_selection_outline_${regionIndex}`, typeLayer: 'polylines' },
                            {
                                color: colorRgb,
                                opacity: 0.95,
                                polylinesWidth: outlineWidthWorld,
                                colormap: { config: this.defaultColorMap() },
                                isColorMap: false,
                                isClick: false,
                                isSkip: false,
                            },
                            {
                                geometry: lines.geometry,
                                components: lines.components,
                                polylineAttributes: lines.attributes,
                                thematic: lines.components.map(() => ({ value: 0, valid: 1 })),
                            },
                        );
                        outlineLayer.createPipeline(this._renderer);
                        this._selectionLayers.push(outlineLayer);
                    }
                    regionIndex++;
                }
            }
        }

        for (const layer of this._selectionLayers) {
            if (layer instanceof PolylineLayer) {
                const prev = layer.layerRenderInfo.polylinesWidth ?? 0;
                if (Math.abs(prev - outlineWidthWorld) > 1e-3) {
                    layer.layerRenderInfo.polylinesWidth = outlineWidthWorld;
                    layer.makeLayerRenderInfoDirty();
                }
            }
        }
        return this._selectionLayers;
    }

    /** @internal Forwards canvas pointerdown from `MouseEvents` to the selection editor before camera pan. */
    handleSelectionPointerDown(event: PointerEvent): boolean {
        return this._selectionOverlay?.handlePointerDown(event) ?? false;
    }

    /** @internal Forwards canvas pointermove from `MouseEvents` to the selection editor. */
    handleSelectionPointerMove(event: PointerEvent): boolean {
        return this._selectionOverlay?.handlePointerMove(event) ?? false;
    }

    /** @internal Forwards canvas pointerup from `MouseEvents` to the selection editor. */
    handleSelectionPointerUp(event: PointerEvent): boolean {
        return this._selectionOverlay?.handlePointerUp(event) ?? false;
    }

    /** @internal Forwards canvas cancellation from `MouseEvents` to the selection editor. */
    handleSelectionPointerCancel(event: PointerEvent): boolean {
        return this._selectionOverlay?.handlePointerCancel(event) ?? false;
    }

    private ensureSelectionOverlay(): void {
        if (this._selectionOverlay || this._isDestroyed) return;
        if (!this._canvas.parentElement) return;
        if (typeof document === 'undefined' || typeof document.createElementNS !== 'function') return;
        this._selectionOverlay = new SelectionOverlay(this, this._canvas.parentElement, {
            onStatus: (message) => this._ui.setSelectionStatus(message),
            onToolChange: (tool) => {
                this._selectionTool = tool;
                this._ui.refreshSelectionUi();
            },
            onVisualChange: () => {
                this.invalidateSelectionLayers();
            },
            previewColor: () => {
                const palette = AutkMap.SELECTION_PALETTE;
                return this._selectionColor ?? palette[this._nextSelectionIndex % palette.length];
            },
            createPopulatedSelection: (populate) => {
                const identity = this.allocateSelectionIdentity();
                const selection = new NamedSelection(identity.name, identity.color);
                populate(selection);
                return this.addNamedSelection(selection, true);
            },
        });
        if (this._selectionTool !== 'none') {
            this._selectionOverlay.setTool(this._selectionTool);
        }
    }

    /**
     * Public typed map-event bus (e.g., picking).
     *
     * Carries the {@link MapEvent} picking and selection events and the
     * {@link MapRuntimeEvent} view, tile, device, and render events.
     */
    get events(): EventEmitter<MapEventRecord & MapRuntimeEventRecord> {
        return this._mapEvents;
    }

    /** Currently active pick-enabled layer, if any. */
    get activeClickLayer(): Layer | null {
        return this._layerManager.layers.find((layer) => layer.layerRenderInfo.isClick) ?? null;
    }

    /**
     * Initializes renderer resources, event bindings, and UI.
     *
     * @returns Promise that resolves when renderer initialization completes.
     * When WebGPU is unavailable the promise resolves with isInitialized false.
     * @example
     * await map.init();
     */
    async init() {
        if (this._isDestroyed) {
            return;
        }

        await this._renderer.init();
        if (this._isDestroyed) {
            this._renderer.destroy();
            return;
        }
        if (!this._renderer.isInitialized) {
            return;
        }
        this._removeDeviceLossListener?.();
        this._deviceLost = false;
        this._removeDeviceLossListener = this._renderer.onDeviceLost((info) => {
            if (this._isDestroyed || this._deviceLost) return;
            this._deviceLost = true;
            this.stopFlight();
            this._mouseEvents.cancelNavigation();
            if (this._animationFrameId !== null) {
                cancelAnimationFrame(this._animationFrameId);
                this._animationFrameId = null;
            }
            this._mapEvents.emit(MapRuntimeEvent.DEVICE_LOST, { reason: info.reason, message: info.message });
        });

        this._inputSetupStarted = true;
        this._keyEvents.bindEvents();
        this._mouseEvents.bindEvents();

        this._resizeEvents.bindEvents();
        this._resizeEvents.resize();

        this.render();

        this._isInitialized = true;
        if (this._uiConfig.selection || this._namedSelections.length > 0 || this._selectionTool !== 'none') {
            this.ensureSelectionOverlay();
        }
        if (this._namedSelections.length > 0) {
            this.invalidateSelectionLayers();
        }
        this._ui.applyConfig(this._uiConfig);
        this._ui.buildBranding();
    }

    /**
     * Warns when the collection that set the map origin looks like longitude/latitude degrees on a metric workspace.
     *
     * Such a collection is drawn a few meters wide at the origin, so the map looks blank. The check is a heuristic
     * (every coordinate within ±180 by ±90 on EPSG:3395 or EPSG:3857), so it only warns.
     *
     * @param id Layer being loaded, named in the warning.
     */
    private warnIfLonLat(id: string): void {
        if (this._workspaceCrs !== 'EPSG:3395' && this._workspaceCrs !== 'EPSG:3857') return;
        const bounds = this.layerManager.bounds;
        if (!bounds) return;
        const [minX, minY, maxX, maxY] = bounds;
        if (minX === maxX && minY === maxY) return;
        if (minX < -180 || maxX > 180 || minY < -90 || maxY > 90) return;
        console.warn(`Layer "${id}": the coordinates look like longitude/latitude degrees, but the map workspace is ${this._workspaceCrs} (meters). Pass sourceCrs: 'EPSG:4326' to loadCollection() to reproject them.`);
    }

    /**
     * Loads a GeoJSON feature collection as a map layer.
     *
     * When `type` is omitted the layer type is inferred from all non-null
     * geometries in the collection. Implicit inference only works for
     * collections that resolve to a single geometry family
     * (Point → 'points', LineString → 'polylines', Polygon → 'polygons').
     * Mixed-geometry collections must pass an explicit `type`.
     *
     * Supported layer types: 'surface', 'water', 'parks', 'roads', 'buildings',
     * 'points', 'polylines', 'polygons', 'raster'.
     *
     * @param id Unique layer identifier.
     * @param params Load parameters.
     * @param params.collection Source GeoJSON feature collection.
     * @param params.type Optional layer type override.
     * @param params.loadConfig Optional geometry-building configuration applied while loading.
     * @param params.property Optional value extractor applied immediately as the initial thematic mapping.
     * @param params.sourceCrs Input vector CRS; omitted means coordinates already use the workspace CRS.
     * @throws If the layer type cannot be inferred or is invalid, the layer id already exists, reprojection or coordinates are invalid, geometry construction fails, or initial thematic/raster loading fails.
     */
    loadCollection(id: string, { collection, sourceCrs, type = null, property, loadConfig }: LoadCollectionParams): void {
        const sType = type ?? this.inferCollectionLayerType(collection, id);
        if (sType === 'raster' && typeof property !== 'string' && !isRgbBands(property)) {
            throw new Error(`Layer "${id}": a band path string, or three band paths for RGB, is required for raster layers.`);
        }
        if (sType === 'tiles') {
            throw new Error(`Layer "${id}": tile layers are loaded with loadTiles(), not loadCollection().`);
        }
        const validTypes = new Set(['surface', 'water', 'parks', 'polygons', 'roads', 'polylines', 'points', 'buildings', 'raster']);
        if (!validTypes.has(sType)) {
            throw new Error(`Collection of layer ${id} has an unknown layer type: ${sType}.`);
        }
        if (sourceCrs !== undefined) {
            if (sType === 'raster' && sourceCrs !== this._workspaceCrs) {
                throw new Error('Raster collections must already use the workspace CRS; reproject rasters with AutkDb.');
            }
            collection = reprojectFeatureCollection(collection, sourceCrs, this._workspaceCrs);
        }
        const empty = collection.features.length === 0 && sType !== 'raster';
        const initializedOrigin = !empty && !this.layerManager.hasOrigin;
        if (initializedOrigin) {
            this.layerManager.initializeOrigin(collection);
            if (sourceCrs === undefined) this.warnIfLonLat(id);
        }

        try {
            if (empty) {
                const line = sType === 'roads' || sType === 'polylines';
                this.createLayer(
                    { id, typeLayer: sType },
                    { opacity: 1, colormap: { config: this.defaultColorMap() }, isColorMap: false },
                    { geometry: [], components: [], polylineAttributes: line ? new Float32Array(0) : undefined },
                    false,
                );
            } else switch (sType) {
                case 'surface':
                case 'water':
                case 'parks':
                case 'polygons':
                    this.createPolygonsLayer(id, collection as FeatureCollection, sType, typeof property === 'string' ? property : undefined);
                    break;

                case 'roads':
                case 'polylines': {
                    this.createPolylinesLayer(
                        id,
                        collection as FeatureCollection,
                        sType,
                        typeof property === 'string' ? property : undefined,
                    );
                    break;
                }
                case 'points':
                    this.createPointsLayer(id, collection as FeatureCollection, sType, typeof property === 'string' ? property : undefined);
                    break;

                case 'buildings':
                    this.createBuildingsLayer(
                        id,
                        collection as FeatureCollection,
                        typeof property === 'string' ? property : undefined,
                        loadConfig,
                    );
                    break;

                case 'raster':
                    this.createRasterLayer(id, collection, property!, loadConfig?.rgbRange);
                    break;
            }
        } catch (error) {
            if (initializedOrigin) this.layerManager.resetOrigin();
            throw error;
        }

        if (sType !== 'raster') {
            (this._collectionOptions ??= new Map()).set(id, {
                sourceCrs, loadConfig, property: typeof property === 'string' ? property : undefined,
            });
        }
        this._ui.refreshLayerList();
    }

    /**
     * Replaces a vector collection while retaining its id, order, layer style and colormap configuration.
     *
     * The layer is rebuilt with its original layer type. Options not given reuse the
     * values from the previous load; the thematic property defaults to the one last
     * applied. Per-feature styles are cleared unless `options.featureStyle` is given.
     * Labels on the layer are updated to the new features. If the rebuild fails, the
     * previous layer is restored.
     *
     * @param id ID of a layer loaded with {@link AutkMap.loadCollection}.
     * @param collection Replacement GeoJSON features.
     * @param options Optional overrides.
     * @param options.sourceCrs Input CRS of the replacement features.
     * @param options.loadConfig Geometry-building configuration.
     * @param options.property Thematic property. Use null to clear it.
     * @param options.featureStyle Style arrays indexed by the replacement features.
     * @throws If the id is not a vector collection layer, or loading or thematic mapping of the replacement fails.
     */
    updateCollection(id: string, collection: FeatureCollection<Geometry | null>, options: UpdateCollectionOptions = {}): void {
        const current = this._layerManager.searchByLayerId(id);
        const collections = this._collectionOptions;
        const previousOptions = collections?.get(id);
        if (!current || !collections || !previousOptions) throw new Error(`Layer "${id}" is not a vector collection.`);
        const previousThematic = current instanceof VectorLayer || current instanceof SpriteLayer
            ? this._thematicSources?.get(current) : undefined;
        const { sourceCrs, loadConfig, property, featureStyle } = {
            ...previousOptions, property: previousThematic?.property ?? previousOptions.property, ...options,
        };
        // A layer loaded from an empty collection sets no origin, so the replacement may set it.
        // A failed replacement must clear that origin along with the rolled-back data.
        const hadOrigin = this._layerManager.hasOrigin;
        const labelOverlay = this._labels?.hasLayer(id) ? this._labels : undefined;
        const useThematic = Boolean(property && collection.features.length > 0);
        let projected: FeatureCollection<Geometry | null> | undefined;
        try {
            if (labelOverlay || useThematic) {
                projected = sourceCrs === undefined
                    ? collection : reprojectFeatureCollection(collection, sourceCrs, this._workspaceCrs);
            }
            this._layerManager.replaceLayer(current, () => {
                this.loadCollection(id, { collection, sourceCrs, loadConfig, type: current.layerInfo.typeLayer });
                const replacement = this._layerManager.searchByLayerId(id)!;
                const renderInfo = { ...current.layerRenderInfo, colormap: { config: current.layerRenderInfo.colormap.config } };
                delete renderInfo.pickedComps;
                delete renderInfo.polylinesWidthByComponent;
                renderInfo.featureStyle = featureStyle;
                replacement.updateLayerRenderInfo(renderInfo);
                if (property && useThematic && projected) {
                    this.updateThematic(id, { collection: projected, property });
                    if (replacement.layerRenderInfo.isColorMap !== renderInfo.isColorMap) {
                        replacement.updateLayerRenderInfo({ isColorMap: renderInfo.isColorMap });
                    }
                }
                collections.set(id, { sourceCrs, loadConfig, property });
            });
        } catch (error) {
            collections.set(id, previousOptions);
            if (!hadOrigin) this._layerManager.resetOrigin();
            this._ui.refreshLayerList();
            throw error;
        }
        if (projected) labelOverlay?.updateCollection(id, projected);
        if (this.hovered?.layer === current) this.resetHover();
        this._picking.invalidatePickCache();
        this._ui.refreshLegend(this._layerManager.searchByLayerId(id)!);
        this._ui.refreshLayerList();
        this.requestRender();
    }

    /**
     * Loads a prebuilt 3D triangle mesh directly into the map.
     *
     * Mesh coordinates must already be expressed in the map's local coordinate
     * space, relative to the current shared origin.
     *
     * @param id Layer identifier.
     * @param params Mesh loading parameters.
     * @param params.geometry Prebuilt mesh geometry chunks.
     * @param params.components Per-feature mesh component metadata.
     * @param params.thematic Optional precomputed thematic values.
     * @param params.type Optional layer type override for the mesh.
     * @returns Nothing. The mesh layer is created and registered with the map.
     * @throws If the map origin has not been initialized.
     */
    loadMesh(id: string, { geometry, components, thematic, type = 'buildings' }: LoadMeshParams): void {
        if (!this.layerManager.hasOrigin) {
            throw new Error(`Layer '${id}': map origin must be initialized before loading a mesh.`);
        }

        const layerInfo: LayerInfo = {
            id,
            typeLayer: type,
        };
        const layerRenderInfo = this.defaultRenderInfo();
        const layerData: LayerData = {
            geometry,
            components,
            thematic: thematic ?? neutralThematic(components.length),
        };

        this.createLayer(layerInfo, layerRenderInfo, layerData);
        this._ui.refreshLayerList();
    }

    /**
     * Loads a tile basemap: satellite imagery or a street map fetched as the
     * camera moves.
     *
     * Tiles use the Web Mercator grid. By default, they draw below every other layer,
     * so load vector layers normally and the basemap shows underneath; a
     * `surface` layer would cover it. Drawing needs the map origin, which the
     * first loaded data layer defines, or `setView()` can establish it for a
     * tile-only map. The source attribution is shown on the map.
     *
     * Opacity and visibility change through {@link AutkMap.updateRenderInfo}.
     *
     * @param id Unique layer identifier.
     * @param params Tile source and options.
     * @param params.source Tile preset, URL template source, or custom tile loader.
     * @param params.opacity Layer opacity from 0 to 1. Defaults to 1.
     * @param params.colorStyle Optional shader expression and color map for raw raster bands.
     * @param params.maxCachedTiles Soft limit on cached tiles. Defaults to 256.
     * @param params.maxCachedBytes Soft memory limit for decoded raster tiles, in bytes.
     * @param params.zoomBias Adjusts the zoom chosen for the view.
     * @param params.maxTiles Limit on tiles selected for one view.
     * @throws If the map origin is not initialized, the layer id already exists, the tile source/options are invalid, or GPU pipeline setup fails.
     * @example
     * map.setView({ center: { latitude: 40.7831, longitude: -73.9712 }, zoom: 12 });
     * map.loadTiles('imagery', { source: TILE_SOURCES.esriWorldImagery });
     */
    loadTiles(id: string, { source, opacity = 1, maxCachedTiles, maxCachedBytes, zoomBias, maxTiles, colorStyle }: LoadTilesParams): void {
        const layerInfo: LayerInfo = {
            id,
            typeLayer: 'tiles',
        };
        const layerRenderInfo: LayerRenderInfo = {
            opacity,
            colormap: { config: this.defaultColorMap() },
            isColorMap: false,
            isClick: false,
            isSkip: false,
        };

        let layer: TileLayer<RasterTileSource> | null = null;
        try {
            const crs = this._workspaceCrs;
            if (!this._layerManager.hasOrigin) {
                throw new Error(`Layer "${id}": set the view before loading tiles on an empty map.`);
            }
            layer = this._layerManager.addTileLayer(layerInfo, layerRenderInfo, {
                source, crs, maxCachedTiles, maxCachedBytes, zoomBias, maxTiles, colorStyle,
            });
            if (!layer) {
                throw new Error(`Layer "${id}" already exists.`);
            }
            layer.createPipeline(this._renderer);
            layer.setChangeListener(() => this.requestRender());
            const tileLayer = layer;
            layer.setErrorListener((message, permanent) => this.emitTileError(tileLayer, message, permanent));
        } catch (error) {
            if (layer) this._layerManager.removeLayerById(id);
            throw error;
        }

        this._ui.refreshLayerList();
        this.refreshAttribution();
        this.requestRender();
    }

    /**
     * Recolors a raster tile layer with a new band expression and color map, without loading its tiles again.
     *
     * Loaded tiles keep their original bands, so switching between bands, expressions or color maps only
     * re-uploads what the new expression reads and recompiles the shader. Use it to switch the variable shown
     * from a multi-band source, or to step through bands that hold successive times.
     *
     * @param id ID of a layer loaded with {@link AutkMap.loadTiles} and a `colorStyle`.
     * @param style The new expression, color map and sampling.
     * @throws If there is no tile layer with that id, it was loaded without a `colorStyle`, or the style is invalid.
     *   The layer then keeps its current style.
     * @example
     * map.loadTiles('flood', { source: cog, colorStyle: depthStyle });
     * map.setRasterColorStyle('flood', { expression: ['band', 1], colorMap: velocityColors });
     */
    setRasterColorStyle(id: string, style: RasterColorStyle): void {
        const layer = this._layerManager.searchByLayerId(id);
        if (!(layer instanceof TileLayer)) throw new Error(`Layer "${id}" is not a tile layer.`);
        layer.setColorStyle(style);
        this.requestRender();
    }

    /**
     * Statistics of a tile layer: what the last selection holds, how many
     * tiles are ready, drawn from an ancestor or missing, the request queue, the
     * texture cache and cumulative counters.
     *
     * Reading it is cheap and never triggers rendering, so a page can poll it on
     * a timer without keeping the map busy.
     *
     * @param id Tile layer identifier.
     * @returns The statistics, or `null` if there is no tile layer with that id.
     * @example
     * const stats = map.getTileStats('imagery');
     * if (stats?.idle) console.log('all tiles loaded');
     */
    getTileStats(id: string): TileLayerStats | null {
        const layer = this._layerManager.searchByLayerId(id);
        return layer instanceof TileLayer ? layer.stats : null;
    }

    /**
     * Reads the original raster bands beneath a point in canvas CSS pixels, if available.
     *
     * Only tiles already loaded with raw samples are read; no request is made.
     *
     * @param id ID of a layer loaded with {@link AutkMap.loadTiles}.
     * @param x Canvas x in CSS pixels.
     * @param y Canvas y in CSS pixels.
     * @returns The sampled tile, pixel, and band values, or null when the layer is not a visible tile
     * layer, the point is off the canvas or outside its clip or source bounds, or no loaded tile has raw samples there.
     */
    sampleRasterTile(id: string, x: number, y: number): RasterTileSample | null {
        const target = this.rasterSamplingTarget(id, x, y);
        return target ? target.layer.sampleAt(...target.position) : null;
    }

    /**
     * Identifies raster bands, using native-resolution data when the source provides it.
     *
     * Calls the custom source's `identify` when it has one; otherwise reads loaded raw
     * samples as {@link AutkMap.sampleRasterTile} does.
     *
     * @param id ID of a layer loaded with {@link AutkMap.loadTiles}.
     * @param x Canvas x in CSS pixels.
     * @param y Canvas y in CSS pixels.
     * @param signal Optional signal that cancels the query.
     * @returns Band values, with null for no data, or null when nothing can be identified at the
     * point or the layer was removed, hidden, or clipped away while the query ran.
     * @throws The promise rejects if `signal` is aborted, or the source's `identify` fails while the layer is still loaded.
     */
    async identifyRasterTile(
        id: string, x: number, y: number, signal?: AbortSignal,
    ): Promise<readonly (number | null)[] | null> {
        signal?.throwIfAborted();
        const target = this.rasterSamplingTarget(id, x, y);
        if (!target) return null;
        const { layer, position } = target;
        try {
            const values = await layer.identifyAt(...position, signal);
            signal?.throwIfAborted();
            return this._layerManager.searchByLayerId(id) === layer &&
                isLayerVisible(layer.layerRenderInfo, this.visibilityZoom()) && this.pointInLayerClip(id, x, y) ? values : null;
        } catch (error) {
            signal?.throwIfAborted();
            if (this._isDestroyed || this._layerManager.searchByLayerId(id) !== layer) return null;
            throw error;
        }
    }

    /** Resolves a visible tile layer and the longitude and latitude under a canvas point, or null. */
    private rasterSamplingTarget(id: string, x: number, y: number) {
        const layer = this._layerManager.searchByLayerId(id);
        if (!(layer instanceof TileLayer) || !this.isInitialized
            || !isLayerVisible(layer.layerRenderInfo, this.visibilityZoom())
            || !Number.isFinite(x) || !Number.isFinite(y)
            || x < 0 || y < 0 || x >= this._renderer.cssWidth || y >= this._renderer.cssHeight
            || !this.pointInLayerClip(id, x, y)) return null;
        const position = this.screenToLonLat(x, y);
        return position ? { layer, position } : null;
    }

    /** Whether a canvas point lies inside the layer's flat-map clip. Always true in terrain mode. */
    private pointInLayerClip(id: string, x: number, y: number): boolean {
        const clip = this._terrainRenderPath ? undefined : this._layerClips.get(id);
        if (!clip) return true;
        const { cssWidth, cssHeight } = this._renderer;
        const [left, top, right, bottom] = clip;
        return x >= left * cssWidth && y >= top * cssHeight && x < right * cssWidth && y < bottom * cssHeight;
    }

    /**
     * Places an image at four WGS 84 corners. Set the view before loading on an empty map.
     *
     * The promise resolves once the image is fetched and uploaded. If the image fails to
     * load, the layer is removed.
     *
     * @param id Unique layer identifier.
     * @param params Image source and options.
     * @param params.opacity Layer opacity from 0 to 1. Defaults to 1.
     * @param params.url HTTP, root-relative, blob, or image data URL.
     * @param params.coordinates Four `[longitude, latitude]` corners.
     * @param params.headers Optional headers for the image request.
     * @throws The promise rejects if the map has no origin, the id already exists, the URL, opacity,
     * or corners are invalid, GPU pipeline setup fails, or the image cannot be loaded.
     */
    async loadImage(id: string, { opacity = 1, ...source }: LoadImageParams): Promise<void> {
        if (!this._layerManager.hasOrigin) {
            throw new Error(`Layer "${id}": set the view before loading an image on an empty map.`);
        }
        const layer = this._layerManager.addImageLayer(
            { id, typeLayer: 'tiles' },
            { opacity, colormap: { config: this.defaultColorMap() }, isColorMap: false },
            source, this._workspaceCrs,
        );
        if (!layer) throw new Error(`Layer "${id}" already exists.`);
        try {
            layer.createPipeline(this._renderer);
            layer.setChangeListener(() => this.requestRender());
            await layer.load();
        } catch (error) {
            if (this._layerManager.searchByLayerId(id) === layer) this.removeLayer(id);
            throw error;
        }
        if (this._layerManager.searchByLayerId(id) !== layer) return;
        this._ui.refreshLayerList();
        this.requestRender();
    }

    /**
     * Adds a GPU-accumulated point density layer. The point kernels use CSS pixel sizes.
     *
     * @param id Unique layer identifier.
     * @param options Points in WGS 84 and heatmap styling.
     * The layer starts drawing once a view or another layer establishes the map origin.
     * @throws If the map is not initialized, the opacity is outside `[0, 1]`, the id already exists,
     * the options or points are invalid, or GPU pipeline setup fails.
     */
    loadHeatmap(id: string, options: LoadHeatmapParams): void {
        if (!this.isInitialized) throw new Error('Initialize the map before loading a heatmap.');
        const { opacity = 1 } = options;
        if (!Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
            throw new Error('Heatmap opacity must be between zero and one.');
        }
        const layer = this._layerManager.addHeatmapLayer(
            { id, typeLayer: 'points' },
            { opacity, colormap: { config: this.defaultColorMap() }, isColorMap: false },
            options, this._workspaceCrs,
        );
        if (!layer) throw new Error(`Layer "${id}" already exists.`);
        try {
            layer.createPipeline(this._renderer);
            layer.setChangeListener(() => this.requestRender());
        } catch (error) {
            this._layerManager.removeLayerById(id);
            throw error;
        }
        this._ui.refreshLayerList();
        this.requestRender();
    }

    /**
     * Streams one geometry family, from one source layer or all of them, from a Web Mercator MVT endpoint or PMTiles archive.
     * Set the view before calling this on an empty map.
     *
     * The source attribution is shown on the map. Tile load failures are reported
     * through the {@link MapRuntimeEvent.LAYER_ERROR} event.
     *
     * @param id Unique layer identifier.
     * @param params Source and options.
     * @param params.opacity Layer opacity. Defaults to 1.
     * @param params.colorMap Optional color map used with `params.property`.
     * @throws If the build lacks vector tile support, the map has no origin, the id already exists,
     * the options or color map are invalid, or GPU pipeline setup fails.
     */
    loadVectorTiles(id: string, { opacity = 1, colorMap, ...options }: LoadVectorTilesParams): void {
        if (!ADVANCED_TILE_SOURCES) throw new Error('Vector tiles require the ESM or CJS build of Autark.');
        if (!this._layerManager.hasOrigin) {
            throw new Error(`Layer "${id}": set the view before loading vector tiles on an empty map.`);
        }
        const layerInfo: LayerInfo = { id, typeLayer: options.type };
        const renderInfo: LayerRenderInfo = {
            opacity,
            colormap: { config: this.defaultColorMap() },
            isColorMap: false,
        };
        const layer = this._layerManager.addVectorTileLayer(layerInfo, renderInfo, { ...options, crs: this._workspaceCrs });
        if (!layer) throw new Error(`Layer "${id}" already exists.`);
        try {
            if (colorMap) this.updateColorMap(id, { colorMap });
            if (options.property !== undefined) layer.updateLayerRenderInfo({ isColorMap: true });
            layer.createPipeline(this._renderer);
            layer.setChangeListener(() => this.requestRender());
            layer.setErrorListener((message, permanent) => this.emitTileError(layer, message, permanent));
        } catch (error) {
            this._layerManager.removeLayerById(id);
            throw error;
        }
        this._ui.refreshLayerList();
        this.refreshAttribution();
        this.requestRender();
    }

    /** Emits a rate-limited layer error event for a layer that is still registered. */
    private emitTileError(layer: Layer, message: string, permanent: boolean): void {
        const layerId = layer.layerInfo.id;
        if (this._isDestroyed || this._deviceLost || this._layerManager.searchByLayerId(layerId) !== layer) return;
        const time = performance.now();
        const previous = this._tileErrorTimes.get(layer);
        if (previous && time - previous.time < TILE_ERROR_INTERVAL_MS && (previous.permanent || !permanent)) return;
        this._tileErrorTimes.set(layer, { time, permanent });
        this._mapEvents.emit(MapRuntimeEvent.LAYER_ERROR, { layerId, message, permanent });
    }

    /**
     * CPU time and rate of the frames this map has rendered.
     *
     * Time is measured on the CPU around preparing and submitting a frame, not
     * on the GPU, so it can look healthy while the GPU is the bottleneck. In
     * on-demand mode `framesPerSecond` is 0 while the map is idle, and
     * `frameCount` stops increasing. Reading it never triggers rendering.
     *
     * @returns A snapshot of the frame statistics.
     */
    get renderStats(): FrameStatsSnapshot {
        return this._frameStats.snapshot(performance.now());
    }

    /**
     * Updates the thematic (color-mapped) values of a layer from a feature collection.
     *
     * Normalization to `[0, 1]` (required by the GPU shader) and legend label
     * generation are delegated to `ColorMap` based on the active layer
     * `colorMap` configuration.
     *
     * Thematic values are aligned to rendered components through source feature
     * metadata captured during triangulation. When both the layer and the input
     * collection expose feature ids, matching is done by `feature.id`; otherwise
     * the update falls back to the original feature index order.
     *
     * @param id Layer identifier.
     * @param params Update parameters.
     * @param params.collection Source feature collection.
     * @param params.property Dot-path accessor resolved from each feature.
     * @throws If the layer does not exist, does not support thematic updates, the collection is empty, feature ids are duplicated, or thematic values cannot be matched to layer components.
     */
    updateThematic(id: string, { collection, property }: UpdateThematicParams): void {
        const layer = this._layerManager.searchByLayerId(id) as VectorLayer | SpriteLayer | HeatmapLayer | null;

        if (!layer) {
            throw new Error(`Layer "${id}" not found.`);
        }
        if (layer instanceof HeatmapLayer) {
            throw new Error(`Layer "${id}": heatmaps use density weights. Set the weight property when loading the heatmap.`);
        }
        if (layer.layerInfo.typeLayer === 'raster' || layer.layerInfo.typeLayer === 'tiles') {
            throw new Error(`Layer "${id}": thematic updates are not supported for ${layer.layerInfo.typeLayer} layers.`);
        }

        const features = collection.features;
        if (features.length === 0) {
            throw new Error(`Layer "${id}": cannot update thematic values from an empty collection.`);
        }

        const components = layer.components;
        if (components.length === 0) { return; }

        const colorMap = layer.layerRenderInfo.colormap.config;
        const root = property.split('.', 1)[0];
        const propertyResolver = (item: (typeof features)[number]) =>
            Object.prototype.hasOwnProperty.call(item, root)
                ? valueAtPath(item, property) : featureProperty(item, property);
        const sample = colorMap.explicitStops ? undefined : features
            .map(f => propertyResolver(f))
            .find(v => v !== undefined && v !== null);

        if (!colorMap.explicitStops && (sample === undefined || sample === null)) {
            console.warn(`Thematic property not found on layer '${id}': ${property}`);
            this.updateRenderInfo(id, { renderInfo: { isColorMap: false } });
            return;
        }

        const isCategoricalText = colorMap.type === 'categorical' && typeof sample === 'string';
        const dataType = colorMap.explicitStops || (!isCategoricalText && isNumericLike(sample))
            ? 'number' : typeof sample;
        if (dataType !== 'number' && dataType !== 'string') {
            console.warn(`Unsupported thematic property type on layer '${id}': ${dataType}`);
            this.updateRenderInfo(id, { renderInfo: { isColorMap: false } });
            return;
        }

        let resolvedDomain: ResolvedDomain = [];

        const thematicByFeatureIndex: LayerThematic[] = [];
        const canMatchById = components.every((component) => component.featureId !== undefined)
            && features.every((feature) => feature.id !== undefined);
        const thematicByFeatureId = canMatchById ? new Map<string | number, LayerThematic>() : null;

        const storeThematicValue = (featureIndex: number, value: number, valid: number): void => {
            const thematic = { value, valid };
            thematicByFeatureIndex[featureIndex] = thematic;

            if (!thematicByFeatureId) {
                return;
            }

            const featureId = features[featureIndex].id as string | number;
            if (thematicByFeatureId.has(featureId)) {
                throw new Error(`Layer '${id}': duplicate feature id '${featureId}' prevents thematic matching.`);
            }

            thematicByFeatureId.set(featureId, thematic);
        };

        if (dataType === 'number') {
            const rawValues = features.map((feature) => {
                const resolved = propertyResolver(feature);
                return isNumericLike(resolved) ? Number(resolved) : undefined;
            });
            const validValues = rawValues.filter((value): value is number => value !== undefined);

            if (validValues.length === 0 && !colorMap.explicitStops) {
                console.warn(`No valid numeric thematic values found on layer '${id}': ${property}`);
                this.updateRenderInfo(id, { renderInfo: { isColorMap: false } });
                return;
            }

            resolvedDomain = ColorMap.resolveDomainFromData(validValues, colorMap);
            // A categorical color map gives numbers a domain of labels, and the
            // shader reads a feature's category index in it, as the string branch
            // stores: the number itself would pick another category's color.
            const categories = typeof resolvedDomain[0] === 'string' ? resolvedDomain as string[] : null;
            for (let featureIndex = 0; featureIndex < rawValues.length; featureIndex++) {
                const rawValue = rawValues[featureIndex];
                const categoryIndex = categories && rawValue !== undefined ? categories.indexOf(String(rawValue)) : -1;
                if (categories) {
                    storeThematicValue(featureIndex, Math.max(categoryIndex, 0), categoryIndex >= 0 ? 1 : 0);
                } else {
                    storeThematicValue(featureIndex, rawValue ?? 0, rawValue === undefined ? 0 : 1);
                }
            }
        }
        else if (dataType === 'string') {
            const rawValues = features.map((feature) => {
                const resolved = propertyResolver(feature);
                return resolved === undefined || resolved === null ? undefined : String(resolved);
            });
            const validValues = rawValues.filter((value): value is string => value !== undefined);

            if (validValues.length === 0) {
                console.warn(`No valid categorical thematic values found on layer '${id}': ${property}`);
                this.updateRenderInfo(id, { renderInfo: { isColorMap: false } });
                return;
            }

            const categoricalDomain = ColorMap.resolveDomainFromData(validValues, colorMap) as string[];
            resolvedDomain = categoricalDomain;
            for (let featureIndex = 0; featureIndex < rawValues.length; featureIndex++) {
                const rawValue = rawValues[featureIndex];
                const categoryIndex = rawValue === undefined ? 0 : categoricalDomain.indexOf(rawValue);
                const isValid = rawValue !== undefined && categoryIndex >= 0 ? 1 : 0;
                storeThematicValue(featureIndex, categoryIndex >= 0 ? categoryIndex : 0, isValid);
            }
        }

        this.warnIfPaletteShort(id, resolvedDomain, colorMap);

        const thematicData: LayerThematic[] = [];
        if (thematicByFeatureId) {
            for (const component of components) {
                const thematic = thematicByFeatureId.get(component.featureId as string | number);
                if (!thematic) {
                    throw new Error(
                        `Layer '${id}': missing thematic value for feature id '${String(component.featureId)}'.`
                    );
                }
                thematicData.push(thematic);
            }
        } else {
            for (const component of components) {
                const thematic = thematicByFeatureIndex[component.featureIndex];
                if (!thematic) {
                    throw new Error(
                        `Layer '${id}': missing thematic value for source feature index ${component.featureIndex}.`
                    );
                }
                thematicData.push(thematic);
            }
        }

        if (!layer.loadThematic(thematicData)) {
            throw new Error(`Layer '${id}': failed to load thematic data.`);
        }
        (this._thematicSources ??= new WeakMap()).set(layer, { collection, property });

        layer.updateLayerRenderInfo({
            colormap: {
                ...layer.layerRenderInfo.colormap,
                computedDomain: resolvedDomain,
                computedLabels: ColorMap.computeLabels(resolvedDomain),
            },
        });
        this._ui.refreshLegend(layer);

        layer.makeLayerDataDirty();
    }

    /**
     * Warns when a categorical scale has more categories than it has colors (a named scheme's, or a custom palette's).
     *
     * The categories past the last color are all drawn in that last color, so two different categories look alike
     * and nothing else says why.
     *
     * @param id Layer identifier, for the message.
     * @param domain Resolved domain of the layer's color map.
     * @param config Color-map configuration of the layer.
     */
    private warnIfPaletteShort(id: string, domain: ResolvedDomain, config: ColorMapConfig): void {
        if (config.explicitStops || typeof domain[0] !== 'string') { return; }
        const size = ColorMap.getCategoricalSchemeSize(config.interpolator ?? config);
        if (size === null || domain.length <= size) { return; }
        const source = config.interpolator ? `the ${config.interpolator} scheme` : 'the custom palette';
        console.warn(
            `Layer '${id}': ${domain.length} categories but ${source} has ${size} colors, so the ` +
            `categories past the ${size}th are all drawn in the last color. Use more colors or fewer categories.`
        );
    }

    /**
     * Updates raster layer values and color domain.
     *
     * @param id Layer identifier.
     * @param params Update parameters.
     * @param params.collection GeoTIFF-derived feature collection.
     * @param params.property Dot-path accessor for a flat raster band array on feature properties, or three accessors (red, green, blue) to draw an RGB image.
     * @param params.transferFunction Optional opacity transfer-function configuration. Ignored for RGB.
     * @param params.rgbRange Optional band values mapped to 0 and 255 for RGB.
     * @throws If the layer does not exist, is not a raster layer, or the raster payload/bands/dimensions/range are invalid. Existing raster state is preserved on error.
     */
    updateRaster(id: string, { collection, property, transferFunction, rgbRange }: UpdateRasterParams): void {
        const layer = this._layerManager.searchByLayerId(id);
        if (!layer) {
            throw new Error(`Layer "${id}" not found.`);
        }
        if (layer.layerInfo.typeLayer !== 'raster') {
            throw new Error(`Layer "${id}": raster updates require a raster layer (got '${layer.layerInfo.typeLayer}').`);
        }

        if (collection.features.length === 0) {
            throw new Error(`Layer "${id}": raster update failed because the collection is empty.`);
        }

        const props = collection.features[0].properties;
        if (!props) {
            throw new Error(`Layer "${id}": raster update failed because feature properties are missing.`);
        }

        if (isRgbBands(property)) {
            this.updateRgbRaster(layer as RasterLayer, id, props, property, rgbRange);
            return;
        }

        if (typeof property !== 'string') {
            throw new Error(`Layer "${id}": raster update expected a band path or three RGB band paths.`);
        }
        const rasterValues = toFloat32Band(valueAtPath(props, property));

        if (!rasterValues || rasterValues.length === 0) {
            throw new Error(`Layer "${id}": invalid raster band '${property}'.`);
        }

        const rasterLayer = layer as RasterLayer;
        const expected = rasterLayer.rasterResX * rasterLayer.rasterResY;
        if (rasterValues.length !== expected) {
            throw new Error(`Layer "${id}": expected ${expected} samples for ${rasterLayer.rasterResX}x${rasterLayer.rasterResY} pixels (got ${rasterValues.length}).`);
        }
        const config = layer.layerRenderInfo.colormap.config;
        const band = Array.isArray(props.bands) ? props.bands.find((entry: unknown) =>
            entry !== null && typeof entry === 'object' && 'id' in entry && entry.id === property) : undefined;
        const categories: unknown = band?.categories;
        rasterLayer.setCategoryNames(Array.isArray(categories) && categories.every((value: unknown) => typeof value === 'string')
            ? categories : undefined);
        const resolvedDomain = rasterLayer.resolveColorDomain(rasterValues, config);

        layer.updateLayerRenderInfo({
            colormap: {
                ...layer.layerRenderInfo.colormap,
                computedDomain: resolvedDomain,
                computedLabels: ColorMap.computeLabels(resolvedDomain),
            },
        });
        if (transferFunction) {
            rasterLayer.setTransferFunction(transferFunction);
        }

        rasterLayer.loadRaster(rasterValues);
        rasterLayer.makeLayerDataDirty();
        this._ui.refreshLegend(layer);
        this._ui.refreshLayerList();
    }

    /**
     * Draws three bands of a raster layer as a true-color RGB image.
     *
     * The bands are interleaved into the RGBA payload the raster layer copies
     * as-is, so the layer color map, domain, legend and transfer function do
     * not apply.
     *
     * @param layer Target raster layer.
     * @param id Layer identifier, used in error messages.
     * @param props Feature properties holding the band arrays.
     * @param bands Dot-path accessors for the red, green and blue bands.
     * @param range Optional band values mapped to 0 and 255.
     * @throws If a band is missing, band lengths differ, grid dimensions do not match, or the RGB range is invalid. The layer is left unchanged on error.
     */
    private updateRgbRaster(
        layer: RasterLayer,
        id: string,
        props: Record<string, unknown>,
        bands: RasterRgbBands,
        range?: RasterRgbRange,
    ): void {
        const values = bands.map((band) => toFloat32Band(valueAtPath(props, band)));
        const missing = bands.filter((_, i) => !values[i] || values[i]!.length === 0);
        if (missing.length > 0) {
            throw new Error(`Layer "${id}": invalid raster band(s) ${missing.map((band) => `'${band}'`).join(', ')}.`);
        }

        const source = values as [Float32Array, Float32Array, Float32Array];
        layer.loadRgbRaster(composeRgbRaster(source, range), source);
        layer.makeLayerDataDirty();
        this._ui.refreshLegend(layer);
        this._ui.refreshLayerList();
    }

    /**
     * Updates color-map configuration for a layer.
     *
     * @param id Layer identifier.
     * @param params Color-map update parameters.
     * @returns Nothing. The target layer render configuration is updated in place.
     * A custom categorical palette on an RGB raster decodes the original RGB values once.
     * Later palette updates recolor the decoded classes.
     * @throws If the layer does not exist, or if the custom palette, its domain, or RGB decoding is invalid.
     */
    updateColorMap(id: string, { colorMap }: UpdateColorMapParams): void {
        const layer = this._layerManager.searchByLayerId(id);
        if (!layer) {
            throw new Error(`Layer "${id}" not found.`);
        }
        if (layer instanceof HeatmapLayer) {
            throw new Error(`Layer "${id}": heatmaps use a density gradient. Set it when loading the heatmap.`);
        }
        const rgb = layer.layerInfo.typeLayer === 'raster' && (layer as RasterLayer).rasterMode === 'rgb';
        if (rgb && colorMap.type !== 'categorical') { return; }
        if (layer.layerInfo.typeLayer === 'tiles') { return; }

        const currentConfig = layer.layerRenderInfo.colormap.config;

        const domainSpec = colorMap.domainSpec ?? currentConfig.domainSpec;
        const replacesPalette = colorMap.type !== undefined || colorMap.interpolator !== undefined;
        const explicitStops = colorMap.explicitStops === undefined
            ? replacesPalette ? undefined : currentConfig.explicitStops
            : colorMap.explicitStops ?? undefined;
        if (colorMap.type !== undefined || colorMap.colors !== undefined) {
            if (colorMap.interpolator !== undefined || colorMap.type === undefined) {
                throw new Error('Custom colors require an explicit type and cannot be combined with an interpolator.');
            }
            ColorMap.validatePalette(colorMap);
        }
        const mergedColorMap: ColorMapConfig = colorMap.type !== undefined
            ? { type: colorMap.type, colors: [...colorMap.colors], domainSpec }
            : colorMap.interpolator !== undefined
                ? { interpolator: colorMap.interpolator, domainSpec }
                : { ...currentConfig, domainSpec };
        if (explicitStops) {
            ColorMap.validateExplicitStops(explicitStops);
            mergedColorMap.explicitStops = {
                ...explicitStops,
                stops: explicitStops.stops.map(stop => ({ ...stop })),
            };
        } else {
            delete mergedColorMap.explicitStops;
        }
        if (!explicitStops && mergedColorMap.type && domainSpec.type === ColorMapDomainStrategy.USER) {
            ColorMap.resolveDomainFromData([], mergedColorMap);
        }

        const nextColormap = {
            ...layer.layerRenderInfo.colormap,
            config: mergedColorMap,
        };

        if (layer.layerInfo.typeLayer === 'raster') {
            const rasterLayer = layer as RasterLayer;
            const decoded = rgb ? rasterLayer.decodeRgbSource(mergedColorMap) : undefined;
            if (decoded) {
                rasterLayer.setCategoryNames(decoded.names);
                if (decoded.unmatched > 0) {
                    console.warn(`Raster '${id}' has ${decoded.unmatched} unmatched RGB pixel(s); displayed as NoData.`);
                }
            }
            const rasterValues = decoded?.values ?? rasterLayer.rasterValues;
            if (rasterValues.length > 0) {
                const domain = rasterLayer.resolveColorDomain(rasterValues, mergedColorMap);
                nextColormap.computedDomain = domain;
                nextColormap.computedLabels = ColorMap.computeLabels(domain);
                layer.updateLayerRenderInfo({ colormap: nextColormap });
                rasterLayer.loadRaster(rasterValues);
                rasterLayer.makeLayerDataDirty();
                this._ui.refreshLegend(layer);
                if (decoded) this._ui.refreshLayerList();
                return;
            }
        } else if (!(layer instanceof VectorTileLayer)) {
            const vectorLayer = layer as VectorLayer | SpriteLayer;
            const source = this._thematicSources?.get(vectorLayer);
            const wasCategorical = !currentConfig.explicitStops && ColorMap.isCategorical(currentConfig.interpolator ?? currentConfig);
            const isCategorical = !explicitStops && ColorMap.isCategorical(mergedColorMap.interpolator ?? mergedColorMap);
            const explicitChanged = Boolean(currentConfig.explicitStops) !== Boolean(explicitStops);
            if (source && (currentConfig.type || mergedColorMap.type || explicitChanged)) {
                layer.updateLayerRenderInfo({ colormap: nextColormap });
                if (wasCategorical !== isCategorical || explicitChanged
                    || currentConfig.type !== mergedColorMap.type || colorMap.domainSpec !== undefined || explicitStops) {
                    this.updateThematic(id, source);
                } else {
                    this._ui.refreshLegend(layer);
                }
                return;
            }
            const thematicValues = vectorLayer.thematic;
            if (explicitStops || thematicValues.length > 0) {
                const existingDomain = layer.layerRenderInfo.colormap.computedDomain;
                const domain = !explicitStops && Array.isArray(existingDomain)
                    && existingDomain.length > 0
                    && existingDomain.every(v => typeof v === 'string')
                    ? existingDomain
                    : ColorMap.resolveDomainFromData(thematicValues, mergedColorMap);
                nextColormap.computedDomain = domain;
                nextColormap.computedLabels = ColorMap.computeLabels(domain);
            }
        }

        layer.updateLayerRenderInfo({ colormap: nextColormap });
        this._ui.refreshLegend(layer);
    }

    /** The layer currently targeted for hover highlighting and events. */
    get activeHoverLayer(): Layer | null {
        return this._layerManager?.layers?.find(layer => layer.layerRenderInfo.isHover) ?? null;
    }

    /** Sets or removes a tooltip for a layer. It only appears while that layer is hovered. */
    setTooltip(layerId: string, provider: TooltipProvider | null): void {
        if (provider === null) {
            if (this.tooltip?.layerId !== layerId) return;
        } else {
            const layer = this._layerManager.searchByLayerId(layerId);
            if (!(layer instanceof VectorLayer) && !(layer instanceof SpriteLayer)) return;
        }
        this.tooltip = provider ? { layerId, provider } : null;
        this.tooltipElement?.remove();
        this.tooltipElement = null;
    }

    /** @internal Terrain still prepares its visible scene before picks, so sample it less often. */
    get hoverSampleInterval(): number { return this._terrainRenderPath ? 100 : 33; }

    /** @internal Whether pointer motion is needed for hover. */
    get tracksHover(): boolean { return this._layerManager?.layers?.some(layer => layer.layerRenderInfo.isHover) ?? false; }

    /** @internal Queues a GPU read for the active hover layer. */
    queueHover(x: number, y: number, clientX: number, clientY: number): void {
        const layer = this.activeHoverLayer;
        if (!(layer instanceof VectorLayer) && !(layer instanceof SpriteLayer) || layer.layerRenderInfo.isSkip) return;
        const layerId = layer.layerInfo.id;
        const components = layer.components;
        const version = this.hoverVersion;
        this._picking.queueHover({ layer, pickableLayer: layer, x, y, onHover: id => {
            if (version !== this.hoverVersion || this._isDestroyed || this.activeHoverLayer !== layer
                || layer.layerRenderInfo.isSkip || this._layerManager.searchByLayerId(layerId) !== layer
                || layer.components !== components) return;
            if (this.hovered?.layer !== layer || this.hovered.ids.length !== 1 || this.hovered.ids[0] !== id) {
                if (this.hovered && this.hovered.layer !== layer) this.hovered.layer.setHoveredIds([]);
                layer.setHoveredIds(id === null ? [] : [id]);
                const hadHover = this.hovered !== null;
                this.hovered = id === null ? null : { layer, ids: [id] };
                if (id !== null || hadHover) this._mapEvents.emit(MapEvent.HOVER, { layerId, selection: id === null ? [] : [id], source: 'pointer' });
            }
            if (version === this.hoverVersion && this.tooltip?.layerId === layerId) {
                this.showTooltip(this.tooltip.provider, id, clientX, clientY);
            }
        } });
    }

    /** @internal Clears transient hover state and invalidates queued and in-flight reads. */
    resetHover(): void {
        if (!this.tracksHover && !this.hovered && !this.tooltipElement) return;
        this.hoverVersion++;
        this._picking?.queueHover(null);
        this.tooltipElement?.remove();
        this.tooltipElement = null;
        const hovered = this.hovered;
        this.hovered = null;
        if (hovered) {
            hovered.layer.setHoveredIds([]);
            this._mapEvents.emit(MapEvent.HOVER, { layerId: hovered.layer.layerInfo.id, selection: [], source: 'pointer' });
        }
    }

    /**
     * Highlights a feature as hovered, as pointer movement would, and emits `MapEvent.HOVER`.
     *
     * The layer's selection is untouched, so a plot can show its hover on the map without
     * clearing the map's selection. Every id is highlighted; an empty list clears the hover
     * set through this method.
     *
     * @param id Layer identifier.
     * @param selection Feature ids to hover; `[]` clears.
     * @returns Nothing. Unsupported, hidden, or unknown layers are ignored.
     * @throws Never throws.
     * @example
     * plot.events.on(PlotEvent.HOVER, ({ selection }) => map.setHover('neighborhoods', selection));
     */
    setHover(id: string, selection: number[]): void {
        const layer = this._layerManager.searchByLayerId(id);
        if ((!(layer instanceof VectorLayer) && !(layer instanceof SpriteLayer)) || layer.layerRenderInfo.isSkip) return;
        const next = [...new Set(selection.filter(value => Number.isInteger(value)))];
        const hovered = this.hovered;
        if (next.length === 0) {
            if (hovered?.layer !== layer) return;
            layer.setHoveredIds([]);
            this.hovered = null;
        } else {
            if (hovered?.layer === layer && hovered.ids.length === next.length && hovered.ids.every((value, i) => value === next[i])) return;
            if (hovered && hovered.layer !== layer) hovered.layer.setHoveredIds([]);
            layer.setHoveredIds(next);
            this.hovered = { layer, ids: next };
        }
        this._mapEvents.emit(MapEvent.HOVER, { layerId: id, selection: next, source: 'api' });
    }

    private showTooltip(provider: TooltipProvider, id: number | null, x: number, y: number): void {
        let content: string | HTMLElement | null = null;
        try { if (id !== null) content = provider(id); }
        catch (error) { console.error('Map tooltip provider failed:', error); }
        if (!content) {
            this.tooltipElement?.remove();
            this.tooltipElement = null;
            return;
        }
        const rect = this.canvas.getBoundingClientRect();
        const owner = this.canvas.ownerDocument;
        const tooltip = this.tooltipElement ?? owner.createElement('div');
        if (!this.tooltipElement) {
            tooltip.setAttribute('role', 'tooltip');
            Object.assign(tooltip.style, { position: 'fixed', pointerEvents: 'none', zIndex: '1000',
                boxSizing: 'border-box', overflow: 'hidden', overflowWrap: 'anywhere', padding: '8px 12px',
                background: '#fff', color: '#18243a', border: '1px solid #dbe2ea', borderRadius: '8px',
                boxShadow: '0 4px 16px rgba(15, 23, 42, 0.16)', font: '13px/1.4 system-ui, sans-serif' });
            owner.body.append(tooltip);
            this.tooltipElement = tooltip;
        }
        const plainText = typeof content === 'string';
        // Preserve line breaks in string tooltips without interpreting them as HTML.
        tooltip.style.whiteSpace = plainText ? 'pre-line' : 'normal';
        tooltip.style.fontWeight = plainText ? '500' : '400';
        tooltip.style.borderInlineStart = plainText ? '3px solid #4269ad' : '';
        if (typeof content === 'string') tooltip.textContent = content;
        else if (tooltip.firstChild !== content || tooltip.childNodes.length !== 1) tooltip.replaceChildren(content);
        tooltip.style.maxWidth = `${Math.max(0, rect.width)}px`;
        tooltip.style.maxHeight = `${Math.max(0, rect.height)}px`;
        const { width, height } = tooltip.getBoundingClientRect();
        const gap = 10;
        tooltip.style.left = `${Math.max(rect.left, Math.min(rect.right - width, x + gap + width > rect.right ? x - gap - width : x + gap))}px`;
        tooltip.style.top = `${Math.max(rect.top, Math.min(rect.bottom - height, y + gap + height > rect.bottom ? y - gap - height : y + gap))}px`;
    }

    /**
     * Updates one or more render properties of a layer.
     *
     * @param id Layer identifier.
     * @param params Render update parameters.
     * @param params.renderInfo Render properties to update.
     * @returns Nothing. The target layer render state is updated in place.
     * @throws If the layer does not exist.
     */
    updateRenderInfo(id: string, params: UpdateRenderInfoParams | Partial<LayerRenderInfo>): void {
        const layer = this._layerManager.searchByLayerId(id);
        if (!layer) {
            throw new Error(`Layer "${id}" not found.`);
        }

        const info = 'renderInfo' in params ? params.renderInfo : params;

        const nextInfo: Partial<LayerRenderInfo> = { ...info };
        if (layer.layerInfo.typeLayer === 'tiles') {
            // Imagery has no values to color-map and nothing to pick.
            delete nextInfo.isColorMap;
            delete nextInfo.isClick;
            delete nextInfo.isHover;
            delete nextInfo.colormap;
        }

        let needsLegend = false;
        let needsLayerList = false;

        if ('isColorMap' in nextInfo) {
            needsLegend = true;
            needsLayerList = true;
        }
        if ('isSkip' in info) {
            needsLayerList = true;
        }
        if ('isClick' in nextInfo) {
            if (nextInfo.isClick === true) {
                this.deactivateOtherClickLayers(id);
            } else if (nextInfo.isClick === false) {
                layer.setSelection([]);
                nextInfo.pickedComps = undefined;
            }
            needsLayerList = true;
        }
        if ('isHover' in nextInfo) {
            if (nextInfo.isHover === true) {
                this.deactivateOtherHoverLayers(id);
                if (this.hovered && this.hovered.layer !== layer) this.resetHover();
            } else if (nextInfo.isHover === false && this.hovered?.layer === layer) {
                this.resetHover();
            }
            needsLayerList = true;
        }
        if (this.tracksHover && (nextInfo.isSkip !== undefined || nextInfo.isClick !== undefined)) this.resetHover();
        layer.updateLayerRenderInfo(nextInfo);

        if (needsLegend) { this._ui.refreshLegend(layer); }
        if (needsLayerList) { this._ui.refreshLayerList(); }
        if ('isSkip' in nextInfo && layer.layerInfo.typeLayer === 'tiles') { this.refreshAttribution(); }
    }

    /**
     * Removes all layers matching the provided id.
     *
     * @param id Layer identifier.
     * @returns Nothing. Matching layers are removed from the map.
     * @throws Never throws. Unknown ids are silently ignored.
     */
    removeLayer(id: string): void {
        this._labelRequests?.delete(id);
        this._labels?.remove(id);
        this._collectionOptions?.delete(id);
        const removed = this._layerManager.searchByLayerId(id) !== null;
        if (removed) this.resetHover();
        if (this.tooltip?.layerId === id) this.tooltip = null;
        this._layerManager.removeLayerById(id);
        if (removed) this._picking.invalidatePickCache();
        this._ui.handleLayerRemoved(id);
        this._ui.refreshLayerList();
        this.refreshAttribution();

        if (removed) {
            this.requestRender();
        }
    }

    /**
     * Creates or clears a text label overlay for a loaded vector layer.
     *
     * Labels are drawn on a separate overlay and are removed with the layer. When calls
     * for the same layer overlap, a later call supersedes an earlier one that has not finished.
     *
     * @param id ID of a loaded vector layer.
     * @param params Label features, source CRS, and style, or null to clear the labels.
     * @throws The promise rejects if the layer is not a vector layer or the label features cannot be reprojected.
     */
    async setLayerLabels(id: string, params: SetLayerLabelsParams | null): Promise<void> {
        this._labelRequests.delete(id);
        if (params === null) {
            this._labels?.remove(id);
            this.requestRender();
            return;
        }
        if (this._isDestroyed) return;
        const layer = this._layerManager.searchByLayerId(id);
        if (!(layer instanceof VectorLayer) && !(layer instanceof SpriteLayer)) {
            throw new Error(`Layer "${id}" must be a vector layer to draw labels.`);
        }
        const request = {};
        this._labelRequests.set(id, request);
        try {
            if (!this._labels) {
                const { LabelOverlay } = await import('./label-overlay');
                if (this._labelRequests.get(id) !== request) return;
                this._labels ??= new LabelOverlay(this.canvas);
            }
            const { collection, sourceCrs, style } = params;
            this._labels.set(id,
                sourceCrs ? reprojectFeatureCollection(collection, sourceCrs, this._workspaceCrs) : collection,
                style);
            this.requestRender();
        } finally {
            if (this._labelRequests.get(id) === request) this._labelRequests.delete(id);
        }
    }

    /**
     * Highlights a GeoJSON geometry above the map without registering a layer or changing its selection.
     * Pass `null` to clear it. Set the view or load a layer first to establish the map origin.
     * A new geometry replaces the previous highlight. Does nothing after the map is destroyed.
     *
     * @param geometry GeoJSON geometry to highlight, or null to clear.
     * @param options Highlight options.
     * @param options.sourceCrs Input CRS of the geometry. Defaults to the workspace CRS.
     * @param options.color Highlight color. Defaults to blue.
     * @throws If a geometry is given before the map is initialized and has an origin, or building the highlight fails.
     */
    setGeometryHighlight(geometry: Geometry | null, options: GeometryHighlightOptions = {}): void {
        if (this._isDestroyed) return;
        if (geometry && (!this._isInitialized || !this._layerManager.hasOrigin)) {
            throw new Error('Initialize the map and set its view before highlighting a geometry.');
        }
        const next = geometry ? buildGeometryHighlight(
            geometry, options, this._workspaceCrs, this._layerManager.origin,
            this.defaultColorMap(), this._renderer,
        ) : [];
        if (!next.length && !this._geometryHighlight.length) return;
        this._geometryHighlight.forEach(layer => layer.destroy());
        this._geometryHighlight = next;
        this.requestRender();
    }

    /**
     * Sets the order the map draws its layers in, bottom first.
     *
     * Without one, the map draws its layers in the order by type: tile layers
     * first, then surface, parks, water and roads layers, then every other
     * layer in the order it was loaded, so a raster loaded before the roads
     * still covers them. With an order set:
     *
     * - the layers listed are drawn in the order given;
     * - the layers not listed keep their order among themselves;
     * - a layer moves past another only when the order requires it: of the
     *   stacks that meet both rules, the map draws the one that reverses the
     *   fewest pairs of layers compared with the order by type, and of those,
     *   the one where each listed layer is as low as it can be.
     *
     * A layer loaded later takes its place by the same rule. Buildings are
     * drawn with depth over the other layers wherever they are, so the order
     * leaves them out: listing them changes nothing. An empty list returns to
     * the order by type.
     *
     * @param ids Layer ids, bottom first.
     * @returns Nothing. The layer list and the credits, which follow the order,
     * are refreshed and a frame is requested.
     * @throws Never throws.
     * @example
     * map.setLayerOrder(['surface', 'heat', 'roads']); // the heat raster under the roads
     * @example
     * // With surface, roads, heat and stops drawn in that order by type:
     * map.setLayerOrder(['stops', 'surface']);
     * // Drawn: stops, surface, roads, heat. Moving the surface up over the
     * // stops instead would reverse as many pairs, and it would draw the surface
     * // over the roads and the heat; the map keeps the listed layers lower.
     */
    setLayerOrder(ids: string[]): void {
        this._layerManager.setLayerOrder(ids);
        this._ui.refreshLayerList();
        this.refreshAttribution();
        this.requestRender();
    }

    /**
     * Replaces the flat-map layer clips. Pass an empty map to restore the full viewport.
     *
     * Clips apply to drawing, picking, labels, and raster sampling. Terrain mode ignores them.
     *
     * @param clips Clip rectangle per layer ID, as fractions of the canvas from its top-left corner.
     * @throws {RangeError} If a clip does not have four finite values in `[0, 1]` with left <= right and top <= bottom.
     */
    setLayerClips(clips: ReadonlyMap<string, LayerClipBounds>): void {
        const next = new Map<string, LayerClipBounds>();
        for (const [id, clip] of clips) {
            const [left, top, right, bottom] = clip;
            if (clip.length !== 4 || clip.some(value => !Number.isFinite(value) || value < 0 || value > 1)
                || left > right || top > bottom) {
                throw new RangeError('Layer clips require normalized left, top, right, and bottom bounds.');
            }
            next.set(id, [left, top, right, bottom]);
        }
        if (next.size === this._layerClips.size && [...next].every(([id, bounds]) =>
            bounds.every((value, index) => value === this._layerClips.get(id)?.[index]))) return;
        this._layerClips = next;
        this._picking.invalidatePickCache();
        this.requestRender();
    }

    /** Returns the visible 2D layer IDs in draw order, bottom first. */
    getLayerOrder(): string[] {
        const zoom = this.visibilityZoom();
        return this._layerManager.layers
            .filter(layer => isLayerVisible(layer.layerRenderInfo, zoom) && !(layer instanceof Triangles3DLayer))
            .map(layer => layer.layerInfo.id);
    }

    /**
     * Replaces the highlighted selection of a supported layer, independently of click-picking state.
     *
     * @param id Layer identifier.
     * @param selection Component ids to highlight; an empty array clears them.
     * @returns Nothing. Unsupported layers are ignored.
     * @throws Never throws.
     */
    setSelection(id: string, selection: number[]): void {
        const layer = this._layerManager.searchByLayerId(id);
        if (!layer || !layer.supportsHighlight) {
            return;
        }

        layer.setSelection(selection);
    }

    /**
     * Queries the visible fragments of one vector layer in a flat map. Returns
     * source feature indices and leaves the map's selection and hover unchanged.
     *
     * @param x Canvas x in CSS pixels.
     * @param y Canvas y in CSS pixels.
     * @param options Query options.
     * @param options.layer ID of the vector layer to query.
     * @param options.tolerance Radius of the square search window in CSS pixels. Defaults to 0.
     * @returns Sorted, unique source feature indices. Empty when the map is not initialized, the window
     * is off the canvas, the layer is not a visible vector layer, or the layer changed during the query.
     * @throws The promise rejects if the coordinates are not finite, the tolerance is negative or not finite,
     * or the map is in terrain mode.
     */
    async queryFeatures(x: number, y: number, { layer: id, tolerance = 0 }: QueryFeaturesOptions): Promise<number[]> {
        if (!this.canQueryFeatures(x, y, tolerance)) return [];
        const layer = this._layerManager.searchByLayerId(id);
        if (!(layer instanceof VectorLayer) && !(layer instanceof SpriteLayer)) return [];
        this._camera.update();
        const features = await this.readFeatureIndices(layer, x, y, tolerance);
        return this._layerManager.searchByLayerId(id) === layer ? features : [];
    }

    /**
     * Queries visible features in a streamed vector tile layer using canvas CSS pixels.
     *
     * @param x Canvas x in CSS pixels.
     * @param y Canvas y in CSS pixels.
     * @param options Query options.
     * @param options.layer ID of the vector tile layer to query.
     * @param options.tolerance Radius of the square search window in CSS pixels. Defaults to 0.
     * @returns Feature hits. Empty when the map is not initialized, the window is off the canvas, the
     * layer is not a visible vector tile layer, or the layer was removed or hidden during the query.
     * @throws The promise rejects if the coordinates are not finite, the tolerance is negative or not finite,
     * or the map is in terrain mode.
     */
    async queryVectorTileFeatures(
        x: number, y: number, { layer: id, tolerance = 0 }: QueryFeaturesOptions,
    ): Promise<VectorTileFeatureHit[]> {
        if (!this.canQueryFeatures(x, y, tolerance)) return [];
        const layer = this._layerManager.searchByLayerId(id);
        if (!(layer instanceof VectorTileLayer) || !isLayerVisible(layer.layerRenderInfo, this.visibilityZoom())) return [];
        this._camera.update();
        const hits = await layer.queryFeatures(x, y, tolerance, this._camera, (child) =>
            child instanceof VectorLayer || child instanceof SpriteLayer
                ? this.readFeatureIndices(child, x, y, tolerance, true, id)
                : Promise.resolve([]));
        return !this._isDestroyed && this._layerManager.searchByLayerId(id) === layer
            && isLayerVisible(layer.layerRenderInfo, this.visibilityZoom()) ? hits : [];
    }

    /**
     * Highlights features with matching IDs or configured feature identity property values.
     *
     * IDs are compared as strings. The call replaces the previous selection.
     *
     * @param id ID of a vector tile layer. Other layers are ignored.
     * @param features Feature IDs to highlight; an empty array clears the selection.
     */
    setVectorTileSelection(id: string, features: readonly VectorTileFeatureId[]): void {
        const layer = this._layerManager.searchByLayerId(id);
        if (layer instanceof VectorTileLayer) layer.setFeatureSelection(features);
    }

    /**
     * Sets hidden features and per-feature colors on a streamed vector tile layer.
     *
     * IDs are compared as strings. The call replaces all previous overrides and applies
     * to loaded and future tiles.
     *
     * @param id ID of a loaded vector tile layer.
     * @param overrides Feature IDs to hide and colors by feature ID.
     * @throws If the id does not refer to a vector tile layer.
     */
    setVectorTileFeatureOverrides(id: string, overrides: VectorTileFeatureOverrides): void {
        const layer = this._layerManager.searchByLayerId(id);
        if (!(layer instanceof VectorTileLayer)) throw new Error(`Layer "${id}" is not a vector tile layer.`);
        layer.setFeatureOverrides(overrides);
    }

    /** Validates query arguments and reports whether the search window touches the canvas. */
    private canQueryFeatures(x: number, y: number, tolerance: number): boolean {
        if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(tolerance) || tolerance < 0) {
            throw new Error('Picking coordinates must be finite and tolerance must be nonnegative.');
        }
        if (this._terrainRenderPath) throw new Error('Feature queries currently require a flat map.');
        return this.isInitialized && x + tolerance >= 0 && y + tolerance >= 0
            && x - tolerance < this._renderer.cssWidth && y - tolerance < this._renderer.cssHeight;
    }

    /** Renders one layer's picking pass and reads the source feature indices under the search window. */
    private async readFeatureIndices(
        layer: VectorLayer | SpriteLayer, x: number, y: number, tolerance: number, snapshot = false, clipLayerId?: string,
    ): Promise<number[]> {
        const visibilityAtZoom = () => isLayerVisible(layer.layerRenderInfo, this.visibilityZoom());
        if (!visibilityAtZoom() || layer.components.length === 0) return [];
        const sourceComponents = layer.components;
        const revision = layer.pickingRevision;
        this._flatRenderPath.renderPickingLayer(layer, clipLayerId);
        const components = await this._renderer.readPickingWindow(x, y, tolerance);
        if (this._isDestroyed || (!snapshot && (!visibilityAtZoom() || layer.pickingRevision !== revision))) return [];
        return [...new Set(components.map(index => sourceComponents[index]?.featureIndex ?? index))].sort((a, b) => a - b);
    }

    /**
     * Highlights source feature indices in a collection loaded into a vector layer.
     *
     * Every component built from a listed feature is selected, replacing the previous
     * selection as {@link AutkMap.setSelection} does.
     *
     * @param id Layer identifier. Non-vector layers are ignored.
     * @param features Feature indices in the loaded collection; an empty array clears the selection.
     */
    setFeatureSelection(id: string, features: number[]): void {
        const layer = this._layerManager.searchByLayerId(id);
        if (!(layer instanceof VectorLayer) && !(layer instanceof SpriteLayer)) return;
        this.setSelection(id, this.featureComponentIndices(layer, features));
    }

    /**
     * Hides all components of the supplied collection feature indices.
     *
     * Replaces the previous hidden set as {@link AutkMap.setSkipped} does.
     *
     * @param id Layer identifier. Non-vector layers are ignored.
     * @param features Feature indices in the loaded collection; an empty array shows all features.
     */
    setFeatureSkipped(id: string, features: readonly number[]): void {
        const layer = this._layerManager.searchByLayerId(id);
        if (!(layer instanceof VectorLayer) && !(layer instanceof SpriteLayer)) return;
        this.setSkipped(id, this.featureComponentIndices(layer, features));
    }

    /** Maps source feature indices to the layer's component indices. */
    private featureComponentIndices(layer: VectorLayer | SpriteLayer, features: readonly number[]): number[] {
        if (features.length === 0) return [];
        const selected = new Set(features);
        const indices: number[] = [];
        for (const [index, component] of layer.components.entries()) {
            if (selected.has(component.featureIndex ?? index)) indices.push(index);
        }
        return indices;
    }

    /**
     * Replaces the hidden components of a vector layer.
     *
     * @param id Layer identifier.
     * @param selection All component ids to hide. Pass an empty array to show all components.
     * @returns Nothing. Non-vector layers are ignored.
     * @throws Never throws.
     */
    setSkipped(id: string, selection: number[]): void {
        const layer = this._layerManager.searchByLayerId(id);
        if (!(layer instanceof VectorLayer) && !(layer instanceof SpriteLayer)) {
            return;
        }

        if (this.tracksHover) this.resetHover();
        layer.setSkipped(selection);
    }

    /** Removes elevation while preserving imagery, data layers, origin, and camera. */
    removeTerrain(): void {
        if (!this._terrainRenderPath) return;
        this._terrainRenderPath.destroy();
        this._terrainRenderPath = null;
        this._picking.invalidatePickCache();
        this.clearTerrainTiles();
        this._selectionOverlay?.scheduleRender();
        this.requestRender();
    }

    /**
     * Loads elevation tiles or a normalized raster into the shared terrain renderer.
     * Imagery is optional and is loaded independently with loadTiles(). An existing
     * workspace origin and camera are reused. On an empty map, set the view before loading elevation tiles;
     * a raster can initialize its own origin and view from its bounds.
     * Without visible imagery, loaded surface layers supply the terrain geometry,
     * preserving their boundaries and holes. Visible tiles or RGB rasters retain
     * the larger elevation mesh. Maps without surface layers also retain that mesh.
     * @param params Elevation source and terrain options.
     * @throws If coordinates, source, or options are invalid, or GPU setup fails.
     * @example
     * map.loadTerrain({ source: TERRAIN_TILE_SOURCES.awsTerrarium });
     */
    loadTerrain({ source, validation, levels, windowSize, zoomBias, maxCachedTiles, verticalScale, composeBudgetMs, overlaySize }: LoadTerrainParams): void {
        const qualityOptions = resolveElevationValidation(validation);
        const workspaceCrs = this._workspaceCrs;
        const metresPerUnit = crsMetresPerUnit(workspaceCrs);
        if (!(metresPerUnit && metresPerUnit > 0)) throw new Error('Terrain requires projected linear units (a metre-based or other linear workspace CRS).');
        if (!source || typeof source !== 'object') throw new Error('Terrain requires an elevation source.');
        if (verticalScale !== undefined && (!Number.isFinite(verticalScale) || verticalScale <= 0)) {
            throw new Error('Terrain verticalScale must be finite and positive.');
        }
        const raster = 'collection' in source;
        const resolved = raster ? null : resolveTerrainTileSource(source);
        const size = overlaySize ?? (raster ? 4096 : 2048);
        if (!Number.isSafeInteger(size) || size < 64 || size > 4096) {
            throw new Error('Terrain overlaySize must be an integer from 64 to 4096.');
        }
        const hadOrigin = this.layerManager.hasOrigin;
        const origin = hadOrigin ? this.layerManager.origin : raster ? computeOrigin(source.collection as FeatureCollection) : null;
        if (!origin) throw new Error('Terrain tiles require an existing map origin; set the view first.');
        const heights = raster ? heightfieldFromRaster(source.collection, source.property, origin, !!qualityOptions) : new TileHeightSource({
            source: resolved!, crs: workspaceCrs, origin: [origin[0]!, origin[1]!],
            centre: [this._camera.getLookAt()[0], this._camera.getLookAt()[1]],
            levels, windowSize, zoomBias, maxCachedTiles, verticalScale, composeBudgetMs, validation,
            onChange: () => this.requestRender(),
            onError: (tile, error, permanent) => {
                if (this._reportedTerrainErrors >= MAX_REPORTED_TERRAIN_ERRORS) return;
                this._reportedTerrainErrors++;
                const reason = error instanceof Error ? error.message : String(error);
                console.warn(`Terrain tiles: tile ${tile.z}/${tile.x}/${tile.y} ${permanent ? 'is unavailable' : 'failed to load'}: ${reason}`
                    + (this._reportedTerrainErrors === MAX_REPORTED_TERRAIN_ERRORS ? ' (further tile errors are not reported)' : ''));
            },
        });
        let qualityStats = null;
        if (!(heights instanceof TileHeightSource) && qualityOptions) {
            const scale = crsScaleAt(workspaceCrs, [origin[0], origin[1]]);
            const result = validateElevationGrid(heights.data, heights.width, heights.height,
                Math.max(heights.cellSizeX / scale.x, heights.cellSizeY / scale.y)
                    * Math.cos(crsToLonLat(workspaceCrs, origin[0], origin[1])[1] * Math.PI / 180), qualityOptions);
            qualityStats = result.stats;
            heights.data = result.values;
            let min = Infinity, max = -Infinity;
            for (let i = 0; i < heights.data.length; i++) {
                if (!Number.isFinite(heights.data[i])) heights.data[i] = 0; // display fallback; unresolved count remains explicit
                min = Math.min(min, heights.data[i]); max = Math.max(max, heights.data[i]);
            }
            heights.minHeight = min; heights.maxHeight = max;
        }
        const rasterScale = (verticalScale ?? 1) / metresPerUnit;
        if (!(heights instanceof TileHeightSource) && rasterScale !== 1) {
            heights.data = Float32Array.from(heights.data, height => height * rasterScale);
            heights.minHeight *= rasterScale;
            heights.maxHeight *= rasterScale;
        }
        let path: TerrainMapRenderPath;
        try {
            path = new TerrainMapRenderPath(this._renderer, this._camera, this._layerManager, this._picking,
                this._style, heights instanceof TileHeightSource ? heights : new StaticHeightSource(heights),
                () => this.requestRender(), size, !hadOrigin,
                (outlineWidth) => this.getSceneOverlayLayers(outlineWidth), () => this.visibilityZoom());
        } catch (error) {
            if (heights instanceof TileHeightSource) heights.destroy();
            throw error;
        }
        this._terrainRenderPath?.destroy();
        this.clearTerrainTiles();
        if (!hadOrigin && raster) this.layerManager.initializeOrigin(source.collection);
        this._terrainRenderPath = path;
        this._terrainValidation = qualityStats;
        this._terrainTiles = heights instanceof TileHeightSource ? heights : null;
        this._terrainCredits = resolved?.attribution ?? [];
        this._reportedTerrainErrors = 0;
        this.refreshAttribution();
        this._selectionOverlay?.scheduleRender();
        this.requestRender();
    }

    /** Validation diagnostics shared by tile and normalized raster terrain. Null when disabled or absent. */
    getTerrainValidationStats(): ElevationValidationStats | null {
        return this._terrainTiles?.stats.validation ?? (this._terrainValidation ? { ...this._terrainValidation } : null);
    }

    /**
     * Statistics of the streamed terrain: the zoom of each window, how many
     * tiles are wanted and ready, samples still missing, and the request queue.
     * Read-only; it never triggers rendering, so it is safe to poll on a timer.
     *
     * @returns The statistics, or `null` when terrain does not stream from tiles.
     * @throws Never throws.
     * @example
     * const stats = map.getTerrainTileStats();
     */
    getTerrainTileStats(): TerrainTileStats | null {
        return this._terrainTiles ? this._terrainTiles.stats : null;
    }

    /**
     * Forgets the terrain timings recorded so far, so the next ones describe one scenario.
     *
     * @returns Nothing; does nothing when terrain does not stream from tiles.
     * @throws Never throws.
     * @example
     * map.resetTerrainTileTiming(); // then pan, then read map.getTerrainTileStats()?.timing
     */
    resetTerrainTileTiming(): void {
        this._terrainTiles?.resetTiming();
    }

    /** Forgets the streamed terrain of a terrain path that was just destroyed. */
    private clearTerrainTiles(): void {
        this._terrainTiles = null;
        this._terrainValidation = null;
        if (this._terrainCredits.length > 0) {
            this._terrainCredits = [];
            this.refreshAttribution();
        }
    }

    /**
     * Updates debug options for the active terrain render path.
     *
     * Calls before terrain mode is enabled are ignored.
     *
     * @param options Partial terrain debug flags to merge with existing options.
     * @returns Nothing.
     * @throws Never throws.
     * @example
     * map.updateTerrainDebug({ showMesh: true, enableCulling: false });
     */
    updateTerrainDebug(options: Partial<TerrainDebugOptions>): void {
        if (!this._terrainRenderPath) {
            return;
        }

        this._terrainRenderPath.updateDebug(options);
        this.requestRender();
    }

    /**
     * Resets the camera for the active render mode.
     *
     * In terrain mode the camera frames the heightfield bounds; otherwise it
     * returns to the default flat map view.
     *
     * @returns Nothing. The camera state and viewport matrices are updated.
     * @throws Never throws.
     * @example
     * map.resetCamera();
     */
    resetCamera(): void {
        (this._terrainRenderPath ?? this._flatRenderPath).resetCamera();
    }

    /**
     * Moves the camera, looking straight down, so a rectangle fits the viewport.
     *
     * A flat map starts at the middle of its first layer from a fixed height, which can show nothing of a spread-out
     * collection. Call this after loading the layers to frame them: without an argument it frames the collection that
     * set the map origin (the first one loaded), otherwise the rectangle given, in workspace CRS coordinates. In
     * terrain mode, pass an explicit rectangle to frame it with the current pitch and bearing.
     * Without an origin there is no view to fit.
     *
     * @param bounds Optional rectangle `[minX, minY, maxX, maxY]` in the workspace CRS (not the `sourceCrs` of a
     * reprojected collection; convert longitude/latitude with `reprojectBounds()` from autk-core).
     * @returns Nothing. The camera is moved and a frame is requested.
     * @throws Never throws.
     * @example
     * await map.init();
     * map.loadCollection('parks', { collection });
     * map.fitBounds();
     */
    fitBounds(bounds?: MapBounds): void {
        if (!this._layerManager.hasOrigin || (this._terrainRenderPath && !bounds)) return;
        const world = bounds ?? this._layerManager.bounds;
        if (!world) { return; }
        const [originX, originY] = this._layerManager.origin;
        const local: MapBounds = [world[0] - originX, world[1] - originY, world[2] - originX, world[3] - originY];
        if (this._terrainRenderPath) {
            this.stopFlight();
            this._mouseEvents.cancelNavigation();
            if (this._terrainRenderPath.fitBounds(local)) {
                this.notifyViewChange('api');
                this.notifyViewSettled('api');
            }
        } else {
            this._flatRenderPath.fitBounds(local);
            this.requestRender();
        }
    }

    /**
     * Toggles terrain overlay bounds debug rendering.
     *
     * The call is ignored with a warning when terrain mode is disabled.
     *
     * @returns Nothing.
     * @throws Never throws.
     * @example
     * map.toggleTerrainOverlayBoundsDebug();
     */
    toggleTerrainOverlayBoundsDebug(): void {
        if (!this._terrainRenderPath) {
            console.warn('Terrain overlay bounds debug requires terrain mode.');
            return;
        }

        this._terrainRenderPath.toggleOverlayBoundsDebug();
        this.requestRender();
    }

    /**
     * Starts rendering, either on every frame or only when the picture changes.
     *
     * By default it draws once and then only when something changes.
     * A number, `{ fps }`, or `{ onDemand: false }` starts a continuous loop.
     * In on-demand mode:
     * camera navigation and resizing, layer loads, updates and removals, style
     * changes, picking and terrain changes each request a frame, and changes
     * made before the next frame are drawn once. Direct mutations are not
     * observed: mark CPU data or uniforms dirty when necessary, then call
     * {@link AutkMap.requestRender} to draw the updated resources.
     *
     * Calling `draw` again replaces the current mode, so a map that is already
     * drawing continuously can be switched to on-demand rendering and back.
     *
     * @param options Target frames per second for the continuous loop (default `60`, `0` renders as fast as possible), or {@link MapDrawOptions}.
     * @returns Nothing. Rendering is scheduled via `requestAnimationFrame`.
     * @throws Never throws.
     * @example
     * map.draw();                    // draw only when something changes
     * map.draw(30);                  // redraw continuously at 30 fps
     * map.draw({ onDemand: false }); // redraw continuously at 60 fps
     */
    draw(options: number | MapDrawOptions = {}) {
        if (this._isDestroyed) {
            return;
        }

        if (this._animationFrameId !== null) {
            cancelAnimationFrame(this._animationFrameId);
            this._animationFrameId = null;
        }

        const settings: MapDrawOptions = typeof options === 'number' ? { fps: options } : options;
        this._onDemand = settings.onDemand ?? (settings.fps === undefined);
        if (this._onDemand) {
            this.requestRender();
            return;
        }

        const fps = settings.fps ?? 60;
        let previousDelta = 0;

        const update = (currentDelta: number) => {
            if (this._isDestroyed) {
                this._animationFrameId = null;
                return;
            }

            this._animationFrameId = requestAnimationFrame(update);
            const delta = currentDelta - previousDelta;

            if (fps && delta < 1000 / fps) {
                return;
            }

            this.render();
            previousDelta = currentDelta;
        };

        this._animationFrameId = requestAnimationFrame(update);
    }

    /**
     * Schedules one frame when the map renders on demand.
     *
     * Calls made before that frame runs are merged into it, so a burst of
     * changes is drawn once. The map already requests a frame after every change
     * it can observe; call this after changing anything else that affects the
     * picture, such as a layer's GPU resources written directly.
     *
     * Does not upload changed CPU buffers or refresh cached uniforms by itself;
     * use the update APIs or mark the corresponding layer state dirty first.
     * Has no effect before `draw()`, in continuous mode, or after `destroy()`.
     *
     * @returns Nothing. The frame is scheduled via `requestAnimationFrame`.
     * @throws Never throws.
     * @example
     * map.draw({ onDemand: true });
     * // ...after changing something the map cannot observe:
     * map.requestRender();
     */
    requestRender(): void {
        if (this._isDestroyed || this._deviceLost || !this._onDemand) return;
        this._sceneRenderPending = true;
        this.requestPickingFrame();
    }

    /** @internal Schedules input readback; a pending scene redraw always takes priority. */
    requestPickingFrame(): void {
        if (this._isDestroyed || this._deviceLost || !this._onDemand || this._animationFrameId !== null) return;
        this._animationFrameId = requestAnimationFrame(() => {
            this._animationFrameId = null;
            const pickOnly = !this._sceneRenderPending && !this._terrainRenderPath;
            this._sceneRenderPending = false;
            if (!this._isDestroyed) this.render(pickOnly);
        });
    }

    /** @internal Registers a cleanup callback invoked when `destroy()` runs. */
    onDestroy(listener: () => void): () => void {
        if (this._isDestroyed) {
            listener();
            return () => {};
        }
        (this._destroyListeners ??= new Set()).add(listener);
        return () => {
            this._destroyListeners?.delete(listener);
        };
    }

    private _destroyListeners?: Set<() => void>;

    /**
     * Tears down map resources, event bindings, and GPU allocations.
     *
     * @returns Nothing. Repeated calls after destruction are ignored.
     * @throws Never throws.
     * @example
     * map.destroy();
     */
    destroy(): void {
        if (this._isDestroyed) {
            return;
        }
        this._isDestroyed = true;
        this._removeDeviceLossListener?.();
        this._removeDeviceLossListener = undefined;
        this._pendingView = undefined;
        this.stopFlight();

        if (this._destroyListeners) {
            for (const listener of [...this._destroyListeners]) {
                listener();
            }
            this._destroyListeners.clear();
        }

        if (this._animationFrameId !== null) {
            cancelAnimationFrame(this._animationFrameId);
            this._animationFrameId = null;
        }

        if (this._inputSetupStarted) {
            this._keyEvents.destroyEvents();
            this._mouseEvents.destroyEvents();
            this._resizeEvents.destroyEvents();
        }
        this.resetHover();
        this._picking.destroy();
        this._terrainRenderPath?.destroy();
        this._terrainRenderPath = null;

        this._terrainTiles = null;
        this._terrainValidation = null;
        this._terrainCredits = [];

        this._style.setChangeListener(null);
        this._layerManager.layers.forEach((layer) => {
            layer.setChangeListener(null);
            layer.destroy();
        });
        this._layerManager.clear();
        this._labelRequests.clear();
        this._labels?.destroy();
        this._labels = undefined;

        this._selectionOverlay?.destroy();
        this._selectionOverlay = null;
        this.destroySelectionLayers();
        this._geometryHighlight.forEach(layer => layer.destroy());
        this._geometryHighlight = [];
        this._selectionLayersDirty = false;
        for (const unsubscribe of this._namedSelectionUnsubs.values()) {
            unsubscribe();
        }
        this._namedSelectionUnsubs.clear();
        this._namedSelections = [];
        this._activeNamedSelection = null;
        this._selectionTool = 'none';
        this._isInitialized = false;

        this._ui.destroy();
        PipelineBuildingSSAO.releaseSharedState(this._renderer);
        this._renderer.destroy();
    }

    /**
     * Infers a layer type from a homogeneous collection of vector geometries.
     *
     * Throws when the collection is empty, contains only null geometries,
     * or mixes multiple geometry families that require an explicit layer type.
     *
     * @param collection Source feature collection to inspect.
     * @param layerId Layer identifier used in diagnostics.
     * @returns Inferred layer family.
     * @throws If the collection is empty, geometry-less, or mixes multiple geometry families.
     */
    private inferCollectionLayerType(collection: FeatureCollection<Geometry | null>, layerId: string): LayerType {
        const families = new Set<Extract<LayerType, 'points' | 'polygons' | 'polylines'>>();
        const visitGeometry = (geometry: Geometry | null, featureIndex: number): void => {
            if (!geometry) {
                console.warn(`Layer "${layerId}": feature ${featureIndex} has null geometry and will be ignored during type inference.`);
                return;
            }

            if (geometry.type === 'GeometryCollection') {
                for (const child of geometry.geometries) {
                    visitGeometry(child, featureIndex);
                }
                return;
            }

            families.add(mapGeometryTypeToLayerType(geometry.type));
        };

        for (let index = 0; index < collection.features.length; index++) {
            const feature = collection.features[index];
            visitGeometry(feature.geometry, index);
            if (families.size > 1) {
                throw new Error(
                    `Layer "${layerId}": cannot infer layer type from mixed geometry families. Pass an explicit type or split the collection.`
                );
            }
        }

        const [family] = families;
        if (family) {
            return family;
        }

        throw new Error(`Layer "${layerId}": cannot infer layer type from an empty or geometry-less collection.`);
    }

    /**
     * Executes one render frame, including normal and picking passes.
     *
     * @returns Nothing. Rendering commands are recorded and submitted to the GPU.
     */
    private render(pickOnly = false) {
        if (this._deviceLost || !this.canvas.clientWidth || !this.canvas.clientHeight) return;
        try {
            const start = performance.now();
            this._renderFrame(pickOnly);
            if (!pickOnly && this._labels?.hasLabels && this._layerManager.hasOrigin) this.renderLabels();
            const end = performance.now();
            if (!pickOnly) {
                this._frameStats.record(end - start, end);
                this.publishTileProgress();
                if (!this._isDestroyed) this._mapEvents.emit(MapRuntimeEvent.RENDER, { frameCount: this.renderStats.frameCount });
            }
        } catch (error) {
            if (!this._renderErrorLogged) {
                console.warn('AutkMap render skipped:', error);
                this._renderErrorLogged = true;
            }
        }
    }

    private renderLabels(): void {
        const zoom = this.visibilityZoom();
        const layers = this._layerManager.layers;
        const indices = new Map(layers.map(layer => [layer.layerInfo.id, layer]));
        const terrain = this._terrainRenderPath;
        this._labels?.render(
            this._camera, this._layerManager.origin,
            this._renderer.cssWidth, this._renderer.cssHeight, this._renderer.devicePixelRatio,
            layers.map(layer => layer.layerInfo.id),
            id => {
                const layer = indices.get(id);
                return layer ? this.labelRenderState(layer, zoom) : undefined;
            },
            terrain ? (x, y) => terrain.sampleHeight(x, y) : undefined,
        );
    }

    /** Visibility, opacity, clip, and hidden-feature test used to draw a layer's labels. */
    private labelRenderState(layer: Layer, zoom: number | null): LabelRenderState {
        const { layerRenderInfo } = layer;
        const state: LabelRenderState = {
            visible: isLayerVisible(layerRenderInfo, zoom), opacity: layerRenderInfo.opacity,
            clip: this._terrainRenderPath ? undefined : this._layerClips.get(layer.layerInfo.id),
        };
        if (!state.visible || (!(layer instanceof VectorLayer) && !(layer instanceof SpriteLayer))) return state;
        let mask = this._labelMasks.get(layer);
        if (!mask || mask.revision !== layer.pickingRevision) {
            const skipped = new Set(layer.skippedIds);
            const visible = skipped.size > 0 ? new Set<number>() : undefined;
            if (visible) {
                for (const [index, component] of layer.components.entries()) {
                    if (!skipped.has(index)) visible.add(component.featureIndex ?? index);
                }
            }
            mask = { revision: layer.pickingRevision, visible };
            this._labelMasks.set(layer, mask);
        }
        const { visible } = mask;
        if (visible) state.isFeatureHidden = (index) => !visible.has(index);
        return state;
    }

    /** Emits tile progress when the counts or the set of non-skipped tile layers changed since the last emission. */
    private publishTileProgress(): void {
        if (this._isDestroyed) return;
        const progress: TileProgress[] = [];
        for (const layer of this._layerManager.layers) {
            if (!(layer instanceof TileLayer) || layer.layerRenderInfo.isSkip) continue;
            const { selectedTiles, readyTiles, fallbackTiles, idle } = layer.stats;
            progress.push({
                layerId: layer.layerInfo.id,
                total: selectedTiles,
                ready: readyTiles,
                fallback: fallbackTiles,
                idle,
            });
        }
        if (progress.length === this._tileProgress.length && progress.every((layer, index) => {
            const previous = this._tileProgress[index];
            return layer.layerId === previous.layerId && layer.total === previous.total
                && layer.ready === previous.ready && layer.fallback === previous.fallback && layer.idle === previous.idle;
        })) return;
        this._tileProgress = progress;
        this._mapEvents.emit(MapRuntimeEvent.TILE_PROGRESS, progress);
    }

    /**
     * Executes one render frame, including normal and picking passes.
     * 
     * @returns Nothing. Rendering commands are recorded and submitted to the GPU.
     */
    private _renderFrame(pickOnly: boolean) {
        this._camera.update();
        if (this._terrainRenderPath) {
            this._terrainRenderPath.renderFrame();
            return;
        }

        this._flatRenderPath.renderFrame(pickOnly);
    }

    /**
     * Clears picking state from every layer except the requested one.
     *
     * @param activeLayerId Identifier of the layer that should remain pick-enabled.
     * @returns Nothing. Other pick-enabled layers are deactivated.
     */
    private deactivateOtherClickLayers(activeLayerId: string): void {
        this._layerManager.layers.forEach((otherLayer) => {
            if (otherLayer.layerInfo.id === activeLayerId || !otherLayer.layerRenderInfo.isClick) {
                return;
            }

            otherLayer.setSelection([]);
            otherLayer.updateLayerRenderInfo({ isClick: false, pickedComps: undefined });
        });
    }

    /** Keeps one hover layer, mirroring the exclusive click layer. */
    private deactivateOtherHoverLayers(activeLayerId: string): void {
        this._layerManager.layers.forEach((otherLayer) => {
            if (otherLayer.layerInfo.id !== activeLayerId && otherLayer.layerRenderInfo.isHover) {
                otherLayer.updateLayerRenderInfo({ isHover: false });
            }
        });
    }

    /**
     * Creates a polygon-based vector layer from GeoJSON.
     *
     * @param layerName Target layer id.
     * @param geojson Source feature collection.
     * @param typeLayer Layer type.
     * @param property Optional value extractor used to initialize thematic data.
     * @returns Nothing. The layer is created when triangulation succeeds.
      */
    private createPolygonsLayer(layerName: string, geojson: FeatureCollection, typeLayer: LayerType, property?: string) {
        const layerInfo: LayerInfo = {
            id: `${layerName}`,
            typeLayer: typeLayer,
        };

        const layerRenderInfo = this.defaultRenderInfo();

        const layerMesh = TriangulatorPolygons.buildMesh(geojson, this.layerManager.origin);
        if (layerMesh[0].length === 0 || layerMesh[1].length === 0) {
            throw new Error(
                `Layer "${layerName}" was not created: its ${geojson.features.length} feature(s) gave an empty ${typeLayer} mesh. ` +
                'Check that the collection has features with polygon or line geometry. A table loaded after the first one ' +
                "can also be clipped to nothing by the workspace extent, which the first geometry table sets (see AutkDb)."
            );
        }

        let layerBorder: [LayerData['border'], LayerData['borderComponents']];
        if (typeLayer === 'polygons') {
            layerBorder = TriangulatorPolygons.buildBorder(geojson, this.layerManager.origin);
            if (!layerBorder[0] || !layerBorder[1] || layerBorder[0].length === 0 || layerBorder[1].length === 0) {
                throw new Error(`Layer "${layerName}" was not created: its ${geojson.features.length} feature(s) gave an empty border mesh.`);
            }
        } else {
            layerBorder = [[], []];
        }

        const layerData = {
            geometry: layerMesh[0],
            components: layerMesh[1],
            border: layerBorder[0],
            borderComponents: layerBorder[1],
            thematic: neutralThematic(layerMesh[1].length),
        };

        this.createLayer(layerInfo, layerRenderInfo, layerData);
        this.applyInitialThematic(layerName, geojson, property);
    }

    /**
     * Creates a width-independent centerline layer from GeoJSON for shader expansion.
     *
     * @param layerName Target layer id.
     * @param geojson Source feature collection.
     * @param typeLayer Layer type.
     * @param property Optional value extractor used to initialize thematic data.
     * @returns Nothing. The layer is created when valid centerline data is available.
      */
    private createPolylinesLayer(layerName: string, geojson: FeatureCollection, typeLayer: LayerType, property?: string) {
        const layerInfo: LayerInfo = {
            id: `${layerName}`,
            typeLayer: typeLayer,
        };

        const layerRenderInfo = this.defaultRenderInfo();

        const lines = PolylineBuilder.build(geojson, this.layerManager.origin);
        if (lines.geometry.length === 0 || lines.components.length === 0) {
            throw new Error(`Layer "${layerName}" was not created: its ${geojson.features.length} feature(s) gave an empty ${typeLayer} mesh.`);
        }
        if (typeLayer === 'roads') {
            layerRenderInfo.polylinesWidthByComponent = new Float32Array(lines.components.map(component =>
                TriangulatorPolylines.resolveRoadHalfWidth(geojson.features[component.featureIndex]) * 2,
            ));
        } else {
            layerRenderInfo.polylinesWidth = DEFAULT_LINE_WIDTH;
        }

        const layerData = {
            geometry: lines.geometry,
            components: lines.components,
            polylineAttributes: lines.attributes,
            thematic: neutralThematic(lines.components.length),
        };

        this.createLayer(layerInfo, layerRenderInfo, layerData);
        this.applyInitialThematic(layerName, geojson, property);
    }

    /**
     * Creates a point-based vector layer from GeoJSON.
     *
     * @param layerName Target layer id.
     * @param geojson Source feature collection.
     * @param typeLayer Layer type.
     * @param property Optional value extractor used to initialize thematic data.
     * @returns Nothing. The layer is created when valid point instances are available.
      */
    private createPointsLayer(layerName: string, geojson: FeatureCollection, typeLayer: LayerType, property?: string) {
        const layerInfo: LayerInfo = {
            id: `${layerName}`,
            typeLayer: typeLayer,
        };

        const layerRenderInfo = this.defaultRenderInfo();

        const pointInstances = TriangulatorPoints.buildInstances(geojson, this.layerManager.origin);
        if (pointInstances.instances.length === 0 || pointInstances.components.length === 0) {
            throw new Error(`Layer "${layerName}" was not created: its ${geojson.features.length} feature(s) gave an empty points layer.`);
        }

        const layerData = {
            geometry: [],
            components: pointInstances.components,
            pointInstances: pointInstances.instances,
            pointInstanceCount: pointInstances.instances.length / 2,
            thematic: neutralThematic(pointInstances.components.length),
        };

        this.createLayer(layerInfo, layerRenderInfo, layerData);
        this.applyInitialThematic(layerName, geojson, property);
    }

    /**
     * Creates a buildings vector layer from GeoJSON.
     *
     * @param layerName Target layer id.
     * @param geojson Source feature collection.
     * @param property Optional value extractor used to initialize thematic data.
     * @returns Nothing. The layer is created when triangulation succeeds.
     */
    private createBuildingsLayer(layerName: string, geojson: FeatureCollection, property?: string, config?: LoadCollectionConfig) {
        const layerInfo: LayerInfo = {
            id: `${layerName}`,
            typeLayer: 'buildings',
        };

        const layerRenderInfo = this.defaultRenderInfo();

        const layerMesh = TriangulatorBuildings.buildMesh(
            geojson, this.layerManager.origin, config?.buildingsZeroHeight, config?.buildingExtrusion,
        );
        if (layerMesh[0].length === 0 || layerMesh[1].length === 0) {
            throw new Error(`Layer "${layerName}" was not created: its ${geojson.features.length} feature(s) gave an empty buildings mesh.`);
        }

        const layerData = {
            geometry: layerMesh[0],
            components: layerMesh[1],
            thematic: neutralThematic(layerMesh[1].length),
        };

        this.createLayer(layerInfo, layerRenderInfo, layerData);
        this.applyInitialThematic(layerName, geojson, property);
    }

    /**
     * Creates a raster layer from a GeoTIFF-derived feature collection.
     *
     * @param layerName Target layer id.
     * @param geotiff GeoTIFF-derived feature collection.
     * @param property Feature-property path selecting the raster band array, or three paths for an RGB image.
     * @param rgbRange Optional band values mapped to 0 and 255 for an RGB image.
     * @returns Nothing. The raster layer is created and initialized.
     */
    private createRasterLayer(
        layerName: string,
        geotiff: FeatureCollection<Geometry | null>,
        property: string | RasterRgbBands,
        rgbRange?: RasterRgbRange,
    ) {
        const layerInfo: LayerInfo = {
            id: `${layerName}`,
            typeLayer: 'raster',
        };

        const layerRenderInfo = this.defaultRenderInfo();

        const layerMesh = TriangulatorRaster.buildMesh(geotiff, this.layerManager.origin);
        if (layerMesh[0].length === 0 || layerMesh[1].length === 0) {
            throw new Error(`Layer "${layerName}" was not created: invalid raster geometry.`);
        }

        const props = geotiff.features[0].properties;
        if (!props) {
            throw new Error(`Layer "${layerName}" was not created: GeoTIFF properties are missing.`);
        }

        const layerData: LayerData = {
            geometry: layerMesh[0],
            components: layerMesh[1],
            rasterResX: props.rasterResX,
            rasterResY: props.rasterResY,
        };

        this.createLayer(layerInfo, layerRenderInfo, layerData);
        try {
            this.updateRaster(layerName, { collection: geotiff, property, rgbRange });
        } catch (error) {
            this._layerManager.removeLayerById(layerName);
            throw error;
        }
    }

    /** Initial render state of a layer built from geometry: default color map, nothing selected or hidden. */
    private defaultRenderInfo(): LayerRenderInfo {
        return {
            opacity: 1.0,
            colormap: { config: this.defaultColorMap() },
            isColorMap: false,
            isClick: false,
            isSkip: false,
        };
    }

    /**
     * Colors a newly created layer by a feature property, if one was given.
     * Removes the layer when the property cannot be applied, so a failed load leaves nothing behind.
     *
     * @param layerName Id of the layer just created.
     * @param geojson Source feature collection.
     * @param property Feature property to color by. Nothing happens when it is omitted.
     * @throws If the thematic update fails; the layer has then been removed.
     */
    private applyInitialThematic(layerName: string, geojson: FeatureCollection, property?: string): void {
        if (!property) return;
        try {
            this.updateThematic(layerName, { collection: geojson, property });
        } catch (error) {
            this._layerManager.removeLayerById(layerName);
            throw error;
        }
    }

    /**
     * Creates a layer from the provided information.
     *
     * @param layerInfo Metadata describing the layer.
     * @param layerRenderInfo Initial render configuration.
     * @param layerData Triangulated geometry/components payload.
     * @returns Nothing. The layer pipeline is created when layer registration succeeds.
     * @throws If the layer id already exists or GPU pipeline creation fails.
     */
    private createLayer(layerInfo: LayerInfo, layerRenderInfo: LayerRenderInfo, layerData: LayerData, createPipeline = true) {
        const layer = this._layerManager.addLayer(layerInfo, layerRenderInfo, layerData);
        if (!layer) {
            throw new Error(`Layer "${layerInfo.id}" already exists.`);
        }
        try {
            if (createPipeline) layer.createPipeline(this._renderer);
        } catch (error) {
            this._layerManager.removeLayerById(layerInfo.id);
            layer.destroy();
            throw error;
        }
        // Every later data, render-state, highlight or skip change marks the layer dirty and requests a frame.
        layer.setChangeListener(() => this.requestRender());
        this.requestRender();
    }

    /**
     * Shows the credits of every visible tile layer, without repeats.
     */
    private refreshAttribution(): void {
        this._ui.setAttribution(mergeCredits([this._layerManager.visibleAttribution(), this._terrainCredits]));
    }

    /**
     * Returns the default color-map configuration used for newly created layers.
     *
     * @returns Default sequential red colormap with min/max numeric domain inference.
     */
    private defaultColorMap(): ColorMapConfig {
        return {
            interpolator: ColorMapInterpolator.SEQ_REDS,
            domainSpec: { type: ColorMapDomainStrategy.MIN_MAX },
        };
    }
}

/** One valid zero value per component, the thematic state before any property is applied. */
function neutralThematic(count: number): LayerThematic[] {
    return Array.from({ length: count }, () => ({ value: 0, valid: 1 }));
}

function parseCssColorToRgb(css: string): ColorRGB {
    const trimmed = css.trim();
    const hex6 = /^#([0-9a-f]{6})$/i.exec(trimmed);
    if (hex6) {
        const value = parseInt(hex6[1], 16);
        return { r: (value >> 16) & 255, g: (value >> 8) & 255, b: value & 255, alpha: 1 };
    }
    const hex3 = /^#([0-9a-f]{3})$/i.exec(trimmed);
    if (hex3) {
        const h = hex3[1];
        return {
            r: parseInt(h[0] + h[0], 16),
            g: parseInt(h[1] + h[1], 16),
            b: parseInt(h[2] + h[2], 16),
            alpha: 1,
        };
    }
    const rgb = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i.exec(trimmed);
    if (rgb) {
        return {
            r: Math.max(0, Math.min(255, Number(rgb[1]))),
            g: Math.max(0, Math.min(255, Number(rgb[2]))),
            b: Math.max(0, Math.min(255, Number(rgb[3]))),
            alpha: 1,
        };
    }
    return { r: 18, g: 106, b: 130, alpha: 1 };
}
