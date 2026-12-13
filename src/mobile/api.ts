import {invoke} from "@tauri-apps/api/core";
import {logPerf} from "../perf";
import {requestNotes} from "./perf";

export type Settings = {
    day_start_hour: number; min_app_duration: number; min_log_duration: number;
    max_attach_distance: number; lookahead_window: number; min_timeblock_duration: number;
    notes_enabled: boolean; use_bar_usage_chart: boolean;
};
export type DeviceRole = "logger" | "consumer";
export type SyncLevel = "standard" | "full";

export type MobileCategory = {
    id: number;
    name: string;
    priority: number;
    color: string | null;
    regex_enabled: boolean;
    is_visible: boolean;
    in_stats: boolean;
    parent_id: number | null;
};

export type MobileCategoryRegex = {
    id: number;
    category_id: number;
    pattern: string;
};

export type MobileAppGroup = {
    id: number;
    name: string;
    pattern: string;
};

export type MobileSkippedApp = {
    id: number;
    pattern: string;
};

export type MobileAppRules = {
    unsupportedPatterns?: string[];
    categories: MobileCategory[];
    regexes: MobileCategoryRegex[];
    appGroups: MobileAppGroup[];
    skippedApps: MobileSkippedApp[];
};

export type MobileDevice = {
    role?: DeviceRole | "integration";
    uuid: string;
    name: string;
    is_local: boolean;
    is_tracking: boolean;
    last_sync_id: number;
    in_cal: boolean;
    in_stats: boolean;
    available_on_server: boolean;
    has_local_logs: boolean;
};
export type Timer = {session_id: string; title: string; project_name: string | null; start_time: number};
export type GoogleCalendarEvent = {id: string; title: string; start: string; end: string; allDay: boolean; calendar: string};
export type MobileState = {
    permissions: {usage: boolean; browser: boolean; media: boolean}; settings: Settings;
    googleCalendar?: {allowed: boolean; selected: string[]};
    sync: {server: string | null; role?: DeviceRole; syncLevel?: SyncLevel; registered: boolean; active: boolean; uuid: string | null; name: string; nextSyncSeconds: number | null; readOnly?: boolean; hasLocalChanges?: boolean};
    devices?: MobileDevice[];
    manualEntries: (Timer & {end_time: number; synced: boolean})[];
    timer: Timer | null; timerStatus: string; projects: {name: string; color: string}[];
    version: string; firstLogMs: number | null;
};
export type MobileLog = {
    id: number; package_name: string; app_label: string | null; app_name: string;
    start_timestamp: number; end_timestamp: number | null; duration: number; category: string | null;
    device_uuid?: string | null; device_name?: string | null; is_remote?: boolean;
    [field: string]: string | number | boolean | null | undefined;
};
export type Usage = {total: number; apps: {packageName: string; label: string; seconds: number}[]; days: {date: string; seconds: number}[]};
export type CalendarBlock = {
    id: string; dayStart: number; dayEnd: number; packageName: string; title: string; color: string | null;
    start: number; end: number; activeSeconds: number; deviceUuid?: string | null; deviceName?: string | null;
};
export type CalendarBlocksResponse = {
    blocks: CalendarBlock[]; desktopRules: boolean; unsupportedCount: number; logCount: number;
};
export type CalendarBlockLogsResponse = {
    logs: MobileLog[]; groupNames: Record<string, string>;
};

type Requests = {
    state: [undefined, MobileState];
    "calendar.blocks": [{dayBounds: number[]; deviceUuid?: string}, CalendarBlocksResponse];
    "calendar.blockLogs": [{dayStart: number; dayEnd: number; blockId: string; deviceUuid?: string}, CalendarBlockLogsResponse];
    logs: [{startMs: number; endMs: number; limit?: number; offset?: number; scope?: "calendar" | "logs" | "all"; deviceUuid?: string}, MobileLog[]];
    usage: [{startMs: number; endMs: number; browserOnly?: boolean; scope?: "stats" | "all"; deviceUuid?: string}, Usage];
    import: [undefined, null];
    permission: [{kind: "usage" | "browser" | "media"}, null];
    "calendar.permission": [undefined, null];
    "calendar.sources": [undefined, {key: string; name: string; account: string}[]];
    "calendar.desktopProfile": [undefined, string | null];
    "calendar.select": [{key: string; selected: boolean}, null];
    "calendar.events": [{startMs: number; endMs: number; firstDay: string; endDay: string}, GoogleCalendarEvent[]];
    "settings.save": [Partial<Settings>, null];
    "skipped.list": [undefined, {id: number; pattern: string}[]];
    "skipped.count": [{pattern: string}, number];
    "skipped.add": [{pattern: string}, number];
    "skipped.update": [{id: number; pattern: string}, null];
    "skipped.delete": [{id: number}, null];
    "skipped.clear": [undefined, null];
    "rules.get": [undefined, MobileAppRules];
    "rules.category.create": [{name: string; priority?: number; color?: string | null; parent_id?: number | null; regex_enabled?: boolean; is_visible?: boolean; in_stats?: boolean}, number];
    "rules.category.update": [{id: number; name: string; priority: number; color?: string | null; regex_enabled?: boolean; is_visible?: boolean; in_stats?: boolean}, null];
    "rules.category.delete": [{id: number; cascade?: boolean}, null];
    "rules.regex.create": [{category_id: number; pattern: string}, number];
    "rules.regex.update": [{id: number; category_id: number; pattern: string}, null];
    "rules.regex.delete": [{id: number}, null];
    "rules.group.create": [{name: string; pattern: string}, number];
    "rules.group.update": [{id: number; name: string; pattern: string}, null];
    "rules.group.delete": [{id: number}, null];
    "log.delete": [{id: number; device_uuid?: string | null; is_remote?: boolean}, null];
    "sync.check": [{server: string}, string];
    "sync.setLevel": [{level: SyncLevel}, SyncLevel];
    "sync.change": [undefined, null];
    "sync.register": [{name: string; role: DeviceRole}, string];
    "sync.connectToken": [{token: string}, string];
    "sync.approval": [undefined, string];
    "sync.now": [undefined, string];
    "sync.reupload": [undefined, string];
    "sync.resetLocal": [undefined, string];
    "sync.devices": [undefined, MobileDevice[]];
    "sync.subscribe": [{uuid: string; name?: string}, {downloaded: number}];
    "sync.subscribeAll": [undefined, {subscribed: number; downloaded: number}];
    "sync.unsubscribe": [{uuid: string}, null];
    "device.update": [{uuid: string; in_cal?: boolean; in_stats?: boolean}, null];
    "timer.save": [{title: string; project: string | null}, null];
    "manual.category.create": [{name: string; parent: string | null}, string];
    "timer.stop": [{title: string; project: string | null}, null];
};

/** Calls the native bridge; every round trip is timed as `ui.request.<operation>`. */
export function request<K extends keyof Requests>(operation: K, ...args: Requests[K][0] extends undefined ? [] : [Requests[K][0]]): Promise<Requests[K][1]> {
    const started = performance.now();
    const promise = invoke<Requests[K][1]>("mobile_request", {operation, payload: args[0] ?? {}});
    promise.then(
        result => logPerf(`request.${operation}`, {round_trip: performance.now() - started},
            {...requestNotes(args[0]), ...(Array.isArray(result) ? {rows: result.length} : {})}),
        (error: unknown) => logPerf(`request.${operation}`, {round_trip: performance.now() - started},
            {...requestNotes(args[0]), status: "error", error: String(error).slice(0, 200)}),
    );
    return promise;
}
