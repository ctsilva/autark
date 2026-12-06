/**
 * @module VectorTileLayer
 * Map layer that streams and draws Mapbox Vector Tiles.
 *
 * `AutkMap.loadVectorTiles` creates this layer. Each frame it selects the
 * tiles the camera sees and asks a {@link TileStore} for them. Each loaded
 * tile is decoded by the shared decoder worker when it is available and drawn
 * by its own child layer (triangles, polylines or sprites), so tiles are
 * cached and evicted independently. A tile that is still loading is drawn
 * with its nearest loaded ancestor, or with its loaded descendants when
 * zooming out; a tile is never drawn together with one of its ancestors.
 *
 * Style is shared by all tiles. Thematic coloring needs a fixed domain,
 * explicit stops or fixed categories, because no tile sees all the data.
 * Selection, hidden features and per-feature colors are keyed by feature
 * identity rather than by tile, so they apply to every part of a feature,
 * including tiles loaded later. Child layers are brought up to date lazily
 * by comparing revision counters.
 */

import { ColorMap, ColorMapDomainStrategy } from '@urban-toolkit/autk-core';
import type { Camera, ColorRGB } from '@urban-toolkit/autk-core';

import { ADVANCED_TILE_SOURCES } from './advanced-tile-sources';
import type { TileCredit } from './attribution';
import { Layer } from './layer';
import { PolylineLayer } from './layer-polyline';
import { SpriteLayer } from './layer-sprite';
import { VectorLayer } from './layer-vector';
import { Triangles2DLayer } from './layer-triangles2D';
import type { Renderer } from './renderer';
import type { TileEntry } from './tile-cache';
import { ancestorTile, tileKey } from './tile-index';
import type { TileIndex } from './tile-index';
import { TileLoadError } from './tile-loader';
import { selectTiles } from './tile-selection';
import type { ResolvedRasterTileSource } from './tile-source';
import { TileStore } from './tile-store';
import type { TileStoreStats } from './tile-store';
import type { LayerColormap, LayerInfo, LayerRenderInfo, LayerThematic } from './types-layers';
import { DEFAULT_LINE_WIDTH, DEFAULT_POINT_MARKER_SIZE, DEFAULT_POINT_SIZE } from './types-layers';
import { vectorTileBuffers } from './vector-tile-buffers';
import type { VectorTileDecoder } from './vector-tile-decoder';
import type { VectorTileMesh } from './vector-tile-mesh';
import { resolveVectorTileSource } from './vector-tile-source';
import type { LoadVectorTilesParams, ResolvedVectorTileSource, VectorTileFeatureHit, VectorTileFeatureId, VectorTileFeatureOverrides } from './vector-tile-source';

/** Options for a {@link VectorTileLayer}: the `loadVectorTiles` parameters that are not layer render info. */
export interface VectorTileLayerOptions extends Omit<LoadVectorTilesParams, 'id' | 'opacity' | 'colorMap'> {
    /** Map CRS. Defaults to EPSG:3857. */
    crs?: string;
}

/** A cached tile: its decoded mesh and the child layer that draws it. */
interface LoadedVectorTile {
    mesh?: VectorTileMesh;
    layer?: VectorLayer | SpriteLayer;
    /** Category list the child's thematic values were built with. */
    categories?: readonly string[];
    /** Size of the mesh buffers, for the cache's memory estimate. */
    bytes: number;
    /** The layer revisions last applied to the child; compared in `syncTile`. */
    styleRevision: number;
    selectionRevision: number;
    overrideRevision: number;
}

/** Shared value for a tile that exists but has nothing to draw. */
const EMPTY_TILE: LoadedVectorTile = { bytes: 0, styleRevision: -1, selectionRevision: -1, overrideRevision: 0 };
/** Errors written to the console before further ones are muted. */
const MAX_REPORTED_ERRORS = 8;

/**
 * Vector tiles with independently cached meshes, one shared style, and selection keyed by source identity.
 *
 * Feature IDs given to the selection and override methods are matched, as
 * strings, against each feature's `id` and its `selectionId`.
 */
