/**
 * @module TileLayer
 * Map layer that draws web map tiles (satellite imagery, street maps).
 *
 * Each frame the layer selects the tiles the camera sees, asks the
 * {@link TileStore} for them, and draws what has loaded. A tile that is still
 * loading is drawn with its nearest loaded ancestor, so the map never shows
 * holes while the camera moves. The selection and the geometry live in pure
 * modules (`tile-selection`, `tile-frame`); this class only connects them to the
 * map camera and the GPU.
 */

import { Camera, DEFAULT_WORKSPACE_CRS } from '@urban-toolkit/autk-core';

import type { TileCredit } from './attribution';
import { Layer } from './layer';
import { Renderer } from './renderer';
import type { LayerInfo, LayerRenderInfo } from './types-layers';
import { PipelineTiles, TILE_TEXTURE_BYTES_PER_PIXEL } from './pipeline-tiles';
import type { TileTexture } from './pipeline-tiles';
import { buildTileFrame } from './tile-frame';
import type { FrameTile, TileFrame } from './tile-frame';
import { fetchTileImage } from './tile-loader';
import { applyTileTheme } from './tile-theme';
import { isSupportedCrs } from '@urban-toolkit/autk-core';
import { selectAdaptiveTiles, selectTiles } from './tile-selection';
import { ancestorTile, lonLatToTileCoord, tileKey, type TileIndex } from './tile-index';
import type { TerrainImageryDetail, TileSelectionOptions } from './tile-selection';
import { resolveRasterTileSource } from './tile-source';
import type {
    CustomTileSource, RasterTileSource, ResolvedCustomTileSource, ResolvedRasterTileSource,
    ResolvedTileSource, TileSource,
} from './tile-source';
import { TileStore } from './tile-store';
import { locateTileSamples, sampleTileBands, type LocatedTileSamples, type RasterTileSample } from './raster-tile-samples';
import { compileRasterColorStyle, rasterBandsForGpu, type RasterColorProgram, type RasterColorStyle } from './raster-color-style';

/** Options for a {@link TileLayer}. */
export interface TileLayerOptions<Source extends RasterTileSource = TileSource> extends TileSelectionOptions {
    /** Where the tiles come from. */
    source: Source;
    /** Coordinate system of the map. Defaults to `'EPSG:3395'`. */
    crs?: string;
    /** Tiles kept in memory. Defaults to 256. */
    maxCachedTiles?: number;
    /** Soft byte limit for cached textures and raw bands. Custom sources default to 64 MiB. */
    maxCachedBytes?: number;
    /** Optional GPU treatment for tiles that supply raw samples. */
    colorStyle?: RasterColorStyle;
}

/** A snapshot of what a {@link TileLayer} is doing. Reading it changes nothing and asks for no frame. */
export interface TileLayerStats {
    /** Whether the layer is drawn. A hidden layer does no work. */
    visible: boolean;
    /** Finest zoom in the last selection, or `null` when nothing was selected. */
    zoom: number | null;
    /** Finest zoom requested before the tile cap, or `null` when nothing was selected. */
    wantedZoom: number | null;
    /** Tiles in the last selection. */
    selectedTiles: number;
    /** True when the selection was cut to the tile cap because even the source's lowest zoom needs more. */
    truncated: boolean;
    /** Selected tiles drawn with their own image. */
    readyTiles: number;
    /** Selected tiles drawn with an ancestor's image while their own loads. */
    fallbackTiles: number;
    /** Selected tiles with no image to draw yet. `ready + fallback + missing` equals `selectedTiles`. */
    missingTiles: number;
    /** Requests loading right now. */
    activeRequests: number;
    /** Requests ready to start, waiting for a free slot. */
    queuedRequests: number;
    /** Tiles waiting out a retry delay after a transient failure. */
    waitingRetries: number;
    /** Tile textures held in memory. */
    cachedTextures: number;
    /** Soft limit on the textures held. */
    cacheLimit: number;
    /** Estimated GPU texture and retained raw sample bytes. Excludes driver overhead and other resources. */
    textureBytes: number;
    /** Load attempts started over the layer's lifetime, retries included. The browser may answer some from its HTTP cache, so this is not a count of network transfers. */
    requests: number;
    /** Times a tile became wanted again while its texture was still held. */
    cacheReuses: number;
    /** Textures destroyed because the cache needed room. Teardown is not counted. */
    evictions: number;
    /** True when no request is loading, queued or waiting to retry. */
    idle: boolean;
}

