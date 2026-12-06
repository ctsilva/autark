import { GeometryEditor, type EditableGeometry } from '../src/geometry-editor';
import { AutkMap } from '../src/map';

export async function runWebGpuCases() {
    const host = document.createElement('div');
    host.style.cssText = 'position:relative;width:320px;height:240px;transform:scale(0.8);transform-origin:0 0';
    const canvas = document.createElement('canvas');
    canvas.style.cssText = 'width:100%;height:100%';
    host.append(canvas);
    document.body.append(host);
    const map = new AutkMap(canvas, { showUi: false, crs: 'EPSG:3857' });
    const editor = new GeometryEditor(map, host);
    const overlay = host.querySelector('svg[aria-label="Map geometry editor"]')!;
    // Dispatched events don't create a browser pointer that can be captured.
    overlay.setPointerCapture = () => {};
    const drawn: EditableGeometry[] = [];
    const edited: EditableGeometry[] = [];
    editor.events.on('draw', ({ geometry }) => drawn.push(geometry));
    editor.events.on('edit', ({ geometry }) => edited.push(geometry));
    const assert = (value: boolean, message: string) => { if (!value) throw new Error(message); };
    const pointer = (type: string, at: [number, number], dx = 0) => {
        const rect = canvas.getBoundingClientRect();
        const [x, y] = map.lonLatToScreen(...at)!;
        overlay.dispatchEvent(new PointerEvent(type, {
            pointerId: 1, isPrimary: true, clientX: rect.left + x + dx, clientY: rect.top + y,
        }));
    };
    const click = (at: [number, number], dx = 0) => {
        pointer('pointerdown', at, dx);
        pointer('pointerup', at, dx);
    };
    const key = (value: string) => overlay.dispatchEvent(new KeyboardEvent('keydown', { key: value }));

    try {
        await map.init();
        map.setView({ center: { longitude: 0, latitude: 0 }, zoom: 14 });
        const a: [number, number] = [-0.004, -0.003];
        const b: [number, number] = [0.004, -0.003];
        const c: [number, number] = [0, 0.004];
        const target: [number, number] = [0.004, 0.003];
        editor.setSnapTargets([a, b, c, target]);
        editor.setTool('Point');
        click(a, 3);
        click(a, 4);
        assert(JSON.stringify(drawn[0]) === JSON.stringify({ type: 'Point', coordinates: a }), 'Point must snap in screen pixels on a scaled canvas');
        assert(drawn.length === 1, 'A point double-click must add one feature.');
        editor.setTool('LineString');
        click(a);
        key('Enter');
        assert(drawn.length === 1, 'An incomplete line must not commit');
        click(b);
        key('Enter');
        assert(JSON.stringify(drawn[1]) === JSON.stringify({ type: 'LineString', coordinates: [a, b] }), 'Enter must commit the line');
        editor.setTool('Polygon');
        click(a);
        key('Escape');
        click(a);
        click(b);
        click(c);
        click(a);
        const polygon = drawn[2];
        assert(JSON.stringify(polygon) === JSON.stringify({ type: 'Polygon', coordinates: [[a, b, c, a]] }), 'The polygon must close at its first vertex');
        editor.edit(polygon);
        pointer('pointerdown', c);
        pointer('pointermove', target, 3);
        pointer('pointercancel', target);
        assert(edited.length === 0, 'Cancelling a drag must leave geometry unchanged');
        pointer('pointerdown', c);
        pointer('pointermove', target, 3);
        pointer('pointerup', target, 3);
        assert(JSON.stringify(edited[0]) === JSON.stringify({ type: 'Polygon', coordinates: [[a, b, target, a]] }), 'Edited vertex must snap and emit updated GeoJSON');
        assert(polygon.type === 'Polygon' && polygon.coordinates[0][2][1] === c[1], 'Editing must leave the caller geometry intact');

        const hole = [[-0.001, -0.001], [0.001, -0.001], [0, 0.001], [-0.001, -0.001]];
        editor.edit({ type: 'Polygon', coordinates: [[a, b, c, a], hole] });
        editor.setTool('Polygon');
        click(a);
        assert(drawn.length === 3, 'The existing ring must not commit on the first click of the new draft');
        click(b);
        click(target);
        click(a);
        assert(JSON.stringify(drawn[3]) === JSON.stringify({ type: 'Polygon', coordinates: [[a, b, target, a]] }),
            'A new polygon after editing must contain only the newly drawn ring');

        assert(map.getLayerOrder().length === 0, 'Editing must stay outside the layer registry');
        map.destroy();
        assert(!host.contains(overlay), 'Destroying the map must remove the editor');
        return { status: 'passed', checks: ['point, line, and polygon', 'scaled screen snapping', 'vertex editing and cancel',
            'switching from edit to a new polygon', 'map teardown'] };
    } finally {
        editor.destroy();
        map.destroy();
        host.remove();
    }
}