export class VectorTileLayer extends Layer {
    private readonly source: ResolvedVectorTileSource;
    /** Created when the first tile is decoded. */
    private decoder?: VectorTileDecoder;
    /** Cancels the archive header read on destroy. */
    private readonly archiveAbort = new AbortController();
    /** Tiles that have a child layer, used to find loaded descendants when zooming out. */
    private readonly drawableTiles = new Map<string, TileIndex>();
    private renderer?: Renderer;
    /** Created by `createPipeline`, after the archive header is read for PMTiles sources. */
    private store?: TileStore<LoadedVectorTile>;
    /** Tile grid the store uses, narrowed to the archive's zoom range and bounds. */
    private grid?: ResolvedRasterTileSource;
    private archiveHeaderPending = false;
    /** Tiles drawn in the current frame. */
    private visibleTiles: LoadedVectorTile[] = [];
    private selection = new Set<string>();
    private hiddenFeatures = new Set<string>();
    private featureColors = new Map<string, ColorRGB>();
    private styleRevision = 0;
    private selectionRevision = 0;
    private overrideRevision = 0;
    private destroyed = false;
    private reportedErrors = 0;
    /** Time of the last error passed to `onError`, for transient (0) and permanent (1) errors. */
    private lastError = [-Infinity, -Infinity];
    private onError?: (message: string, permanent: boolean) => void;

    /**
     * Creates a vector tile layer. Tiles are not requested until `createPipeline`.
     *
     * @param layerInfo Layer ID and geometry type, which must match `options.type`.
     * @param renderInfo Initial render settings.
     * @param options Source, geometry family, styling property and tile options.
     * @param getOrigin Returns the map origin, or `undefined` while there is none.
     * @throws When this build lacks vector tile support, `sourceLayer` is blank,
     * the layer type does not match `options.type`, `maxCachedTiles` is not a
     * positive integer, thematic styling is set up without a property or with a
     * colormap that lacks a fixed domain, or the source is invalid.
     */
    constructor(
        layerInfo: LayerInfo,
        renderInfo: LayerRenderInfo,
        private readonly options: VectorTileLayerOptions,
        private readonly getOrigin: () => readonly number[] | undefined,
    ) {
        super(layerInfo, renderInfo);
        if (!ADVANCED_TILE_SOURCES) throw new Error('Vector tiles require the ESM or CJS build of Autark.');
        if (options.sourceLayer !== undefined && !options.sourceLayer.trim()) throw new Error('The vector tile sourceLayer name must be nonempty.');
        if (layerInfo.typeLayer !== options.type) throw new Error('The vector tile geometry does not match its layer type.');
        if (options.maxCachedTiles !== undefined && (!Number.isInteger(options.maxCachedTiles) || options.maxCachedTiles < 1)) {
            throw new Error('A vector tile layer requires maxCachedTiles to be a positive integer.');
        }
        if (options.property !== undefined || renderInfo.isColorMap) {
            this.updateLayerRenderInfo({ isColorMap: renderInfo.isColorMap ?? true, colormap: renderInfo.colormap });
        }
        this.source = resolveVectorTileSource(options.source);
    }

    /** Credits to display for the source. */
    get credits(): readonly TileCredit[] { return this.source.attribution; }
    /** Same as {@link credits}. */
    get attribution(): readonly TileCredit[] { return this.credits; }
    /** Cache and request statistics, once the tile store exists. */
    get tileStats(): TileStoreStats | undefined { return this.store?.stats; }
    /** Tiles queued or loading, plus one while the archive header is being read. */
    get pendingTiles(): number {
        return (this.archiveHeaderPending ? 1 : 0) + (this.store ? this.store.pendingCount + this.store.inFlightCount : 0);
    }

    /** @internal Receives archive or tile errors while the layer is registered. */
    setErrorListener(listener: (message: string, permanent: boolean) => void): void {
        this.onError = listener;
    }