const DEFAULT_CRS: string = DEFAULT_WORKSPACE_CRS;
const MAX_LOGGED_ERRORS = 3;
const DEFAULT_MAX_CACHED_BYTES = 64 * 1024 * 1024;

/** What the last selection holds, kept for {@link TileLayerStats}. */
interface SelectionSummary {
    zoom: number | null;
    wantedZoom: number | null;
    selected: number;
    truncated: boolean;
    ready: number;
    fallback: number;
    missing: number;
}

const NO_SELECTION: SelectionSummary = { zoom: null, wantedZoom: null, selected: 0, truncated: false, ready: 0, fallback: 0, missing: 0 };

interface LoadedTileTexture extends TileTexture {
    raw?: LocatedTileSamples;
    /** The color program a band texture was built for; a tile that finished loading across a style change differs. */
    program?: RasterColorProgram;
}

const EMPTY_FRAME: TileFrame<TileTexture> = {
    positions: new Float32Array(0),
    texCoords: new Float32Array(0),
    indices: new Uint32Array(0),
    draws: [],
};

/** Layer that draws tiles from a {@link RasterTileSource}. */
export class TileLayer<Source extends RasterTileSource = TileSource> extends Layer {
    private readonly _source: ResolvedRasterTileSource;
    private readonly _crs: string;
    private readonly _options: TileLayerOptions<Source>;
    private readonly _getOrigin: () => readonly number[] | undefined;
    private _colorProgram?: RasterColorProgram;
    private readonly _identifyLifetime = new AbortController();

    private _pipeline: PipelineTiles | null = null;
    private _renderer: Renderer | null = null;
    private _store: TileStore<LoadedTileTexture> | null = null;
    private _frame: TileFrame<TileTexture> = EMPTY_FRAME;
    private _underlayFrame: TileFrame<TileTexture> = EMPTY_FRAME;
    private _underlayPipeline: PipelineTiles | null = null;
    private _previousUnderlayTiles: readonly TileIndex[] = [];
    private _loggedErrors = 0;
    private _onError?: (message: string, permanent: boolean) => void;
    private _selection: SelectionSummary = NO_SELECTION;
    private _previousAdaptiveTiles: readonly TileIndex[] = [];
    private _sampleTiles: FrameTile<LoadedTileTexture>[] = [];

