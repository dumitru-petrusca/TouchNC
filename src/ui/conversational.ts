import { element, textInput, label, panel } from './ui';
import { column, row } from './panel';
import { button } from './button';
import { svgIcon, Icon } from './icons';
import { Settings, SettingGroup, Setting, float_, int_, group, GroupSetting, SettingAttr, IntegerSetting, FloatSetting } from '../config/settings';
import { SettingsUI } from '../config/settingsui';
import { sendCommandAndGetStatus } from '../http/http';
import { currentState } from '../machine/machine';
import { positionChannel } from '../events/eventbus';
import { Numpad, NumpadType } from './numpad';
import { closeModal, pushModal } from '../dialog/modaldlg';
import { modalClass } from '../dialog/dialogStyles';
import { css, cssClass } from './commonStyles';

class ConversationalSettings extends Settings {
    root: SettingGroup;
    onConfigChange?: () => void;

    getGrpVal<T>(group: SettingGroup, name: string, def: T): T {
        return (group.getSetting(name)?.getValue() as T) ?? def;
    }

    constructor() {
        super();
        this.root = new SettingGroup("conversational", 0);

        // Subgroup: Circular Pattern
        // Path convention ensures unique identification
        const circPattern = new SettingGroup("conversational/circular_pattern", 0);
        circPattern.name = "circular_pattern"; // Explicitly set internal name to match Option value

        circPattern.settings.push(float_("cx", 0.0, -1000, 1000).setDisplayName("Center X"));
        circPattern.settings.push(float_("cy", 0.0, -1000, 1000).setDisplayName("Center Y"));
        circPattern.settings.push(float_("dia", 50.0, 0, 1000).setDisplayName("Diameter"));
        circPattern.settings.push(int_("count", 6, 1, 1000).setDisplayName("Hole Count"));
        circPattern.settings.push(float_("start_angle", 0.0, -360, 360).setDisplayName("Start Angle"));
        circPattern.settings.push(float_("angle_span", 360.0, -360, 360).setDisplayName("Angle Span"));

        // Link Child to Parent
        this.root.groups.push(circPattern);
        circPattern.setParent(this.root);

        // Subgroup: Grid Pattern
        const gridPattern = new SettingGroup("conversational/grid_pattern", 0);
        gridPattern.name = "grid_pattern";

        gridPattern.settings.push(float_("sx", 0.0, -1000, 1000).setDisplayName("Start X"));
        gridPattern.settings.push(float_("sy", 0.0, -1000, 1000).setDisplayName("Start Y"));
        gridPattern.settings.push(int_("nx", 3, 1, 1000).setDisplayName("Count X"));
        gridPattern.settings.push(int_("ny", 2, 1, 1000).setDisplayName("Count Y"));
        gridPattern.settings.push(float_("dx", 10.0, -1000, 1000).setDisplayName("Delta X"));
        gridPattern.settings.push(float_("dy", 10.0, -1000, 1000).setDisplayName("Delta Y"));
        gridPattern.settings.push(float_("angle", 0.0, -360, 360).setDisplayName("Angle"));

        this.root.groups.push(gridPattern);
        gridPattern.setParent(this.root);

        // Placeholder Groups for UI Expansion
        const addPlaceholder = (name: string) => {
            const g = new SettingGroup("conversational/" + name, 0);
            g.name = name;
            this.root.groups.push(g);
            g.setParent(this.root);
        };

        addPlaceholder("edge_probing");
        addPlaceholder("midpoint_probing");
        addPlaceholder("hole_center_probing");
        addPlaceholder("rectangular_pocket");
        addPlaceholder("circular_pocket");

        // Operation Selector (GroupSetting)
        // "this" refers to the group containing the setting (root)
        const op = group("this");
        op.setName("operation");
        op.setDisplayName("Operation");

        // Intercept setValue to trigger UI updates when dropdown changes
        const originalSet = op.setValue.bind(op);
        op.setValue = (v: string) => {
            const res = originalSet(v);
            this.onConfigChange?.();
            return res;
        };

        this.root.settings.push(op);
        op.setParent(this.root);

        // Finalize to populate options from the parent's groups
        op.finalize();

        // Default
        op.setValue("circular_pattern");
    }

    protected async loadSettings(): Promise<SettingGroup> {
        return this.root;
    }

    async saveSetting(s: Setting<any, any>): Promise<any> {
        this.onConfigChange?.();
        return Promise.resolve();
    }

