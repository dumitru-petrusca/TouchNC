import { SettingGroup, float_, int_ } from '../../config/settings';
import { ConvOp, DrawingContext } from './op';

export class GridPatternOp implements ConvOp {
    name = "grid_pattern";
    displayName = "Grid Pattern";
    icon = `<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#337AB7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="6" height="6" rx="1" fill="#337AB7"/><rect x="15" y="3" width="6" height="6" rx="1" fill="#337AB7"/><rect x="3" y="15" width="6" height="6" rx="1" fill="#337AB7"/><rect x="15" y="15" width="6" height="6" rx="1" fill="#337AB7"/></svg>`;

    defineSettings(): SettingGroup {
        const g = new SettingGroup("conversational/" + this.name, 0);
        g.name = this.name;
        g.settings.push(float_("sx", 0.0, -1000, 1000).setDisplayName("Start X"));
        g.settings.push(float_("sy", 0.0, -1000, 1000).setDisplayName("Start Y"));
        g.settings.push(int_("nx", 3, 1, 1000).setDisplayName("Count X"));
        g.settings.push(int_("ny", 2, 1, 1000).setDisplayName("Count Y"));
        g.settings.push(float_("dx", 10.0, -1000, 1000).setDisplayName("Delta X"));
        g.settings.push(float_("dy", 10.0, -1000, 1000).setDisplayName("Delta Y"));
        g.settings.push(float_("angle", 0.0, -360, 360).setDisplayName("Angle"));
        return g;
    }

    draw(dc: DrawingContext, group: SettingGroup): void {
        const { ctx, w, h, centerX, centerY, getGrpVal, drawSettingLabel, addHoleHotspot } = dc;

        const sx = getGrpVal("sx", 0);
        const sy = getGrpVal("sy", 0);
        const nx = getGrpVal("nx", 3);
        const ny = getGrpVal("ny", 2);
        const dx = getGrpVal("dx", 20);
        const dy = getGrpVal("dy", 20);
        const ang = getGrpVal("angle", 0);

        const rad = ang * Math.PI / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);

        const gridW = Math.abs((nx - 1) * dx);
        const gridH = Math.abs((ny - 1) * dy);
        const scale = Math.min((w * 0.6) / (gridW || 1), (h * 0.6) / (gridH || 1));

        let idx = 0;
        for (let iy = 0; iy < ny; iy++) {
            for (let ix = 0; ix < nx; ix++) {
                const lx = ix * dx;
                const ly = iy * dy;
                const rx = lx * cos - ly * sin;
                const ry = lx * sin + ly * cos;

                const hx = centerX + (rx - (gridW / 2 * cos - gridH / 2 * sin)) * scale;
                const hy = centerY - (ry - (gridW / 2 * sin + gridH / 2 * cos)) * scale;

                const worldX = sx + rx;
                const worldY = sy + ry;

                ctx.beginPath();
                ctx.arc(hx, hy, 20, 0, 2 * Math.PI);
                ctx.fillStyle = '#f0f0f0';
                ctx.fill();
                ctx.strokeStyle = '#222';
                ctx.lineWidth = 2;
                ctx.stroke();

                ctx.fillStyle = '#222';
                ctx.font = 'bold 14px sans-serif';
                ctx.textAlign = 'left';
                ctx.fillText((idx + 1).toString(), hx + 18, hy - 18);

                addHoleHotspot(hx, hy, worldX, worldY, idx);
                idx++;
            }
        }

        let ly = 10;
        drawSettingLabel("Start X", sx.toFixed(3), group.getSetting("sx")!); ly += 45;
        drawSettingLabel("Start Y", sy.toFixed(3), group.getSetting("sy")!); ly += 45;
        drawSettingLabel("Angle", ang.toFixed(3), group.getSetting("angle")!); ly += 45;
        drawSettingLabel("Count X", nx.toString(), group.getSetting("nx")!); ly += 45;
        drawSettingLabel("Delta X", dx.toFixed(3), group.getSetting("dx")!); ly += 45;
        drawSettingLabel("Count Y", ny.toString(), group.getSetting("ny")!); ly += 45;
        drawSettingLabel("Delta Y", dy.toFixed(3), group.getSetting("dy")!);
    }
}
