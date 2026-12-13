import type {MobileLog, Settings} from "./api";

export function dayStart(date: Date, hour: number): Date {
    const start = new Date(date);
    start.setHours(hour, 0, 0, 0);
    if (start > date) start.setDate(start.getDate() - 1);
    return start;
}
export function nextDay(date: Date): Date {
    const next = new Date(date); next.setDate(next.getDate() + 1); return next;
}
export function dateValue(date: Date): string {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}
export function dateAtHour(value: string, hour: number): Date {
    const [year, month, day] = value.split("-").map(Number);
    return new Date(year, month - 1, day, hour);
}
export function rangeFor(period: string, now: Date, hour: number, customStart: string, customEnd: string) {
    const start = dayStart(now, hour);
    const end = nextDay(start);
    if (period === "Week") start.setDate(start.getDate() - ((start.getDay() + 6) % 7));
    if (period === "Month") start.setDate(1);
    if (period === "Custom") return {startMs: dateAtHour(customStart, hour).getTime(), endMs: nextDay(dateAtHour(customEnd, hour)).getTime()};
    return {startMs: start.getTime(), endMs: end.getTime()};
}
export function colorFor(value: string) {
    let hash = 0; for (const character of value) hash = ((hash << 5) - hash + character.charCodeAt(0)) | 0;
    return `hsl(${Math.abs(hash) % 360} 65% 65%)`;
}
export function duration(seconds: number): string {
    const value = Math.max(0, Math.floor(seconds));
    const h = Math.floor(value / 3600), m = Math.floor(value % 3600 / 60), s = value % 60;
    return h ? `${h}h ${m}m` : m ? `${m}m ${s}s` : `${s}s`;
}
export function logKey(log: Pick<MobileLog, "id" | "device_uuid">): string {
    return `${log.device_uuid ?? "local"}:${log.id}`;
}
export type MergedBlockLog = {key: string; label: string; logs: MobileLog[]; start: number; duration: number};

/** Merges a time block's logs like the desktop: one row per device and exact title, longest first. */
export function mergeBlockLogs(logs: MobileLog[]): MergedBlockLog[] {
    const rows = new Map<string, MergedBlockLog>();
    for (const log of logs) {
        const label = log.app_label || log.app_name;
        const key = JSON.stringify([log.device_uuid ?? null, label]);
        const row = rows.get(key);
        if (row) {
            row.logs.push(log);
            row.duration += log.duration;
            row.start = Math.min(row.start, log.start_timestamp);
        } else {
            rows.set(key, {key, label, logs: [log], start: log.start_timestamp, duration: log.duration});
        }
    }
    const merged = [...rows.values()];
    for (const row of merged) row.logs.sort((a, b) => a.start_timestamp - b.start_timestamp);
    return merged.sort((a, b) => b.duration - a.duration || a.start - b.start);
}
export function clipLog(log: MobileLog, start: number, end: number) {
    const from = Math.max(start, log.start_timestamp);
    const to = Math.min(end, log.end_timestamp ?? log.start_timestamp + log.duration * 1000);
    return {...log, start_timestamp: from, end_timestamp: to, duration: Math.min(log.duration, Math.max(0, (to - from) / 1000))};
}
export type Block = {
    id: string; packageName: string; title: string; start: number; end: number;
    activeSeconds: number; logs: MobileLog[]; deviceUuid?: string | null; deviceName?: string | null;
};
export function calendarBlocks(logs: MobileLog[], start: number, end: number, settings: Settings): Block[] {
    const blocks: Block[] = [];
    for (const log of logs.map(log => clipLog(log, start, end)).filter(log => log.duration >= settings.min_log_duration).sort((a, b) => a.start_timestamp - b.start_timestamp)) {
        const device = log.device_uuid ?? "";
        const last = [...blocks].reverse().find(block => (block.deviceUuid ?? "") === device && block.packageName === log.package_name && log.start_timestamp - block.end <= settings.max_attach_distance * 1000);
        if (last) {
            last.end = Math.max(last.end, log.end_timestamp!); last.activeSeconds += log.duration; last.logs.push(log);
        } else blocks.push({id: logKey(log), packageName: log.package_name, title: log.app_name, start: log.start_timestamp, end: log.end_timestamp!, activeSeconds: log.duration, logs: [log], deviceUuid: log.device_uuid ?? null, deviceName: log.device_name ?? null});
    }
    const merged: Block[] = [];
    for (const block of blocks) {
        const existing = [...merged].reverse().find(previous => (previous.deviceUuid ?? "") === (block.deviceUuid ?? "") && previous.packageName === block.packageName && block.start - previous.end <= settings.lookahead_window * 1000);
        if (existing) { existing.end = Math.max(existing.end, block.end); existing.activeSeconds += block.activeSeconds; existing.logs.push(...block.logs); }
        else merged.push(block);
    }
    return merged.filter(block => block.activeSeconds >= settings.min_timeblock_duration);
}

export const CALENDAR_MIN_BLOCK_HEIGHT_PX = {day: 14, week: 28} as const;

/** Minimum active duration needed for a block to stay readable at the current view density and zoom. */
export function minCalendarBlockSeconds(view: "day" | "week", slotHeightPx: number, configuredMinSeconds: number): number {
    const floor = Math.max(1, configuredMinSeconds);
    const hourHeightPx = Math.max(1, slotHeightPx) * 2;
    const visualMinSeconds = Math.round((CALENDAR_MIN_BLOCK_HEIGHT_PX[view] / hourHeightPx) * 3600);
    return Math.max(floor, visualMinSeconds);
}

/** Hide blocks whose rendered height or active duration falls below the readable threshold for this view. */
export function filterVisibleCalendarBlocks<T extends Pick<Block, "start" | "end" | "activeSeconds">>(blocks: T[], view: "day" | "week", slotHeightPx: number, configuredMinSeconds: number): T[] {
    const minSeconds = minCalendarBlockSeconds(view, slotHeightPx, configuredMinSeconds);
    const hourHeightPx = Math.max(1, slotHeightPx) * 2;
    const minSpanSeconds = Math.round((CALENDAR_MIN_BLOCK_HEIGHT_PX[view] / hourHeightPx) * 3600);
    return blocks.filter(block => block.activeSeconds >= minSeconds && (block.end - block.start) / 1000 >= minSpanSeconds);
}