    async saveSettings(): Promise<void> {
        return Promise.resolve();
    }
}

class ConversationalUI extends SettingsUI {
    constructor(settings: Settings, id: string) {
        super(settings, id);
    }
}

// Singleton instances
const convSettings = new ConversationalSettings();
const convUI = new ConversationalUI(convSettings, "conv-settings-ui");

let currentHoleIndex = 0;
let lastHoleIndex = -1;
let currentGroup: SettingGroup | undefined; // For position updates

const patternGridClass = cssClass("pattern-grid", css`
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 15px;
    width: 900px;
    margin: auto;
    background: rgba(255, 255, 255, 0.95);
    backdrop-filter: blur(10px);
    padding: 30px;
    border-radius: 20px;
    border: 1px solid rgba(51, 122, 183, 0.3);
    box-shadow: 0 20px 50px rgba(0, 0, 0, 0.3);
    font-family: 'Inter', 'Segoe UI', sans-serif;
`);

const patternTileClass = cssClass("pattern-tile", css`
    background: linear-gradient(135deg, #ffffff 0%, #f6f8fa 100%);
    color: #333;
    padding: 20px;
    border-radius: 12px;
    text-align: center;
    font-weight: 600;
    cursor: pointer;
    border: 1px solid #e1e4e8;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 12px;
    height: 160px;
    font-size: 1rem;
    transition: all 0.2s ease;
    box-shadow: 0 2px 4px rgba(0,0,0,0.05);
    touch-action: manipulation;
`);

const patternActiveTileClass = cssClass("pattern-tile-active", css`
    background: linear-gradient(135deg, #e8f5e9 0%, #c8e6c9 100%);
    border-color: #4CAF50;
    box-shadow: inset 0 2px 4px rgba(0,0,0,0.1);
`);

const patternCancelTileClass = cssClass("pattern-cancel-tile", css`
    background: linear-gradient(135deg, #f8f9fa 0%, #e9ecef 100%);
    border-color: #dee2e6;
`);

const patternHeaderClass = cssClass("pattern-header", css`
    grid-column: span 3;
    background: linear-gradient(90deg, #337AB7 0%, #2e6da4 100%);
    color: white;
    text-align: center;
    padding: 20px;
    border-radius: 12px;
    margin-bottom: 20px;
    font-weight: 800;
    font-size: 1.6rem;
    letter-spacing: 1px;
    box-shadow: 0 4px 10px rgba(51, 122, 183, 0.3);
`);

function getPatternIcon(value: string): string {
    const size = "40";
    const color = "#337AB7";
    switch (value) {
        case "circular_pattern":
            return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" stroke-dasharray="2 2"/><circle cx="12" cy="3" r="2" fill="${color}"/><circle cx="12" cy="21" r="2" fill="${color}"/><circle cx="3" cy="12" r="2" fill="${color}"/><circle cx="21" cy="12" r="2" fill="${color}"/></svg>`;
        case "grid_pattern":
            return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="6" height="6" rx="1" fill="${color}"/><rect x="15" y="3" width="6" height="6" rx="1" fill="${color}"/><rect x="3" y="15" width="6" height="6" rx="1" fill="${color}"/><rect x="15" y="15" width="6" height="6" rx="1" fill="${color}"/></svg>`;
        case "edge_probing":
            return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2"><line x1="4" y1="20" x2="20" y2="20"/><line x1="4" y1="4" x2="4" y2="20"/><circle cx="8" cy="12" r="3" fill="${color}"/><path d="M8 12h8" stroke-dasharray="2 2"/></svg>`;
        case "midpoint_probing":
            return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2"><line x1="4" y1="4" x2="4" y2="20"/><line x1="20" y1="4" x2="20" y2="20"/><circle cx="12" cy="12" r="3" fill="${color}"/></svg>`;
        case "hole_center_probing":
            return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2"><circle cx="12" cy="12" r="8" stroke-dasharray="2 2"/><circle cx="12" cy="12" r="3" fill="${color}"/><path d="M12 2v20M2 12h20"/></svg>`;
        case "rectangular_pocket":
            return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2"><rect x="4" y="6" width="16" height="12" rx="2" stroke-dasharray="2 2"/><path d="M12 12m-2 0a2 2 0 1 0 4 0a2 2 0 1 0 -4 0" fill="${color}"/></svg>`;
        case "circular_pocket":
            return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2"><circle cx="12" cy="12" r="8" stroke-dasharray="4 2"/><circle cx="12" cy="12" r="3" fill="${color}"/></svg>`;
        default:
            return `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="${color}" stroke-width="2"><circle cx="12" cy="12" r="10"/></svg>`;
    }
}

