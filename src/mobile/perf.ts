import {invoke} from "@tauri-apps/api/core";
import {addPerfSink, installLongTaskObserver, logPerf, type PerfEntry} from "../perf";

/** Timings shipped to the native app, which stores and uploads them to the sync server. */
type Metric = {name: string; at_ms: number; total_ms: number; status: string; stages: Record<string, number>; notes: Record<string, unknown>};

const FLUSH_DELAY_MS = 5000;
const MAX_QUEUE = 2000;
const BATCH = 500;
const queue: Metric[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;
let installed = false;

const round = (ms: number) => Math.round(ms * 100) / 100;

function toMetric(entry: PerfEntry): Metric {
    const notes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(entry.notes)) if (value !== undefined) notes[key] = value;
    const status = typeof notes.status === "string" ? notes.status : "ok";
    return {
        name: `ui.${entry.name.trim().replace(/\s+/g, ".")}`,
        at_ms: Math.round(Date.now() - entry.total),
        total_ms: round(entry.total),
        status,
        stages: Object.fromEntries(Object.entries(entry.stages).map(([key, ms]) => [key, round(ms)])),
        notes,
    };
}

function flush(): void {
    timer = undefined;
    if (!queue.length) return;
    const metrics = queue.splice(0, BATCH);
    void invoke("mobile_request", {operation: "perf.record", payload: {metrics}}).catch(() => {
        // Native side unavailable (tests, web build): drop this batch rather than grow forever.
    });
    if (queue.length) schedule();
}

function schedule(): void {
    if (timer === undefined) timer = setTimeout(flush, FLUSH_DELAY_MS);
}

/** Forwards every perf entry to native storage and records how long the UI took to boot. */
export function installMobilePerf(): void {
    if (installed) return;
    installed = true;
    addPerfSink(entry => {
        queue.push(toMetric(entry));
        if (queue.length > MAX_QUEUE) queue.splice(0, queue.length - MAX_QUEUE);
        schedule();
    });
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") {
            if (timer !== undefined) clearTimeout(timer);
            flush();
        }
    });
    installLongTaskObserver();
    const navigation = performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined;
    logPerf("boot.script", navigation
        ? {
            to_response: navigation.responseEnd,
            to_dom_interactive: Math.max(0, navigation.domInteractive - navigation.responseEnd),
            to_script: Math.max(0, performance.now() - navigation.domInteractive),
        }
        : {to_script: performance.now()});
}

/** Numeric and flag fields of a request payload; text such as notes or patterns is never recorded. */
export function requestNotes(payload: unknown): Record<string, string | number | boolean> {
    const notes: Record<string, string | number | boolean> = {};
    if (!payload || typeof payload !== "object") return notes;
    const fields = payload as Record<string, unknown>;
    for (const [key, value] of Object.entries(fields)) {
        if (key === "startMs" || key === "endMs") continue;
        if (typeof value === "number" || typeof value === "boolean") notes[key] = value;
    }
    if (typeof fields.scope === "string") notes.scope = fields.scope;
    if (typeof fields.startMs === "number" && typeof fields.endMs === "number") {
        notes.range_hours = round((fields.endMs - fields.startMs) / 3_600_000);
    }
    if (Array.isArray(fields.dayBounds) && fields.dayBounds.length >= 2) {
        const first = fields.dayBounds[0];
        const last = fields.dayBounds[fields.dayBounds.length - 1];
        if (typeof first === "number" && typeof last === "number") {
            notes.days = fields.dayBounds.length - 1;
            notes.range_hours = round((last - first) / 3_600_000);
        }
    }
    if (typeof fields.dayStart === "number" && typeof fields.dayEnd === "number") {
        notes.range_hours = round((fields.dayEnd - fields.dayStart) / 3_600_000);
    }
    if (typeof fields.deviceUuid === "string") notes.device_filter = true;
    return notes;
}
