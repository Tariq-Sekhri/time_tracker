import {roundDurations} from "./roundDurations";
import {defaultAfkSettings, evaluateAfk, type AfkSettings, type AfkInterval, type Observation} from "../../src/afk/model";
import {afkSpans,subtractAfk} from "../../src/afk/intervals";
import {
    DEMO_DEFAULT_CATEGORIES,
    DEMO_DEFAULT_CAT_REGEX,
    DEMO_DEFAULT_SKIPPED_REGEXES,
} from "./defaultSeedData";
import {
    DemoInvokeError,
    pickCategoryRegexRow,
    pickCategoryRow,
    pickNewCategory,
    pickNewCategoryRegex,
    pickNumber,
    pickPayload,
    pickString,
    validateRegexPattern,
} from "./invokeArgs";
import {
    buildTimeBlocksFromLogs,
    logsForCategoryInRange,
    logsOverlappingBlock,
    timeBlockDetailLogs,
    type DemoLog,
    type DemoTimeBlock,
} from "./timeBlockEngine";
import {
    realisticBrowserNonVideo,
    realisticCodingWindow,
    realisticDiscordLine,
    realisticGameWindow,
    realisticLearningTitle,
    realisticMeetTitle,
    realisticMusicTitle,
    realisticReadingTitle,
    realisticSlackLine,
    realisticWatchingPair,
    realisticYoutubeTab,
    realisticZoomTitle,
} from "./realisticAppTitles";
import type {Device} from "../../src/api/sync";
import {emit} from "./event";

type RawLog = DemoLog & {device_uuid?: string};
export const DEMO_SERVER_IP = "https://demo-sync.invalid (simulated server)";
const LOCAL_DEVICE_UUID = "demo-desktop";
let devices: Device[] = [];
const serverLogs = new Map<string, RawLog[]>();
let nextSyncAt = Date.now() + 60000;

function deviceByUuid(uuid: string): Device {
    const device = devices.find((row) => row.uuid === uuid);
    if (!device) throw new Error("Demo device not found");
    return device;
}

function importDeviceLogs(uuid?: string | null): number {
    let count = 0;
    for (const device of devices) {
        if (!("Remote" in device.state) || !device.state.Remote.is_tracking || (uuid && device.uuid !== uuid)) continue;
        const existing = new Set(rawLogs.map((row) => row.id));
        const added = (serverLogs.get(device.uuid) ?? []).filter((row) => row.id > device.last_sync_id && !existing.has(row.id));
        rawLogs.push(...added.map((row) => ({...row})));
        device.has_local_logs = rawLogs.some((row) => row.device_uuid === device.uuid);
        device.last_sync_id = Math.max(0, ...(serverLogs.get(device.uuid) ?? []).map((row) => row.id));
        count += added.length;
    }
    return count;
}

function seedDevices(nextId: number) {
    devices = [
        {uuid: LOCAL_DEVICE_UUID, name: "Demo desktop", state: {Local: {token: "demo-only-token"}}, last_sync_id: nextId - 1, is_active: true, in_cal: true, in_stats: true, available_on_server: true, has_local_logs: true},
        ...["laptop", "phone", "tablet"].map((kind): Device => ({uuid: `demo-${kind}`, name: `Demo ${kind}`, state: {Remote: {is_tracking: kind !== "tablet"}}, last_sync_id: 0, is_active: true, in_cal: true, in_stats: true, available_on_server: true, has_local_logs: false})),
    ];
    const dayStart = getLocalDayStartSec(Math.floor(Date.now() / 1000));
    const apps = [["Visual Studio Code", "Google Chrome"], ["YouTube", "Discord"], ["Google Chrome", "Spotify"]];
    for (const [index, device] of devices.slice(1).entries()) {
        const rows: RawLog[] = [];
        for (let daysAgo = 1; daysAgo <= 14; daysAgo++) {
            for (let slot = 0; slot < 2; slot++) rows.push({id: nextId++, device_uuid: device.uuid, app: apps[index][slot], timestamp: dayStart - daysAgo * 86400 + (9 + index * 3 + slot) * 3600, duration: 1800});
        }
        serverLogs.set(device.uuid, rows);
    }
    importDeviceLogs();
    if (typeof window !== "undefined") {
        window.setInterval(() => {
            const seconds = Math.max(0, Math.ceil((nextSyncAt - Date.now()) / 1000));
            if (seconds === 0) {
                nextSyncAt = Date.now() + 60000;
                void invoke("sync_now");
            } else void emit("count_down_to_sync", seconds);
        }, 1000);
    }
}

function logsForDevices(uuids?: string[] | null, source=rawLogs): RawLog[] {
    if (uuids == null) return source;
    const allowed = new Set(uuids);
    return source.filter((row) => allowed.has(row.device_uuid ?? LOCAL_DEVICE_UUID));
}
type TimeBlockRow = DemoTimeBlock;

type CategoryRow = {
    id: number;
    name: string;
    priority: number;
    color: string | null;
    regex_enabled: boolean;
    is_visible: boolean;
    in_stats: boolean;
    is_collapsed: boolean;
    parent_id: number | null;
};

type SettingRow = {
    key: string;
    val: number;
    is_locked: boolean;
    default_val: number;
    min_val: number | null;
    max_val: number | null;
};

type RegexRow = {
    id: number;
    cat_id: number;
    regex: string;
};

type AppGroupRow = {
    id: number;
    name: string;
    regex: string;
};

type SkippedRow = {
    id: number;
    regex: string;
};

type GoogleCal = {
    id: number;
    google_calendar_id: string;
    name: string;
    color: string;
    account_email: string;
    is_visible: boolean;
    in_stats: boolean;
};

type GoogleEv = {
    calendar_id: number;
    event_id: string;
    title: string;
    start: number;
    end: number;
    description?: string;
    location?: string;
};

type ManualTimeBlock = {
    id: number;
    title: string;
    notes: string | null;
    project_id?: number | null;
    start_time: number;
    end_time: number;
    created_at: number;
    updated_at: number;
};

type RunningManualTimer = {
    title: string;
    notes: string | null;
    project_id?: number | null;
    start_time: number;
    end_time: number | null;
};

type DemoGoogleCalendarCatalogRow = {
    google_calendar_id: string;
    name: string;
    color: string;
    access_role: string;
};

const DEMO_GOOGLE_CALENDAR_CATALOG: DemoGoogleCalendarCatalogRow[] = [
    {
        google_calendar_id: "cal_family_time",
        name: "Family time",
        color: "#0B8043",
        access_role: "owner",
    },
    {
        google_calendar_id: "cal_friends",
        name: "Friends",
        color: "#7986CB",
        access_role: "writer",
    },
    {
        google_calendar_id: "cal_sleep",
        name: "Sleep",
        color: "#673AB7",
        access_role: "reader",
    },
    {
        google_calendar_id: "cal_work",
        name: "Work",
        color: "#039BE5",
        access_role: "owner",
    },
    {
        google_calendar_id: "cal_holidays",
        name: "Holidays",
        color: "#F4511E",
        access_role: "reader",
    },
];

const DEMO_TIME_BLOCKS_WEEKS_BACK = 9;
const DEMO_TIME_BLOCKS_WEEKS_FORWARD = 0;

const DEMO_APP_METADATA_DEFAULTS: Record<string, string> = {
    "time-tracker:include-google-in-stats": "1",
    "time-tracker:detailed-stats:trend-prefs": JSON.stringify({ showTotalLine: false }),
};

const DEMO_CLIENT_ID = "123456789-demo.apps.googleusercontent.com";
const DEMO_CLIENT_SECRET = "GOCSPX-abcdefghijklmnopqrstuvwxyz";

let seeded = false;
let tracking = true;
let calendarPrefsJson: string | null = null;
let appMetadata: Record<string, string> = {};
let googleLoggedIn = true;
let nextCatId = 100;
let nextRegexId = 100;
let nextAppGroupId = 1;
let nextSkipId = 100;
let nextGCalId = 100;
let nextEventSeq = 1;
let nextManualTimeBlockId = 1;

let categories: CategoryRow[] = [];
let catRegex: RegexRow[] = [];
let appGroups: AppGroupRow[] = [];
let rawLogs: RawLog[] = [];
let skippedApps: SkippedRow[] = [];
let googleCalendars: GoogleCal[] = [];
let googleEvents: GoogleEv[] = [];
let manualTimeBlocks: ManualTimeBlock[] = [];
let runningManualTimer: RunningManualTimer | null = null;
function demoManualCategories() {
    const palette = ["#0ea5e9", "#a78bfa", "#34d399", "#fbbf24", "#fb7185", "#22d3ee"];
    return [{id: null, name: "Uncategorized", color: appMetadata["manual_category_color:none"] ?? palette[0], parent_id: null as number | null, priority: 0},
        ...manualProjects.map((project) => ({...project, color: appMetadata[`manual_category_color:${project.id}`]
            ?? (project.parent_id != null ? appMetadata[`manual_category_color:${project.parent_id}`] : undefined)
            ?? palette[(project.parent_id ?? project.id) % palette.length]}))];
}

let manualProjects: Array<{id: number; name: string; parent_id: number | null; priority: number}> = [];
let manualRules: Array<{id: number; manual_project_id: number; regex: string}> = [];
let nextManualProjectId = 1;
let notesState = {enabled: false, text: ""};
let syncLevel: "standard" | "full" = "standard";

let oauthClientId = DEMO_CLIENT_ID;
let oauthClientSecret = DEMO_CLIENT_SECRET;

const defaultSkipped: SkippedRow[] = DEMO_DEFAULT_SKIPPED_REGEXES.map((regex, i) => ({
    id: i + 1,
    regex,
}));

const DEMO_CALENDAR_START_HOUR = 6;

const DEMO_DEFAULT_SETTINGS: SettingRow[] = [
    { key: "calendarStartHour", val: 6, is_locked: false, default_val: 6, min_val: 0, max_val: 23 },
    { key: "calendarHeight", val: 100, is_locked: false, default_val: 100, min_val: 50, max_val: 200 },
    { key: "rightSidebarWidth", val: 480, is_locked: false, default_val: 480, min_val: 280, max_val: 800 },
    { key: "minLogDuration", val: 1, is_locked: false, default_val: 1, min_val: 1, max_val: null },
    { key: "maxAttachDistance", val: 400, is_locked: false, default_val: 400, min_val: 0, max_val: null },
    { key: "lookaheadWindow", val: 500, is_locked: false, default_val: 500, min_val: 0, max_val: null },
    { key: "minDuration", val: 300, is_locked: false, default_val: 300, min_val: 1, max_val: null },
    { key: "uiMinAppDuration", val: 30, is_locked: false, default_val: 30, min_val: 1, max_val: null },
    { key: "categorySidebarCount", val: 5, is_locked: false, default_val: 5, min_val: 1, max_val: 30 },
];

let settings: SettingRow[] = [];

function toDemoCategory(c: {
    id: number;
    name: string;
    priority: number;
    color: string | null;
    parent_id?: number | null;
}): CategoryRow {
    return {
        ...c,
        regex_enabled: true,
        is_visible: true,
        in_stats: true,
        is_collapsed: false,
        parent_id: c.parent_id ?? null,
    };
}

function demoPatternMatches(pattern: string, text: string): boolean {
    const insensitive = pattern.startsWith("(?i)");
    return new RegExp(insensitive ? pattern.slice(4) : pattern, insensitive ? "i" : undefined).test(text);
}

