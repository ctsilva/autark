// Point quad placement shared by the sprite and sprite picking vertex shaders,
// which include this file after point-symbol.wgsl (it needs PointStyle and markerUv).
//
// Each point is drawn as a quad around its center; `local` is the quad corner,
// in -1..1. Points sized in CSS pixels are offset in clip space after projecting
// the center, so their screen size does not change with zoom. Points sized in
// world units are offset before projection.

// Returns the clip position of a quad corner. `size` is (extent, viewport width,
// viewport height, pixel mode) and `marker` is PointStyle.marker. A marker image
// is placed so its anchor sits on the center; otherwise the quad is a square of
// half-size `size.x`.
fn pointPosition(matrix: mat4x4f, center: vec2f, local: vec2f, size: vec4f, marker: vec4f) -> vec4f {
    if (size.w > 0.0) {
        let projected = matrix * vec4f(center, 0.0, 1.0);
        let circleOffset = local * size.x;
        let markerOffset = (markerUv(local) - marker.zw) * vec2f(marker.x, -marker.y);
        // CSS pixels to clip units: two units span the viewport, scaled by w to undo the perspective divide.
        let offset = select(circleOffset, markerOffset, marker.x > 0.0) * 2.0 / size.yz * projected.w;
        return vec4f(projected.xy + offset, projected.zw);
    }
    return matrix * vec4f(center + local * size.x, 0.0, 1.0);
}

// Quad corner position plus what the fragment shader needs to draw a circle:
// `edges` holds the fill radius and stroke inner radius, both as fractions of the
// quad half-size; `stroke` is the stroke color with its opacity applied.
struct PointGeometry {
    position: vec4f,
    edges: vec2f,
    stroke: vec4f,
};

// Resolves the point's radius, stroke width and stroke color, using the
// per-feature overrides when they are non-negative (alpha for the color), then
// places the quad corner. The stroke is centered on the circle's edge, so the
// quad grows by half the stroke width. Markers have no stroke.
fn pointGeometry(matrix: mat4x4f, center: vec2f, local: vec2f, style: PointStyle, radiusOverride: f32,
        strokeWidthOverride: f32, strokeColorOverride: vec4f) -> PointGeometry {
    let radius = select(style.size.x, radiusOverride, radiusOverride >= 0.0);
    var halfStroke = select(style.shape.x, strokeWidthOverride, strokeWidthOverride >= 0.0) * 0.5;
    let color = select(style.strokeColor, strokeColorOverride, strokeColorOverride.a >= 0.0);
    let stroke = vec4f(color.rgb, color.a * style.shape.w);
    if (stroke.a <= 0.0 || radius <= 0.0 || style.marker.x > 0.0) { halfStroke = 0.0; }
    // Stroke width is in CSS pixels. For points sized in world units, convert it with
    // the projected length of the radius at the point's center.
    if (style.size.w == 0.0 && halfStroke > 0.0) {
        let clip = matrix * vec4f(center, 0.0, 1.0);
        let edge = matrix * vec4f(center + vec2f(radius, 0.0), 0.0, 1.0);
        let cssRadius = length((edge.xy / max(edge.w, 0.0001) - clip.xy / max(clip.w, 0.0001)) * style.size.yz * 0.5);
        halfStroke = halfStroke * radius / max(cssRadius, 0.0001);
    }
    let extent = radius + halfStroke;
    let size = vec4f(extent, style.size.yzw);
    // Without a stroke the inner stroke edge is set beyond the quad, so no fragment is stroked.
    let edges = vec2f(radius, select(extent + 1.0, max(0.0, radius - halfStroke), halfStroke > 0.0)) / max(extent, 0.0001);
    return PointGeometry(pointPosition(matrix, center, local, size, style.marker), edges, stroke);
}
