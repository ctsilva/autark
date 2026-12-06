import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// Keep a source guard for builds without WebGPU. The browser suite checks rendered opacity by pixel readback.
const shaders = ['triangle-01.frag.wgsl', 'buildings-01.frag.wgsl', 'sprite.frag.wgsl'];

describe.each(shaders)('%s', (file) => {
    const source = readFileSync(new URL(`../src/shaders/${file}`, import.meta.url), 'utf8');

    it('draws a highlighted feature at full opacity', () => {
        const branch = source.slice(source.indexOf('showHighlight >'));
        expect(branch.slice(0, branch.indexOf('}'))).toMatch(/drawOpacity\s*=\s*1\.0/);
    });

    it('combines feature color alpha with the effective opacity for premultiplied output', () => {
        expect(source).toMatch(/var drawOpacity\s*=\s*opacity(?:\s*\*\s*featureOpacity)?\s*;/);
        const alpha = source.match(/\blet\s+(\w+)\s*=\s*\w+\.a\s*\*\s*drawOpacity\s*;/)?.[1];
        expect(alpha).toBeDefined();
        expect(source).toMatch(new RegExp(`\\bvec4f\\(\\s*\\w+\\.rgb\\s*\\*\\s*${alpha}\\s*,\\s*${alpha}\\s*\\)`));
    });
});