    /**
     * Starts loading tiles. For a PMTiles archive, the header is read first to
     * learn its zoom range and bounds; a failure there is reported through the
     * error listener.
     *
     * @param renderer Renderer the child layers draw with.
     */
    createPipeline(renderer: Renderer): void {
        this.renderer = renderer;
        if (!this.source.readArchiveBounds) {
            this.createStore(this.source.grid, renderer);
            return;
        }

        this.archiveHeaderPending = true;
        void this.source.readArchiveBounds(this.archiveAbort.signal).then((header) => {
            if (this.destroyed) return;
            const config = this.options.source;
            const minZoom = Math.max(config.minZoom ?? 0, header.minZoom ?? this.source.grid.minZoom);
            const maxZoom = Math.min(config.maxZoom ?? this.source.grid.maxZoom, header.maxZoom ?? this.source.grid.maxZoom);
            if (minZoom > maxZoom) {
                throw new TileLoadError('Vector tile zoom limits do not overlap the archive.', { permanent: true });
            }
            this.createStore({
                ...this.source.grid, minZoom, maxZoom, bounds: config.bounds ?? header.bounds,
            }, renderer);
        }).catch((error: unknown) => {
            if (!this.destroyed) this.reportError('archive', error, error instanceof TileLoadError ? error.permanent : false);
        }).finally(() => {
            this.archiveHeaderPending = false;
            if (!this.destroyed) this.notifyChange();
        });
    }

    /** Creates the tile store whose `load` reads, decodes and wraps each tile in a child layer. */
    private createStore(source: ResolvedRasterTileSource, renderer: Renderer): void {
        this.store?.destroy();
        this.store = new TileStore({
            source,
            maxCachedTiles: this.options.maxCachedTiles,
            load: async (_url, signal, tile, finishNetworkRead) => {
                const origin = this.getOrigin();
                // Without an origin there is nowhere to place the tile; treat it as absent.
                if (!origin) return null;
                const bytes = await this.source.readTile(tile, signal, finishNetworkRead);
                if (!bytes) return EMPTY_TILE;
                const { type, sourceLayer, property, featureIdProperty, crs = 'EPSG:3857' } = this.options;
                let mesh: VectorTileMesh;
                try {
                    if (!ADVANCED_TILE_SOURCES) throw new Error('Vector tile decoding requires the ESM or CJS build of Autark.');
                    const module = await import('./vector-tile-decoder');
                    signal.throwIfAborted();
                    this.decoder ??= new module.VectorTileDecoder();
                    mesh = await this.decoder.decode(bytes, {
                        tile, type, sourceLayer, property, featureIdProperty, crs, origin: [origin[0], origin[1]],
                    }, signal);
                } catch (error) {
                    signal.throwIfAborted();
                    // Only a worker timeout is worth retrying; other decode errors would repeat.
                    throw new TileLoadError(error instanceof Error ? error.message : String(error), { permanent: !(error instanceof Error && error.name === 'VectorTileDecodeTimeout') });
                }
                signal.throwIfAborted();
                if (mesh.data.components.length === 0) return EMPTY_TILE;

                const LayerConstructor = type === 'polygons' ? Triangles2DLayer : type === 'polylines' ? PolylineLayer : SpriteLayer;
                const categories = this.categories;
                const child = new LayerConstructor(this._layerInfo, this.childRenderInfo(mesh), {
                    ...mesh.data, thematic: this.theme(mesh, categories),
                });
                try {
                    child.createPipeline(renderer);
                } catch (error) {
                    child.destroy();
                    throw error;
                }
                this.drawableTiles.set(tileKey('', tile), tile);
                return {
                    mesh, layer: child, categories, styleRevision: this.styleRevision, selectionRevision: -1, overrideRevision: 0,
                    bytes: vectorTileBuffers(mesh.data).reduce((sum, buffer) => sum + buffer.byteLength, 0),
                };
            },
            dispose: (entry) => {
                const tile = entry.mesh?.features[0]?.tile;
                if (tile) this.drawableTiles.delete(tileKey('', tile));
                entry.layer?.destroy();
            },
            onChange: () => this.notifyChange(),
            sizeOf: (entry) => entry.bytes,
            onError: (tile, error, permanent) => this.reportError(`tile ${tile.z}/${tile.x}/${tile.y}`, error, permanent),
        });
        this.grid = source;
    }