/** Same order as the app: a subcategory runs in its parent's slot, ahead of the parent's own rules. */
function ruleOrder<R>(rules: R[], target: (rule: R) => {priority?: number; parent_id?: number | null} | undefined, parentOf: (id: number) => {priority?: number} | undefined): R[] {
    const key = (rule: R) => {
        const own = target(rule);
        const parent = own?.parent_id == null ? undefined : parentOf(own.parent_id);
        return parent ? [parent.priority ?? 0, 1, own?.priority ?? 0] : [own?.priority ?? 0, 0, 0];
    };
    return [...rules].sort((left, right) => {
        const [a, b] = [key(left), key(right)];
        return b[0] - a[0] || b[1] - a[1] || b[2] - a[2];
    });
}

function demoManualProjectForTitle(title: string): number | null {
    const byId = (id: number | null) => manualProjects.find((project) => project.id === id);
    return ruleOrder(manualRules, (rule) => byId(rule.manual_project_id), byId)
        .find((rule) => demoPatternMatches(rule.regex, title))?.manual_project_id ?? null;
}

function isCatchAllRule(row: {cat_id: number; regex: string} | undefined): boolean {
    const cat = row ? categories.find((c) => c.id === row.cat_id) : undefined;
    return cat?.name === "Miscellaneous" && cat.parent_id == null && row?.regex === ".*";
}

function getDemoCalendarStartHour(): number {
    return settings.find((s) => s.key === "calendarStartHour")?.val ?? DEMO_CALENDAR_START_HOUR;
}

function resolveWeekBounds(args: Record<string, unknown>): { week_start: number; week_end: number } {
    const weekAnchor = Number((args as { weekAnchor?: number }).weekAnchor);
    if (Number.isFinite(weekAnchor) && weekAnchor > 0) {
        return getWeekRangeSeconds(new Date(weekAnchor * 1000), getDemoCalendarStartHour());
    }
    const weekStart = Number(
        (args as { weekStart?: number; week_start?: number }).weekStart ??
            (args as { week_start?: number }).week_start
    );
    const weekEnd = Number(
        (args as { weekEnd?: number; week_end?: number }).weekEnd ??
            (args as { week_end?: number }).week_end
    );
    if (Number.isFinite(weekStart) && Number.isFinite(weekEnd) && weekEnd > weekStart) {
        return { week_start: weekStart, week_end: weekEnd };
    }
    return getWeekRangeSeconds(new Date(), getDemoCalendarStartHour());
}

function getWeekRangeSeconds(
    date: Date,
    calendarStartHour: number
): { week_start: number; week_end: number } {
    const h = Number.isFinite(calendarStartHour)
        ? Math.min(23, Math.max(0, Math.floor(calendarStartHour)))
        : DEMO_CALENDAR_START_HOUR;
    const y = date.getFullYear();
    const m = date.getMonth();
    const day = date.getDate();
    const dow = date.getDay();
    const offsetToMonday = dow === 0 ? -6 : 1 - dow;
    const mondayCal = new Date(y, m, day + offsetToMonday, 0, 0, 0, 0);
    const weekStart = new Date(mondayCal);
    weekStart.setHours(h, 0, 0, 0);
    const weekEndExclusive = new Date(weekStart);
    weekEndExclusive.setDate(weekEndExclusive.getDate() + 7);
    const week_end = Math.floor(weekEndExclusive.getTime() / 1000) - 1;
    return {
        week_start: Math.floor(weekStart.getTime() / 1000),
        week_end,
    };
}

function getLocalDayStartSec(timestampSec: number): number {
    const d = new Date(timestampSec * 1000);
    d.setHours(0, 0, 0, 0);
    return Math.floor(d.getTime() / 1000);
}

function mondayBasedDayIndex(timestampSec: number): number {
    const d = new Date(timestampSec * 1000);
    const js = d.getDay();
    return js === 0 ? 6 : js - 1;
}

function getHourLocal(timestampSec: number): number {
    return new Date(timestampSec * 1000).getHours();
}

