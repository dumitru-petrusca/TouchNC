import { SettingGroup } from '../../config/settings';

export interface DrawingContext {
    ctx: CanvasRenderingContext2D;
    w: number;
    h: number;
    centerX: number;
    centerY: number;
    viewSize: number;
    drawSettingLabel: (labelText: string, value: string, setting: any) => void;
    addHoleHotspot: (x: number, y: number, wx: number, wy: number, index: number) => void;
    getGrpVal: <T>(name: string, def: T) => T;
}

export interface ConvOp {
    name: string;
    displayName: string;
    icon: string; // SVG Source
    defineSettings(): SettingGroup;
    draw(dc: DrawingContext, group: SettingGroup): void;
}
