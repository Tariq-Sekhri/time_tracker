/* @vitest-environment jsdom */
import {act, cleanup, createEvent, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {QueryClient, QueryClientProvider} from "@tanstack/react-query";
import {afterEach, beforeAll, describe, expect, it, vi} from "vitest";
import type {CalendarBlock, MobileAppRules, MobileDevice, MobileLog, MobileState, SyncLevel} from "./api";
import {createCalendarFromAppRules, desktopCalendarBlocks, unsupportedMobilePatterns} from "./desktopCalendar";
import {calendarBlocks} from "./model";

const invokeMock = vi.fn();

vi.mock("@tauri-apps/api/core", () => ({
    invoke: (...args: unknown[]) => invokeMock(...args),
}));

import MobileApp from "./MobileApp";
import {ToastProvider} from "../Componants/Toast";

beforeAll(() => {
    HTMLDialogElement.prototype.showModal = function () {
        this.setAttribute("open", "");
    };
    HTMLDialogElement.prototype.close = function () {
        this.removeAttribute("open");
    };
    if (!window.matchMedia) {
        window.matchMedia = (() => ({
            matches: true,
            media: "",
            onchange: null,
            addListener: () => undefined,
            removeListener: () => undefined,
            addEventListener: () => undefined,
            removeEventListener: () => undefined,
            dispatchEvent: () => false,
        })) as unknown as typeof window.matchMedia;
    }
    if (!globalThis.ResizeObserver) {
        globalThis.ResizeObserver = class {
            observe() {}
            unobserve() {}
            disconnect() {}
        };
    }
});

afterEach(() => {
    cleanup();
    invokeMock.mockReset();
    localStorage.removeItem("time-tracker.mobile.calendar-position");
    window.history.replaceState(null, "", "#usage");
});

function createHarness(
    googleCalendar?: NonNullable<MobileState["googleCalendar"]>,
    options?: {
        readOnly?: boolean;
        registered?: boolean;
        active?: boolean;
        permissionsUsage?: boolean;
        hasLocalChanges?: boolean;
        server?: string | null;
        syncLevel?: SyncLevel;
        appRules?: MobileAppRules | null;
        manualEntries?: MobileState["manualEntries"];
        localLogs?: MobileLog[];
    },
) {
    const now = Date.now();
    const readOnly = options?.readOnly ?? false;
    const registered = options?.registered ?? true;
    const active = options?.active ?? registered;
    const permissionsUsage = options?.permissionsUsage ?? true;
    const hasLocalChanges = options?.hasLocalChanges ?? false;
    const server = options?.server !== undefined ? options.server : "sync.example.test";
    let syncLevel: SyncLevel = options?.syncLevel ?? "standard";
    let nextRuleId = 1000;
    let appRules: MobileAppRules | null = options?.appRules
        ? {
            categories: options.appRules.categories.map(c => ({...c})),
            regexes: options.appRules.regexes.map(r => ({...r})),
            appGroups: options.appRules.appGroups.map(g => ({...g})),
            skippedApps: options.appRules.skippedApps.map(s => ({...s})),
        }
        : null;
    const devices: MobileDevice[] = [
        {
            uuid: "phone-1",
            name: "Pixel",
            is_local: true,
            is_tracking: false,
            last_sync_id: 5,
            in_cal: true,
            in_stats: true,
            available_on_server: true,
            has_local_logs: true,
        },
        {
            uuid: "desktop-1",
            name: "Studio PC",
            is_local: false,
            is_tracking: false,
            last_sync_id: 0,
            in_cal: true,
            in_stats: true,
            available_on_server: true,
            has_local_logs: false,
        },
        {
            uuid: "old-laptop",
            name: "Old Laptop",
            is_local: false,
            is_tracking: false,
            last_sync_id: 3,
            in_cal: true,
            in_stats: false,
            available_on_server: false,
            has_local_logs: true,
        },
    ];
    let localLogs: MobileLog[] = options?.localLogs ?? [
        {
            id: 1,
            package_name: "com.example.phone",
            app_label: "Notes App",
            app_name: "Notes App",
            start_timestamp: now - 360_000,
            end_timestamp: now - 60_000,
            duration: 300,
            category: null,
            device_uuid: "phone-1",
            device_name: "Pixel",
            is_remote: false,
        },
    ];
    let remoteLogs: MobileLog[] = [
        {
            id: 1,
            package_name: "Visual Studio Code",
            app_label: "Visual Studio Code",
            app_name: "Visual Studio Code",
            start_timestamp: now - 420_000,
            end_timestamp: now - 60_000,
            duration: 360,
            category: null,
            device_uuid: "desktop-1",
            device_name: "Studio PC",
            is_remote: true,
        },
    ];
    let timer: MobileState["timer"] = null;
    const manualEntries: MobileState["manualEntries"] = options?.manualEntries ?? [];
    const calls: Array<{operation: string; payload: Record<string, unknown>}> = [];
    let syncedDayStart = 0;

    const currentState = (): MobileState => ({
        permissions: {usage: permissionsUsage, browser: true, media: true},
        googleCalendar: googleCalendar && {...googleCalendar},
        settings: {
            day_start_hour: syncedDayStart,
            min_app_duration: 0,
            min_log_duration: 1,
            max_attach_distance: 30,
            lookahead_window: 60,
            min_timeblock_duration: 60,
            notes_enabled: false,
            use_bar_usage_chart: false,
        },
        sync: {
            server,
            syncLevel,
            registered,
            active,
            uuid: registered ? "phone-1" : null,
            name: "Pixel",
            nextSyncSeconds: 45,
            readOnly,
            hasLocalChanges,
        },
        devices: devices.map(device => ({...device})),
        manualEntries,
        timer,
        timerStatus: "CONNECTED",
        projects: [],
        version: "0.5.4",
        firstLogMs: now - 420_000,
    });

    invokeMock.mockImplementation(async (_command: string, rawArgs: {operation: string; payload?: Record<string, unknown>}) => {
        const operation = rawArgs.operation;
        const payload = rawArgs.payload ?? {};
        calls.push({operation, payload});
        switch (operation) {
            case "state":
                return currentState();
            case "import":
                return null;
            case "calendar.permission":
                googleCalendar!.allowed = true;
                return null;
            case "calendar.sources":
                return [{key: "personal", name: "Personal", account: "calendar@example.test"}];
            case "calendar.select":
                googleCalendar!.selected = payload.selected ? [String(payload.key)] : [];
                return null;
            case "calendar.events": {
                const start = String(payload.firstDay);
                const end = new Date(`${start}T00:00:00Z`);
                end.setUTCDate(end.getUTCDate() + 1);
                return [{id: "event", title: "Team planning", start, end: end.toISOString().slice(0, 10), allDay: true, calendar: "Personal"}];
            }
            case "timer.save":
                timer = {
                    session_id: timer?.session_id ?? "session-1",
                    title: String(payload.title ?? ""),
                    project_name: (payload.project as string | null | undefined) ?? null,
                    start_time: timer?.start_time ?? Math.floor(Date.now() / 1000) - 90,
                };
                return null;
            case "timer.stop":
                timer = null;
                return null;
            case "sync.devices":
                return devices.map(device => ({...device}));
            case "sync.subscribe": {
                const target = devices.find(device => device.uuid === payload.uuid)!;
                target.is_tracking = true;
                target.in_cal = true;
                target.in_stats = true;
                target.has_local_logs = true;
                return {downloaded: 2};
            }
            case "sync.subscribeAll": {
                let subscribed = 0;
                for (const device of devices) {
                    if (!device.is_local && (!device.role || device.role === "logger") && device.available_on_server && !device.is_tracking) {
                        device.is_tracking = true;
                        device.in_cal = true;
                        device.in_stats = true;
                        device.has_local_logs = true;
                        subscribed++;
                    }
                }
                return {subscribed, downloaded: subscribed * 2};
            }
            case "sync.connectToken":
                return "Connected read-only";
            case "sync.resetLocal":
                return "Reloaded fresh data from server (read-only)";
            case "sync.unsubscribe": {
                const target = devices.find(device => device.uuid === payload.uuid)!;
                target.is_tracking = false;
                target.in_cal = false;
                target.in_stats = false;
                target.has_local_logs = false;
                remoteLogs = remoteLogs.filter(log => log.device_uuid !== payload.uuid);
                return null;
            }
            case "device.update": {
                const target = devices.find(device => device.uuid === payload.uuid)!;
                if (typeof payload.in_cal === "boolean") target.in_cal = payload.in_cal;
                if (typeof payload.in_stats === "boolean") target.in_stats = payload.in_stats;
                return null;
            }
            case "sync.setLevel":
                syncLevel = payload.level === "full" ? "full" : "standard";
                return syncLevel;
            case "sync.now":
                return "Downloaded 1 log, notes synced";
            case "rules.get":
                return appRules
                    ? {
                        categories: appRules.categories.map(c => ({...c})),
                        regexes: appRules.regexes.map(r => ({...r})),
                        appGroups: appRules.appGroups.map(g => ({...g})),
                        skippedApps: appRules.skippedApps.map(s => ({...s})),
                    }
                    : null;
            case "rules.category.create": {
                const id = nextRuleId++;
                appRules?.categories.push({
                    id,
                    name: String(payload.name),
                    priority: Number(payload.priority ?? 0),
                    color: (payload.color as string | null | undefined) ?? null,
                    parent_id: (payload.parent_id as number | null | undefined) ?? null,
                    regex_enabled: payload.regex_enabled !== false,
                    is_visible: payload.is_visible !== false,
                    in_stats: payload.in_stats !== false,
                });
                return id;
            }
            case "rules.category.update": {
                const target = appRules?.categories.find(c => c.id === payload.id);
                if (target) {
                    target.name = String(payload.name);
                    target.priority = Number(payload.priority);
                    target.color = (payload.color as string | null | undefined) ?? null;
                    if (typeof payload.regex_enabled === "boolean") target.regex_enabled = payload.regex_enabled;
                    if (typeof payload.is_visible === "boolean") target.is_visible = payload.is_visible;
                    if (typeof payload.in_stats === "boolean") target.in_stats = payload.in_stats;
                }
                return null;
            }
            case "rules.category.delete": {
                if (appRules) {
                    const id = Number(payload.id);
                    const subIds = new Set(appRules.categories.filter(c => c.parent_id === id).map(c => c.id));
                    if (payload.cascade) {
                        appRules.regexes = appRules.regexes.filter(r => r.category_id !== id && !subIds.has(r.category_id));
                        appRules.categories = appRules.categories.filter(c => c.id !== id && !subIds.has(c.id));
                    } else {
                        for (const cat of appRules.categories) {
                            if (cat.parent_id === id) cat.parent_id = null;
                        }
                        appRules.categories = appRules.categories.filter(c => c.id !== id);
                    }
                }
                return null;
            }
            case "rules.regex.create": {
                const id = nextRuleId++;
                appRules?.regexes.push({id, category_id: Number(payload.category_id), pattern: String(payload.pattern)});
                return id;
            }
            case "rules.regex.update": {
                const target = appRules?.regexes.find(r => r.id === payload.id);
                if (target) {
                    target.category_id = Number(payload.category_id);
                    target.pattern = String(payload.pattern);
                }
                return null;
            }
            case "rules.regex.delete":
                if (appRules) appRules.regexes = appRules.regexes.filter(r => r.id !== payload.id);
                return null;
            case "rules.group.create": {
                const id = nextRuleId++;
                appRules?.appGroups.push({id, name: String(payload.name), pattern: String(payload.pattern)});
                return id;
            }
            case "rules.group.update": {
                const target = appRules?.appGroups.find(g => g.id === payload.id);
                if (target) {
                    target.name = String(payload.name);
                    target.pattern = String(payload.pattern);
                }
                return null;
            }
            case "rules.group.delete":
                if (appRules) appRules.appGroups = appRules.appGroups.filter(g => g.id !== payload.id);
                return null;
            case "skipped.count":
                return 2;
            case "skipped.add": {
                const id = nextRuleId++;
                appRules?.skippedApps.push({id, pattern: String(payload.pattern)});
                return 2;
            }
            case "skipped.update": {
                const target = appRules?.skippedApps.find(s => s.id === payload.id);
                if (target) target.pattern = String(payload.pattern);
                return null;
            }
            case "skipped.delete":
                if (appRules) appRules.skippedApps = appRules.skippedApps.filter(s => s.id !== payload.id);
                return null;
            case "skipped.clear":
                if (appRules) appRules.skippedApps = [];
                return null;
            case "usage": {
                const selected = payload.deviceUuid as string | undefined;
                const includeLocal = selected ? selected === "phone-1" : devices[0].in_stats;
                const includeDesktop = selected ? selected === "desktop-1" : (devices[1].is_tracking || devices[1].has_local_logs) && devices[1].in_stats;
                const apps = [
                    ...(includeLocal ? [{packageName: "com.example.phone", label: "Notes App", seconds: 300}] : []),
                    ...(includeDesktop ? [{packageName: "Visual Studio Code", label: "Visual Studio Code", seconds: 360}] : []),
                ];
                return {
                    total: apps.reduce((sum, app) => sum + app.seconds, 0),
                    apps,
                    days: [{date: "2026-11-21", seconds: apps.reduce((sum, app) => sum + app.seconds, 0)}],
                };
            }
            case "calendar.blocks": {
                const selected = payload.deviceUuid as string | undefined;
                const dayBounds = (payload.dayBounds as number[]) ?? [];
                const rows = resolveCalendarLogs(selected);
                const settings = currentState().settings;
                const compiled = appRules && appRules.categories.length && appRules.regexes.length
                    ? createCalendarFromAppRules(appRules, settings)
                    : null;
                const blocks: CalendarBlock[] = [];
                for (let i = 0; i + 1 < dayBounds.length; i++) {
                    const from = dayBounds[i];
                    const to = dayBounds[i + 1];
                    const relevant = rows.filter(log =>
                        log.start_timestamp < to && (log.end_timestamp ?? log.start_timestamp + log.duration * 1000) > from,
                    );
                    const dayBlocks = compiled
                        ? desktopCalendarBlocks(relevant, from, to, compiled)
                        : calendarBlocks(relevant, from, to, settings);
                    for (const block of dayBlocks) {
                        blocks.push({
                            id: `${from}:${block.id}`,
                            dayStart: from,
                            dayEnd: to,
                            packageName: block.packageName,
                            title: block.title,
                            color: compiled ? compiled.categories.get(block.title)?.color ?? null : null,
                            start: block.start,
                            end: block.end,
                            activeSeconds: block.activeSeconds,
                            deviceUuid: block.deviceUuid ?? null,
                            deviceName: block.deviceName ?? null,
                        });
                    }
                }
                return {
                    blocks,
                    desktopRules: !!compiled,
                    unsupportedCount: appRules ? unsupportedMobilePatterns(appRules).length : 0,
                    logCount: rows.length,
                };
            }
            case "calendar.blockLogs": {
                const selected = payload.deviceUuid as string | undefined;
                const dayStart = Number(payload.dayStart);
                const dayEnd = Number(payload.dayEnd);
                const blockId = String(payload.blockId);
                const rows = resolveCalendarLogs(selected);
                const settings = currentState().settings;
                const compiled = appRules && appRules.categories.length && appRules.regexes.length
                    ? createCalendarFromAppRules(appRules, settings)
                    : null;
                const relevant = rows.filter(log =>
                    log.start_timestamp < dayEnd && (log.end_timestamp ?? log.start_timestamp + log.duration * 1000) > dayStart,
                );
                const dayBlocks = compiled
                    ? desktopCalendarBlocks(relevant, dayStart, dayEnd, compiled)
                    : calendarBlocks(relevant, dayStart, dayEnd, settings);
                const match = dayBlocks.find(block => `${dayStart}:${block.id}` === blockId);
                const logs = match?.logs ?? [];
                const groupNames: Record<string, string> = {};
                if (compiled) {
                    for (const log of logs) {
                        const label = log.app_label || log.app_name;
                        if (!(label in groupNames)) groupNames[label] = compiled.resolveAppGroup(label);
                    }
                }
                return {logs, groupNames};
            }
            case "logs": {
                const selected = payload.deviceUuid as string | undefined;
                const scope = (payload.scope as string | undefined) ?? "logs";
                const rows: MobileLog[] = [];
                const allowLocal = selected ? selected === "phone-1" : scope !== "calendar" || devices[0].in_cal;
                const allowDesktop = selected
                    ? selected === "desktop-1"
                    : (devices[1].is_tracking || devices[1].has_local_logs) && (scope !== "calendar" || devices[1].in_cal);
                if (allowLocal) rows.push(...localLogs);
                if (allowDesktop) rows.push(...remoteLogs);
                return payload.offset ? [] : rows;
            }
            case "log.delete": {
                if (payload.is_remote) {
                    remoteLogs = remoteLogs.filter(log => !(log.id === payload.id && log.device_uuid === payload.device_uuid));
                } else {
                    localLogs = localLogs.filter(log => log.id !== payload.id);
                }
                return null;
            }
            default:
                return null;
        }
    });

    const resolveCalendarLogs = (selected?: string) => {
        const rows: MobileLog[] = [];
        const allowLocal = selected ? selected === "phone-1" : devices[0].in_cal;
        const allowDesktop = selected
            ? selected === "desktop-1"
            : (devices[1].is_tracking || devices[1].has_local_logs) && devices[1].in_cal;
        if (allowLocal) rows.push(...localLogs);
        if (allowDesktop) rows.push(...remoteLogs);
        return rows;
    };

    const queryClient = new QueryClient({defaultOptions: {queries: {retry: false}}});
    return {devices, calls, queryClient, setSyncedDayStart: (hour: number) => { syncedDayStart = hour; }};
}

it("saves only local settings edits when background sync updates grouping", async () => {
    const user = userEvent.setup();
    const {calls, queryClient, setSyncedDayStart} = createHarness();
    render(<QueryClientProvider client={queryClient}><ToastProvider><MobileApp /></ToastProvider></QueryClientProvider>);
    const nav = await screen.findByRole("navigation", {name: "Main navigation"});
    await user.click(within(nav).getByRole("button", {name: "Settings"}));
    await user.click(screen.getByRole("checkbox", {name: "Use bar chart by default"}));

    setSyncedDayStart(7);
    await act(() => queryClient.invalidateQueries({queryKey: ["mobile-state"]}));
    await waitFor(() => expect((screen.getByRole("spinbutton", {name: /Day starts at hour/}) as HTMLInputElement).value).toBe("7"));

    await user.click(screen.getByRole("button", {name: "Save settings"}));
    await waitFor(() => expect(calls.filter(call => call.operation === "settings.save")).toEqual([
        {operation: "settings.save", payload: {use_bar_usage_chart: true}},
    ]));
});

it("shows imported events in a Monday-start week and restores the view after visiting Settings", async () => {
    const user = userEvent.setup();
    const {calls, queryClient} = createHarness({allowed: false, selected: []});
    render(<QueryClientProvider client={queryClient}><ToastProvider><MobileApp /></ToastProvider></QueryClientProvider>);
    const nav = await screen.findByRole("navigation", {name: "Main navigation"});
    await user.click(within(nav).getByRole("button", {name: "Settings"}));
    await user.click(screen.getByRole("button", {name: "Allow calendar access"}));
    const source = (await screen.findByRole("checkbox", {name: /Personal/})) as HTMLInputElement;
    await user.click(source);
    await waitFor(() => expect(source.checked).toBe(true));

    const openCalendar = () => user.click(within(nav).getByRole("button", {name: "Calendar"}));
    await openCalendar();
    await user.click(screen.getByRole("button", {name: "Week"}));
    const previousWeek = screen.getByRole("button", {name: "Previous week"});
    await user.click(previousWeek);
    await waitFor(() => {
        const weekRequest = [...calls].reverse().find(call => call.operation === "calendar.events")!;
        const start = new Date(`${weekRequest.payload.firstDay}T00:00:00Z`);
        const end = new Date(`${weekRequest.payload.endDay}T00:00:00Z`);
        expect(start.getUTCDay()).toBe(1);
        expect(+end - +start).toBe(7 * 86_400_000);
    });
    const selectedDate = (screen.getByLabelText("Selected day") as HTMLInputElement).value;
    await user.click(await screen.findByText("Team planning"));
    const event = screen.getByRole("dialog", {name: "Team planning"});
    expect(within(event).getByText("All day")).toBeTruthy();
    await user.click(within(event).getByRole("button", {name: "Close dialog"}));

    await user.click(within(nav).getByRole("button", {name: "Settings"}));
    const selectedSource = (await screen.findByRole("checkbox", {name: /Personal/})) as HTMLInputElement;
    await user.click(selectedSource);
    await waitFor(() => expect(selectedSource.checked).toBe(false));
    await openCalendar();
    expect(screen.getByRole("button", {name: "Week"}).getAttribute("aria-pressed")).toBe("true");
    expect((screen.getByLabelText("Selected day") as HTMLInputElement).value).toBe(selectedDate);
    expect(screen.queryByText("Team planning")).toBeNull();
    queryClient.clear();
});

describe("MobileApp remote device log sync", () => {
    it("supports subscribing, toggling visibility, removing old device logs, and filtering usage/logs/calendar", async () => {
        const user = userEvent.setup();
        const {calls, queryClient} = createHarness();

        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <MobileApp />
                </ToastProvider>
            </QueryClientProvider>,
        );

        await screen.findByText("Notes App");
        const nav = screen.getByRole("navigation", {name: "Main navigation"});

        // Navigate to Settings -> Sync and subscribe to Studio PC
        await user.click(within(nav).getByRole("button", {name: "Settings"}));
        await user.click(await screen.findByRole("button", {name: "Sync"}));
        await screen.findByText("Studio PC");
        const studioCard = screen.getByText("Studio PC").closest(".device")! as HTMLElement;
        await user.click(within(studioCard).getByRole("button", {name: "Subscribe"}));
        await screen.findByText("Added 2 logs from Studio PC");
        await waitFor(() => expect(within(studioCard).getByRole("button", {name: "Subscribed"})).toBeTruthy());

        // Toggle Studio PC stats visibility off, then back on
        const studioStats = within(studioCard).getByLabelText("Stats") as HTMLInputElement;
        expect(studioStats.checked).toBe(true);
        await user.click(studioStats);
        await waitFor(() => expect(calls.some(c => c.operation === "device.update" && c.payload.uuid === "desktop-1" && c.payload.in_stats === false)).toBe(true));
        await user.click(within(studioCard).getByLabelText("Stats"));

        // Verify offline device with downloaded logs shows warning and Remove logs confirmation
        const oldCard = screen.getByText("Old Laptop").closest(".device")! as HTMLElement;
        expect(within(oldCard).getByText("No longer on server — downloaded logs kept locally")).toBeTruthy();
        await user.click(within(oldCard).getByRole("button", {name: "Remove logs"}));
        const removeDialog = await screen.findByRole("dialog", {name: "Remove downloaded logs?"});
        await user.click(within(removeDialog).getByRole("button", {name: "Remove logs"}));
        await waitFor(() => expect(calls.some(c => c.operation === "sync.unsubscribe" && c.payload.uuid === "old-laptop")).toBe(true));

        // Check Home device filter chips
        await user.click(within(nav).getByRole("button", {name: "Home"}));
        const homeFilter = await screen.findByRole("group", {name: "Filter by device"});
        await user.click(within(homeFilter).getByRole("button", {name: "Studio PC"}));
        await waitFor(() => {
            expect(calls.some(c => c.operation === "usage" && c.payload.scope === "stats" && c.payload.deviceUuid === "desktop-1")).toBe(true);
        });
        await screen.findByText("Visual Studio Code");

        // Navigate to Calendar -> View logs; verify both id=1 local & remote rows and delete payloads
        await user.click(within(nav).getByRole("button", {name: "Calendar"}));
        await user.click(await screen.findByRole("button", {name: "View logs"}));
        await screen.findByText("Notes App");
        await screen.findByText("Visual Studio Code");

        await user.click(screen.getByText("Visual Studio Code").closest("button")!);
        const remoteModal = await screen.findByRole("dialog", {name: "Visual Studio Code"});
        await user.click(within(remoteModal).getByRole("button", {name: "Remove log…"}));
        await screen.findByText(/It stays on its source device and the sync server/);
        await user.click(within(remoteModal).getByRole("button", {name: "Remove log"}));
        await waitFor(() => {
            expect(calls.some(c => c.operation === "log.delete" && c.payload.id === 1 && c.payload.device_uuid === "desktop-1" && c.payload.is_remote === true)).toBe(true);
        });

        await user.click(screen.getByText("Notes App").closest("button")!);
        const localModal = await screen.findByRole("dialog", {name: "Notes App"});
        await user.click(within(localModal).getByRole("button", {name: "Delete log…"}));
        await screen.findByText(/Its deletion will also be uploaded on the next sync/);
        await user.click(within(localModal).getByRole("button", {name: "Delete log"}));
        await waitFor(() => {
            expect(calls.some(c => c.operation === "log.delete" && c.payload.id === 1 && c.payload.is_remote === undefined)).toBe(true);
        });

        // Check Calendar device filter queries with scope="calendar" and selected device
        await user.click(within(nav).getByRole("button", {name: "Calendar"}));
        const calFilter = await screen.findByRole("group", {name: "Filter by device"});
        await user.click(within(calFilter).getByRole("button", {name: "Pixel (this phone)"}));
        await waitFor(() => {
            expect(calls.some(c => c.operation === "calendar.blocks" && c.payload.deviceUuid === "phone-1")).toBe(true);
        });

        queryClient.clear();
    });

    it("updates calendar zoom steps cleanly between 50% and 300% and resets to 100%", async () => {
        const user = userEvent.setup();
        const {queryClient} = createHarness();

        const {container} = render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <MobileApp />
                </ToastProvider>
            </QueryClientProvider>,
        );

        await screen.findByText("Notes App");
        const nav = screen.getByRole("navigation", {name: "Main navigation"});
        await user.click(within(nav).getByRole("button", {name: "Calendar"}));

        await waitFor(() => expect(container.querySelector(".mobile-calendar")).toBeTruthy());
        const getCalendarWrap = () => container.querySelector(".mobile-calendar") as HTMLElement;
        const zoomGroup = screen.getByRole("group", {name: "Calendar zoom"});
        const zoomOut = within(zoomGroup).getByRole("button", {name: "Zoom out"}) as HTMLButtonElement;
        const resetZoom = within(zoomGroup).getByRole("button", {name: "Reset zoom"}) as HTMLButtonElement;
        const zoomIn = within(zoomGroup).getByRole("button", {name: "Zoom in"}) as HTMLButtonElement;

        expect(resetZoom.textContent).toBe("100%");
        expect(resetZoom.disabled).toBe(true);
        expect(getCalendarWrap().style.getPropertyValue("--slot-height")).toBe("28px");

        await user.click(zoomIn);
        expect(resetZoom.textContent).toBe("150%");
        expect(resetZoom.disabled).toBe(false);
        expect(getCalendarWrap().style.getPropertyValue("--slot-height")).toBe("42px");

        await user.click(zoomOut);
        await user.click(zoomOut);
        expect(resetZoom.textContent).toBe("75%");
        expect(getCalendarWrap().style.getPropertyValue("--slot-height")).toBe("21px");
        expect(zoomOut.disabled).toBe(false);

        await user.click(zoomOut);
        expect(resetZoom.textContent).toBe("50%");
        expect(getCalendarWrap().style.getPropertyValue("--slot-height")).toBe("14px");
        expect(zoomOut.disabled).toBe(true);

        await user.click(resetZoom);
        expect(resetZoom.textContent).toBe("100%");
        expect(resetZoom.disabled).toBe(true);
        expect(getCalendarWrap().style.getPropertyValue("--slot-height")).toBe("28px");

        const calendar = getCalendarWrap().querySelector(".fc");
        expect(calendar).not.toBeNull();
        const touchesAt = (distance: number) => [{clientX: 0, clientY: 0}, {clientX: distance, clientY: 0}];
        fireEvent.touchStart(getCalendarWrap(), {touches: touchesAt(100)});
        const firstMove = createEvent.touchMove(getCalendarWrap(), {touches: touchesAt(125)});
        fireEvent(getCalendarWrap(), firstMove);
        expect(firstMove.defaultPrevented).toBe(true);
        expect(resetZoom.textContent).toBe("150%");
        fireEvent.touchMove(getCalendarWrap(), {touches: touchesAt(160)});
        expect(resetZoom.textContent).toBe("200%");
        expect(getCalendarWrap().querySelector(".fc")).toBe(calendar);
        fireEvent.touchEnd(getCalendarWrap(), {touches: []});

        queryClient.clear();
    });

    it("renders compact manual timer and supports Start, Save, and Stop", async () => {
        const user = userEvent.setup();
        const {calls, queryClient} = createHarness();

        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <MobileApp />
                </ToastProvider>
            </QueryClientProvider>,
        );

        const input = await screen.findByLabelText("What are you working on?") as HTMLInputElement;
        const startButton = screen.getByRole("button", {name: "Start"});
        expect(screen.queryByRole("button", {name: "Save"})).toBeNull();
        expect(screen.queryByRole("button", {name: "Stop"})).toBeNull();

        await user.type(input, "Deep work");
        await user.click(startButton);

        await waitFor(() => {
            expect(calls.some(c => c.operation === "timer.save" && c.payload.title === "Deep work" && c.payload.project === null)).toBe(true);
        });
        await screen.findByRole("button", {name: "Save"});
        const stopButton = screen.getByRole("button", {name: "Stop"});
        expect(screen.getByLabelText("Elapsed time")).toBeTruthy();

        await user.click(stopButton);
        await waitFor(() => {
            expect(calls.some(c => c.operation === "timer.stop")).toBe(true);
        });

        queryClient.clear();
    });

    it("supports read-only mode controls on Home, Logs, and Sync when connected", async () => {
        const user = userEvent.setup();
        const nowSec = Math.floor(Date.now() / 1000);
        const {calls, queryClient} = createHarness(undefined, {
            readOnly: true,
            registered: true,
            active: true,
            permissionsUsage: false,
            hasLocalChanges: true,
            manualEntries: [{
                session_id: "local-1",
                title: "Local test timer",
                project_name: null,
                start_time: nowSec - 120,
                end_time: nowSec - 30,
                synced: false,
            }],
        });

        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <MobileApp />
                </ToastProvider>
            </QueryClientProvider>,
        );

        await screen.findByText("Read-only");
        expect(screen.queryByText("Enable app usage tracking")).toBeNull();
        expect(screen.getByText(/Local only \(read-only\)/)).toBeTruthy();

        const nav = screen.getByRole("navigation", {name: "Main navigation"});
        await user.click(within(nav).getByRole("button", {name: "Settings"}));
        await user.click(await screen.findByRole("button", {name: "Sync"}));

        await screen.findByText("Read-only test mode");
        expect(screen.getByText("Local test edits are active on this device.")).toBeTruthy();
        expect(screen.queryByRole("button", {name: /Reupload all logs/})).toBeNull();

        await user.click(screen.getByRole("button", {name: "Pull from server"}));
        await waitFor(() => expect(calls.some(c => c.operation === "sync.now")).toBe(true));

        await user.click(screen.getByRole("button", {name: "Subscribe all"}));
        await waitFor(() => expect(calls.some(c => c.operation === "sync.subscribeAll")).toBe(true));

        await user.click(screen.getByRole("button", {name: "Reset local changes"}));
        const resetDialog = await screen.findByRole("dialog", {name: "Reset local changes?"});
        await user.click(within(resetDialog).getByRole("button", {name: "Continue"}));
        await waitFor(() => expect(calls.some(c => c.operation === "sync.resetLocal")).toBe(true));

        await user.click(within(nav).getByRole("button", {name: "Calendar"}));
        await user.click(await screen.findByRole("button", {name: "View logs"}));
        await user.click((await screen.findByText("Notes App")).closest("button")!);
        const logModal = await screen.findByRole("dialog", {name: "Notes App"});
        await user.click(within(logModal).getByRole("button", {name: "Delete log…"}));
        expect(within(logModal).getByText(/Read-only mode keeps changes on this device and will not upload deletions to the server/)).toBeTruthy();

        queryClient.clear();
    });

    it("supports read-only registration and token sign-in when unregistered", async () => {
        const user = userEvent.setup();
        const {calls, queryClient} = createHarness(undefined, {
            readOnly: true,
            registered: false,
            active: false,
            server: "http://10.0.2.2:8765",
        });

        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <MobileApp />
                </ToastProvider>
            </QueryClientProvider>,
        );

        await screen.findByText("Read-only");
        const nav = screen.getByRole("navigation", {name: "Main navigation"});
        await user.click(within(nav).getByRole("button", {name: "Settings"}));
        await user.click(await screen.findByRole("button", {name: "Sync"}));

        await screen.findByRole("button", {name: "Register read-only device"});
        expect(screen.queryByLabelText("Device role")).toBeNull();

        await user.click(screen.getByText("Or connect with an existing token"));
        await user.type(screen.getByLabelText("Device token or reader credential JSON"), "reader-token-123");
        await user.click(screen.getByRole("button", {name: "Connect with token"}));
        await waitFor(() => {
            expect(calls.some(c => c.operation === "sync.connectToken" && c.payload.token === "reader-token-123")).toBe(true);
        });

        queryClient.clear();
    });

    it("filters unreadable short blocks by view and zoom while keeping manual entries", async () => {
        const user = userEvent.setup();
        const nowDate = new Date();
        const todayStart = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate(), 0, 0, 0, 0).getTime();
        const makeLog = (id: number, pkg: string, name: string, hourOffset: number, durationSec: number): MobileLog => {
            const start = todayStart + hourOffset * 3_600_000;
            return {
                id,
                package_name: pkg,
                app_label: name,
                app_name: name,
                start_timestamp: start,
                end_timestamp: start + durationSec * 1000,
                duration: durationSec,
                category: null,
                device_uuid: "phone-1",
                device_name: "Pixel",
                is_remote: false,
            };
        };
        const {queryClient} = createHarness(undefined, {
            localLogs: [
                makeLog(10, "com.example.short", "Short Ten App", 10, 600),
                makeLog(11, "com.example.medium", "Medium Twenty App", 11, 1200),
                makeLog(12, "com.example.long", "Long FortyFive App", 13, 2700),
            ],
            manualEntries: [{
                session_id: "manual-short",
                title: "Quick Manual Note",
                project_name: null,
                start_time: Math.floor((todayStart + 15 * 3_600_000) / 1000),
                end_time: Math.floor((todayStart + 15 * 3_600_000) / 1000) + 300,
                synced: true,
            }],
        });

        render(
            <QueryClientProvider client={queryClient}>
                <ToastProvider>
                    <MobileApp />
                </ToastProvider>
            </QueryClientProvider>,
        );

        const nav = await screen.findByRole("navigation", {name: "Main navigation"});
        await user.click(within(nav).getByRole("button", {name: "Calendar"}));

        await screen.findByText(/Long FortyFive App/);
        expect(screen.getByText(/Medium Twenty App/)).toBeTruthy();
        expect(screen.getByText(/Quick Manual Note/)).toBeTruthy();
        expect(screen.queryByText(/Short Ten App/)).toBeNull();
        expect(screen.getByText("Showing blocks ≥ 15m (1 shorter hidden · zoom in for more)")).toBeTruthy();

        const zoomGroup = screen.getByRole("group", {name: "Calendar zoom"});
        await user.click(within(zoomGroup).getByRole("button", {name: "Zoom in"}));
        await user.click(within(zoomGroup).getByRole("button", {name: "Zoom in"}));

        await screen.findByText(/Short Ten App/);
        expect(screen.queryByText(/shorter hidden/)).toBeNull();

        await user.click(within(zoomGroup).getByRole("button", {name: "Reset zoom"}));
        await user.click(screen.getByRole("button", {name: "Week"}));

        await screen.findByText("Showing blocks ≥ 30m (2 shorter hidden · zoom in or tap a day)");
        expect(screen.getByText(/Long FortyFive App/)).toBeTruthy();
        expect(screen.getByText(/Quick Manual Note/)).toBeTruthy();
        expect(screen.queryByText(/Medium Twenty App/)).toBeNull();
        expect(screen.queryByText(/Short Ten App/)).toBeNull();

        queryClient.clear();
    });

    it("switches Sync level between standard and full and triggers immediate sync when active", async () => {
        const user = userEvent.setup();
        const {calls, queryClient} = createHarness(undefined, {syncLevel: "standard", active: true});

        render(<QueryClientProvider client={queryClient}><ToastProvider><MobileApp /></ToastProvider></QueryClientProvider>);
        const nav = await screen.findByRole("navigation", {name: "Main navigation"});
        await user.click(within(nav).getByRole("button", {name: "Settings"}));
        await user.click(screen.getByRole("button", {name: "Sync"}));

        const select = await screen.findByLabelText("Sync level");
        expect((select as HTMLSelectElement).value).toBe("standard");
        await user.selectOptions(select, "full");

        await waitFor(() => {
            expect(calls.some(c => c.operation === "sync.setLevel" && c.payload.level === "full")).toBe(true);
            expect(calls.some(c => c.operation === "sync.now")).toBe(true);
        });
        expect((screen.getByLabelText("Sync level") as HTMLSelectElement).value).toBe("full");

        queryClient.clear();
    });

    it("manages Matching rules, Categories, App Groups, and Skipped Apps in App Rules", async () => {
        const user = userEvent.setup();
        const {calls, queryClient} = createHarness(undefined, {
            appRules: {
                categories: [
                    {id: 1, name: "Coding", priority: 10, color: "#1d4ed8", regex_enabled: true, is_visible: true, in_stats: true, parent_id: null},
                    {id: 2, name: "Miscellaneous", priority: 0, color: null, regex_enabled: true, is_visible: true, in_stats: true, parent_id: null},
                ],
                regexes: [
                    {id: 10, category_id: 1, pattern: "VS Code"},
                    {id: 11, category_id: 2, pattern: ".*"},
                ],
                appGroups: [{id: 20, name: "Browsers", pattern: "Chrome"}],
                skippedApps: [],
            },
        });

        render(<QueryClientProvider client={queryClient}><ToastProvider><MobileApp /></ToastProvider></QueryClientProvider>);
        const nav = await screen.findByRole("navigation", {name: "Main navigation"});
        await user.click(within(nav).getByRole("button", {name: "Rules"}));

        await screen.findByText("VS Code");
        expect(screen.getByText(".*")).toBeTruthy();
        expect(screen.queryByLabelText("Edit rule .*")).toBeNull();
        expect(screen.queryByLabelText("Delete rule .*")).toBeNull();
        expect(screen.getByLabelText("Edit rule VS Code")).toBeTruthy();

        await user.click(screen.getByRole("button", {name: "+ Add rule"}));
        const addRuleDialog = screen.getByRole("dialog", {name: "Add matching rule"});
        await user.type(within(addRuleDialog).getByLabelText("Pattern"), "JetBrains");
        await user.click(within(addRuleDialog).getByRole("button", {name: "Save"}));
        await screen.findByText("JetBrains");
        expect(calls.some(c => c.operation === "rules.regex.create" && c.payload.category_id === 1 && c.payload.pattern === "JetBrains")).toBe(true);

        await user.click(screen.getByRole("tab", {name: "Categories"}));
        await screen.findByRole("button", {name: "Add subcategory under Coding"});
        await user.click(screen.getByRole("button", {name: "Add subcategory under Coding"}));
        const addSubDialog = screen.getByRole("dialog", {name: "Add subcategory"});
        await user.type(within(addSubDialog).getByLabelText("Name"), "Rust");
        await user.click(within(addSubDialog).getByRole("button", {name: "Save"}));
        await screen.findByText("Rust");
        expect(calls.some(c => c.operation === "rules.category.create" && c.payload.parent_id === 1 && c.payload.name === "Rust")).toBe(true);

        await user.click(screen.getByRole("button", {name: "Delete category Coding"}));
        const delCatDialog = screen.getByRole("dialog", {name: "Delete “Coding”?"});
        await user.click(within(delCatDialog).getByRole("button", {name: "Cascade delete"}));
        await waitFor(() => expect(calls.some(c => c.operation === "rules.category.delete" && c.payload.id === 1 && c.payload.cascade === true)).toBe(true));

        await user.click(screen.getByRole("tab", {name: "App Groups"}));
        await user.click(screen.getByRole("button", {name: "+ Add group"}));
        const addGroupDialog = screen.getByRole("dialog", {name: "Add app group"});
        await user.type(within(addGroupDialog).getByLabelText("Group name"), "Terminals");
        await user.type(within(addGroupDialog).getByLabelText("Pattern"), "Warp");
        await user.click(within(addGroupDialog).getByRole("button", {name: "Save"}));
        await screen.findByText("Terminals");
        expect(calls.some(c => c.operation === "rules.group.create" && c.payload.name === "Terminals" && c.payload.pattern === "Warp")).toBe(true);

        await user.click(screen.getByRole("tab", {name: "Skipped Apps"}));
        await user.type(screen.getByLabelText("Package, app label, or title pattern"), "System UI");
        await user.click(screen.getByRole("button", {name: "Add skip pattern…"}));
        const skipConfirm = await screen.findByRole("dialog", {name: "Skip matching app?"});
        expect(within(skipConfirm).getByText(/deletes 2 existing matching logs/)).toBeTruthy();
        await user.click(within(skipConfirm).getByRole("button", {name: "Confirm"}));
        await screen.findByText("System UI");
        expect(calls.some(c => c.operation === "skipped.count" && c.payload.pattern === "System UI")).toBe(true);
        expect(calls.some(c => c.operation === "skipped.add" && c.payload.pattern === "System UI")).toBe(true);

        queryClient.clear();
    });

    it("groups Day and Week calendar blocks by App Rules and shows resolved app groups in details", async () => {
        const user = userEvent.setup();
        const tenAm = new Date();
        tenAm.setHours(10, 0, 0, 0);
        const start1 = tenAm.getTime();
        const start2 = start1 + 50 * 60_000;

        const {queryClient} = createHarness(undefined, {
            localLogs: [
                {
                    id: 1,
                    package_name: "com.vscode",
                    app_label: "Visual Studio Code",
                    app_name: "Visual Studio Code",
                    start_timestamp: start1,
                    end_timestamp: start1 + 45 * 60_000,
                    duration: 2700,
                    category: null,
                    device_uuid: "phone-1",
                    device_name: "Pixel",
                    is_remote: false,
                },
                {
                    id: 2,
                    package_name: "com.android.systemui",
                    app_label: "System UI",
                    app_name: "System UI",
                    start_timestamp: start2,
                    end_timestamp: start2 + 45 * 60_000,
                    duration: 2700,
                    category: null,
                    device_uuid: "phone-1",
                    device_name: "Pixel",
                    is_remote: false,
                },
            ],
            appRules: {
                categories: [
                    {id: 1, name: "Coding", priority: 10, color: "#1d4ed8", regex_enabled: true, is_visible: true, in_stats: true, parent_id: null},
                    {id: 2, name: "Miscellaneous", priority: 0, color: null, regex_enabled: true, is_visible: true, in_stats: true, parent_id: null},
                ],
                regexes: [
                    {id: 10, category_id: 1, pattern: "^Visual Studio Code$"},
                    {id: 11, category_id: 2, pattern: ".*"},
                ],
                appGroups: [{id: 1, name: "Editors Suite", pattern: "^Visual Studio Code$"}],
                skippedApps: [{id: 1, pattern: "^System UI$"}],
            },
        });

        render(<QueryClientProvider client={queryClient}><ToastProvider><MobileApp /></ToastProvider></QueryClientProvider>);
        const nav = await screen.findByRole("navigation", {name: "Main navigation"});
        await user.click(within(nav).getByRole("button", {name: "Calendar"}));

        const codingEvent = await screen.findByText(/Coding \(45m\)/);
        expect(codingEvent).toBeTruthy();
        expect(screen.queryByText(/System UI/)).toBeNull();

        await user.click(codingEvent);
        const detailDialog = await screen.findByRole("dialog", {name: "Time block activity"});
        expect(within(detailDialog).getByText("Editors Suite")).toBeTruthy();
        await user.click(within(detailDialog).getByRole("button", {name: "Close dialog"}));

        await user.click(screen.getByRole("button", {name: "Week"}));
        await screen.findByText(/Coding \(45m\)/);

        queryClient.clear();
    });
});
