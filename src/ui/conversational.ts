import { element, panel } from './ui';
import { column } from './panel';
import { Settings, SettingGroup, Setting, group, GroupSetting, IntegerSetting } from '../config/settings';
import { SettingsUI } from '../config/settingsui';
import { sendCommandAndGetStatus } from '../http/http';
import { currentState } from '../machine/machine';
import { positionChannel } from '../events/eventbus';
import { Numpad, NumpadType } from './numpad';
import { closeModal, pushModal } from '../dialog/modaldlg';
import { modalClass } from '../dialog/dialogStyles';
import { css, cssClass } from './commonStyles';
import { ConvOp, DrawingContext } from './conversational/op';
import { CircularPatternOp } from './conversational/circular';
import { GridPatternOp } from './conversational/grid';

const ops: ConvOp[] = [
    new CircularPatternOp(),
    new GridPatternOp()
];

const opsMap = new Map<string, ConvOp>(ops.map(o => [o.name, o]));

class ConversationalSettings extends Settings {
    root: SettingGroup;
    onConfigChange?: () => void;

    constructor() {
        super();
        this.root = new SettingGroup("conversational", 0);

        for (const op of ops) {
            const subgroup = op.defineSettings();
            this.root.groups.push(subgroup);
            subgroup.setParent(this.root);
        }

        // Operation Selector
        const opSel = group("this");
        opSel.setName("operation");
        opSel.setDisplayName("Operation");

        const originalSet = opSel.setValue.bind(opSel);
        opSel.setValue = (v: string) => {
            const res = originalSet(v);
            this.onConfigChange?.();
            return res;
        };

        this.root.settings.push(opSel);
        opSel.setParent(this.root);
        opSel.finalize();
        opSel.setValue(ops[0].name);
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

const convSettings = new ConversationalSettings();
const convUI = new ConversationalUI(convSettings, "conv-settings-ui");

let currentHoleIndex = 0;
let lastHoleIndex = -1;
let currentGroup: SettingGroup | undefined;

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

function openPatternSelector(root: SettingGroup, onSelect: () => void) {
    const op = root.getSetting("operation") as GroupSetting;
    const currentVal = op.getSelectedGroup()?.name;

    const tiles = ops.map(opDef => {
        const isActive = opDef.name === currentVal;
        const icon = element('div', '', undefined, opDef.icon);
        const label = element('div', '', undefined, opDef.displayName.toUpperCase());

        const tile = panel("", isActive ? patternTileClass.plus(patternActiveTileClass) : patternTileClass, [
            icon,
            label
        ]);
        tile.onclick = () => {
            op.setValue(opDef.name);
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

    const opSel = root.getSetting("operation") as GroupSetting;
    const group = opSel?.getSelectedGroup();
    if (!group) return;

    const opDef = opsMap.get(group.name);
    if (!opDef) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#f0f0f0';
    ctx.fillRect(0, 0, w, h);

    currentGroup = group;
    settingHotspots = [];

    // --- Draw Pattern Icon (Top Left) ---
    const iconX = 10, iconY = 10;
    const iconS = 40;
    const dotSize = 4, spacing = 10;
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
        action: () => openPatternSelector(root, () => drawPattern(canvas, root))
    });

    // --- Visualization Context ---
    const topViewCenterY = h * 0.5;
    const centerX = w / 2;
    const topViewSize = h * 0.8;

    const dc: DrawingContext = {
        ctx, w, h,
        centerX, centerY: topViewCenterY, viewSize: topViewSize,
        getGrpVal: (name, def) => (group.getSetting(name)?.getValue() as any) ?? def,
        drawSettingLabel: (label, val, set) => drawSettingLabel(ctx, w - 140, 0, label, val, set), // Actual positioning handled in op.draw
        addHoleHotspot: (hx, hy, worldX, worldY, idx) => {
            settingHotspots.push({
                x: hx - 25, y: hy - 25, w: 50, h: 50,
                action: () => {
                    sendCommandAndGetStatus("G90")
                        .then(() => sendCommandAndGetStatus(`G0 X${worldX.toFixed(4)} Y${worldY.toFixed(4)}`))
                        .then(() => {
                            currentHoleIndex = (idx + 1) % 100; // Simplified for now
                            drawPattern(canvas, root);
                        });
                }
            });
        }
    };

    // Correctly handle vertical stacking of labels across different operations
    let labelY = 10;
    dc.drawSettingLabel = (label, val, set) => {
        drawSettingLabel(ctx, w - 170, labelY, label, val, set);
        labelY += 45;
    };

    opDef.draw(dc, group);

    // --- Machine Position Crosshair ---
    if (currentState && currentState.wpos) {
        let worldCX = 0, worldCY = 0, worldScale = 1;

        if (group.name === "circular_pattern") {
            const cxVal = group.getSetting("cx")?.getValue();
            const cyVal = group.getSetting("cy")?.getValue();
            const diaVal = group.getSetting("dia")?.getValue();
            worldCX = (typeof cxVal === 'number' ? cxVal : 0);
            worldCY = (typeof cyVal === 'number' ? cyVal : 0);
            const dia = (typeof diaVal === 'number' ? diaVal : 100);
            worldScale = (topViewSize - 100) / (dia || 1);
        } else if (group.name === "grid_pattern") {
            const nxVal = group.getSetting("nx")?.getValue();
            const nyVal = group.getSetting("ny")?.getValue();
            const dxVal = group.getSetting("dx")?.getValue();
            const dyVal = group.getSetting("dy")?.getValue();
            const sxVal = group.getSetting("sx")?.getValue();
            const syVal = group.getSetting("sy")?.getValue();
            const angVal = group.getSetting("angle")?.getValue();

            const nx = (typeof nxVal === 'number' ? nxVal : 3);
            const ny = (typeof nyVal === 'number' ? nyVal : 2);
            const dx = (typeof dxVal === 'number' ? dxVal : 20);
            const dy = (typeof dyVal === 'number' ? dyVal : 20);
            const gridW = Math.abs((nx - 1) * dx);
            const gridH = Math.abs((ny - 1) * dy);
            worldScale = Math.min((w * 0.6) / (gridW || 1), (h * 0.6) / (gridH || 1));
            const ang = ((typeof angVal === 'number' ? angVal : 0)) * Math.PI / 180;
            const cos = Math.cos(ang), sin = Math.sin(ang);
            const midLX = gridW / 2, midLY = gridH / 2;
            worldCX = (typeof sxVal === 'number' ? sxVal : 0) + (midLX * cos - midLY * sin);
            worldCY = (typeof syVal === 'number' ? syVal : 0) + (midLX * sin + midLY * cos);
        }

        const mx = currentState.wpos[0], my = currentState.wpos[1];
        const mpx = centerX + (mx - worldCX) * worldScale;
        const mpy = topViewCenterY - (my - worldCY) * worldScale;

        ctx.strokeStyle = 'green';
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(mpx - 10, mpy); ctx.lineTo(mpx + 10, mpy);
        ctx.moveTo(mpx, mpy - 10); ctx.lineTo(mpx, mpy + 10);
        ctx.stroke();
    }
}