    /** Logs the first few errors and forwards at most one error per second of each kind to the listener. */
    private reportError(location: string, error: unknown, permanent: boolean): void {
        const message = `Vector tile layer '${this._layerInfo.id}': ${location} failed to load: ${error instanceof Error ? error.message : String(error)}`;
        if (this.reportedErrors < MAX_REPORTED_ERRORS) {
            this.reportedErrors++;
            console.warn(message);
        }
        const bucket = Number(permanent);
        const now = Date.now();
        if (now - this.lastError[bucket] >= 1000) {
            this.lastError[bucket] = now;
            this.onError?.(message, permanent);
        }
    }

    /**
     * Updates render settings shared by all tiles. Hiding the layer stops
     * drawing tiles and clears the store's requested set.
     *
     * @param info Settings to change.
     * @throws When thematic coloring is on and the layer has no `property`, or
     * the colormap has neither explicit stops nor a fixed user domain or category list.
     */
    override updateLayerRenderInfo(info: Partial<LayerRenderInfo>): void {
        const wasHidden = this._layerRenderInfo?.isSkip === true;
        // The base constructor calls this method before the vector tile options exist.
        if (this.options && (info.isColorMap ?? this._layerRenderInfo.isColorMap)) {
            if (!this.options.property?.trim()) throw new Error('Thematic vector tiles require a feature property.');
            const colormap = info.colormap ?? this._layerRenderInfo.colormap;
            info = { ...info, colormap: this.resolveColormap(colormap) };
        }
        super.updateLayerRenderInfo(info);
        if (!this.options) return;
        this.styleRevision++;
        if (this._layerRenderInfo.isSkip && !wasHidden) {
            this.visibleTiles = [];
            this.store?.update([]);
            this.store?.endFrame();
        }
    }

    /** Checks the colormap has a data-independent domain and computes it, since no tile sees all values. */
    private resolveColormap(colormap: LayerColormap): LayerColormap {
        const { config } = colormap;
        const domain = config.domainSpec;
        if (!config.explicitStops) {
            const categorical = ColorMap.isCategorical(config.interpolator ?? config);
            const valid = domain.type === ColorMapDomainStrategy.USER &&
                (categorical
                    ? domain.params.length > 0
                    : domain.params.length >= 2 && domain.params.every(value => typeof value === 'number' && Number.isFinite(value)));
            if (!valid) throw new Error('Thematic vector tiles require explicit stops, a fixed numeric user domain, or fixed categories.');
        }
        const computedDomain = ColorMap.resolveDomainFromData([], config);
        return { ...colormap, computedDomain, computedLabels: ColorMap.computeLabels(computedDomain) };
    }

    /** The colormap's category list, when its domain is categorical. */
    private get categories(): readonly string[] | undefined {
        const domain = this._layerRenderInfo.colormap.computedDomain;
        return typeof domain?.[0] === 'string' ? domain as string[] : undefined;
    }

    /**
     * Thematic values for a tile. For categorical styling, each component gets
     * the index of its property value in `propertyCategories` (exact match) or
     * the colormap categories (matched as a string); unmatched values are invalid.
     */
    private theme(mesh: VectorTileMesh, categories?: readonly string[]): LayerThematic[] | undefined {
        const authored = this.options.propertyCategories;
        if ((!categories && !authored) || !mesh.data.thematic) return mesh.data.thematic;
        const indices = new Map((authored ?? categories)?.map((category, index) => [category, index]));
        const property = this.options.property?.replace(/^properties\./, '');
        return mesh.data.components.map(({ featureIndex }) => {
            const value = property === undefined ? undefined : mesh.features[featureIndex].properties[property];
            const index = authored ? indices.get(value) : value === undefined ? undefined : indices.get(String(value));
            return index === undefined ? { value: 0, valid: 0 } : { value: index, valid: 1 };
        });
    }

