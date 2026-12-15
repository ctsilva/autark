import { Camera, LayerComponent } from '@urban-toolkit/autk-core';
import { LayerData, LayerInfo, LayerRenderInfo, LayerThematic, DEFAULT_POINT_SIZE } from './types-layers';
import { Layer } from './layer';
import { Renderer } from './renderer';
import { PipelineSprite } from './pipeline-sprite';
import { PipelineSpritePicking } from './pipeline-sprite-picking';

export class SpriteLayer extends Layer {
    protected _pointInstances: Float32Array = new Float32Array(0);
    protected _components: LayerComponent[] = [];
    protected _thematic: Float32Array = new Float32Array(0);
    protected _thematicValidity: Float32Array = new Float32Array(0);
    /** Per instance: heading in radians, clockwise from +y (north), and half the spread; a half spread of π or more draws the full disc. */
    protected _orientation: Float32Array = new Float32Array(0);
    protected _highlightedVertices: Float32Array = new Float32Array(0);
    private hoveredIds: number[] = [];
    private hoverRenderMask: Float32Array | null = null;
    protected _skippedVertices: Float32Array = new Float32Array(0);
    protected _pipeline!: PipelineSprite;
    protected _pipelinePicking!: PipelineSpritePicking;
    protected _highlightedIds: Set<number> = new Set();
    protected _skippedIds: Set<number> = new Set();
    private _highlightIsDirty = false;
    private _visibleSkipIsDirty = false;
    private _pickingSkipIsDirty = false;

    constructor(layerInfo: LayerInfo, layerRenderInfo: LayerRenderInfo, layerData: LayerData) {
        super(layerInfo, layerRenderInfo);
        this.loadLayerData(layerData);
    }

    override get supportsPicking(): boolean { return true; }
    override get supportsHighlight(): boolean { return true; }

    get components(): LayerComponent[] {
        return this._components;
    }

    get highlightedIds(): number[] {
        return Array.from(this._highlightedIds);
    }

    get pointInstances(): Float32Array {
        return this._pointInstances;
    }

    get pointSize(): number {
        return this._layerRenderInfo.pointSize ?? DEFAULT_POINT_SIZE;
    }

    get thematic(): Float32Array {
        return this._thematic;
    }

    get thematicValidity(): Float32Array {
        return this._thematicValidity;
    }

    /** Heading and half spread of each instance, in radians (see {@link loadOrientation}). */
    get orientation(): Float32Array {
        return this._orientation;
    }

    /**
     * Draws each component as a wedge: the sector of its disc centred on a heading, as wide as a spread. `orientation`
     * holds, per component, its heading in radians clockwise from north (+y) and half its spread; a half spread of π or
     * more, or a heading that is not finite, draws the full disc. Picking hits the wedge alone.
     */
    loadOrientation(orientation: Float32Array): void {
        if (orientation.length !== 2 * this._components.length) {
            throw new Error(`SpriteLayer.loadOrientation: expected ${2 * this._components.length} values, got ${orientation.length}.`);
        }
        const perInstance = SpriteLayer.fullDiscs(this.instanceCount);
        for (let compId = 0; compId < this._components.length; compId++) {
            const heading = orientation[2 * compId];
            const half = orientation[2 * compId + 1];
            if (!Number.isFinite(heading) || !Number.isFinite(half)) continue;
            const start = compId > 0 ? this._components[compId - 1].nPoints : 0;
            for (let index = start; index < this._components[compId].nPoints; index++) {
                perInstance[2 * index] = heading;
                perInstance[2 * index + 1] = half;
            }
        }
        this._orientation = perInstance;
        this.makeLayerDataDirty();
    }

    /** Orientations that draw `count` full discs. */
    private static fullDiscs(count: number): Float32Array {
        const orientation = new Float32Array(2 * count);
        for (let index = 0; index < count; index++) orientation[2 * index + 1] = Math.PI;
        return orientation;
    }

    get highlightedVertices(): Float32Array {
        const ids = this.hoveredIds.filter(id => this._components[id] !== undefined);
        if (ids.length === 0) return this._highlightedVertices;
        if (this.hoverRenderMask?.length !== this._highlightedVertices.length) {
            this.hoverRenderMask = new Float32Array(this._highlightedVertices.length);
        }
        this.hoverRenderMask.set(this._highlightedVertices);
        for (const id of ids) this.hoverRenderMask.fill(2, id > 0 ? this._components[id - 1].nPoints : 0, this._components[id].nPoints);
        return this.hoverRenderMask;
    }

    /** Changes the transient render highlight without modifying selected IDs. */
    setHoveredIds(ids: number[]): void {
        if (this.hoveredIds.length === ids.length && this.hoveredIds.every((id, i) => id === ids[i])) return;
        this.hoveredIds = [...ids];
        this._highlightIsDirty = true;
        this.notifyChange();
    }

    get skippedVertices(): Float32Array {
        return this._skippedVertices;
    }

    get instanceCount(): number {
        return this._pointInstances.length / 2;
    }

    loadLayerData(layerData: LayerData): void {
        this._pointInstances = layerData.pointInstances ?? new Float32Array(0);
        this.loadComponent(layerData.components);
        this._orientation = SpriteLayer.fullDiscs(this.instanceCount);
        this._resetInteractionState();

        if (layerData.thematic && layerData.thematic.length) {
            this.loadThematic(layerData.thematic);
        } else {
            this._thematic = new Float32Array(this.instanceCount);
            this._thematicValidity = new Float32Array(this.instanceCount);
            this._thematicValidity.fill(1);
        }
    }

