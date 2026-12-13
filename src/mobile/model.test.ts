import {describe, expect, it} from "vitest";
import {calendarBlocks, clipLog, dateAtHour, dateValue, dayStart, filterVisibleCalendarBlocks, logKey, mergeBlockLogs, minCalendarBlockSeconds, nextDay, rangeFor, type Block} from "./model";
import type {MobileLog, Settings} from "./api";

const settings: Settings = {day_start_hour: 6, min_app_duration: 0, min_log_duration: 1,
    max_attach_distance: 30, lookahead_window: 60, min_timeblock_duration: 1,
    notes_enabled: true, use_bar_usage_chart: false};
function log(id: number, start: number, end: number, packageName = "app", deviceUuid?: string): MobileLog {
    return {id, package_name: packageName, app_label: "Page", app_name: "App", start_timestamp: start,
        end_timestamp: end, duration: (end - start) / 1000, category: null,
        ...(deviceUuid ? {device_uuid: deviceUuid, device_name: deviceUuid} : {})};
}

describe("Android usage date boundaries", () => {
    it("counts activity before the configured start hour in the previous day", () => {
        expect(dateValue(dayStart(new Date(2026, 9, 15, 5, 59), 6))).toBe("2026-10-14");
        expect(dateValue(dayStart(new Date(2026, 9, 15, 6), 6))).toBe("2026-10-15");
    });
    it("starts the week on Monday, including early Monday activity in the previous week", () => {
        const range = rangeFor("Week", new Date(2026, 9, 12, 5), 6, "", "");
        expect(new Date(range.startMs)).toEqual(new Date(2026, 9, 5, 6));
        expect(new Date(range.endMs)).toEqual(new Date(2026, 9, 12, 6));
    });
    it("makes custom end dates inclusive using local calendar arithmetic", () => {
        const range = rangeFor("Custom", new Date(), 6, "2026-10-01", "2026-10-15");
        expect(new Date(range.startMs)).toEqual(new Date(2026, 9, 1, 6));
        expect(new Date(range.endMs)).toEqual(new Date(2026, 9, 16, 6));
    });
    it("keeps the configured local hour over the daylight-saving transition", () => {
        const start = dateAtHour("2026-10-31", 6);
        const end = nextDay(start);
        expect(end.getHours()).toBe(6);
        expect(dateValue(end)).toBe("2026-11-01");
    });
});

describe("mobile calendar activity", () => {
    it("clips cross-boundary sessions and preserves the original records", () => {
        const source = log(1, 0, 120000);
        expect(clipLog(source, 30000, 90000).duration).toBe(60);
        expect(source.duration).toBe(120);
    });
    it("groups same-app sessions while keeping gaps out of active duration", () => {
        const blocks = calendarBlocks([log(1, 0, 60000), log(2, 90000, 150000), log(3, 65000, 85000, "other")], 0, 200000, settings);
        expect(blocks).toHaveLength(2);
        expect(blocks[0]).toMatchObject({start: 0, end: 150000, activeSeconds: 120});
        expect(blocks[0].logs.map(entry => entry.id)).toEqual([1, 2]);
    });
    it("filters short blocks after merging and never merges different apps", () => {
        const blocks = calendarBlocks([log(1, 0, 50000), log(2, 50000, 100000, "other")], 0, 100000,
            {...settings, min_timeblock_duration: 60});
        expect(blocks).toEqual([]);
    });
    it("keeps logs from different devices in separate blocks and gives unique keys", () => {
        const blocks = calendarBlocks([
            log(1, 0, 60000, "Code", "phone"),
            log(1, 10000, 70000, "Code", "desktop"),
        ], 0, 100000, settings);
        expect(blocks).toHaveLength(2);
        expect(blocks.map(b => b.id)).toEqual(["phone:1", "desktop:1"]);
        expect(logKey(log(7, 0, 1000, "app", "desktop"))).toBe("desktop:7");
    });
    it("scales minimum visible block thresholds across view density and zoom", () => {
        expect(minCalendarBlockSeconds("week", 14, 300)).toBe(3600);
        expect(minCalendarBlockSeconds("week", 28, 300)).toBe(1800);
        expect(minCalendarBlockSeconds("week", 56, 300)).toBe(900);
        expect(minCalendarBlockSeconds("week", 84, 300)).toBe(600);
        expect(minCalendarBlockSeconds("day", 14, 300)).toBe(1800);
        expect(minCalendarBlockSeconds("day", 28, 300)).toBe(900);
        expect(minCalendarBlockSeconds("day", 56, 300)).toBe(450);
        expect(minCalendarBlockSeconds("day", 84, 300)).toBe(300);
        expect(minCalendarBlockSeconds("day", 56, 1200)).toBe(1200);
    });
    it("filters short and narrow-span blocks below the readable threshold", () => {
        const block = (id: string, spanSec: number, activeSec: number): Block => ({
            id, packageName: id, title: id, start: 0, end: spanSec * 1000,
            activeSeconds: activeSec, logs: [],
        });
        const sample = [
            block("ten", 600, 600),
            block("twenty", 1200, 1200),
            block("fortyFive", 2700, 2700),
            block("narrowInflated", 600, 2000),
            block("sparseLong", 2400, 400),
        ];
        expect(filterVisibleCalendarBlocks(sample, "day", 28, 300).map(b => b.id)).toEqual(["twenty", "fortyFive"]);
        expect(filterVisibleCalendarBlocks(sample, "day", 56, 300).map(b => b.id)).toEqual(["ten", "twenty", "fortyFive", "narrowInflated"]);
        expect(filterVisibleCalendarBlocks(sample, "week", 28, 300).map(b => b.id)).toEqual(["fortyFive"]);
        expect(filterVisibleCalendarBlocks(sample, "week", 56, 300).map(b => b.id)).toEqual(["twenty", "fortyFive"]);
    });
});

describe("time block activity", () => {
    it("merges logs per device and exact title like the desktop, longest first", () => {
        const other = {...log(4, 50_000, 51_000), app_label: "Other"};
        const rows = mergeBlockLogs([log(2, 30_000, 40_000), other, log(1, 0, 5_000), log(3, 10_000, 20_000, "app", "desktop")]);
        expect(rows.map(row => [row.label, row.logs.map(l => l.id), row.duration, row.start])).toEqual([
            ["Page", [1, 2], 15, 0],
            ["Page", [3], 10, 10_000],
            ["Other", [4], 1, 50_000],
        ]);
    });
});
