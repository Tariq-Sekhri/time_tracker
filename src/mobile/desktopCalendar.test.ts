import {expect, it} from "vitest";
import type {MobileAppRules, MobileLog} from "./api";
import {compilePattern, createCalendarFromAppRules, createDesktopCalendar, desktopCalendarBlocks, textColorFor} from "./desktopCalendar";

it("merges related activity under its desktop category and preserves long idle gaps", () => {
    const calendar = createDesktopCalendar({
        settings: {day_start_hour: 8, min_log_duration: 10, max_attach_distance: 400,
            lookahead_window: 500, min_timeblock_duration: 300},
        categories: [{name: "Coding", color: "#0000ff", visible: true}],
        rules: [{pattern: "^(IDE|Terminal)$", category: "Coding"}],
        skipped: [],
    });
    const log = (id: number, app: string, start: number, duration: number): MobileLog => ({
        id, app_name: app, package_name: app, start_timestamp: start * 1000, end_timestamp: (start + duration) * 1000,
        duration, app_label: null, category: null,
    });
    const logs = [log(1, "Terminal", 25, 5), log(2, "IDE", 30, 150),
        log(3, "Terminal", 220, 150), log(4, "IDE", 1_200, 400)];
    expect(desktopCalendarBlocks(logs, 0, 2_000_000, calendar)).toMatchObject([
        {title: "Coding", start: 30_000, end: 370_000, activeSeconds: 305},
        {title: "Coding", start: 1_200_000, end: 1_600_000, activeSeconds: 400},
    ]);
});

it("compiles AppRules with subcategories, skipped apps, Rust hex escapes, app groups, and text contrast", () => {
    expect(compilePattern("Adobe\\x{00AE} Reader")?.test("Adobe® Reader")).toBe(true);
    expect(textColorFor("#ffffff")).toBe("#111318");
    expect(textColorFor("#1d4ed8")).toBe("#ffffff");

    const rules: MobileAppRules = {
        categories: [
            {id: 1, name: "Work", priority: 10, color: "#1d4ed8", regex_enabled: true, is_visible: true, in_stats: true, parent_id: null},
            {id: 2, name: "Docs", priority: 1, color: "#60a5fa", regex_enabled: true, is_visible: true, in_stats: true, parent_id: 1},
            {id: 3, name: "Browsing", priority: 10, color: "#22c55e", regex_enabled: true, is_visible: true, in_stats: true, parent_id: null},
            {id: 4, name: "Miscellaneous", priority: 0, color: null, regex_enabled: true, is_visible: true, in_stats: true, parent_id: null},
        ],
        regexes: [
            {id: 1, category_id: 2, pattern: "Docs"},
            {id: 2, category_id: 3, pattern: "Chrome"},
            {id: 3, category_id: 4, pattern: ".*"},
        ],
        appGroups: [
            {id: 1, name: "Browser", pattern: "Chrome"},
            {id: 2, name: "Design Docs", pattern: "Chrome Design Docs"},
        ],
        skippedApps: [{id: 1, pattern: "^System UI$"}],
    };
    const settings = {
        day_start_hour: 0,
        min_log_duration: 1,
        max_attach_distance: 60,
        lookahead_window: 120,
        min_timeblock_duration: 60,
    };
    const calendar = createCalendarFromAppRules(rules, settings);
    const logs: MobileLog[] = [
        {id: 1, app_name: "Chrome Design Docs", package_name: "com.chrome", app_label: null, start_timestamp: 10_000, end_timestamp: 130_000, duration: 120, category: null},
        {id: 2, app_name: "System UI", package_name: "com.android.systemui", app_label: "System UI", start_timestamp: 140_000, end_timestamp: 260_000, duration: 120, category: null},
    ];
    // Subcategory "Docs" runs inside Work's priority slot ahead of Browsing's own rule, resolving to parent "Work".
    expect(desktopCalendarBlocks(logs, 0, 500_000, calendar)).toMatchObject([
        {title: "Work", activeSeconds: 120},
    ]);
    expect(calendar.resolveAppGroup("Chrome Design Docs")).toBe("Design Docs");
});
