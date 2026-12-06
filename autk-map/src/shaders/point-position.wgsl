fn pointPosition(matrix: mat4x4f, center: vec2f, local: vec2f, size: vec4f, marker: vec4f) -> vec4f {
    if (size.w > 0.0) {
        let projected = matrix * vec4f(center, 0.0, 1.0);
        let circleOffset = local * size.x;
        let markerOffset = (markerUv(local) - marker.zw) * vec2f(marker.x, -marker.y);
        let offset = select(circleOffset, markerOffset, marker.x > 0.0) * 2.0 / size.yz * projected.w;
        return vec4f(projected.xy + offset, projected.zw);
    }
    return matrix * vec4f(center + local * size.x, 0.0, 1.0);
}

struct PointGeometry {
    position: vec4f,
    edges: vec2f,
    stroke: vec4f,
};

fn pointGeometry(matrix: mat4x4f, center: vec2f, local: vec2f, style: PointStyle, radiusOverride: f32,
        strokeWidthOverride: f32, strokeColorOverride: vec4f) -> PointGeometry {
    let radius = select(style.size.x, radiusOverride, radiusOverride >= 0.0);
    var halfStroke = select(style.shape.x, strokeWidthOverride, strokeWidthOverride >= 0.0) * 0.5;
    let color = select(style.strokeColor, strokeColorOverride, strokeColorOverride.a >= 0.0);
    let stroke = vec4f(color.rgb, color.a * style.shape.w);
    if (stroke.a <= 0.0 || radius <= 0.0 || style.marker.x > 0.0) { halfStroke = 0.0; }
    if (style.size.w == 0.0 && halfStroke > 0.0) {
        let clip = matrix * vec4f(center, 0.0, 1.0);
        let edge = matrix * vec4f(center + vec2f(radius, 0.0), 0.0, 1.0);
        let cssRadius = length((edge.xy / max(edge.w, 0.0001) - clip.xy / max(clip.w, 0.0001)) * style.size.yz * 0.5);
        halfStroke = halfStroke * radius / max(cssRadius, 0.0001);
    }
    let extent = radius + halfStroke;
    let size = vec4f(extent, style.size.yzw);
    let edges = vec2f(radius, select(extent + 1.0, max(0.0, radius - halfStroke), halfStroke > 0.0)) / max(extent, 0.0001);
    return PointGeometry(pointPosition(matrix, center, local, size, style.marker), edges, stroke);
}