    /** Render info for a child layer: the shared style plus any per-feature color overrides, without picking state. */
    private childRenderInfo(mesh: VectorTileMesh): LayerRenderInfo {
        const info = {
            ...this._layerRenderInfo,
            featureStyle: this._layerRenderInfo.featureStyle,
            isClick: false, isHover: false, pickedComps: undefined,
        };
        if (!this.featureColors.size) return info;
        const colors = mesh.features.map(({ id, selectionId }) =>
            (selectionId === undefined ? undefined : this.featureColors.get(selectionId)) ??
            (id === undefined ? undefined : this.featureColors.get(String(id))));
        if (!colors.some(Boolean)) return info;
        info.featureStyle = {
            ...info.featureStyle,
            color: colors.map((color, index) => color ?? info.featureStyle?.color?.[index]),
            strokeColor: colors.map((color, index) => color ?? info.featureStyle?.strokeColor?.[index]),
        };
        return info;
    }

    /**
     * Selects the tiles for this view, requests missing ones, and chooses what
     * to draw: each ready tile, otherwise its nearest loaded ancestor, otherwise
     * its loaded descendants. Tiles covered by a drawn ancestor are skipped.
     *
     * @param camera Current map camera.
     * @param viewport Optional target size in device pixels, passed to tile selection.
     */
    override prepareRender(camera: Camera, viewport?: readonly [number, number]): void {
        const { store, grid } = this;
        const origin = this.getOrigin();
        if (!store || !grid || !origin || this._layerRenderInfo.isSkip) {
            if (this.visibleTiles.length) this.visibleTiles = [];
            store?.update([]);
            return;
        }

        const crs = this.options.crs ?? 'EPSG:3857';
        const requested = selectTiles({ camera, crs, origin: [origin[0], origin[1]], viewport }, grid, this.options)?.tiles ?? [];
        store.beginFrame();
        store.update(requested);
        const frontier = new Map<string, TileEntry<LoadedVectorTile>>();
        for (const tile of requested) {
            const entry = store.get(tile);
            if (entry?.state === 'ready') {
                frontier.set(tileKey('', tile), entry);
            } else {
                const parent = store.fallbackFor(tile, value => !!value.layer)?.entry;
                if (parent) {
                    frontier.set(tileKey('', parent.tile), parent);
                } else {
                    // Keep the loaded subset when zooming out before the overview arrives.
                    for (const descendant of this.drawableTiles.values()) {
                        if (descendant.z <= tile.z) continue;
                        const ancestor = ancestorTile(descendant, descendant.z - tile.z);
                        if (ancestor?.z !== tile.z || ancestor.x !== tile.x || ancestor.y !== tile.y) continue;
                        const loaded = store.get(descendant);
                        if (loaded?.value?.layer) frontier.set(tileKey('', descendant), loaded);
                    }
                }
            }
        }
        store.endFrame();

        const visible: LoadedVectorTile[] = [];
        for (const { tile, value } of frontier.values()) {
            if (!value?.layer || this.hasVisibleAncestor(frontier, tile)) continue;
            this.syncTile(value);
            visible.push(value);
        }
        if (visible.length !== this.visibleTiles.length || visible.some((tile, index) => this.visibleTiles[index] !== tile)) {
            this.visibleTiles = visible;
        }
    }

    /** Draw disjoint coverage while child tiles are loading, including for translucent layers. */
    private hasVisibleAncestor(frontier: ReadonlyMap<string, TileEntry<LoadedVectorTile>>, tile: TileIndex): boolean {
        for (let levels = 1; levels <= tile.z; levels++) {
            const ancestor = ancestorTile(tile, levels);
            if (ancestor && frontier.get(tileKey('', ancestor))?.value?.layer) return true;
        }
        return false;
    }

    /** Applies style, override and selection changes made since the child layer was last updated. */
    private syncTile(tile: LoadedVectorTile): void {
        const { layer, mesh } = tile;
        if (!layer || !mesh) return;
        if (tile.styleRevision !== this.styleRevision) {
            layer.updateLayerRenderInfo(this.childRenderInfo(mesh));
            tile.styleRevision = this.styleRevision;
            const categories = this.categories;
            if (categories?.length !== tile.categories?.length || categories?.some((category, index) => category !== tile.categories?.[index])) {
                const thematic = this.theme(mesh, categories);
                if (thematic && layer.loadThematic(thematic)) layer.makeLayerDataDirty();
                tile.categories = categories;
            }
        }
        if (tile.overrideRevision !== this.overrideRevision) {
            const hidden = mesh.features.map(feature => this.isHidden(feature));
            layer.setSkipped(mesh.data.components.flatMap(({ featureIndex }, index) => hidden[featureIndex] ? [index] : []));
            tile.overrideRevision = this.overrideRevision;
        }
        if (tile.selectionRevision !== this.selectionRevision) {
            const selectedComponents = mesh.data.components.flatMap(({ featureIndex }, i) => {
                const { id, selectionId } = mesh.features[featureIndex];
                return id !== undefined &&
                    (this.selection.has(String(id)) || (selectionId !== undefined && this.selection.has(selectionId))) ? [i] : [];
            });
            layer.setSelection(selectedComponents);
            tile.selectionRevision = this.selectionRevision;
        }
    }