function openPatternSelector(root: SettingGroup, onSelect: () => void) {
    const op = root.getSetting("operation") as GroupSetting;
    const currentVal = op.getSelectedGroup()?.name;
    const options = op.options.filter(o => o.value !== "NONE");

    const tiles = options.map(opt => {
        const isActive = opt.value === currentVal;
        const iconSource = getPatternIcon(opt.value);
        const icon = element('div', '', undefined, iconSource);
        const label = element('div', '', undefined, opt.text.toUpperCase());

        const tile = panel("", isActive ? patternTileClass.plus(patternActiveTileClass) : patternTileClass, [
            icon,
            label
        ]);
        tile.onclick = () => {
            op.setValue(opt.value);
            closeModal();
            onSelect();
        };
        return tile;
    });

    const cancelIcon = `<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="#666" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>`;
    const cancelTile = panel("", patternTileClass.plus(patternCancelTileClass), [
        element('div', '', undefined, cancelIcon),
        element('div', '', undefined, "CANCEL")
    ]);
    cancelTile.onclick = () => closeModal();

    const dialog = panel("", modalClass, [
        panel("", patternGridClass, [
            panel("", patternHeaderClass, "SELECT OPERATION"),
            ...tiles,
            // With 7 options + 1 cancel = 8 items. 
            // Total grid items to align Cancel to bottom right: 3 * N.
            // 7 tiles + cancel = 8. We need 1 spacer to make it 9.
            ...(new Array(3 - ((tiles.length + 1) % 3 || 3)).fill(0).map(() => panel("", cssClass("spacer", css`visibility:hidden;`)))),
            cancelTile
        ])
    ]);

    document.body.appendChild(dialog);
    pushModal(dialog, () => document.body.removeChild(dialog));
}

interface SettingHotspot {
    x: number;
    y: number;
    w: number;
    h: number;
    setting?: Setting<any, any>;
    action?: () => void;
}
let settingHotspots: SettingHotspot[] = [];

function drawSettingLabel(ctx: CanvasRenderingContext2D, x: number, y: number, labelText: string, value: string, setting: Setting<any, any>, width: number = 140) {
    const h = 40;
    const w = width;

    // Map long labels to short codes
    const map: Record<string, string> = {
        "Diam": "D",
        "Holes": "N",
        "Start Angle": "α",
        "Center X": "CX",
        "Center Y": "CY",
        "Start X": "SX",
        "Start Y": "SY",
        "Angle": "A",
        "Count X": "NX",
        "Delta X": "DX",
        "Count Y": "NY",
        "Delta Y": "DY"
    };
    const label = map[labelText] || labelText;

    ctx.save();
    ctx.translate(x, y);

    // Text format: "LABEL = VALUE"
    ctx.fillStyle = '#222';
    ctx.font = 'bold 22px sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'left';
    ctx.fillText(`${label} = ${value}`, 0, h / 2);

    // Hotspot for touch
    settingHotspots.push({ x, y, w, h, setting });
    ctx.restore();
}

