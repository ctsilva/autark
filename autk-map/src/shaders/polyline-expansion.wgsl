// Shared by visible and picking passes.
struct PolylineAdjacency {
    previous: vec2f,
    next: vec2f,
};

// Each node owns incoming left/right, outgoing left/right, then a join-center vertex.
fn polylineSideRole(vertexIndex: u32) -> vec2f {
    let vertex = vertexIndex % 5u;
    if (vertex == 4u) { return vec2f(0.0); }
    let side = select(-1.0, 1.0, vertex % 2u == 0u);
    let role = select(-1.0, 1.0, vertex >= 2u);
    return vec2f(side, role);
}

fn expandPolyline(center: vec2f, previous: vec2f, next: vec2f, sideRole: vec2f, width: f32) -> vec2f {
    let side = sideRole.x;
    let role = sideRole.y;
    if (side == 0.0) { return center; }

    let before = center - previous;
    let after = next - center;
    let beforeLength = length(before);
    let afterLength = length(after);
    var incoming = before / select(1.0, beforeLength, beforeLength > 0.0);
    var outgoing = after / select(1.0, afterLength, afterLength > 0.0);
    if (beforeLength == 0.0) { incoming = outgoing; }
    if (afterLength == 0.0) { outgoing = incoming; }
    let incomingNormal = vec2f(-incoming.y, incoming.x);
    let outgoingNormal = vec2f(-outgoing.y, outgoing.x);
    let sum = incomingNormal + outgoingNormal;
    let sumLength = length(sum);

    // A miter extends at most four half-widths. Acute turns/reversals use bevel joins.
    if (sumLength > 0.000001) {
        let miter = sum / sumLength;
        let denominator = dot(miter, outgoingNormal);
        if (denominator >= 0.25) {
            return center + miter * (side * width * 0.5 / denominator);
        }
    }
    let normal = select(incomingNormal, outgoingNormal, role > 0.0);
    return center + normal * (side * width * 0.5);
}

fn polylinePosition(matrix: mat4x4f, center: vec2f, node: PolylineAdjacency, sideRole: vec2f, width: f32, size: vec4f) -> vec4f {
    if (size.w == 0.0) {
        let position = expandPolyline(center, node.previous, node.next, sideRole, width);
        return matrix * vec4f(position, 0.0, 1.0);
    }

    let current = matrix * vec4f(center, 0.0, 1.0);
    let previous = matrix * vec4f(node.previous, 0.0, 1.0);
    let next = matrix * vec4f(node.next, 0.0, 1.0);
    let halfViewport = size.yz * 0.5;
    if (current.w <= 0.0) {
        let neighbor = select(previous, next, sideRole.y > 0.0);
        if (neighbor.w <= 0.0 || sideRole.x == 0.0) { return current; }
        let incoming = (current.xy - neighbor.xy * current.w / neighbor.w) * halfViewport;
        let towardCurrent = incoming / max(length(incoming), 0.000001);
        let direction = select(towardCurrent, -towardCurrent, sideRole.y > 0.0);
        let normal = vec2f(-direction.y, direction.x);
        // Carry the edge offset through clipping in homogeneous coordinates so the near plane
        // does not pinch a segment whose other endpoint lies behind the camera.
        let offset = normal * (sideRole.x * width * 0.5) / halfViewport * current.w;
        return vec4f(current.xy + offset, current.zw);
    }
    let point = current.xy / current.w * halfViewport;
    // The homogeneous line direction stays on the same ray when a neighbor crosses the camera plane.
    let before = select(point + previous.xy * halfViewport - point * previous.w, point, all(center == node.previous));
    let after = select(point + next.xy * halfViewport - point * next.w, point, all(center == node.next));
    let expanded = expandPolyline(point, before, after, sideRole, width);
    return vec4f(expanded / halfViewport * current.w, current.zw);
}