    /**
     * Draws the tiles chosen by the last `prepareRender`.
     *
     * @param camera Current map camera.
     * @param pass Render pass to record into.
     */
    renderPass(camera: Camera, pass: GPURenderPassEncoder): void {
        for (const tile of this.visibleTiles) tile.layer?.renderPass(camera, pass);
    }

    /**
     * Highlights every loaded part of each source feature, including tiles loaded later.
     * Replaces the previous selection.
     *
     * @param ids Feature IDs or selection IDs to highlight.
     */
    setFeatureSelection(ids: readonly VectorTileFeatureId[]): void {
        this.selection = new Set(ids.map(String));
        this.selectionRevision++;
        this.notifyChange();
    }

    /**
     * Sets feature visibility and colors on existing and future tiles.
     * Replaces the previous overrides.
     *
     * @param overrides Features to hide and per-feature colors.
     */
    setFeatureOverrides({ hidden = [], colors }: VectorTileFeatureOverrides): void {
        this.hiddenFeatures = new Set(hidden.map(String));
        this.featureColors = new Map();
        for (const [id, color] of colors ?? []) this.featureColors.set(String(id), { ...color });
        this.overrideRevision++;
        this.styleRevision++;
        this.notifyChange();
    }

    private isHidden({ id, selectionId }: VectorTileFeatureHit): boolean {
        return (id !== undefined && this.hiddenFeatures.has(String(id))) ||
            (selectionId !== undefined && this.hiddenFeatures.has(selectionId));
    }

    /**
     * Resolves visible GPU picking hits to stable IDs and original feature metadata.
     *
     * Each drawn tile is queried through `queryChild`. Bounds and their symbol
     * extents skip nonintersecting tiles before GPU readback. Hidden features are
     * dropped, and a feature split across tiles is returned once.
     *
     * @param x Canvas x in CSS pixels.
     * @param y Canvas y in CSS pixels.
     * @param tolerance Picking radius in CSS pixels.
     * @param camera Current map camera.
     * @param queryChild Reads the picked component indices of one child layer.
     * @returns Metadata of the picked features, or an empty list when the layer
     * is hidden or destroyed.
     */
    async queryFeatures(
        x: number,
        y: number,
        tolerance: number,
        camera: Camera,
        queryChild: (layer: Layer) => Promise<number[]>,
    ): Promise<VectorTileFeatureHit[]> {
        if (this.destroyed || this._layerRenderInfo.isSkip) return [];
        const padding = this.pickPadding();
        const window = padding && this.pickGroundBounds(x, y, tolerance + padding.pixels, camera);
        const worldPadding = padding?.world ?? 0;
        const seen = new Set<string>();
        const hits: VectorTileFeatureHit[] = [];
        const requests = this.visibleTiles.flatMap(tile => {
            const { layer, mesh } = tile;
            if (!layer || !mesh) return [];
            const bounds = mesh.bounds;
            if (window && bounds &&
                (window[0] > bounds[2] + worldPadding || window[1] > bounds[3] + worldPadding ||
                 window[2] < bounds[0] - worldPadding || window[3] < bounds[1] - worldPadding)) return [];

            this.syncTile(tile);
            // Submit reads before the next animation frame can retire or restyle these meshes.
            return [queryChild(layer).then(indices => ({ mesh, indices }))];
        });
        const results = await Promise.all(requests);
        if (this.destroyed || this._layerRenderInfo.isSkip) return [];
        for (const { mesh, indices } of results) {
            for (const index of indices) {
                const hit = mesh.features[index];
                if (!hit || this.isHidden(hit)) continue;
                if (hit.id !== undefined) {
                    const key = hit.selectionId ?? String(hit.id);
                    if (seen.has(key)) continue;
                    seen.add(key);
                }
                hits.push(hit);
            }
        }
        return hits;
    }