function randInt(min: number, max: number): number {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function jitter(base: number, spread: number): number {
    return Math.max(60, base + randInt(-spread, spread));
}

function getTimeBlockSettings() {
    const val = (key: string, fallback: number) =>
        settings.find((s) => s.key === key)?.val ?? fallback;
    return {
        minLogDuration: Math.max(1, val("minLogDuration", 1)),
        maxAttachDistance: Math.max(0, val("maxAttachDistance", 400)),
        lookaheadWindow: Math.max(0, val("lookaheadWindow", 500)),
        minDuration: Math.max(1, val("minDuration", 300)),
    };
}

function sumApps(tb: TimeBlockRow): number {
    return tb.apps.reduce((s, a) => s + a.total_duration, 0);
}

function overlapSec(block: TimeBlockRow, rangeStart: number, rangeEnd: number): number {
    const s = Math.max(block.start_time, rangeStart);
    const e = Math.min(block.end_time, rangeEnd);
    return Math.max(0, e - s);
}

function isAppSkippedByRules(appName: string): boolean {
    for (const s of skippedApps) {
        try {
            if (new RegExp(s.regex).test(appName)) return true;
        } catch {
            /* invalid regex */
        }
    }
    return false;
}

function blocksInRangeEffective(ws: number, we: number, deviceUuids?: string[] | null, source=rawLogs): TimeBlockRow[] {
    return buildTimeBlocksFromLogs(
        logsForDevices(deviceUuids, source),
        ws,
        we,
        categories,
        catRegex,
        skippedApps,
        getTimeBlockSettings()
    );
}

function activeRawLogs(source=rawLogs): RawLog[] {
    return source.filter((r) => !isAppSkippedByRules(r.app));
}

function seed() {
    if (seeded) return;
    seeded = true;

    const day = 86400;
    const week = 7 * day;
    const h = DEMO_CALENDAR_START_HOUR;

    settings = DEMO_DEFAULT_SETTINGS.map((s) => ({ ...s }));
    manualTimeBlocks = [];
    runningManualTimer = null;
    manualProjects = [];
    manualRules = [];
    nextManualProjectId = 1;
    notesState = {enabled: false, text: ""};
    syncLevel = "standard";
    nextManualTimeBlockId = 1;
    appMetadata = { ...DEMO_APP_METADATA_DEFAULTS };
    categories = DEMO_DEFAULT_CATEGORIES.map((c) => toDemoCategory({ ...c }));
    catRegex = DEMO_DEFAULT_CAT_REGEX.map((r) => ({ ...r }));
    appGroups = [];
    nextAppGroupId = 1;
    nextCatId = Math.max(0, ...categories.map((c) => c.id)) + 1;
    nextRegexId = Math.max(0, ...catRegex.map((r) => r.id)) + 1;

    skippedApps = defaultSkipped.map((s) => ({ ...s }));

    let lid = 1;
    const raws: RawLog[] = [];

    const snapApps = (span: number, apps: [string, number][]): [string, number][] => {
        const sum = apps.reduce((a, [, d]) => a + d, 0);
        if (sum <= 0) {
            const each = Math.max(60, Math.floor(span / Math.max(1, apps.length)));
            return apps.map(([a]) => [a, each]);
        }
        const k = span / sum;
        return apps.map(([a, d]) => [a, Math.max(60, Math.floor(d * k))] as [string, number]);
    };

    const pushSessionLogs = (start: number, end: number, apps: [string, number][]) => {
        const span = end - start;
        if (span < 60) return;
        const scaled = snapApps(span, apps);
        let cursor = start;
        for (const [app, dur] of scaled) {
            let left = dur;
            while (left > 0 && cursor < end) {
                const chunk =
                    left <= 90
                        ? left
                        : randInt(12, Math.min(left, randInt(0, 1) === 0 ? 240 : 720));
                const piece = Math.min(chunk, left, end - cursor);
                if (piece < 1) break;
                raws.push({ id: lid++, app, timestamp: cursor, duration: piece });
                cursor += piece;
                left -= piece;
                if (left > 0 && randInt(0, 4) === 0) {
                    cursor += randInt(0, 3);
                }
            }
            if (randInt(0, 2) === 0) {
                cursor += randInt(0, 4);
            }
        }
    };

    const nowSec = Math.floor(Date.now() / 1000);

    const regexTitle = (regex: string) => {
        if (regex.startsWith("^Rocket")) return "Rocket League (64-bit, DX11, Cooked)";
        return regex;
    };

    const codingAppPool = DEMO_DEFAULT_CAT_REGEX.filter((r) => r.cat_id === 6).map((r) =>
        regexTitle(r.regex)
    );
    const gamingAppPool = DEMO_DEFAULT_CAT_REGEX.filter((r) => r.cat_id === 7).map((r) =>
        regexTitle(r.regex)
    );

    const pickCodingPair = (): [string, string] => {
        if (codingAppPool.length === 0) return ["Cursor", "Visual Studio Code"];
        const a = codingAppPool[randInt(0, codingAppPool.length - 1)];
        let b = codingAppPool[randInt(0, codingAppPool.length - 1)];
        for (let k = 0; k < 50 && b === a && codingAppPool.length > 1; k++) {
            b = codingAppPool[randInt(0, codingAppPool.length - 1)];
        }
        return [a, b];
    };

    const pickTwoGames = (): [string, string] => {
        if (gamingAppPool.length === 0) return ["Steam", "Minecraft"];
        if (gamingAppPool.length === 1) {
            const g = gamingAppPool[0];
            return [g, g];
        }
        const i = randInt(0, gamingAppPool.length - 1);
        let j = randInt(0, gamingAppPool.length - 1);
        for (let k = 0; k < 50 && j === i; k++) {
            j = randInt(0, gamingAppPool.length - 1);
        }
        if (j === i) j = (i + 1) % gamingAppPool.length;
        return [gamingAppPool[i], gamingAppPool[j]];
    };

    const makeDayBounds = (anchorUnix: number) => {
        const mid = getLocalDayStartSec(anchorUnix);
        const dayWake = mid + 7 * 3600 + randInt(-3600, 3600);
        const daySleep = mid + day + 1 * 3600 + randInt(-3600, 3600);
        return { mid, dayWake, daySleep };
    };

    const boundsByAnchor = new Map<
        number,
        { mid: number; dayWake: number; daySleep: number }
    >();

    const dayBoundsAt = (anchorUnix: number) => {
        let b = boundsByAnchor.get(anchorUnix);
        if (!b) {
            b = makeDayBounds(anchorUnix);
            boundsByAnchor.set(anchorUnix, b);
        }
        return b;
    };

    const mkAwake = (
        dayWake: number,
        daySleep: number,
        _category: string,
        start: number,
        end: number,
        apps: [string, number][]
    ) => {
        let s = Math.max(start, dayWake);
        let e = Math.min(end, daySleep);
        e = Math.min(e, nowSec);
        if (s >= nowSec) return;
        if (e <= s) return;
        pushSessionLogs(s, e, apps);
    };

    const ref = new Date();
    const { week_start: anchorWeekStart } = getWeekRangeSeconds(ref, h);

    googleEvents = [];

    const familySlots = [
        { d: 0, startMin: 17 * 60, durMin: 45 },
        { d: 2, startMin: 12 * 60 + 30, durMin: 50 },
        { d: 4, startMin: 18 * 60 + 15, durMin: 40 },
    ];
    const friendsSlots = [
        { d: 1, startMin: 17 * 60 + 45, durMin: 40 },
        { d: 5, startMin: 14 * 60 + 30, durMin: 75 },
    ];
    const familyTitles = ["Family dinner", "Lunch with family", "Family outing"];
    const friendsTitles = ["Coffee with friends", "Hangout", "Movie night"];

    for (let w = -2; w <= 2; w++) {
        const ws = anchorWeekStart + w * week;
        const { week_end: we } = getWeekRangeSeconds(new Date(ws * 1000), h);
        boundsByAnchor.clear();

        const pushEv = (e: GoogleEv) => {
            if (e.start >= nowSec) return;
            const end = Math.min(e.end, nowSec);
            if (end <= e.start + 60) return;
            googleEvents.push({ ...e, end });
        };

        for (let fi = 0; fi < familySlots.length; fi++) {
            const sl = familySlots[fi];
            const anchor = ws + sl.d * day;
            const { mid, dayWake, daySleep } = dayBoundsAt(anchor);
            let t0 = mid + sl.startMin * 60 + randInt(-420, 420);
            t0 = Math.min(Math.max(t0, dayWake), daySleep - 120);
            const t1 = Math.min(t0 + sl.durMin * 60 + randInt(-90, 90), daySleep);
            if (t1 > t0 + 60) {
                pushEv({
                    calendar_id: 1,
                    event_id: `w${w}_fam_${fi}`,
                    title: familyTitles[fi % familyTitles.length],
                    start: t0,
                    end: t1,
                });
            }
        }
        for (let fr = 0; fr < friendsSlots.length; fr++) {
            const sl = friendsSlots[fr];
            const anchor = ws + sl.d * day;
            const { mid, dayWake, daySleep } = dayBoundsAt(anchor);
            let t0 = mid + sl.startMin * 60 + randInt(-420, 420);
            t0 = Math.min(Math.max(t0, dayWake), daySleep - 120);
            const t1 = Math.min(t0 + sl.durMin * 60 + randInt(-90, 90), daySleep);
            if (t1 > t0 + 60) {
                pushEv({
                    calendar_id: 2,
                    event_id: `w${w}_fr_${fr}`,
                    title: friendsTitles[fr % friendsTitles.length],
                    start: t0,
                    end: t1,
                });
            }
        }

        for (let d = 0; d < 7; d++) {
            const anchor = ws + d * day;
            const mid = getLocalDayStartSec(anchor);
            const sj = randInt(-3600, 3600);
            const wj = randInt(-3600, 3600);
            let sleepStart = mid + day + 1 * 3600 + sj;
            let sleepEnd = mid + day + 7 * 3600 + wj;
            if (sleepEnd < sleepStart + 3 * 3600) {
                sleepEnd = sleepStart + 5 * 3600;
            }
            if (sleepEnd <= we + 1) {
                pushEv({
                    calendar_id: 3,
                    event_id: `w${w}_d${d}_sleep`,
                    title: "Sleep",
                    start: sleepStart,
                    end: sleepEnd,
                });
            }
        }
    }

    for (let w = -DEMO_TIME_BLOCKS_WEEKS_BACK; w <= DEMO_TIME_BLOCKS_WEEKS_FORWARD; w++) {
        const ws = anchorWeekStart + w * week;
        boundsByAnchor.clear();

        for (let d = 0; d < 7; d++) {
            const anchor = ws + d * day;
            const { dayWake, daySleep } = dayBoundsAt(anchor);
            const isWeekend = d >= 5;

            const preSleepBuf = randInt(14 * 60, 38 * 60);
            const tailEnd = daySleep - preSleepBuf;
            const watchDurSec = randInt(3600, 3 * 3600);
            const preWatchBuf = randInt(22 * 60, 58 * 60);
            let watchEnd = tailEnd;
            let watchStart = watchEnd - watchDurSec;
            let dayPartEnd = watchStart - preWatchBuf;

            if (dayPartEnd < dayWake + 3 * 3600) {
                dayPartEnd = dayWake + Math.floor((tailEnd - dayWake) * 0.45);
                watchStart = dayPartEnd + preWatchBuf;
                watchEnd = Math.min(tailEnd, watchStart + Math.min(watchDurSec, tailEnd - watchStart));
            }

            const gameDurSec = jitter(randInt(3600, 10080), 520);
            let gameEnd = dayPartEnd - randInt(10 * 60, 28 * 60);
            let gameStart = gameEnd - gameDurSec;
            const minGameStart = dayWake + randInt(7, 10) * 3600;
            if (gameStart < minGameStart) {
                gameStart = minGameStart;
                gameEnd = Math.min(gameStart + gameDurSec, dayPartEnd - 8 * 60);
            }
            if (gameEnd - gameStart < 2400) {
                gameEnd = Math.min(gameStart + 5400, dayPartEnd - 5 * 60);
            }
            if (gameEnd > dayPartEnd - 60) {
                gameEnd = dayPartEnd - 60;
            }
            if (gameStart >= gameEnd - 600) {
                gameStart = Math.max(dayWake + 6 * 3600, gameEnd - 7200);
            }

            let fillEnd = gameStart - randInt(20 * 60, 55 * 60);
            if (fillEnd < dayWake + 45 * 60) {
                fillEnd = dayWake + 45 * 60;
            }
            if (fillEnd >= gameStart - 120) {
                fillEnd = Math.max(dayWake + 30 * 60, gameStart - 25 * 60);
            }

            let cursor = dayWake + randInt(0, 22 * 60);

            const placeFill = (dur0: number, category: string, apps: [string, number][]) => {
                if (cursor >= nowSec) return false;
                let dur = dur0;
                if (cursor + dur > fillEnd) {
                    dur = fillEnd - cursor;
                }
                if (dur < 900) return false;
                const e = cursor + dur;
                const span = dur;
                const scaled = snapApps(
                    span,
                    apps.map(([a, t]) => [a, t > 0 ? t : dur] as [string, number])
                );
                mkAwake(dayWake, daySleep, category, cursor, e, scaled);
                cursor = e;
                return true;
            };

            const placeCodingBig = () => {
                const dur = jitter(randInt(9000, 19800), 900);
                const [ta, tb] = pickCodingPair();
                const c1 = Math.max(600, Math.floor(dur * (0.34 + Math.random() * 0.28)));
                return placeFill(dur, "Coding", [
                    [realisticCodingWindow(randInt, ta), c1],
                    [realisticCodingWindow(randInt, tb), Math.max(600, dur - c1)],
                ]);
            };

            const placeBrowseBig = () => {
                const dur = jitter(randInt(5400, 14400), 720);
                const b1 = Math.max(400, Math.floor(dur * (0.4 + Math.random() * 0.22)));
                return placeFill(dur, "Browsing", [
                    [realisticYoutubeTab(randInt), b1],
                    [realisticBrowserNonVideo(randInt), dur - b1],
                ]);
            };

            const placeMeetBig = () => {
                const dur = jitter(randInt(4500, 10800), 600);
                const m = randInt(0, 2);
                const line =
                    m === 0
                        ? realisticMeetTitle(randInt)
                        : m === 1
                          ? realisticZoomTitle(randInt)
                          : realisticSlackLine(randInt);
                return placeFill(dur, "Social", [[line, dur]]);
            };

            const placeLearningBig = () => {
                const dur = jitter(randInt(7200, 16200), 800);
                return placeFill(dur, "Reading", [[realisticLearningTitle(randInt), dur]]);
            };

            const placeDiscordBig = () => {
                const dur = jitter(randInt(3600, 9000), 500);
                return placeFill(dur, "Social", [[realisticDiscordLine(randInt), dur]]);
            };

            const placeReadingBig = () => {
                const dur = jitter(randInt(3600, 10800), 550);
                return placeFill(dur, "Reading", [[realisticReadingTitle(randInt), dur]]);
            };

            const placeMusicBig = () => {
                const dur = jitter(randInt(3600, 9900), 500);
                return placeFill(dur, "Music", [[realisticMusicTitle(randInt), dur]]);
            };

            const placeSocialSplitBig = () => {
                const dur = jitter(randInt(5400, 11700), 650);
                const s1 = Math.max(500, Math.floor(dur * (0.48 + Math.random() * 0.12)));
                return placeFill(dur, "Social", [
                    [realisticDiscordLine(randInt), s1],
                    [realisticSlackLine(randInt), dur - s1],
                ]);
            };

            const runKind = (kind: string) => {
                if (kind === "coding") return placeCodingBig();
                if (kind === "browse") return placeBrowseBig();
                if (kind === "meet") return placeMeetBig();
                if (kind === "learning") return placeLearningBig();
                if (kind === "social") return placeDiscordBig();
                if (kind === "reading") return placeReadingBig();
                if (kind === "music") return placeMusicBig();
                if (kind === "split") return placeSocialSplitBig();
                return false;
            };

            const shuffleKinds = (xs: string[]) => {
                const a = [...xs];
                for (let i = a.length - 1; i > 0; i--) {
                    const j = randInt(0, i);
                    const t = a[i];
                    a[i] = a[j];
                    a[j] = t;
                }
                return a;
            };

            if (isWeekend) {
                const pool = shuffleKinds([
                    "browse",
                    "reading",
                    "music",
                    "social",
                    "coding",
                    "split",
                ]);
                const n = randInt(2, 3);
                for (let i = 0; i < n && cursor < fillEnd - 900 && cursor < nowSec; i++) {
                    if (!runKind(pool[i])) break;
                }
            } else {
                const pool = shuffleKinds(["coding", "meet", "browse", "learning", "social"]);
                const n = randInt(3, 4);
                for (let i = 0; i < n && cursor < fillEnd - 900 && cursor < nowSec; i++) {
                    if (!runKind(pool[i])) break;
                }
            }

            const slack = fillEnd - cursor;
            if (slack >= 1800 && cursor < nowSec) {
                if (randInt(0, 1) === 0) {
                    placeBrowseBig();
                } else {
                    placeCodingBig();
                }
            } else if (slack >= 900 && cursor < nowSec) {
                const y = Math.max(400, Math.floor(slack * (0.38 + Math.random() * 0.2)));
                placeFill(slack, "Browsing", [
                    [realisticYoutubeTab(randInt), y],
                    [realisticBrowserNonVideo(randInt), Math.max(400, slack - y)],
                ]);
            }

            if (gameEnd > gameStart + 600 && gameStart < nowSec) {
                const gspan = Math.max(60, gameEnd - gameStart);
                const [g1, g2] = pickTwoGames();
                const gs = Math.max(400, Math.floor(gspan * (0.35 + Math.random() * 0.25)));
                mkAwake(dayWake, daySleep, "Gaming", gameStart, gameEnd, [
                    [realisticGameWindow(randInt, g1), gs],
                    [realisticGameWindow(randInt, g2), Math.max(400, gspan - gs)],
                ]);
            }

            const wdur = Math.max(60, watchEnd - watchStart);
            const wA = Math.max(300, Math.floor(wdur * (0.45 + Math.random() * 0.22)));
            const [wYt, wNf] = realisticWatchingPair(randInt);
            mkAwake(dayWake, daySleep, "Watching", watchStart, watchEnd, [
                [wYt, wA],
                [wNf, Math.max(120, wdur - wA)],
            ]);
        }
    }

    rawLogs = raws.sort((a, b) => a.timestamp - b.timestamp || a.id - b.id);
    seedDevices(lid);

    googleCalendars = [
        {
            id: 1,
            google_calendar_id: "cal_family_time",
            name: "Family time",
            color: "#0B8043",
            account_email: "demo.user@gmail.com",
            is_visible: true,
            in_stats: true,
        },
        {
            id: 2,
            google_calendar_id: "cal_friends",
            name: "Friends",
            color: "#7986CB",
            account_email: "demo.user@gmail.com",
            is_visible: true,
            in_stats: true,
        },
        {
            id: 3,
            google_calendar_id: "cal_sleep",
            name: "Sleep",
            color: "#673AB7",
            account_email: "demo.user@gmail.com",
            is_visible: true,
            in_stats: false,
        },
    ];
}


function resolveDemoAppGroup(app: string): string {
    const matches = appGroups
        .map((group) => ({
            group,
            specificity: [...group.regex].filter((character) => /[a-z0-9]/i.test(character)).length,
        }))
        .sort((left, right) => right.specificity - left.specificity || left.group.id - right.group.id);
    for (const {group} of matches) {
        try {
            const caseInsensitive = group.regex.startsWith("(?i)");
            const pattern = caseInsensitive ? group.regex.slice(4) : group.regex;
            if (new RegExp(pattern, caseInsensitive ? "i" : undefined).test(app)) return group.name;
        } catch {
            // App group regexes are validated on write.
        }
    }
    return app;
}

function groupDemoApps(apps: {app: string; total_duration: number}[]) {
    const grouped = new Map<string, {app: string; app_names: string[]; total_duration: number}>();
    for (const row of apps) {
        const app = resolveDemoAppGroup(row.app);
        const existing = grouped.get(app);
        if (existing) {
            existing.total_duration += row.total_duration;
            if (!existing.app_names.includes(row.app)) existing.app_names.push(row.app);
        } else {
            grouped.set(app, {app, app_names: [row.app], total_duration: row.total_duration});
        }
    }
    return Array.from(grouped.values());
}

function buildCategoryStats(
    blocks: TimeBlockRow[],
    ws: number,
    we: number
): {
    total: number;
    cats: Map<string, { dur: number; color: string | null }>;
    apps: Map<string, number>;
    appNames: Map<string, Set<string>>;
    hourly: number[];
    dayCat: { day: number; category: string; total_duration: number }[];
    activeDayStarts: Set<number>;
    dayTotals: Map<number, number>;
} {
    const cats = new Map<string, { dur: number; color: string | null }>();
    const apps = new Map<string, number>();
    const appNames = new Map<string, Set<string>>();
    let total = 0;
    const hourly = Array.from({ length: 25 }, () => 0);
    const dayCat: { day: number; category: string; total_duration: number }[] = [];
    const activeDayStarts = new Set<number>();
    const dayTotals = new Map<number, number>();

    const catColor = (name: string) =>
        categories.find((c) => c.name === name)?.color ?? demoManualCategories().find((category) => category.name === name)?.color ?? null;

    for (const b of blocks) {
        const od = overlapSec(b, ws, we);
        if (od <= 0) continue;
        total += od;
        const prev = cats.get(b.category) ?? { dur: 0, color: catColor(b.category) };
        prev.dur += od;
        cats.set(b.category, prev);

        const appSum = sumApps(b);
        for (const ap of b.apps) {
            const share = appSum > 0 ? ap.total_duration / appSum : 0;
            const groupedApp = ap.app.startsWith("Manual time: ") ? ap.app : resolveDemoAppGroup(ap.app);
            apps.set(groupedApp, (apps.get(groupedApp) ?? 0) + od * share);
            if (!ap.app.startsWith("Manual time: ")) {
                const names = appNames.get(groupedApp) ?? new Set<string>();
                names.add(ap.app);
                appNames.set(groupedApp, names);
            }
        }

        const mid = (Math.max(b.start_time, ws) + Math.min(b.end_time, we)) / 2;
        const hour = getHourLocal(Math.floor(mid));
        if (hour >= 0 && hour < 25) {
            hourly[hour] += od;
        }

        dayCat.push({
            day: mondayBasedDayIndex(Math.floor(mid)),
            category: b.category,
            total_duration: od,
        });

        const dayKey = getLocalDayStartSec(Math.max(b.start_time, ws));
        activeDayStarts.add(dayKey);
        dayTotals.set(dayKey, (dayTotals.get(dayKey) ?? 0) + od);
    }

    return { total, cats, apps, appNames, hourly, dayCat, activeDayStarts, dayTotals };
}

function manualStatsBlocks(start: number, end: number): TimeBlockRow[] {
    const blocks: TimeBlockRow[] = [];
    for (const block of manualTimeBlocks) {
        let cursor = Math.max(start, block.start_time);
        const stop = Math.min(end, block.end_time);
        while (cursor < stop) {
            const date = new Date(cursor * 1000);
            const next = Math.min(stop, cursor + 3600 - date.getMinutes() * 60 - date.getSeconds());
            // Subcategory time rolls up into its category, labelled with the subcategory.
            const categories = demoManualCategories();
            const project = categories.find((category) => category.id === (block.project_id ?? null))!;
            const parent = project.parent_id != null ? categories.find((category) => category.id === project.parent_id) : undefined;
            blocks.push({id: block.id, category: (parent ?? project).name, start_time: cursor, end_time: next,
                apps: [{app: parent ? `Manual time: ${project.name} · ${block.title}` : `Manual time: ${block.title}`, total_duration: next - cursor}]});
            cursor = next;
        }
    }
    return blocks;
}

function weekStatistics(ws: number, we: number, includeManual = true, deviceUuids?: string[] | null, categoryNames?: string[] | null, source=rawLogs) {
    seed();
    const daySec = 86400;
    const blocks = [...blocksInRangeEffective(ws, we, deviceUuids, source), ...(includeManual ? manualStatsBlocks(ws, we + 1) : [])].filter(block => categoryNames == null || categoryNames.includes(block.category));
    const prevWs = ws - 7 * daySec;
    const prevWe = we - 7 * daySec;
    const prevBlocks = [...blocksInRangeEffective(prevWs, prevWe, deviceUuids, source), ...(includeManual ? manualStatsBlocks(prevWs, prevWe + 1) : [])].filter(block => categoryNames == null || categoryNames.includes(block.category));

    const built = buildCategoryStats(blocks, ws, we);
    const prevBuilt = buildCategoryStats(prevBlocks, prevWs, prevWe);

    const { total, cats, apps, hourly, dayCat, activeDayStarts, dayTotals } = built;
    const prevTotal = prevBuilt.total;
    const prevCats = prevBuilt.cats;

    const totalRounded = Math.round(total);
    const prevTotalRounded = Math.round(prevTotal);

    let total_time_change: number | null = null;
    if (prevTotalRounded > 0) {
        total_time_change = ((totalRounded - prevTotalRounded) / prevTotalRounded) * 100;
    } else if (totalRounded > 0) {
        total_time_change = 100;
    }

    const catList = Array.from(cats.entries()).map(([category, v]) => {
        const tr = Math.round(v.dur);
        const pct = total > 0 ? (v.dur / total) * 100 : 0;
        const prevDur = prevCats.get(category)?.dur ?? 0;
        let percentage_change: number | null = null;
        if (prevDur > 0) {
            percentage_change = ((v.dur - prevDur) / prevDur) * 100;
        } else if (v.dur > 0) {
            percentage_change = 100;
        }
        return {
            category,
            total_duration: tr,
            percentage: Math.round(pct * 10) / 10,
            percentage_change,
            color: v.color,
        };
    });
    catList.sort((a, b) => b.total_duration - a.total_duration);

    const roundedAppDurations = roundDurations(apps);
    const appArr = Array.from(apps.entries())
        .map(([app, total_duration]) => {
            const prevAppDur =
                prevBuilt.apps.get(app) ?? 0;
            let pch: number | null = null;
            if (prevAppDur > 0) {
                pch = ((total_duration - prevAppDur) / prevAppDur) * 100;
            } else if (total_duration > 0) {
                pch = 100;
            }
            return {
                app,
                app_names: [...(built.appNames.get(app) ?? [])],
                total_duration: roundedAppDurations.get(app) ?? 0,
                percentage_change: pch,
            };
        })
        .sort((a, b) => b.total_duration - a.total_duration);

    const top = appArr.slice(0, 8);
    const allApps = appArr;

    const activeList = [...activeDayStarts];
    const first_active_day =
        activeList.length > 0 ? Math.min(...activeList) : null;

    let most_active_day: [number, number] | null = null;
    let most_inactive_day: [number, number] | null = null;
    if (dayTotals.size > 0) {
        const entries = [...dayTotals.entries()];
        const maxE = entries.reduce((a, b) => (a[1] >= b[1] ? a : b));
        const minE = entries.reduce((a, b) => (a[1] <= b[1] ? a : b));
        most_active_day = [maxE[0], Math.round(maxE[1])];
        most_inactive_day = [minE[0], Math.round(minE[1])];
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const todayStart = getLocalDayStartSec(nowSec);
    const allTimeToday = logsForDevices(deviceUuids, source)
        .filter((r) => r.timestamp >= todayStart && r.timestamp < todayStart + daySec)
        .reduce((s, r) => s + r.duration, 0);

    const totalTimeAllTime = logsForDevices(deviceUuids, source).reduce((s, r) => s + r.duration, 0) + (includeManual ? manualTimeBlocks.reduce((sum, block) => sum + block.end_time - block.start_time, 0) : 0);

    const numActive = activeDayStarts.size;
    const average_time_active_days =
        numActive > 0 ? total / numActive : 0;

    return {
        total_time: totalRounded,
        total_time_change,
        categories: catList,
        top_apps: top,
        all_apps: allApps,
        hourly_distribution: hourly.map((total_duration, hour) => ({
            hour,
            total_duration: Math.round(total_duration),
        })),
        day_category_breakdown: dayCat,
        first_active_day,
        number_of_active_days: numActive,
        total_number_of_days: 7,
        all_time_today: Math.round(allTimeToday + (includeManual ? manualStatsBlocks(todayStart, todayStart + daySec).reduce((sum, block) => sum + block.end_time - block.start_time, 0) : 0)),
        total_time_all_time: Math.round(totalTimeAllTime),
        average_time_active_days,
        most_active_day,
        most_inactive_day,
    };
}

function dayStatistics(ds: number, de: number, includeManual = true, deviceUuids?: string[] | null, categoryNames?: string[] | null, source=rawLogs) {
    seed();
    const blocks = [...blocksInRangeEffective(ds, de, deviceUuids, source), ...(includeManual ? manualStatsBlocks(ds, de + 1) : [])].filter(block => categoryNames == null || categoryNames.includes(block.category));
    const { total, cats, apps, appNames, hourly } = buildCategoryStats(blocks, ds, de);
    const catList = Array.from(cats.entries()).map(([category, v]) => ({
        category,
        total_duration: Math.round(v.dur),
        percentage: total > 0 ? Math.round((v.dur / total) * 1000) / 10 : 0,
        percentage_change: null as number | null,
        color: v.color,
    }));
    catList.sort((a, b) => b.total_duration - a.total_duration);
    const roundedAppDurations = roundDurations(apps);
    const appArr = Array.from(apps.entries())
        .map(([app, total_duration]) => ({
            app,
            app_names: [...(appNames.get(app) ?? [])],
            total_duration: roundedAppDurations.get(app) ?? 0,
            percentage_change: null as number | null,
        }))
        .sort((a, b) => b.total_duration - a.total_duration);
    return {
        total_time: Math.round(total),
        categories: catList,
        top_apps: appArr.slice(0, 8),
        hourly_distribution: hourly.map((total_duration, hour) => ({
            hour,
            total_duration: Math.round(total_duration),
        })),
    };
}

function demoAfkIntervals(): AfkInterval[] {
    const seen=new Set<number>();const result:AfkInterval[]=[];
    for(const log of rawLogs) {
        const day=getLocalDayStartSec(log.timestamp);
        if((log.device_uuid??LOCAL_DEVICE_UUID)!==LOCAL_DEVICE_UUID||log.duration<120||seen.has(day))continue;
        seen.add(day);const start=log.timestamp+Math.floor(log.duration/3);
        result.push(
            {device_uuid:LOCAL_DEVICE_UUID,start_time:start,end_time:start+180,state:2,known_mask:1,active_mask:0,settings_id:1},
            {device_uuid:LOCAL_DEVICE_UUID,start_time:start+180,end_time:start+185,state:1,known_mask:1,active_mask:1,settings_id:1},
            {device_uuid:LOCAL_DEVICE_UUID,start_time:start+185,end_time:start+365,state:2,known_mask:257,active_mask:256,settings_id:1},
            {device_uuid:LOCAL_DEVICE_UUID,start_time:start+365,end_time:start+370,state:1,known_mask:1,active_mask:1,settings_id:1},
            {device_uuid:LOCAL_DEVICE_UUID,start_time:start+370,end_time:start+600,state:2,known_mask:17,active_mask:16,settings_id:2},
        );
    }
    return result;
}

export async function invoke<T>(
    cmd: string,
    args?: Record<string, unknown>,
    readSnapshot?: RawLog[]
): Promise<T> {
    seed();
    const a = args ?? {};
    const snapshot=readSnapshot??rawLogs;

    try {
    switch (cmd) {
        case "get_afk_settings":
            return JSON.parse(appMetadata.afk_settings_v1??JSON.stringify(defaultAfkSettings())) as T;
        case "set_afk_settings":
            appMetadata.afk_settings_v1=JSON.stringify(a.settings);return null as T;
        case "get_afk_status": {
            const config=JSON.parse(appMetadata.afk_settings_v1??JSON.stringify(defaultAfkSettings())) as AfkSettings;
            const observations:Observation[]=config.sources.map((_,i)=>({available:i!==3,active:[4,5,6,10].includes(i),idle_seconds:i<3?600:null,detail:"Simulated demo evidence"}));
            return {timestamp:Math.floor(Date.now()/1000),observations,decision:evaluateAfk(config,observations),recording:false,storage_error:null,simulated:true} as T;
        }
        case "get_afk_intervals":
            return demoAfkIntervals().filter(i=>i.start_time<Number(a.rangeEnd)&&i.end_time>Number(a.rangeStart)&&(a.deviceUuids==null||(a.deviceUuids as string[]).includes(i.device_uuid))) as T;
        case "get_afk_time_blocks": {
            const spans=afkSpans(demoAfkIntervals(),Number(a.rangeStart),Number(a.rangeEnd));
            const result=[];
            for(const device of new Set(spans.map(span=>span.device))) {
                if(a.deviceUuids!=null&&!(a.deviceUuids as string[]).includes(device))continue;
                const logs=spans.filter(span=>span.device===device).map((span,id)=>({id,app:"AFK",timestamp:span.start,duration:span.end-span.start}));
                const blocks=buildTimeBlocksFromLogs(logs,Number(a.rangeStart),Number(a.rangeEnd),[],[],[],a.settings as ReturnType<typeof getTimeBlockSettings>);
                result.push(...blocks.map(block=>({device,start:block.start_time,end:block.end_time})));
            }
            return result as T;
        }
        case "get_afk_block_details": {
            const device=String(a.deviceUuid),start=Number(a.rangeStart),end=Number(a.rangeEnd);
            const evidence=demoAfkIntervals().filter(e=>e.device_uuid===device&&e.start_time<end&&e.end_time>start).map(e=>({...e,start_time:Math.max(start,e.start_time),end_time:Math.min(end,e.end_time)}));
            const logs=rawLogs.filter(log=>(log.device_uuid??LOCAL_DEVICE_UUID)===device&&log.timestamp<end&&log.timestamp+log.duration>start).map(log=>({...log,device_uuid:device,timestamp:Math.max(log.timestamp,start),duration:Math.min(end,log.timestamp+log.duration)-Math.max(start,log.timestamp)}));
            const present=subtractAfk(logs,evidence);
            const gaps=present.map(log=>({device_uuid:device,start_time:log.timestamp,end_time:log.timestamp+log.duration,state:2,known_mask:0,active_mask:0,settings_id:0}));
            return {device_uuid:device,evidence:evidence.filter(e=>e.state===2).map(e=>{
                const settings=defaultAfkSettings();if(e.settings_id===2)settings.sources[4].weight=10;
                return {...e,settings};
            }),logs:subtractAfk(logs,gaps)} as T;
        }
        case "get_afk_storage":
            return {intervals:demoAfkIntervals().length,afk_seconds:demoAfkIntervals().reduce((sum,i)=>sum+(i.state===2?i.end_time-i.start_time:0),0),allocated_bytes:null,activity_rows:rawLogs.length} as T;
        case "query_afk": {
            const command=String(a.command);
            if(!["get_logs","get_week","get_week_for_app_filter","get_week_statistics","get_day_statistics","get_total_statistics","get_trend_statistics","get_statistics_bounds","get_logs_by_category","get_logs_for_time_block","get_logs_for_app_in_time_range"].includes(command))throw new DemoInvokeError(cmd,"Unsupported AFK query");
            return invoke<T>(command,a.args as Record<string,unknown>,subtractAfk(rawLogs.map(log=>({...log,device_uuid:log.device_uuid??LOCAL_DEVICE_UUID})),demoAfkIntervals()));
        }

        case "get_server_ip":
            return DEMO_SERVER_IP as T;
        case "set_server_ip":
        case "check": {
            const ip = String(a.serverIp ?? a.ip ?? "");
            if (ip !== DEMO_SERVER_IP) throw new DemoInvokeError(cmd, "The demo server address is fixed. No connection was made. Cancel to return to the simulated server.");
            return (cmd === "check" ? DEMO_SERVER_IP : null) as T;
        }
        case "get_local_device_name":
            return "Demo desktop" as T;
        case "get_devices":
            return devices.map((device) => ({...device, state: "Local" in device.state ? {Local: {...device.state.Local}} : {Remote: {...device.state.Remote}}})) as T;
        case "register":
            deviceByUuid(LOCAL_DEVICE_UUID).name = String(a.name ?? "Demo desktop").trim() || "Demo desktop";
            return null as T;
        case "check_device_activation":
            return true as T;
        case "upload_all_logs":
        case "reupload_all_logs":
            return rawLogs.filter((row) => !row.device_uuid || row.device_uuid === LOCAL_DEVICE_UUID).length as T;
        case "get_sync_countdown":
            return Math.max(0, Math.ceil((nextSyncAt - Date.now()) / 1000)) as T;
        case "device_logs":
            return importDeviceLogs(a.deviceUuid as string | null | undefined) as T;
        case "set_is_tracking": {
            const device = deviceByUuid(String(a.uuid));
            if (!("Remote" in device.state)) throw new Error("Only remote devices can be subscribed to");
            device.state.Remote.is_tracking = Boolean(a.new);
            return null as T;
        }
        case "unsubscribe_device": {
            const device = deviceByUuid(String(a.uuid));
            if (!("Remote" in device.state)) throw new Error("The local device cannot be unsubscribed");
            device.state.Remote.is_tracking = false;
            device.has_local_logs = false;
            device.last_sync_id = 0;
            rawLogs = rawLogs.filter((row) => row.device_uuid !== device.uuid);
            return null as T;
        }
        case "update_device": {
            const update = a.update as {uuid: string; in_cal?: boolean; in_stats?: boolean};
            const device = deviceByUuid(update.uuid);
            if (typeof update.in_cal === "boolean") device.in_cal = update.in_cal;
            if (typeof update.in_stats === "boolean") device.in_stats = update.in_stats;
            return null as T;
        }
        case "sync_device_role":
            return "logger" as T;
        case "get_sync_level":
            return syncLevel as T;
        case "set_sync_level": {
            const level = (a as { level?: string }).level === "full" ? "full" : "standard";
            syncLevel = level;
            return syncLevel as T;
        }
        case "sync":
        case "sync_now":
            await emit("sync_started");
            await new Promise((resolve) => setTimeout(resolve, 350));
            importDeviceLogs();
            nextSyncAt = Date.now() + 60000;
            await emit("sync-successful");
            await emit("count_down_to_sync", 60);
            return null as T;
        case "get_manual_categories":
            return demoManualCategories() as T;
        case "update_manual_category": {
            const {id, name: rawName, color} = a as {id: number | null; name: string; color: string};
            const name = rawName.trim();
            if (!name || name.length > 100) throw new DemoInvokeError(cmd, "Project name must be between 1 and 100 characters");
            if (id == null && name !== "Uncategorized") throw new DemoInvokeError(cmd, "Uncategorized cannot be renamed");
            if (!/^#[0-9a-f]{6}$/i.test(color)) throw new DemoInvokeError(cmd, "Choose a valid hex color");
            if (id != null) {
                const project = manualProjects.find((project) => project.id === id);
                if (!project) throw new DemoInvokeError(cmd, "Project no longer exists");
                if (manualProjects.some((other) => other.id !== id && other.parent_id === project.parent_id && other.name.toLowerCase() === name.toLowerCase())) throw new DemoInvokeError(cmd, "A category with this name already exists here");
                project.name = name;
            }
            appMetadata[`manual_category_color:${id ?? "none"}`] = color.toLowerCase();
            return null as T;
        }
        case "get_manual_projects":
            return manualProjects.map((project) => ({...project})).sort((left, right) => left.name.localeCompare(right.name)) as T;
        case "create_manual_project":
        case "update_manual_project": {
            const name = String((a as {name?: string}).name ?? "").trim();
            const id = cmd === "create_manual_project" ? nextManualProjectId : Number((a as {id?: number}).id);
            if (!name || name.length > 100) throw new DemoInvokeError(cmd, "Project name must be between 1 and 100 characters");
            if (name.includes("›")) throw new DemoInvokeError(cmd, "Category names cannot contain ›");
            const parentId = cmd === "create_manual_project"
                ? (a as {parentId?: number | null}).parentId ?? null
                : manualProjects.find((project) => project.id === id)?.parent_id ?? null;
            if (manualProjects.some((project) => project.id !== id && project.parent_id === parentId && project.name.toLowerCase() === name.toLowerCase())) throw new DemoInvokeError(cmd, "A category with this name already exists here");
            if (cmd === "create_manual_project") {
                if (parentId != null) {
                    const parent = manualProjects.find((project) => project.id === parentId);
                    if (!parent) throw new DemoInvokeError(cmd, "Parent category no longer exists");
                    if (parent.parent_id != null) throw new DemoInvokeError(cmd, "Subcategories cannot have their own subcategories");
                }
                manualProjects.push({id: nextManualProjectId++, name, parent_id: parentId, priority: 0});
                return id as T;
            }
            const project = manualProjects.find((item) => item.id === id);
            if (!project) throw new DemoInvokeError(cmd, "Project no longer exists");
            project.name = name;
            return null as T;
        }
        case "delete_manual_project": {
            const id = Number((a as {id?: number}).id);
            const deleted = manualProjects.find((project) => project.id === id);
            if (!deleted) throw new DemoInvokeError(cmd, "Project no longer exists");
            // Subcategory time moves to its parent; a category takes its subcategories with it.
            const removed = new Set([id, ...manualProjects.filter((project) => project.parent_id === id).map((project) => project.id)]);
            manualProjects = manualProjects.filter((project) => !removed.has(project.id));
            manualRules = manualRules.filter((rule) => !removed.has(rule.manual_project_id));
            manualTimeBlocks.forEach((block) => {if (block.project_id != null && removed.has(block.project_id)) block.project_id = deleted.parent_id;});
            if (runningManualTimer?.project_id != null && removed.has(runningManualTimer.project_id)) runningManualTimer = {...runningManualTimer, project_id: deleted.parent_id};
            return null as T;
        }
        case "update_manual_project_priority": {
            const project = manualProjects.find((item) => item.id === Number((a as {id?: number}).id));
            if (!project) throw new DemoInvokeError(cmd, "Project no longer exists");
            project.priority = Number((a as {priority?: number}).priority) || 0;
            return null as T;
        }
        case "get_manual_time_blocks": {
            const rangeStart = Number((a as { rangeStart?: number }).rangeStart);
            const rangeEnd = Number((a as { rangeEnd?: number }).rangeEnd);
            if (!Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd <= rangeStart) {
                throw new DemoInvokeError(cmd, "Range end must be after range start");
            }
            return manualTimeBlocks
                .filter((block) => block.end_time > rangeStart && block.start_time < rangeEnd)
                .map((block) => {
                    const project = manualProjects.find((project) => project.id === block.project_id);
                    const parent = manualProjects.find((parent) => parent.id === project?.parent_id);
                    return {...block, project_name: project?.name ?? null, parent_project_name: parent?.name ?? null};
                })
                .sort((left, right) => left.start_time - right.start_time || left.id - right.id) as T;
        }
        case "insert_manual_time_block": {
            const block = (a as {
                newManualTimeBlock?: { title?: string; notes?: string | null; project_id?: number | null; start_time?: number; end_time?: number };
            }).newManualTimeBlock;
            const title = block?.title?.trim() || "Unnamed";
            const startTime = Number(block?.start_time);
            const endTime = Number(block?.end_time);
            if (!title || !Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) {
                throw new DemoInvokeError(cmd, "Manual time block requires a title and a valid time range");
            }
            const now = Math.floor(Date.now() / 1000);
            const id = nextManualTimeBlockId++;
            if (block?.project_id != null && !manualProjects.some((project) => project.id === block.project_id)) throw new DemoInvokeError(cmd, "Project no longer exists");
            manualTimeBlocks.push({ id, title, notes: block?.notes?.trim() || null, project_id: block?.project_id ?? demoManualProjectForTitle(title), start_time: startTime, end_time: endTime, created_at: now, updated_at: now });
            return id as T;
        }
        case "update_manual_time_block": {
            const block = (a as {
                manualTimeBlock?: { id?: number; title?: string; notes?: string | null; project_id?: number | null; start_time?: number; end_time?: number };
            }).manualTimeBlock;
            const id = Number(block?.id);
            const title = block?.title?.trim() || "Unnamed";
            const startTime = Number(block?.start_time);
            const endTime = Number(block?.end_time);
            if (!title || !Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime <= startTime) {
                throw new DemoInvokeError(cmd, "Manual time block requires a title and a valid time range");
            }
            const existing = manualTimeBlocks.find((item) => item.id === id);
            if (!existing) throw new DemoInvokeError(cmd, `Manual time block ${id} does not exist`);
            if (block?.project_id != null && !manualProjects.some((project) => project.id === block.project_id)) throw new DemoInvokeError(cmd, "Project no longer exists");
            // A rule only fills in a category when an Uncategorized entry gets a new title.
            const projectId = block?.project_id ?? (existing.project_id == null && existing.title !== title ? demoManualProjectForTitle(title) : null);
            Object.assign(existing, { title, notes: block?.notes?.trim() || null, project_id: projectId, start_time: startTime, end_time: endTime, updated_at: Math.floor(Date.now() / 1000) });
            return null as T;
        }
        case "delete_manual_time_block": {
            const id = Number((a as { id?: number }).id);
            const index = manualTimeBlocks.findIndex((item) => item.id === id);
            if (index < 0) throw new DemoInvokeError(cmd, `Manual time block ${id} does not exist`);
            manualTimeBlocks.splice(index, 1);
            return null as T;
        }
        case "get_running_manual_timer":
            return runningManualTimer as T;
        case "start_manual_timer": {
            if (runningManualTimer) throw new DemoInvokeError(cmd, "A manual timer is already running");
            const title = String((a as {title?: string}).title ?? "").trim();
            const projectId = (a as {projectId?: number | null}).projectId ?? null;
            if (title.length > 200) throw new DemoInvokeError(cmd, "Title must be 200 characters or fewer");
            if (projectId != null && !manualProjects.some((project) => project.id === projectId)) throw new DemoInvokeError(cmd, "Project no longer exists");
            runningManualTimer = { title, notes: null, project_id: projectId, start_time: Math.floor(Date.now() / 1000), end_time: null };
            return runningManualTimer as T;
        }
        case "update_manual_timer_details": {
            const title = String((a as {title?: string}).title ?? "").trim();
            const projectId = (a as {projectId?: number | null}).projectId ?? null;
            if (title.length > 200) throw new DemoInvokeError(cmd, "Timer name must be 200 characters or fewer");
            if (!runningManualTimer) throw new DemoInvokeError(cmd, "No manual timer is running");
            if (projectId != null && !manualProjects.some((project) => project.id === projectId)) throw new DemoInvokeError(cmd, "Project no longer exists");
            const startTime = (a as {startTime?: number}).startTime ?? runningManualTimer.start_time;
            if (!Number.isSafeInteger(startTime)) throw new DemoInvokeError(cmd, "Invalid start time");
            if (startTime > Math.floor(Date.now() / 1000)) throw new DemoInvokeError(cmd, "Start time cannot be in the future");
            if (runningManualTimer.end_time != null && startTime >= runningManualTimer.end_time) throw new DemoInvokeError(cmd, "Start time must be before the end time");
            runningManualTimer = {...runningManualTimer, title, project_id: projectId, start_time: startTime};
            return runningManualTimer as T;
        }
        case "update_manual_timer_title": {
            const title = String((a as { title?: string }).title ?? "").trim();
            if (!runningManualTimer) throw new DemoInvokeError(cmd, "No manual timer is running");
            runningManualTimer = { ...runningManualTimer, title };
            return runningManualTimer as T;
        }
        case "stop_manual_timer": {
            if (!runningManualTimer) throw new DemoInvokeError(cmd, "No manual timer is running");
            if (runningManualTimer.end_time == null) {
                runningManualTimer = { ...runningManualTimer, end_time: Math.max(Math.floor(Date.now() / 1000), runningManualTimer.start_time + 1) };
            }
            return runningManualTimer as T;
        }
        case "cancel_manual_timer": {
            runningManualTimer = null;
            return null as T;
        }
        case "finish_manual_timer": {
            if (!runningManualTimer) throw new DemoInvokeError(cmd, "No manual timer is running");
            if (runningManualTimer.end_time == null) throw new DemoInvokeError(cmd, "Stop the timer before recording it");
            const now = Math.floor(Date.now() / 1000);
            const id = nextManualTimeBlockId++;
            const timerTitle = runningManualTimer.title.trim() || "Unnamed";
            manualTimeBlocks.push({ id, title: timerTitle, notes: runningManualTimer.notes, project_id: runningManualTimer.project_id ?? demoManualProjectForTitle(timerTitle), start_time: runningManualTimer.start_time, end_time: runningManualTimer.end_time, created_at: now, updated_at: now });
            runningManualTimer = null;
            return id as T;
        }
        case "get_categories":
            return categories.map((category) => ({...category})) as unknown as T;
        case "get_category_by_id": {
            const id = Number((a as { id?: number }).id);
            const c = categories.find((x) => x.id === id);
            if (!c) throw new Error(`category ${id} not found`);
            return c as unknown as T;
        }
        case "insert_category": {
            const nc = pickNewCategory(a);
            if (!nc) throw new DemoInvokeError(cmd, "Missing new category payload");
            const parentId = nc.parent_id ?? null;
            const parent = categories.find((c) => c.id === parentId);
            if (parentId != null) {
                if (nc.name === "Miscellaneous") throw new DemoInvokeError(cmd, "Miscellaneous cannot be a subcategory");
                if (!parent) throw new DemoInvokeError(cmd, "Parent category no longer exists");
                if (parent.parent_id != null) throw new DemoInvokeError(cmd, "Subcategories cannot have their own subcategories");
            }
            if (categories.some((c) => c.parent_id === parentId && c.name.toLowerCase() === nc.name.toLowerCase())) {
                throw new DemoInvokeError(cmd, "A category with this name already exists here");
            }
            const id = nextCatId++;
            categories.push(
                toDemoCategory({
                    id,
                    name: nc.name,
                    priority: nc.priority,
                    color: nc.color ?? parent?.color ?? null,
                    parent_id: parentId,
                })
            );
            return id as unknown as T;
        }
        case "update_category_by_id": {
            const cat = pickCategoryRow(a) as CategoryRow | undefined;
            if (!cat || !Number.isFinite(Number(cat.id))) {
                throw new DemoInvokeError(cmd, "Missing category payload");
            }
            const i = categories.findIndex((x) => x.id === cat.id);
            if (i >= 0) {
                categories[i] = { ...categories[i], ...cat };
            }
            return null as T;
        }
        case "delete_category_by_id": {
            const id = Number((a as { id?: number }).id);
            const cascade = Boolean((a as { cascade?: boolean }).cascade);
            const removed = categories.find((c) => c.id === id);
            const removedName = removed?.name;
            const removedIds = new Set([id, ...categories.filter((c) => c.parent_id === id).map((c) => c.id)]);
            const heir = removed?.parent_id ?? categories.find((c) => c.name === "Miscellaneous" && c.parent_id == null)?.id;
            categories = categories.filter((c) => !removedIds.has(c.id));
            catRegex = cascade || heir === undefined
                ? catRegex.filter((r) => !removedIds.has(r.cat_id))
                : catRegex.map((r) => (removedIds.has(r.cat_id) ? {...r, cat_id: heir} : r));
            return null as T;
        }
        case "get_matching_category_rule": {
            const app = String((a as {appName: string}).appName);
            const byId = (id: number | null | undefined) => categories.find(c => c.id === id);
            const rule = ruleOrder(catRegex, row => byId(row.cat_id), byId).find(row => demoPatternMatches(row.regex, app));
            const cat = byId(rule?.cat_id);
            const parent = byId(cat?.parent_id);
            return {rule: rule ? {...rule} : null, category_name: (parent ?? cat)?.name ?? "Miscellaneous", subcategory: parent ? cat?.name ?? null : null} as T;
        }
        case "get_category_rules":
            return [
                ...catRegex.map((rule) => ({...rule, manual_project_id: null})),
                ...manualRules.map((rule) => ({...rule, cat_id: null})),
            ] as unknown as T;
        case "insert_category_rule":
        case "update_category_rule": {
            const rule = (a as {rule?: {id?: number; cat_id?: number | null; manual_project_id?: number | null; regex?: string}}).rule;
            const regex = rule?.regex?.trim() ?? "";
            const catId = rule?.cat_id ?? null;
            const projectId = rule?.manual_project_id ?? null;
            validateRegexPattern(regex, cmd);
            if ((catId == null) === (projectId == null)) throw new DemoInvokeError(cmd, "Choose one category for this rule");
            if (catId != null && !categories.some((c) => c.id === catId)) throw new DemoInvokeError(cmd, `Category with id ${catId} does not exist`);
            if (projectId != null && !manualProjects.some((project) => project.id === projectId)) throw new DemoInvokeError(cmd, "Project no longer exists");
            const id = cmd === "insert_category_rule" ? nextRegexId++ : Number(rule?.id);
            if (cmd === "update_category_rule") {
                if (isCatchAllRule(catRegex.find((r) => r.id === id))) throw new DemoInvokeError(cmd, "The catch-all pattern (.*) for Miscellaneous cannot be edited.");
                if (!catRegex.some((r) => r.id === id) && !manualRules.some((r) => r.id === id)) throw new DemoInvokeError(cmd, `Regex pattern with id ${id} does not exist`);
                catRegex = catRegex.filter((r) => r.id !== id);
                manualRules = manualRules.filter((r) => r.id !== id);
            }
            if (catId != null) catRegex.push({id, cat_id: catId, regex});
            else manualRules.push({id, manual_project_id: projectId!, regex});
            return (cmd === "insert_category_rule" ? id : null) as unknown as T;
        }
        case "match_manual_rule":
            return demoManualProjectForTitle(String((a as {title?: string}).title ?? "")) as unknown as T;
        case "apply_manual_rules": {
            let updated = 0;
            for (const block of manualTimeBlocks) {
                if (block.project_id != null) continue;
                block.project_id = demoManualProjectForTitle(block.title);
                if (block.project_id != null) updated += 1;
            }
            return updated as unknown as T;
        }
        case "get_cat_regex":
            return catRegex.map((rule) => ({...rule})) as unknown as T;
        case "get_cat_regex_by_id": {
            const id = Number((a as { id?: number }).id);
            const r = catRegex.find((x) => x.id === id);
            if (!r) throw new Error("regex not found");
            return r as unknown as T;
        }
        case "insert_cat_regex": {
            const nr = pickNewCategoryRegex(a);
            if (!nr) throw new DemoInvokeError(cmd, "Missing regex payload");
            if (!categories.some((c) => c.id === nr.cat_id)) {
                throw new DemoInvokeError(cmd, "Category not found");
            }
            validateRegexPattern(nr.regex, cmd);
            const id = nextRegexId++;
            catRegex.push({ id, cat_id: nr.cat_id, regex: nr.regex });
            return id as unknown as T;
        }
        case "update_cat_regex_by_id": {
            const cr = pickCategoryRegexRow(a);
            if (!cr) throw new DemoInvokeError(cmd, "Missing regex payload");
            validateRegexPattern(cr.regex, cmd);
            const i = catRegex.findIndex((x) => x.id === cr.id);
            if (i < 0) throw new DemoInvokeError(cmd, "Regex not found");
            const cat = categories.find((c) => c.id === catRegex[i].cat_id);
            if (cat?.name === "Miscellaneous" && catRegex[i].regex === ".*") {
                throw new DemoInvokeError(cmd, "The catch-all Miscellaneous pattern cannot be edited");
            }
            catRegex[i] = { ...cr };
            return null as T;
        }
        case "delete_cat_regex_by_id": {
            const id = pickNumber(a, ["id"]);
            if (id === undefined) throw new DemoInvokeError(cmd, "Missing regex id");
            if (isCatchAllRule(catRegex.find((r) => r.id === id))) {
                throw new DemoInvokeError(cmd, "The catch-all Miscellaneous pattern cannot be deleted");
            }
            catRegex = catRegex.filter((r) => r.id !== id);
            manualRules = manualRules.filter((r) => r.id !== id);
            return null as T;
        }
        case "get_app_groups":
            return [...appGroups].sort((left, right) => right.id - left.id) as unknown as T;
        case "insert_app_group": {
            const row = (a as {newAppGroup?: {name?: string; regex?: string}}).newAppGroup;
            const name = row?.name?.trim() ?? "";
            const regex = row?.regex?.trim() ?? "";
            if (!name) throw new DemoInvokeError(cmd, "Group name cannot be empty");
            try {
                const caseInsensitive = regex.startsWith("(?i)");
                new RegExp(caseInsensitive ? regex.slice(4) : regex, caseInsensitive ? "i" : undefined);
            } catch (error) {
                throw new DemoInvokeError(cmd, `Invalid regex: ${String(error)}`);
            }
            if (appGroups.some((group) => group.regex === regex)) {
                throw new DemoInvokeError(cmd, "That regex already has an app group");
            }
            const id = nextAppGroupId++;
            appGroups.push({id, name, regex});
            return id as unknown as T;
        }
        case "update_app_group": {
            const row = (a as {appGroup?: AppGroupRow}).appGroup;
            if (!row?.name.trim()) throw new DemoInvokeError(cmd, "Group name cannot be empty");
            try {
                const caseInsensitive = row.regex.startsWith("(?i)");
                new RegExp(caseInsensitive ? row.regex.slice(4) : row.regex, caseInsensitive ? "i" : undefined);
            } catch (error) {
                throw new DemoInvokeError(cmd, `Invalid regex: ${String(error)}`);
            }
            const index = appGroups.findIndex((group) => group.id === row.id);
            if (index < 0) throw new DemoInvokeError(cmd, "App group not found");
            appGroups[index] = {...row, name: row.name.trim(), regex: row.regex.trim()};
            return null as T;
        }
        case "delete_app_group": {
            const id = Number((a as {id?: number}).id);
            appGroups = appGroups.filter((group) => group.id !== id);
            return null as T;
        }
        case "get_logs":
            return activeRawLogs(snapshot).map((r) => ({
                ...r,
                timestamp: new Date(r.timestamp * 1000),
            })) as unknown as T;
        case "get_log_by_id": {
            const id = Number((a as { id?: number }).id);
            const r = rawLogs.find((x) => x.id === id);
            if (!r) throw new Error("log not found");
            return {
                ...r,
                timestamp: new Date(r.timestamp * 1000),
            } as unknown as T;
        }
        case "get_logs_for_app_in_time_range": {
            const app = String((a as { app?: string }).app ?? "");
            const rangeStart = Number((a as { rangeStart?: number }).rangeStart ?? 0);
            const rangeEnd = Number((a as { rangeEnd?: number }).rangeEnd ?? 0);
            const minLogDuration = Math.max(
                1,
                Math.floor(Number((a as { minLogDuration?: number }).minLogDuration ?? 60))
            );
            const rows = activeRawLogs(snapshot).filter(
                (r) =>
                    resolveDemoAppGroup(r.app) === app &&
                    r.timestamp >= rangeStart &&
                    r.timestamp <= rangeEnd &&
                    r.duration >= minLogDuration
            );
            return rows
                .sort((x, y) => x.timestamp - y.timestamp)
                .map((r) => ({
                    id: r.id,
                    app: r.app,
                    timestamp: r.timestamp,
                    duration: r.duration,
                })) as unknown as T;
        }
        case "get_logs_by_category": {
            const req = (a as {
                request?: {
                    category: string;
                    start_time: number;
                    end_time: number;
                    min_log_duration?: number;
                };
            }).request;
            if (!req) return [] as unknown as T;
            const minD = Math.max(1, Math.floor(Number(req.min_log_duration ?? 60)));
            const rows = logsForCategoryInRange(
                snapshot,
                req.category,
                req.start_time,
                req.end_time,
                minD,
                categories,
                catRegex,
                skippedApps
            );
            return timeBlockDetailLogs(rows) as unknown as T;
        }
        case "get_logs_for_time_block": {
            const req = (a as {
                request?: {
                    app_names: string[];
                    start_time: number;
                    end_time: number;
                    min_log_duration?: number;
                };
            }).request;
            if (!req) return [] as unknown as T;
            const minD = Math.max(1, Math.floor(Number(req.min_log_duration ?? 60)));
            const set = new Set(req.app_names);
            const rows = logsOverlappingBlock(
                activeRawLogs(snapshot),
                set,
                req.start_time,
                req.end_time,
                minD
            );
            return timeBlockDetailLogs(rows) as unknown as T;
        }
        case "count_logs_for_time_block": {
            const req = (a as {
                request?: { app_names: string[]; start_time: number; end_time: number };
            }).request;
            if (!req) return 0 as unknown as T;
            const set = new Set(req.app_names);
            const n = logsOverlappingBlock(
                activeRawLogs(snapshot),
                set,
                req.start_time,
                req.end_time,
                1
            ).length;
            return n as unknown as T;
        }
        case "count_matching_logs": {
            const regexPattern = pickString(a, ["regexPattern", "regex_pattern"]) ?? "";
            validateRegexPattern(regexPattern, cmd);
            const re = new RegExp(regexPattern);
            const n = activeRawLogs(snapshot).filter((m) => re.test(m.app)).length;
            return n as unknown as T;
        }
        case "delete_log_by_id": {
            const id = Number((a as { id?: number }).id);
            rawLogs = rawLogs.filter((r) => r.id !== id);
            return null as T;
        }
        case "delete_logs_by_ids": {
            const ids = (a as { ids?: number[] }).ids ?? [];
            const set = new Set(ids);
            rawLogs = rawLogs.filter((r) => !set.has(r.id));
            return null as T;
        }
        case "delete_logs_for_time_block": {
            const req = (a as {
                request?: { app_names: string[]; start_time: number; end_time: number };
            }).request;
            if (!req) return 0 as unknown as T;
            const set = new Set(req.app_names);
            const toRemove = new Set(
                logsOverlappingBlock(activeRawLogs(snapshot), set, req.start_time, req.end_time, 1).map(
                    (r) => r.id
                )
            );
            const before = rawLogs.length;
            rawLogs = rawLogs.filter((r) => !toRemove.has(r.id));
            return (before - rawLogs.length) as unknown as T;
        }
        case "get_week": {
            const { week_start: weekStart, week_end: weekEnd } = resolveWeekBounds(a);
            const out = blocksInRangeEffective(weekStart, weekEnd, a.deviceUuids as string[] | null, snapshot).map((b) => ({
                id: b.id,
                category: b.category,
                start_time: b.start_time,
                end_time: b.end_time,
                apps: groupDemoApps(b.apps),
            }));
            return out as unknown as T;
        }
        case "get_week_for_app_filter": {
            const { week_start: weekStart, week_end: weekEnd } = resolveWeekBounds(a);
            const appName = String((a as { appName?: string }).appName ?? "");
            const out = blocksInRangeEffective(weekStart, weekEnd, a.deviceUuids as string[] | null, snapshot)
                .filter((b) => b.apps.some((ap) => resolveDemoAppGroup(ap.app) === appName))
                .map((b) => ({
                    id: b.id,
                    category: b.category,
                    start_time: b.start_time,
                    end_time: b.end_time,
                    apps: groupDemoApps(b.apps),
                }));
            return out as unknown as T;
        }
        case "get_week_statistics": {
            const weekStart = Number(
                (a as { weekStart?: number; week_start?: number }).weekStart ??
                    (a as { week_start?: number }).week_start ??
                    0
            );
            const weekEnd = Number(
                (a as { weekEnd?: number; week_end?: number }).weekEnd ??
                    (a as { week_end?: number }).week_end ??
                    0
            );
            return weekStatistics(weekStart, weekEnd, (a as {includeManual?: boolean}).includeManual !== false, a.deviceUuids as string[] | null, a.categoryNames as string[] | null, snapshot) as unknown as T;
        }
        case "get_trend_statistics": {
            const weeks = (a.weeks ?? []) as {week_start: number; week_end: number}[];
            return weeks.map(({week_start, week_end}) => {
                const stats = weekStatistics(week_start, week_end, a.includeManual !== false, a.deviceUuids as string[] | null, null, snapshot);
                return {total_time: stats.total_time, categories: stats.categories, all_apps: stats.all_apps};
            }) as unknown as T;
        }
        case "get_statistics_bounds": {
            const stats = await invoke<{first_active_day: number | null; total_time_all_time: number}>("get_total_statistics", a, snapshot);
            return {first_active_day: stats.first_active_day, total_time_all_time: stats.total_time_all_time} as unknown as T;
        }
        case "get_total_statistics": {
            const starts = [...snapshot.map((b) => b.timestamp), ...manualTimeBlocks.map((b) => b.start_time)];
            const ends = [...snapshot.map((b) => b.timestamp + b.duration), ...manualTimeBlocks.map((b) => b.end_time)];
            return weekStatistics(starts.length ? Math.min(...starts) : 0, ends.length ? Math.max(...ends) : 1, (a as {includeManual?: boolean}).includeManual !== false, a.deviceUuids as string[] | null, null, snapshot) as unknown as T;
        }
        case "get_day_statistics": {
            const dayStart = Number(
                (a as { dayStart?: number; day_start?: number }).dayStart ??
                    (a as { day_start?: number }).day_start ??
                    0
            );
            const dayEnd = Number(
                (a as { dayEnd?: number; day_end?: number }).dayEnd ??
                    (a as { day_end?: number }).day_end ??
                    0
            );
            return dayStatistics(dayStart, dayEnd, (a as {includeManual?: boolean}).includeManual !== false, a.deviceUuids as string[] | null, a.categoryNames as string[] | null, snapshot) as unknown as T;
        }
        case "get_notes_state":
            return {...notesState} as unknown as T;
        case "set_notes_enabled":
            notesState.enabled = Boolean((a as {enabled?: boolean}).enabled);
            return null as T;
        case "set_notes_text":
            notesState.text = String((a as {text?: string}).text ?? "");
            return null as T;
        case "get_settings":
            // Return a snapshot so React Query observes subsequent setting/lock changes.
            return settings.map((setting) => ({...setting})) as unknown as T;
        case "update_val_by_key": {
            const key = String((a as { key?: string }).key ?? "");
            const newVal = Number((a as { newVal?: number }).newVal);
            const row = settings.find((s) => s.key === key);
            if (row && !row.is_locked && Number.isFinite(newVal)) {
                let val = Math.floor(newVal);
                if (row.min_val != null) val = Math.max(row.min_val, val);
                if (row.max_val != null) val = Math.min(row.max_val, val);
                row.val = val;
            }
            return null as T;
        }
        case "flip_lock_by_key": {
            const key = String((a as { key?: string }).key ?? "");
            const row = settings.find((s) => s.key === key);
            if (row) row.is_locked = !row.is_locked;
            return null as T;
        }
        case "reset_val_by_key": {
            const key = String((a as { key?: string }).key ?? "");
            const row = settings.find((s) => s.key === key);
            if (row && !row.is_locked) row.val = row.default_val;
            return null as T;
        }
        case "get_app_metadata": {
            const key = String((a as { key?: string }).key ?? "");
            return (appMetadata[key] ?? null) as unknown as T;
        }
        case "set_app_metadata": {
            const key = String((a as { key?: string }).key ?? "");
            const value = String((a as { value?: string }).value ?? "");
            if (key) appMetadata[key] = value;
            return null as T;
        }
        case "delete_app_metadata": {
            const key = String((a as { key?: string }).key ?? "");
            delete appMetadata[key];
            return null as T;
        }
        case "get_calendar_view_prefs":
            return calendarPrefsJson as unknown as T;
        case "set_calendar_view_prefs": {
            const json = String((a as { json?: string }).json ?? "");
            calendarPrefsJson = json;
            return null as T;
        }
        case "get_skipped_apps":
            return skippedApps as unknown as T;
        case "insert_skipped_app": {
            const na = (a as { newApp?: { regex: string } }).newApp;
            if (!na) return null as T;
            const id = nextSkipId++;
            skippedApps.push({ id, regex: na.regex });
            return id as unknown as T;
        }
        case "insert_skipped_app_and_delete_logs": {
            const na = (a as { newApp?: { regex: string } }).newApp;
            if (!na) return 0 as unknown as T;
            const id = nextSkipId++;
            skippedApps.push({ id, regex: na.regex });
            let re: RegExp;
            try {
                re = new RegExp(na.regex);
            } catch {
                return id as unknown as T;
            }
            const before = rawLogs.length;
            rawLogs = rawLogs.filter((r) => !re.test(r.app));
            return (before - rawLogs.length) as unknown as T;
        }
        case "update_skipped_app_by_id": {
            const sa = (a as { skippedApp?: SkippedRow }).skippedApp;
            if (!sa) return null as T;
            const i = skippedApps.findIndex((x) => x.id === sa.id);
            if (i >= 0) skippedApps[i] = { ...sa };
            return null as T;
        }
        case "delete_skipped_app_by_id": {
            const id = Number((a as { id?: number }).id);
            skippedApps = skippedApps.filter((s) => s.id !== id);
            return null as T;
        }
        case "restore_default_skipped_apps":
            skippedApps = defaultSkipped.map((s) => ({ ...s }));
            return null as T;
        case "get_tracking_status":
            return tracking as unknown as T;
        case "set_tracking_status": {
            tracking = Boolean((a as { isTracking?: boolean }).isTracking);
            return null as T;
        }
        case "get_google_auth_status":
            return {
                logged_in: googleLoggedIn,
                email: googleLoggedIn ? "demo.user@gmail.com" : undefined,
            } as unknown as T;
        case "get_google_calendars":
            return googleCalendars.map((calendar) => ({...calendar})) as unknown as T;
        case "get_google_calendar_by_id": {
            const id = Number((a as { id?: number }).id);
            const c = googleCalendars.find((x) => x.id === id);
            if (!c) throw new Error("calendar not found");
            return c as unknown as T;
        }
        case "get_google_calendar_events": {
            const p = (a as {
                params?: { calendarId: number; startTime: number; endTime: number };
            }).params;
            if (!p) return [] as unknown as T;
            return googleEvents.filter(
                (e) =>
                    e.calendar_id === p.calendarId &&
                    e.end > p.startTime &&
                    e.start < p.endTime
            ) as unknown as T;
        }
        case "get_all_google_calendar_events": {
            const p = (a as { params?: { startTime: number; endTime: number } }).params;
            if (!p) return [] as unknown as T;
            return googleEvents.filter((e) => e.end > p.startTime && e.start < p.endTime) as unknown as T;
        }
        case "insert_google_calendar": {
            const nc = (a as {
                newCalendar?: {
                    google_calendar_id: string;
                    name: string;
                    color: string;
                    account_email: string;
                    is_visible?: boolean;
                    in_stats?: boolean;
                };
            }).newCalendar;
            if (!nc) return null as T;
            const id = nextGCalId++;
            googleCalendars.push({
                id,
                google_calendar_id: nc.google_calendar_id,
                name: nc.name,
                color: nc.color,
                account_email: nc.account_email,
                is_visible: nc.is_visible ?? true,
                in_stats: nc.in_stats ?? true,
            });
            return id as unknown as T;
        }
        case "update_google_calendar": {
            const u = (a as {
                update?: {
                    id: number;
                    name?: string;
                    color?: string;
                    is_visible?: boolean;
                    in_stats?: boolean;
                };
            }).update;
            if (!u) return null as T;
            const row = googleCalendars.find((c) => c.id === u.id);
            if (row) {
                if (u.name !== undefined) row.name = u.name;
                if (u.color !== undefined) row.color = u.color;
                if (u.is_visible !== undefined) row.is_visible = u.is_visible;
                if (u.in_stats !== undefined) row.in_stats = u.in_stats;
            }
            return null as T;
        }
        case "delete_google_calendar": {
            const id = Number((a as { id?: number }).id);
            googleCalendars = googleCalendars.filter((c) => c.id !== id);
            googleEvents = googleEvents.filter((e) => e.calendar_id !== id);
            return null as T;
        }
        case "create_google_calendar_event": {
            const p = (a as {
                params?: {
                    calendar_id: number;
                    title: string;
                    start: number;
                    end: number;
                    description?: string;
                };
            }).params;
            if (!p) return "" as unknown as T;
            const event_id = `evt_${nextEventSeq++}`;
            googleEvents.push({
                calendar_id: p.calendar_id,
                event_id,
                title: p.title,
                start: p.start,
                end: p.end,
                description: p.description,
            });
            return event_id as unknown as T;
        }
        case "update_google_calendar_event": {
            const u = (a as {
                update?: {
                    calendar_id: number;
                    event_id: string;
                    title: string;
                    start: number;
                    end: number;
                    description?: string;
                };
            }).update;
            if (!u) return null as T;
            const ev = googleEvents.find(
                (e) => e.calendar_id === u.calendar_id && e.event_id === u.event_id
            );
            if (ev) {
                ev.title = u.title;
                ev.start = u.start;
                ev.end = u.end;
                ev.description = u.description;
            }
            return null as T;
        }
        case "delete_google_calendar_event": {
            const p = (a as {
                params?: { calendar_id: number; event_id: string };
            }).params;
            if (!p) return null as T;
            googleEvents = googleEvents.filter(
                (e) => !(e.calendar_id === p.calendar_id && e.event_id === p.event_id)
            );
            return null as T;
        }
        case "google_oauth_login":
            googleLoggedIn = true;
            return {
                logged_in: true,
                email: "demo.user@gmail.com",
            } as unknown as T;
        case "google_oauth_logout":
            googleLoggedIn = false;
            return null as T;
        case "get_google_oauth_app_credentials":
            return {
                client_id: oauthClientId,
                client_secret: oauthClientSecret,
            } as unknown as T;
        case "set_google_oauth_app_credentials": {
            const cid = String(
                (a as { clientId?: string; client_id?: string }).clientId ??
                    (a as { client_id?: string }).client_id ??
                    ""
            );
            const sec = String(
                (a as { clientSecret?: string; client_secret?: string }).clientSecret ??
                    (a as { client_secret?: string }).client_secret ??
                    ""
            );
            oauthClientId = cid || oauthClientId;
            oauthClientSecret = sec || oauthClientSecret;
            return null as T;
        }
        case "list_available_google_calendars":
            return DEMO_GOOGLE_CALENDAR_CATALOG.map((c) => ({
                ...c,
                selected: googleCalendars.some(
                    (g) => g.google_calendar_id === c.google_calendar_id
                ),
            })) as unknown as T;
        case "get_app_version":
            return "1.14.2-demo" as unknown as T;
        case "refresh_tray_menu":
            return null as T;
        case "check_update_cmd":
            return false as unknown as T;
        case "apply_update_cmd":
            return null as T;
        default:
            throw new DemoInvokeError(cmd, `Unknown demo backend command: ${cmd}`);
    }
    } catch (err) {
        if (err instanceof DemoInvokeError) throw err;
        if (err instanceof Error) throw new DemoInvokeError(cmd, err.message);
        throw new DemoInvokeError(cmd, "Unexpected demo backend error");
    }
}