    /**
     * Creates a tile layer. GPU resources are created later, by {@link createPipeline}.
     *
     * @param layerInfo - Layer identity and order.
     * @param layerRenderInfo - Initial render state; only `opacity` and `isSkip` apply.
     * @param options - Source and tuning.
     * @param getOrigin - Reads the map origin when drawing. Returns `undefined` until the map has one.
     * @throws If the source is invalid or the CRS is not supported.
     */
    constructor(
        layerInfo: LayerInfo,
        layerRenderInfo: LayerRenderInfo,
        options: TileLayerOptions<Source>,
        getOrigin: () => readonly number[] | undefined,
    ) {
        super(layerInfo, layerRenderInfo);
        this._source = resolveRasterTileSource(options.source);
        this._crs = options.crs ?? DEFAULT_CRS;
        if (!isSupportedCrs(this._crs)) throw new Error(`Unsupported tile CRS: ${this._crs}.`);
        for (const name of ['maxCachedTiles', 'maxTiles'] as const) {
            const value = options[name];
            if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
                throw new Error(`Tile ${name} must be a positive integer.`);
            }
        }
        if (options.maxCachedBytes !== undefined && (!Number.isSafeInteger(options.maxCachedBytes) || options.maxCachedBytes < 0)) {
            throw new Error('Tile maxCachedBytes must be a nonnegative integer.');
        }
        if (options.zoomBias !== undefined && !Number.isFinite(options.zoomBias)) throw new Error('Tile zoomBias must be finite.');
        if (options.maxDistanceInHeights !== undefined && (!Number.isFinite(options.maxDistanceInHeights) || options.maxDistanceInHeights <= 0)) {
            throw new Error('Tile maxDistanceInHeights must be positive and finite.');
        }
        if (layerRenderInfo.opacity !== undefined && (!Number.isFinite(layerRenderInfo.opacity) || layerRenderInfo.opacity < 0 || layerRenderInfo.opacity > 1)) {
            throw new Error('Tile opacity must be between 0 and 1.');
        }
        this._options = options;
        this._getOrigin = getOrigin;
        this._colorProgram = options.colorStyle && compileRasterColorStyle(options.colorStyle);
    }

    /** The resolved tile source. */
    get source(): Source extends CustomTileSource ? ResolvedCustomTileSource : ResolvedTileSource {
        return this._source as Source extends CustomTileSource ? ResolvedCustomTileSource : ResolvedTileSource;
    }

    /** The resolved raster source for code that handles both URL and function sources. */
    get rasterSource(): ResolvedRasterTileSource {
        return this._source;
    }

    /** Credits the provider asks for, with links where the provider gives them. */
    get attribution(): readonly TileCredit[] {
        return this._source.attribution;
    }

    /** What the layer is doing now: the last selection, the requests and the cache. Cheap to read; does not trigger rendering. */
    get stats(): TileLayerStats {
        const store = this._store?.stats;
        const { zoom, wantedZoom, selected, truncated, ready, fallback, missing } = this._selection;
        const activeRequests = store?.inFlight ?? 0;
        const queuedRequests = store?.queued ?? 0;
        const waitingRetries = store?.waitingRetries ?? 0;
        return {
            visible: this._layerRenderInfo.isSkip !== true,
            zoom,
            wantedZoom,
            selectedTiles: selected,
            truncated,
            readyTiles: ready,
            fallbackTiles: fallback,
            missingTiles: missing,
            activeRequests,
            queuedRequests,
            waitingRetries,
            cachedTextures: store?.cachedTiles ?? 0,
            cacheLimit: store?.cacheLimit ?? 0,
            textureBytes: store?.readyBytes ?? 0,
            requests: store?.requests ?? 0,
            cacheReuses: store?.cacheReuses ?? 0,
            evictions: store?.evictions ?? 0,
            idle: activeRequests + queuedRequests + waitingRetries === 0,
        };
    }

    /** Tiles waiting or loading, for diagnostics and tests. */
    get pendingTiles(): number {
        return this._store ? this._store.pendingCount + this._store.inFlightCount : 0;
    }

    /** @internal Receives tile failures while the layer is registered with a map. */
    setErrorListener(listener: (message: string, permanent: boolean) => void): void {
        this._onError = listener;
    }

    override get supportsColorMap(): boolean { return false; }

    createPipeline(renderer: Renderer): void {
        const pipeline = new PipelineTiles(renderer, this._colorProgram, this._source.sampling);
        this._renderer = renderer;
        this._pipeline = pipeline;
        pipeline.build(this);
        // Read the pipeline and color program when a tile arrives, not when the store is made:
        // setColorStyle replaces both.
        const bandTexture = (tile: TileIndex, raw: LocatedTileSamples) => {
            const current = this._pipeline;
            if (!current || !this._colorProgram) throw new Error('Tile layer was destroyed.');
            const program = this._colorProgram;
            const bands = rasterBandsForGpu(tile, raw, program.bands);
            return { ...current.createBandTexture(bands, raw.width, raw.height), raw, program };
        };

        this._store = new TileStore<LoadedTileTexture>({
            source: this._source,
            maxCachedTiles: this._options.maxCachedTiles,
            maxCachedBytes: this._options.maxCachedBytes ?? ('loadTile' in this._source ? DEFAULT_MAX_CACHED_BYTES : undefined),
            load: async (url, signal, tile) => {
                if (this._colorProgram && 'loadTile' in this._source && this._source.loadRawTile) {
                    const samples = await this._source.loadRawTile(tile.z, tile.x, tile.y, signal);
                    signal.throwIfAborted();
                    if (!samples) return null;
                    return bandTexture(tile, locateTileSamples(tile, samples));
                }
                const result = 'loadTile' in this._source
                    ? await this._source.loadTile(tile.z, tile.x, tile.y, signal)
                    : await fetchTileImage(url, signal, undefined, this._source.headers);
                if (result === null) return null;
                let bitmap = 'image' in result ? result.image : result;
                try {
                    // A tile cancelled while it downloaded must not cost a texture.
                    signal.throwIfAborted();
                    const raw = 'image' in result && result.raw ? locateTileSamples(tile, result.raw) : undefined;
                    if (raw && this._colorProgram) return bandTexture(tile, raw);
                    if (this._source.theme && this._source.theme !== 'original') {
                        const themed = applyTileTheme(bitmap, this._source.theme);
                        bitmap.close();
                        bitmap = themed;
                    }
                    return { ...this._pipeline!.createTileTexture(bitmap), raw };
                } finally {
                    bitmap.close();
                }
            },
            dispose: (value) => value.texture.destroy(),
            sizeOf: (value) => value.width * value.height * (value.bandLayers ?? 1) * TILE_TEXTURE_BYTES_PER_PIXEL
                + (value.raw?.bands.reduce((sum, band) => sum + band.byteLength, 0) ?? 0),
            onChange: () => this.makeLayerDataDirty(),
            onError: (tile, error, permanent) => {
                const reason = error instanceof Error ? error.message : String(error);
                const message = `Tile layer '${this._layerInfo.id}': tile ${tile.z}/${tile.x}/${tile.y} ${permanent ? 'is unavailable' : 'failed to load'}: ${reason}`;
                if (this._loggedErrors < MAX_LOGGED_ERRORS) {
                    this._loggedErrors++;
                    console.warn(message + (this._loggedErrors === MAX_LOGGED_ERRORS ? ' (further tile errors are omitted from the console)' : ''));
                }
                this._onError?.(message, permanent);
            },
        });
    }

    /**
     * Recolors the layer with a new band expression and color map, without loading tiles again.
     *
     * Each loaded tile keeps its original bands, so the bands the new expression reads are uploaded from
     * memory; a tile that kept no bands is dropped and loads again. The layer must have been created with a
     * `colorStyle` (its tiles are then loaded with their raw bands).
     *
     * @param style - The new expression, color map and sampling.
     * @throws If the layer has no color style, or the style is invalid; the layer keeps its current style.
     */
    setColorStyle(style: RasterColorStyle): void {
        if (!this._colorProgram) throw new Error(`Tile layer '${this._layerInfo.id}' was not loaded with a colorStyle.`);
        const program = compileRasterColorStyle(style);
        const renderer = this._renderer;
        if (!renderer || !this._pipeline) {
            this._colorProgram = program;
            return;
        }
        const pipeline = new PipelineTiles(renderer, program, this._source.sampling);
        try { pipeline.build(this); }
        catch (error) { pipeline.destroy(); throw error; }
        // Nothing may draw with the old textures once they are released below.
        this._frame = this._underlayFrame = EMPTY_FRAME;
        this._sampleTiles = [];
        const old = this._pipeline;
        this._pipeline = pipeline;
        this._colorProgram = program;
        this._underlayPipeline?.destroy();
        this._underlayPipeline = null;
        this.rebuildBandTextures();
        old.destroy();
        this.makeLayerDataDirty();
    }

    /** Rebuilds the band textures made for an older color program from the bands each tile kept. */
    private rebuildBandTextures(): void {
        const pipeline = this._pipeline;
        const program = this._colorProgram;
        if (!pipeline || !program) return;
        this._store?.replaceReady((value, tile) => {
            if (value.program === program) return value;
            if (!value.raw) return undefined;
            const bands = rasterBandsForGpu(tile, value.raw, program.bands);
            return { ...pipeline.createBandTexture(bands, value.raw.width, value.raw.height), raw: value.raw, program };
        });
    }

    /**
     * Updates render state. Hiding the layer cancels the work that was in
     * progress, because a hidden layer is skipped by the render loop and would
     * otherwise keep requesting and retrying tiles nobody sees. Ready textures are
     * kept, so showing the layer again draws at once and loads only what is missing.
     */
    override updateLayerRenderInfo(info: Partial<LayerRenderInfo>): void {
        const wasHidden = this._layerRenderInfo?.isSkip === true;
        super.updateLayerRenderInfo(info);
        if (this._layerRenderInfo.isSkip === true && !wasHidden) this.suspend();
    }

    /** Cancels queued, in-flight and waiting requests and retry timers, keeping what has loaded. */
    private suspend(): void {
        this._frame = this._underlayFrame = EMPTY_FRAME;
        this._selection = NO_SELECTION;
        this._previousAdaptiveTiles = this._previousUnderlayTiles = [];
        this._sampleTiles = [];
        this._store?.update([]);
        this._store?.endFrame();
    }

    override prepareRender(camera: Camera, targetViewport?: readonly [number, number], terrain?: TerrainImageryDetail): void {
        this._frame = this._underlayFrame = EMPTY_FRAME;
        this._selection = NO_SELECTION;
        this._sampleTiles = [];
        const store = this._store;
        const origin = this._getOrigin();
        if (!store || !origin || origin.length < 2) return;

        store.beginFrame();

        const renderer = this._renderer;
        const viewport = targetViewport ?? (renderer && renderer.pixelWidth > 0 && renderer.pixelHeight > 0
            ? [renderer.pixelWidth, renderer.pixelHeight] as const : undefined);
        const view = { camera, origin: [origin[0]!, origin[1]!] as const, crs: this._crs, viewport };
        const adaptive = !targetViewport || terrain !== undefined;
        const selection = adaptive
            ? selectAdaptiveTiles(view, this._source, this._options, this._previousAdaptiveTiles, terrain)
            : selectTiles(view, this._source, this._options);
        this._previousAdaptiveTiles = adaptive ? selection?.tiles ?? [] : [];
        const underlay = terrain
            ? selectAdaptiveTiles({ ...view, camera: terrain.camera, viewport: terrain.viewport },
                this._source, this._options, this._previousUnderlayTiles)
            : null;
        this._previousUnderlayTiles = underlay?.tiles ?? [];
        const wanted = new Map([
            ...(selection?.tiles ?? []), ...(underlay?.tiles ?? []),
        ].map(tile => [tileKey('', tile), tile]));
        store.update([...wanted.values()]);

        const items = new Map<string, FrameTile<LoadedTileTexture>>();
        let ready = 0;
        let fallbackCount = 0;
        const program = this._colorProgram;
        let rebuilt = false;
        const current = (value: LoadedTileTexture | undefined) => {
            if (!value?.program || value.program === program || rebuilt) return;
            rebuilt = true;
            this.rebuildBandTextures();
        };
        for (const [key, tile] of wanted) {
            const entry = store.get(tile);
            current(entry?.value); // rebuilds in place: `entry` stays valid, or loses its value if it had to be dropped
            if (entry?.state === 'ready' && entry.value) {
                items.set(key, { tile, ref: entry.value });
                ready++;
                continue;
            }
            let fallback = store.fallbackFor(tile);
            if (fallback?.entry.value?.program && fallback.entry.value.program !== program && !rebuilt) {
                current(fallback.entry.value);
                fallback = store.fallbackFor(tile);
            }
            if (fallback?.entry.value) {
                items.set(key, { tile, ref: fallback.entry.value, levels: fallback.levels });
                fallbackCount++;
            }
        }
        this._selection = {
            zoom: selection && underlay ? Math.max(selection.z, underlay.z) : (selection ?? underlay)?.z ?? null,
            wantedZoom: selection && underlay ? Math.max(selection.wantedZoom, underlay.wantedZoom) : (selection ?? underlay)?.wantedZoom ?? null,
            selected: wanted.size,
            truncated: !!(selection?.truncated || underlay?.truncated),
            ready,
            fallback: fallbackCount,
            missing: wanted.size - ready - fallbackCount,
        };
        const frames = (tiles: readonly TileIndex[]) => tiles.flatMap(tile => items.get(tileKey('', tile)) ?? []);
        const mainItems = selection ? frames(selection.tiles) : [];
        const underlayItems = underlay ? frames(underlay.tiles) : [];
        this._sampleTiles = (underlayItems.length ? [...mainItems, ...underlayItems] : mainItems).filter(item => item.ref.raw !== undefined);
        if (selection) this._frame = buildTileFrame(mainItems, this._crs, view.origin, this._source.bounds);
        if (underlay) this._underlayFrame = buildTileFrame(underlayItems, this._crs, view.origin, this._source.bounds);
        store.endFrame();
    }

    /** Reads the original values of the best visible tile at the given longitude and latitude. */
    sampleAt(longitude: number, latitude: number): RasterTileSample | null {
        if (!this.canSample(longitude, latitude)) return null;
        let best: RasterTileSample | null = null;
        for (const { tile, ref, levels } of this._sampleTiles) {
            const { x, y } = lonLatToTileCoord(longitude, latitude, tile.z);
            if (x < tile.x || x > tile.x + 1 || y < tile.y || y > tile.y + 1) continue;
            const sampledTile = levels ? ancestorTile(tile, levels) : tile;
            if (sampledTile && (!best || sampledTile.z > best.tile.z)) {
                best = sampleTileBands(sampledTile, ref.raw!, longitude, latitude) ?? best;
            }
        }
        return best;
    }

    /** Queries native samples when available, including when the display uses a coarser overview. */
    async identifyAt(longitude: number, latitude: number, signal?: AbortSignal): Promise<readonly (number | null)[] | null> {
        if (!this.canSample(longitude, latitude)) return null;
        const lifetime = this._identifyLifetime.signal;
        const request = signal ? AbortSignal.any([lifetime, signal]) : lifetime;
        request.throwIfAborted();
        if (!('loadTile' in this._source) || !this._source.identify) return this.sampleAt(longitude, latitude)?.values ?? null;
        const values = await this._source.identify(longitude, latitude, request);
        request.throwIfAborted();
        return this.canSample(longitude, latitude) ? values : null;
    }

    private canSample(longitude: number, latitude: number): boolean {
        if (this.layerRenderInfo.isSkip || !Number.isFinite(longitude) || !Number.isFinite(latitude)) return false;
        if (!this._source.bounds) return true;
        const [west, south, east, north] = this._source.bounds;
        const inLongitude = west < east ? longitude >= west && longitude <= east : longitude >= west || longitude <= east;
        return inLongitude && latitude >= south && latitude <= north;
    }

    renderPass(camera: Camera, passEncoder: GPURenderPassEncoder): void {
        const pipeline = this._pipeline;
        if (!pipeline) return;

        this._dataIsDirty = false;
        if (this._renderInfoIsDirty) {
            pipeline.updateColorUniforms(this);
            this._underlayPipeline?.updateColorUniforms(this);
            this._renderInfoIsDirty = false;
        }
        pipeline.renderFrame(camera, passEncoder, this._frame);
    }

    /** Paints the flat imagery behind the terrain mesh with independent per-draw GPU buffers. */
    renderTerrainUnderlay(camera: Camera, passEncoder: GPURenderPassEncoder): void {
        if (!this._renderer || !this._underlayFrame.draws.length) return;
        if (!this._underlayPipeline) {
            const pipeline = new PipelineTiles(this._renderer, this._colorProgram, this._source.sampling);
            try { pipeline.build(this); }
            catch (error) { pipeline.destroy(); throw error; }
            this._underlayPipeline = pipeline;
        }
        this._underlayPipeline.renderFrame(camera, passEncoder, this._underlayFrame);
    }

    override destroy(): void {
        this._identifyLifetime.abort();
        this._store?.destroy();
        this._store = null;
        this._frame = this._underlayFrame = EMPTY_FRAME;
        this._sampleTiles = [];
        this._underlayPipeline?.destroy();
        this._underlayPipeline = null;
        this._pipeline?.destroy();
        this._pipeline = null;
        this._renderer = null;
    }
}
