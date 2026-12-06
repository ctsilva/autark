// Point symbol uniform layout, shared by the sprite and sprite picking vertex and
// fragment shaders, which include this file. It mirrors the 16 floats written by
// `PointSymbol.update` (point-symbol.ts).

struct PointStyle {
    // radius, viewport width, viewport height (CSS pixels), pixel mode (1 = CSS pixels, 0 = world units)
    size: vec4f,
    // marker width, height (CSS pixels), anchor x, y (0..1 from the top left); zero width means no marker
    marker: vec4f,
    // layer stroke color, RGBA in 0..1
    strokeColor: vec4f,
    // stroke width, fill opacity, layer opacity, stroke opacity
    shape: vec4f,
};

// Maps a quad corner offset in -1..1 to marker texture coordinates, with v pointing down.
fn markerUv(local: vec2f) -> vec2f {
    return vec2f(local.x, -local.y) * 0.5 + vec2f(0.5);
}
