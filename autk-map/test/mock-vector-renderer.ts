import { vi } from 'vitest';
import { MapStyle } from '../src/map-style';
import type { Renderer } from '../src/renderer';

export function stubGpuConstants() {
    vi.stubGlobal('GPUBufferUsage', { VERTEX: 1, INDEX: 2, COPY_DST: 4, UNIFORM: 8, STORAGE: 16 });
    vi.stubGlobal('GPUShaderStage', { VERTEX: 1, FRAGMENT: 2 });
    vi.stubGlobal('GPUTextureUsage', { TEXTURE_BINDING: 1, COPY_DST: 2, RENDER_ATTACHMENT: 4 });
}

export function mockVectorRenderer() {
    const uploads: Array<{ label: string; data: number[] }> = [];
    const device = {
        createBuffer: vi.fn((descriptor: GPUBufferDescriptor) => ({ ...descriptor, destroy: vi.fn() })),
        createShaderModule: vi.fn(descriptor => descriptor),
        createBindGroupLayout: vi.fn(descriptor => descriptor),
        createBindGroup: vi.fn(descriptor => descriptor),
        createPipelineLayout: vi.fn(descriptor => descriptor),
        createRenderPipeline: vi.fn(descriptor => descriptor),
        createSampler: vi.fn(() => ({})),
        createTexture: vi.fn(() => ({ createView: () => ({}), destroy: vi.fn() })),
        queue: {
            writeBuffer: vi.fn((buffer: GPUBuffer, _offset: number, data: Float32Array) =>
                uploads.push({ label: buffer.label, data: Array.from(data) })),
            writeTexture: vi.fn(),
        },
    };
    const renderer = { device, style: new MapStyle(), canvasFormat: 'bgra8unorm', sampleCount: 4 } as unknown as Renderer;
    return { device, renderer, uploads };
}

export function mockVectorPass() {
    return { setPipeline: vi.fn(), setVertexBuffer: vi.fn(), setIndexBuffer: vi.fn(), setBindGroup: vi.fn(), drawIndexed: vi.fn() };
}
