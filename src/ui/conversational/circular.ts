import { SettingGroup, float_, int_ } from '../../config/settings';
import { ConvOp, DrawingContext } from './op';

export class CircularPatternOp implements ConvOp {
    name = "circular_pattern";
    displayName = "Bolt Hole Circle";
    icon = `<svg width="40" height="40" viewBox="0 0 24 24" fill="none" stroke="#337AB7" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" stroke-dasharray="2 2"/><circle cx="12" cy="3" r="2" fill="#337AB7"/><circle cx="12" cy="21" r="2" fill="#337AB7"/><circle cx="3" cy="12" r="2" fill="#337AB7"/><circle cx="21" cy="12" r="2" fill="#337AB7"/></svg>`;

    defineSettings(): SettingGroup {
        const g = new SettingGroup("conversational/" + this.name, 0);
        g.name = this.name;
        g.settings.push(float_("cx", 0.0, -1000, 1000).setDisplayName("Center X"));
        g.settings.push(float_("cy", 0.0, -1000, 1000).setDisplayName("Center Y"));
        g.settings.push(float_("dia", 50.0, 0, 1000).setDisplayName("Diameter"));
        g.settings.push(int_("count", 6, 1, 1000).setDisplayName("Hole Count"));
        g.settings.push(float_("start_angle", 0.0, -360, 360).setDisplayName("Start Angle"));
        g.settings.push(float_("angle_span", 360.0, -360, 360).setDisplayName("Angle Span"));
        return g;
    }

    draw(dc: DrawingContext, group: SettingGroup): void {
        const { ctx, centerX, centerY, viewSize, getGrpVal, drawSettingLabel, addHoleHotspot } = dc;

        const dia = getGrpVal("dia", 100);
        const count = getGrpVal("count", 6);
        const startAngle = getGrpVal("start_angle", 0);
        const angleSpan = getGrpVal("angle_span", 360);
        const cx = getGrpVal("cx", 0);
        const cy = getGrpVal("cy", 0);

        const radius = dia / 2;
        const scale = (viewSize - 100) / (dia || 1);
        const dispR = radius * scale;

        // Pitch Circle (Dotted)
        ctx.save();
        ctx.beginPath();
        ctx.arc(centerX, centerY, dispR, 0, Math.PI * 2);
        ctx.fillStyle = '#f0f0f0';
        ctx.fill();
        ctx.strokeStyle = '#333';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 5]);
        ctx.stroke();
        ctx.restore();

        // Center crosshair
        ctx.beginPath();
        ctx.moveTo(centerX - 10, centerY); ctx.lineTo(centerX + 10, centerY);
        ctx.moveTo(centerX, centerY - 10); ctx.lineTo(centerX, centerY + 10);
        ctx.strokeStyle = '#333';
        ctx.lineWidth = 1;
        ctx.stroke();

        // Holes
        let step = (Math.abs(angleSpan - 360) < 0.01) ? (360 / count) : (count > 1 ? angleSpan / (count - 1) : 0);
        for (let i = 0; i < count; i++) {
            const holeAngle = (startAngle + i * step);
            const angRad = holeAngle * Math.PI / 180;
            const worldHX = cx + radius * Math.cos(angRad);
            const worldHY = cy + radius * Math.sin(angRad);

            const hx = centerX + dispR * Math.cos(angRad);
            const hy = centerY - dispR * Math.sin(angRad);

            ctx.beginPath();
            ctx.arc(hx, hy, 20, 0, 2 * Math.PI);
            ctx.fillStyle = '#f0f0f0';
            ctx.fill();
            ctx.strokeStyle = '#222';
            ctx.lineWidth = 2;
            ctx.stroke();

            // Number
            const numDist = 35;
            const nx = centerX + (dispR + numDist) * Math.cos(angRad);
            const ny = centerY - (dispR + numDist) * Math.sin(angRad);

            ctx.fillStyle = '#222';
            ctx.font = 'bold 14px sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText((i + 1).toString(), nx, ny);

            addHoleHotspot(hx, hy, worldHX, worldHY, i);
        }

        // Labels
        let ly = 10;
        drawSettingLabel("Diam", dia.toFixed(3), group.getSetting("dia")!); ly += 45;
        drawSettingLabel("Holes", count.toString(), group.getSetting("count")!); ly += 45;
        drawSettingLabel("Start Angle", startAngle.toFixed(3), group.getSetting("start_angle")!); ly += 45;
        drawSettingLabel("Center X", cx.toFixed(3), group.getSetting("cx")!); ly += 45;
        drawSettingLabel("Center Y", cy.toFixed(3), group.getSetting("cy")!);
    }
}