export function conversationalPanel() {
    // Ensure settings are "loaded"
    convSettings.load().then(() => { });

    const canvas = element('canvas', 'conv-canvas', undefined) as HTMLCanvasElement;
    canvas.width = 1000;
    canvas.height = 700;
    canvas.style.width = "100%";
    canvas.style.height = "100%";
    canvas.style.objectFit = "contain";
    canvas.style.border = "1px solid #ccc";
    canvas.style.backgroundColor = "#f0f0f0"; // Lighter background
    canvas.style.alignSelf = "center";

    const contentDiv = column('conv-content').build();
    contentDiv.style.height = "100%";
    contentDiv.style.overflowY = "hidden";

    const update = () => {
        contentDiv.innerHTML = "";

        // Cleanup listeners
        canvas.onclick = null;
        convSettings.onConfigChange = undefined;

        // Reset state
        currentHoleIndex = 0;
        lastHoleIndex = -1;

        const layout = column()
            .add("1fr", canvas)
            .build();
        layout.style.height = "100%";

        contentDiv.appendChild(layout);

        // Initial Draw
        drawPattern(canvas, convSettings.root);

        // Click Handler (Dynamic based on selected group)
        canvas.onclick = (e) => {
            const op = convSettings.root.getSetting("operation") as GroupSetting;
            const group = op.getSelectedGroup();

            if (!group) return;

            const rect = canvas.getBoundingClientRect();
            // DOM Scale (if CSS size != attribute size)
            const scaleX_DOM = canvas.width / rect.width;
            const scaleY_DOM = canvas.height / rect.height;
            const clickX_Canv = (e.clientX - rect.left) * scaleX_DOM;
            const clickY_Canv = (e.clientY - rect.top) * scaleY_DOM;

            // --- Hit Test Settings ---
            for (const hs of settingHotspots) {
                if (clickX_Canv >= hs.x && clickX_Canv <= hs.x + hs.w &&
                    clickY_Canv >= hs.y && clickY_Canv <= hs.y + hs.h) {

                    if (hs.action) {
                        hs.action();
                    } else if (hs.setting) {
                        const s = hs.setting;
                        let type = NumpadType.FLOAT;
                        if (s instanceof IntegerSetting) type = NumpadType.INTEGER;

                        new Numpad(type, () => "" + s.getValue(), v => {
                            s.setValue(Number(v));
                            convSettings.saveSetting(s);
                            drawPattern(canvas, convSettings.root);
                        });
                    }
                    return;
                }
            }
        };

        // Re-draw on any change
        convSettings.onConfigChange = () => {
            drawPattern(canvas, convSettings.root);
        };
    };

    // Subscribe to machine position updates
    positionChannel.register(() => {
        // Redraw current active group via root
        drawPattern(canvas, convSettings.root);
    });

    // Defer initial update
    setTimeout(update, 0);

    return column('conversational')
        .overflow("hidden")
        .add("1fr", contentDiv)
        .build();
}