    /**
     * How far drawn symbols extend beyond feature geometry, so tile culling during picking stays conservative.
     * Pixel padding widens the picked window; world padding widens each tile's bounds.
     * @returns `undefined` when per-feature sizes make the extent unknown, so no tile is skipped.
     */
    private pickPadding(): { pixels: number; world: number } | undefined {
        const info = this._layerRenderInfo;
        const style = info.featureStyle;
        if (style?.polylinesWidth || style?.pointSize || style?.pointStrokeWidth || style?.borderWidth ||
            info.polylinesWidthByComponent) return undefined;
        if (this.options.type === 'polygons') {
            const width = info.showBorders === false ? 0 : info.borderWidth ?? 1;
            return info.borderUnits === 'meters' && info.borderWidth !== undefined
                ? { pixels: 0, world: width } : { pixels: width, world: 0 };
        }
        if (this.options.type === 'polylines') {
            // The miter extends at most four half-widths from the centerline.
            const margin = 2 * (info.polylinesWidth ?? DEFAULT_LINE_WIDTH);
            return info.sizeUnits === 'pixels' ? { pixels: margin, world: 0 } : { pixels: 0, world: margin };
        }
        const size = info.pointSize ?? DEFAULT_POINT_SIZE;
        const stroke = info.pointStrokeWidth ?? 0;
        const marker = info.pointMarker;
        if (marker) {
            const anchor = marker.anchor ?? [0.5, 1];
            const [width, height] = marker.size ?? DEFAULT_POINT_MARKER_SIZE;
            const extent = Math.max(width * Math.max(Math.abs(anchor[0]), Math.abs(1 - anchor[0])),
                height * Math.max(Math.abs(anchor[1]), Math.abs(1 - anchor[1])));
            // Invalid marker images can fall back to an ordinary circle.
            return info.sizeUnits === 'pixels' ? { pixels: Math.max(extent, size + stroke), world: 0 }
                : { pixels: Math.max(extent, stroke), world: size };
        }
        return info.sizeUnits === 'pixels' ? { pixels: size + stroke, world: 0 } : { pixels: stroke, world: size };
    }

    /**
     * Ground-plane box under the picking square, in map coordinates relative to
     * the origin, or `undefined` when any corner ray does not hit the ground.
     */
    private pickGroundBounds(x: number, y: number, tolerance: number, camera: Camera): [number, number, number, number] | undefined {
        const width = this.renderer?.cssWidth ?? 0;
        const height = this.renderer?.cssHeight ?? 0;
        if (width <= 0 || height <= 0) return undefined;
        // Include half a pixel of rasterization rounding, even when tolerance is zero.
        const radius = Math.max(tolerance, 0) + 1;
        const xs = [(x - radius) / width, (x + radius) / width];
        const ys = [1 - (y - radius) / height, 1 - (y + radius) / height];
        const footprint: Array<[number, number]> = [];
        for (const sx of xs) {
            for (const sy of ys) {
                if (camera.getWorldRayDirection(sx, sy)[2] >= -1e-6) return undefined;
                footprint.push(camera.getGroundPoint(sx, sy, Number.MAX_VALUE));
            }
        }
        const gx = footprint.map(point => point[0]);
        const gy = footprint.map(point => point[1]);
        return [Math.min(...gx), Math.min(...gy), Math.max(...gx), Math.max(...gy)];
    }

    /** Cancels pending reads, releases all tiles and child layers, and detaches from the shared decoder. */
    override destroy(): void {
        this.destroyed = true;
        this.archiveAbort.abort();
        this.visibleTiles = [];
        this.store?.destroy();
        this.store = undefined;
        this.decoder?.destroy();
        this.renderer = undefined;
    }
}
