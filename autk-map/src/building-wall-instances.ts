/** Edge endpoints shared by the visible and picking pipelines for one building layer. */
export class BuildingWallInstances {
    buffer?: GPUBuffer;
    private ranges: [number, number][] = [];

    constructor(private readonly device: GPUDevice) {}

    update(ends: Float32Array<ArrayBuffer> | undefined, positions: Float32Array): void {
        if (!ends?.length) {
            this.destroy();
            return;
        }
        // Both pipelines fetch roof attributes by instance index. Coalesce adjacent raised
        // vertices into a single draw, even across feature boundaries.
        const ranges: [number, number][] = [];
        let first = 0;
        const count = ends.length / 2;
        for (let i = 0; i <= count; i++) {
            if (i < count && positions[i * 3 + 2] > 0) continue;
            if (first < i) ranges.push([first, i - first]);
            first = i + 1;
        }
        if (!ranges.length) {
            this.destroy();
            return;
        }
        if (!this.buffer || this.buffer.size !== ends.byteLength) {
            this.destroy();
            this.buffer = this.device.createBuffer({ label: 'Building wall endpoints', size: ends.byteLength,
                usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
        }
        this.device.queue.writeBuffer(this.buffer, 0, ends);
        this.ranges = ranges;
    }

    draw(pass: GPURenderPassEncoder): void {
        for (const [first, count] of this.ranges) pass.draw(6, count, 0, first);
    }

    destroy(): void {
        this.buffer?.destroy();
        this.buffer = undefined;
        this.ranges = [];
    }
}