function drawPattern(canvas: HTMLCanvasElement, root: SettingGroup) {
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    // Determine active group
    const op = root.getSetting("operation") as GroupSetting;
    const group = op?.getSelectedGroup();

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    // Background
    ctx.fillStyle = '#f0f0f0';
    ctx.fillRect(0, 0, w, h);

    if (!group || (group.name !== "circular_pattern" && group.name !== "grid_pattern")) {
        ctx.fillStyle = "#888";
        ctx.textAlign = "center";
        ctx.font = "20px sans-serif";
        ctx.fillText("Select a pattern type to begin", w / 2, h / 2);
        return;
        // Even if no group is selected, we still want the icon to be clickable
        // to open the pattern selection modal.
    }

    currentGroup = group;
    settingHotspots = [];

    // --- Draw Pattern Icon (Top Left) ---
    const iconX = 10, iconY = 10;
    const iconS = 40;

    // Draw Grid Icon (3x3 dots for 'Menu')
    const dotSize = 4;
    const spacing = 10;
    ctx.fillStyle = '#555';
    for (let ix = 0; ix < 3; ix++) {
        for (let iy = 0; iy < 3; iy++) {
            ctx.beginPath();
            ctx.arc(iconX + 10 + ix * spacing, iconY + 10 + iy * spacing, dotSize / 2, 0, Math.PI * 2);
            ctx.fill();
        }
    }

    settingHotspots.push({
        x: iconX, y: iconY, w: iconS, h: iconS,
        action: () => {
            openPatternSelector(root, () => drawPattern(canvas, root));
        }
    });

    // --- Visualization Params ---
    const topViewCenterY = h * 0.5;
    const centerX = w / 2;
    const topViewSize = h * 0.8;

    if (group.name === "circular_pattern") {
        const dia = convSettings.getGrpVal(group, "dia", 100);
        const count = convSettings.getGrpVal(group, "count", 6);
        const startAngle = convSettings.getGrpVal(group, "start_angle", 0);
        const angleSpan = convSettings.getGrpVal(group, "angle_span", 360);
        const cx = convSettings.getGrpVal(group, "cx", 0);
        const cy = convSettings.getGrpVal(group, "cy", 0);

        const radius = dia / 2;
        const scale = (topViewSize - 100) / dia;
        const dispR = radius * scale;

        // Draw main circle (Pitch Circle)
        ctx.save();
        ctx.beginPath();
        ctx.arc(centerX, topViewCenterY, dispR, 0, Math.PI * 2);
        ctx.fillStyle = '#f0f0f0';
        ctx.fill();
        ctx.strokeStyle = '#333';
        ctx.lineWidth = 2;
        ctx.setLineDash([5, 5]); // Dotted line
        ctx.stroke();
        ctx.restore();

        // Draw center crosshair
        ctx.beginPath();
        ctx.moveTo(centerX - 10, topViewCenterY); ctx.lineTo(centerX + 10, topViewCenterY);
        ctx.moveTo(centerX, topViewCenterY - 10); ctx.lineTo(centerX, topViewCenterY + 10);
        ctx.strokeStyle = '#333';
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.beginPath(); ctx.arc(centerX, topViewCenterY, 3, 0, 2 * Math.PI); ctx.stroke();

        // Draw holes
        let step = (Math.abs(angleSpan - 360) < 0.01) ? (360 / count) : (count > 1 ? angleSpan / (count - 1) : 0);
        for (let i = 0; i < count; i++) {
            const holeAngle = (startAngle + i * step);
            const angRad = holeAngle * Math.PI / 180;
            const worldHX = cx + radius * Math.cos(angRad);
            const worldHY = cy + radius * Math.sin(angRad);

            const hx = centerX + dispR * Math.cos(angRad);
            const hy = topViewCenterY - dispR * Math.sin(angRad);

            ctx.beginPath();
            ctx.arc(hx, hy, 20, 0, 2 * Math.PI);
            ctx.fillStyle = '#f0f0f0'; // Unified background
            ctx.fill();
            ctx.strokeStyle = '#222';
            ctx.lineWidth = 2;
            ctx.stroke();

            // Number (Drawn outside, further from center)
            const numDist = 35;
            const nx = centerX + (dispR + numDist) * Math.cos(angRad);
            const ny = topViewCenterY - (dispR + numDist) * Math.sin(angRad);

            ctx.fillStyle = '#222';
            ctx.font = 'bold 14px sans-serif';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText((i + 1).toString(), nx, ny);

            // Hotspot for touch
            settingHotspots.push({
                x: hx - 25, y: hy - 25, w: 50, h: 50,
                action: () => {
                    sendCommandAndGetStatus("G90")
                        .then(() => sendCommandAndGetStatus(`G0 X${worldHX.toFixed(4)} Y${worldHY.toFixed(4)}`))
                        .then(() => {
                            currentHoleIndex = (i + 1) % count;
                            drawPattern(canvas, root);
                        });
                }
            });
        }

        // --- Labels Circular ---
        let ly = 10;
        const lx = w - 140; // Closer to top-right corner
        drawSettingLabel(ctx, lx, ly, "Diam", dia.toFixed(3), group.getSetting("dia")!); ly += 45;
        drawSettingLabel(ctx, lx, ly, "Holes", count.toString(), group.getSetting("count")!); ly += 45;
        drawSettingLabel(ctx, lx, ly, "Start Angle", startAngle.toFixed(3), group.getSetting("start_angle")!); ly += 45;
        drawSettingLabel(ctx, lx, ly, "Center X", cx.toFixed(3), group.getSetting("cx")!); ly += 45;
        drawSettingLabel(ctx, lx, ly, "Center Y", cy.toFixed(3), group.getSetting("cy")!);


    } else if (group.name === "grid_pattern") {
        const sx = convSettings.getGrpVal(group, "sx", 0);
        const sy = convSettings.getGrpVal(group, "sy", 0);
        const nx = convSettings.getGrpVal(group, "nx", 3);
        const ny = convSettings.getGrpVal(group, "ny", 2);
        const dx = convSettings.getGrpVal(group, "dx", 20);
        const dy = convSettings.getGrpVal(group, "dy", 20);
        const ang = convSettings.getGrpVal(group, "angle", 0);

        const rad = ang * Math.PI / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);

        // Auto-scale grid to fit
        const gridW = Math.abs((nx - 1) * dx);
        const gridH = Math.abs((ny - 1) * dy);
        const scale = Math.min((w * 0.6) / (gridW || 1), (h * 0.6) / (gridH || 1));

        let idx = 0;
        for (let iy = 0; iy < ny; iy++) {
            for (let ix = 0; ix < nx; ix++) {
                const lx = ix * dx;
                const ly = iy * dy;

                // Rotated local
                const rx = lx * cos - ly * sin;
                const ry = lx * sin + ly * cos;

                // Canvas coords
                const hx = centerX + (rx - (gridW / 2 * cos - gridH / 2 * sin)) * scale;
                const hy = topViewCenterY - (ry - (gridW / 2 * sin + gridH / 2 * cos)) * scale;

                const worldX = sx + rx;
                const worldY = sy + ry;

                ctx.beginPath();
                ctx.arc(hx, hy, 20, 0, 2 * Math.PI);
                ctx.fillStyle = '#f0f0f0';
                ctx.fill();
                ctx.strokeStyle = '#222';
                ctx.lineWidth = 2;
                ctx.stroke();

                // Number (Drawn above/right)
                ctx.fillStyle = '#222';
                ctx.font = 'bold 14px sans-serif';
                ctx.textAlign = 'left';
                ctx.fillText((idx + 1).toString(), hx + 18, hy - 18);

                const holeIdx = idx;
                settingHotspots.push({
                    x: hx - 25, y: hy - 25, w: 50, h: 50,
                    action: () => {
                        sendCommandAndGetStatus("G90")
                            .then(() => sendCommandAndGetStatus(`G0 X${worldX.toFixed(4)} Y${worldY.toFixed(4)}`))
                            .then(() => {
                                currentHoleIndex = (holeIdx + 1) % (nx * ny);
                                drawPattern(canvas, root);
                            });
                    }
                });
                idx++;
            }
        }

        // Labels
        let ly = 10;
        const lx = w - 140; // Closer to top-right corner
        drawSettingLabel(ctx, lx, ly, "Start X", sx.toFixed(3), group.getSetting("sx")!); ly += 45;
        drawSettingLabel(ctx, lx, ly, "Start Y", sy.toFixed(3), group.getSetting("sy")!); ly += 45;
        drawSettingLabel(ctx, lx, ly, "Angle", ang.toFixed(3), group.getSetting("angle")!); ly += 45;
        drawSettingLabel(ctx, lx, ly, "Count X", nx.toString(), group.getSetting("nx")!); ly += 45;
        drawSettingLabel(ctx, lx, ly, "Delta X", dx.toFixed(3), group.getSetting("dx")!); ly += 45;
        drawSettingLabel(ctx, lx, ly, "Count Y", ny.toString(), group.getSetting("ny")!); ly += 45;
        drawSettingLabel(ctx, lx, ly, "Delta Y", dy.toFixed(3), group.getSetting("dy")!);
    }

    // --- Draw Machine Position Crosshair ---
    if (currentState && currentState.wpos) {
        // Determine logical bounds for translation
        // For circular pattern, we center on (cx, cy)
        let worldCX = 0, worldCY = 0, worldScale = 1;
        if (group.name === "circular_pattern") {
            worldCX = convSettings.getGrpVal(group, "cx", 0);
            worldCY = convSettings.getGrpVal(group, "cy", 0);
            const dia = convSettings.getGrpVal(group, "dia", 100);
            worldScale = (topViewSize - 100) / (dia || 1);
        } else if (group.name === "grid_pattern") {
            const nx = convSettings.getGrpVal(group, "nx", 3);
            const ny = convSettings.getGrpVal(group, "ny", 2);
            const dx = convSettings.getGrpVal(group, "dx", 20);
            const dy = convSettings.getGrpVal(group, "dy", 20);
            const gridW = Math.abs((nx - 1) * dx);
            const gridH = Math.abs((ny - 1) * dy);
            worldScale = Math.min((w * 0.6) / (gridW || 1), (h * 0.6) / (gridH || 1));

            // Adjust world center for grid (offset from sx, sy)
            const ang = convSettings.getGrpVal(group, "angle", 0) * Math.PI / 180;
            const cos = Math.cos(ang);
            const sin = Math.sin(ang);
            const midLX = gridW / 2;
            const midLY = gridH / 2;
            worldCX = convSettings.getGrpVal(group, "sx", 0) + (midLX * cos - midLY * sin);
            worldCY = convSettings.getGrpVal(group, "sy", 0) + (midLX * sin + midLY * cos);
        }

        const mx = currentState.wpos[0];
        const my = currentState.wpos[1];

        const mpx = centerX + (mx - worldCX) * worldScale;
        const mpy = topViewCenterY - (my - worldCY) * worldScale;

        ctx.strokeStyle = 'green';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(mpx - 10, mpy);
        ctx.lineTo(mpx + 10, mpy);
        ctx.moveTo(mpx, mpy - 10);
        ctx.lineTo(mpx, mpy + 10);
        ctx.stroke();
        ctx.lineWidth = 1;
    }
}