    loadComponent(layerComponents: LayerComponent[]): void {
        const accum = { nPoints: 0, nTriangles: 0 };
        this._components = layerComponents.map((comp) => {
            accum.nPoints += comp.nPoints;
            accum.nTriangles += comp.nTriangles;
            return {
                ...comp,
                nPoints: accum.nPoints,
                nTriangles: accum.nTriangles,
            };
        });
    }

    loadThematic(layerThematic: LayerThematic[]): boolean {
        if (layerThematic.length !== this._components.length) {
            console.error(
                `SpriteLayer.loadThematic: expected ${this._components.length} thematic entries, got ${layerThematic.length}.`
            );
            return false;
        }

        const thematic = new Float32Array(this.instanceCount);
        const thematicValidity = new Float32Array(this.instanceCount);

        let offset = 0;
        for (let compId = 0; compId < layerThematic.length; compId++) {
            const start = compId > 0 ? this._components[compId - 1].nPoints : 0;
            const end = this._components[compId].nPoints;
            const count = end - start;
            thematic.fill(layerThematic[compId].value, offset, offset + count);
            thematicValidity.fill(layerThematic[compId].valid, offset, offset + count);
            offset += count;
        }

        if (offset !== this.instanceCount) {
            console.error(
                `SpriteLayer.loadThematic: filled ${offset} thematic values for ${this.instanceCount} instances.`
            );
            return false;
        }

        this._thematic = thematic;
        this._thematicValidity = thematicValidity;
        return true;
    }

    createPipeline(renderer: Renderer): void {
        this._pipeline = new PipelineSprite(renderer);
        this._pipeline.build(this);

        this._pipelinePicking = new PipelineSpritePicking(renderer);
        this._pipelinePicking.build(this);
    }

    renderPass(camera: Camera, passEncoder: GPURenderPassEncoder): void {
        if (this._renderInfoIsDirty) {
            this._pipeline.updateColorUniforms(this);
            this._renderInfoIsDirty = false;
        }

        this.syncGeometry();
        if (this._highlightIsDirty || this._visibleSkipIsDirty) {
            this._pipeline.updateFeatureState(this, this._highlightIsDirty, this._visibleSkipIsDirty);
            this._highlightIsDirty = false;
            this._visibleSkipIsDirty = false;
        }
        this._pipeline.updatePointSize(this.pointSize);
        this._pipeline.renderPass(camera, passEncoder);
    }

    override renderPickingPass(camera: Camera, passEncoder?: GPURenderPassEncoder): void {
        this.syncGeometry();
        if (this._pickingSkipIsDirty) {
            this._pipelinePicking.updateFeatureState(this);
            this._pickingSkipIsDirty = false;
        }
        this._pipelinePicking.updatePointSize(this.pointSize);
        this._pipelinePicking.renderPass(camera, passEncoder);
    }

    private syncGeometry(): void {
        if (!this._dataIsDirty) return;
        this._pipeline.updateVertexBuffers(this);
        this._pipelinePicking.updateVertexBuffers(this);
        this._dataIsDirty = false;
        this._highlightIsDirty = false;
        this._visibleSkipIsDirty = false;
        this._pickingSkipIsDirty = false;
    }

    toggleHighlightedIds(ids: number[]): void {
        for (const id of ids) {
            if (id < 0 || id >= this._components.length) { continue; }
            if (this._highlightedIds.has(id)) {
                this._highlightedIds.delete(id);
            } else {
                this._highlightedIds.add(id);
            }

            const start = id > 0 ? this._components[id - 1].nPoints : 0;
            const end = this._components[id].nPoints;
            for (let index = start; index < end; index++) {
                this._highlightedVertices[index] = 1 - this._highlightedVertices[index];
            }
        }
        this._highlightIsDirty = true;
        this.notifyChange();
    }

    override setSelection(ids: number[]): void {
        this._highlightedIds.clear();
        this._highlightedVertices.fill(0);
        for (const id of ids) {
            if (id < 0 || id >= this._components.length) { continue; }
            this._highlightedIds.add(id);
            const start = id > 0 ? this._components[id - 1].nPoints : 0;
            const end = this._components[id].nPoints;
            this._highlightedVertices.fill(1, start, end);
        }
        this._highlightIsDirty = true;
        this.notifyChange();
    }

    override setSkipped(ids: number[]): void {
        this._skippedIds.clear();
        this._skippedVertices.fill(0);
        for (const id of ids) {
            if (id < 0 || id >= this._components.length) { continue; }
            this._skippedIds.add(id);
            const start = id > 0 ? this._components[id - 1].nPoints : 0;
            const end = this._components[id].nPoints;
            this._skippedVertices.fill(1, start, end);
        }
        this._visibleSkipIsDirty = true;
        this._pickingSkipIsDirty = true;
        this.invalidatePicking();
        this.notifyChange();
    }

    override destroy(): void {
        this._pipeline?.destroy();
        this._pipelinePicking?.destroy();
    }

    private _resetInteractionState(): void {
        this.hoveredIds = [];
        this.hoverRenderMask = null;
        this._highlightedIds = new Set();
        this._skippedIds = new Set();
        this._highlightedVertices = new Float32Array(this.instanceCount);
        this._skippedVertices = new Float32Array(this.instanceCount);
    }
}
