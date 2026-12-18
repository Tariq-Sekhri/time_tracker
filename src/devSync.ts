// Dev builds (npm start) keep sync off in the backend. This simulates the sync commands in the
// page so the Sync screen can be tried end to end. Nothing here reaches a network.
import type {Device, DeviceRole, SyncLevel} from "./api/sync.ts";

type Managed = {
    installed: boolean;
    running: boolean;
    bindIp: string | null;
    port: number;
    version: string;
    latestVersion: string;
};
type Remote = {
    uuid: string;
    name: string;
    role: DeviceRole;
    tracking: boolean;
    active: boolean;
    inCal: boolean;
    inStats: boolean;
    lastSyncId: number;
    lastLogAt: number | null;
};
type SimulatedLog = {id: number; device_uuid: string; app: string; timestamp: number; duration: number};
type SimulatedPerfRow = {
    device_uuid: string;
    device_name: string | null;
    name: string;
    at_ms: number;
    total_ms: number;
    status: string | null;
    app_version: string | null;
    stages: string;
    notes: string;
};

const LOCAL_UUID = "dev-local";
const STORE_KEY = "devSyncSimulation";
// Placeholder addresses: a sample private LAN address and a sample tailnet address.
const LAN_IP = "192.168.0.10";
const TAILNET_IP = "100.64.0.10";

export type DevSyncEvent =
    | {type: "sync_started"}
    | {type: "sync-successful"}
    | {type: "count_down_to_sync"; seconds: number};

type DevSyncListener = (event: DevSyncEvent) => void;
const listeners = new Set<DevSyncListener>();

/** Subscribe to simulated sync lifecycle events in dev mode. */
export function subscribeDevSyncEvents(listener: DevSyncListener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

function emitDevSync(event: DevSyncEvent) {
    for (const listener of listeners) listener(event);
}

type State = {
    serverIp: string | null;
    managed: Managed;
    tailscaleRunning: boolean;
    localIpDetected: boolean;
    local: {name: string; role: DeviceRole; active: boolean; uploaded: boolean; lastSyncId: number; lastLogAt: number | null} | null;
    remotes: Remote[];
    serverLogs: SimulatedLog[];
    serverPerf: SimulatedPerfRow[];
    level: SyncLevel;
};

function initial(): State {
    const nowSec = Math.floor(Date.now() / 1000);
    const nowMs = Date.now();
    return {
        serverIp: null,
        managed: {installed: false, running: false, bindIp: null, port: 8765, version: "0.2.0", latestVersion: "0.2.1"},
        tailscaleRunning: true,
        localIpDetected: true,
        local: null,
        remotes: [
            {uuid: "dev-laptop", name: "Laptop", role: "logger", tracking: false, active: true, inCal: true, inStats: true, lastSyncId: 3, lastLogAt: nowSec - 900},
            {uuid: "dev-phone", name: "Phone", role: "logger", tracking: false, active: false, inCal: true, inStats: true, lastSyncId: 0, lastLogAt: null},
        ],
        serverLogs: [
            {id: 1, device_uuid: "dev-laptop", app: "Visual Studio Code", timestamp: nowSec - 3600, duration: 1800},
            {id: 2, device_uuid: "dev-laptop", app: "Google Chrome", timestamp: nowSec - 1800, duration: 900},
            {id: 3, device_uuid: "dev-laptop", app: "WindowsTerminal", timestamp: nowSec - 900, duration: 420},
        ],
        serverPerf: [
            {
                device_uuid: "dev-laptop",
                device_name: "Laptop",
                name: "sync.upload",
                at_ms: nowMs - 180_000,
                total_ms: 84,
                status: "ok",
                app_version: "1.14.3",
                stages: '{"pack":12,"upload":64,"commit":8}',
                notes: '{"rows":18}',
            },
            {
                device_uuid: "dev-laptop",
                device_name: "Laptop",
                name: "sync.download",
                at_ms: nowMs - 120_000,
                total_ms: 142,
                status: "ok",
                app_version: "1.14.3",
                stages: '{"fetch":110,"apply":32}',
                notes: '{"rows":24}',
            },
            {
                device_uuid: "dev-laptop",
                device_name: "Laptop",
                name: "calendar.load_week",
                at_ms: nowMs - 90_000,
                total_ms: 36,
                status: "ok",
                app_version: "1.14.3",
                stages: '{"query":28,"group":8}',
                notes: '{"days":7}',
            },
            {
                device_uuid: "dev-phone",
                device_name: "Phone",
                name: "sync.upload",
                at_ms: nowMs - 300_000,
                total_ms: 315,
                status: "error",
                app_version: "0.5.4",
                stages: '{"pack":18,"upload":297}',
                notes: '{"reason":"approval_pending"}',
            },
        ],
        level: "standard",
    };
}

function load(): State {
    const base = initial();
    try {
        const saved = localStorage.getItem(STORE_KEY);
        if (!saved) return base;
        const parsed = JSON.parse(saved) as Partial<State> | null;
        if (!parsed || typeof parsed !== "object") return base;
        const remotes = Array.isArray(parsed.remotes)
            ? parsed.remotes.map((item, idx) => ({
                ...(base.remotes[idx] ?? {lastSyncId: 0, lastLogAt: null}),
                ...item,
                lastSyncId: typeof item.lastSyncId === "number" ? item.lastSyncId : (base.remotes[idx]?.lastSyncId ?? 0),
                lastLogAt: item.lastLogAt === undefined ? (base.remotes[idx]?.lastLogAt ?? null) : item.lastLogAt,
            }))
            : base.remotes;
        const local = parsed.local
            ? {
                ...parsed.local,
                lastSyncId: typeof parsed.local.lastSyncId === "number" ? parsed.local.lastSyncId : (parsed.local.uploaded ? 1 : 0),
                lastLogAt: parsed.local.lastLogAt === undefined ? null : parsed.local.lastLogAt,
            }
            : null;
        const parsedManaged = (parsed.managed ?? {}) as Partial<Managed>;
        return {
            ...base,
            ...parsed,
            local,
            remotes,
            serverLogs: Array.isArray(parsed.serverLogs) ? parsed.serverLogs : base.serverLogs,
            serverPerf: Array.isArray(parsed.serverPerf) ? parsed.serverPerf : base.serverPerf,
            managed: {
                ...base.managed,
                ...parsedManaged,
                version: typeof parsedManaged.version === "string" ? parsedManaged.version : base.managed.version,
                latestVersion: typeof parsedManaged.latestVersion === "string" ? parsedManaged.latestVersion : base.managed.latestVersion,
            },
        };
    } catch {
        return base;
    }
}

let state = load();
let nextSyncAt = Date.now() + 60_000;

function save() {
    try {
        localStorage.setItem(STORE_KEY, JSON.stringify(state));
    } catch {
        // Ignore storage errors in restricted contexts.
    }
}

/** Whether the simulated dev environment reports Tailscale as running. */
export function getDevTailscaleRunning(): boolean {
    return state.tailscaleRunning;
}

/** Toggle simulated Tailscale detection in dev mode and persist the choice. */
export function setDevTailscaleRunning(enabled: boolean): void {
    state.tailscaleRunning = enabled;
    save();
}

/** Whether the simulated dev environment reports a local LAN IP. */
export function getDevLocalIpDetected(): boolean {
    return state.localIpDetected;
}

/** Toggle simulated local LAN IP detection in dev mode and persist the choice. */
export function setDevLocalIpDetected(enabled: boolean): void {
    state.localIpDetected = enabled;
    save();
}

/** Clear persisted dev sync state and restore the initial unconnected simulation. */
export function resetDevSync() {
    state = initial();
    nextSyncAt = Date.now() + 60_000;
    try {
        localStorage.removeItem(STORE_KEY);
    } catch {
        // Ignore storage errors in restricted contexts.
    }
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

function normalize(address: string): string {
    const trimmed = address.trim().replace(/\/+$/, "");
    if (!trimmed) throw new Error("Enter a server address.");
    if (/fail|offline/i.test(trimmed)) {
        throw new Error("Could not reach the sync server. Check the address and that the server is running.");
    }
    return /^https?:\/\//.test(trimmed) ? trimmed : `http://${trimmed.includes(":") ? trimmed : `${trimmed}:8765`}`;
}

function isManagedAddress(address: string | null): boolean {
    if (!state.managed.installed || !address) return false;
    const normalized = address.trim().replace(/\/+$/, "");
    const {bindIp, port} = state.managed;
    if (normalized === `http://127.0.0.1:${port}`) return true;
    if (bindIp === "0.0.0.0") {
        if (state.localIpDetected && normalized === `http://${LAN_IP}:${port}`) return true;
        return state.tailscaleRunning && normalized === `http://${TAILNET_IP}:${port}`;
    }
    return !!bindIp && normalized === `http://${bindIp}:${port}`;
}

function devices(): Device[] {
    if (!state.serverIp) return [];
    const list: Device[] = state.remotes.map(remote => ({
        uuid: remote.uuid, name: remote.name, role: remote.role, state: {Remote: {is_tracking: remote.tracking}},
        last_sync_id: 0, is_active: remote.active, in_cal: remote.inCal, in_stats: remote.inStats,
        available_on_server: true, has_local_logs: remote.tracking,
    }));
    if (state.local) list.unshift({
        uuid: LOCAL_UUID, name: state.local.name, role: state.local.role, state: {Local: {token: "dev-simulated"}},
        last_sync_id: state.local.uploaded ? 1 : -1, is_active: state.local.active, in_cal: true, in_stats: true,
        available_on_server: true, has_local_logs: true,
    });
    return list;
}

function isNewerVersion(candidate: string, current: string): boolean {
    const a = candidate.split(".").map(Number);
    const b = current.split(".").map(Number);
    if (a.length !== 3 || b.length !== 3) return false;
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) return a[i] > b[i];
    }
    return false;
}

function managedStatus() {
    const {installed, running, bindIp, port, version, latestVersion} = state.managed;
    const localIp = state.localIpDetected ? LAN_IP : null;
    const tsIp = state.tailscaleRunning ? TAILNET_IP : null;
    const primaryIp = bindIp === "0.0.0.0" ? (localIp ?? tsIp) : bindIp;
    const installedVersion = installed ? version : null;
    return {
        supported: true, firewall_supported: true, installed, running,
        address: installed && primaryIp ? `http://${primaryIp}:${port}` : null,
        local_address: installed ? `http://127.0.0.1:${port}` : null,
        suggested_ip: localIp, tailscale_ip: tsIp, bind_ip: bindIp, port,
        installed_version: installedVersion,
        latest_version: latestVersion,
        update_available: installedVersion !== null && isNewerVersion(latestVersion, installedVersion),
    };
}

function remote(uuid: unknown): Remote {
    const found = state.remotes.find(device => device.uuid === uuid);
    if (!found) throw new Error("Unknown device.");
    return found;
}

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const rank = Math.round((p / 100) * (sorted.length - 1));
    return sorted[Math.min(sorted.length - 1, rank)];
}

function resolveDeviceName(uuid: string, fallback: string | null): string | null {
    if (uuid === LOCAL_UUID && state.local) return state.local.name;
    const found = state.remotes.find(device => device.uuid === uuid);
    return found?.name ?? fallback;
}

async function run(command: string, args: Record<string, any>): Promise<unknown> {
    switch (command) {
        case "get_server_ip": return state.serverIp;
        case "set_server_ip": {
            await wait(400);
            const next = normalize(String(args.serverIp ?? ""));
            if (isManagedAddress(next) && !state.managed.running) {
                throw new Error("Could not reach the sync server. Start the local server first.");
            }
            if (next !== state.serverIp) {
                state.local = null;
                for (const item of state.remotes) item.tracking = false;
            }
            state.serverIp = next;
            return null;
        }
        case "check": {
            await wait(400);
            const next = normalize(String(args.ip ?? ""));
            if (isManagedAddress(next) && !state.managed.running) {
                throw new Error("Could not reach the sync server. Start the local server first.");
            }
            return next;
        }
        case "get_local_device_name": return "Dev desktop";
        case "register": {
            await wait(350);
            if (isManagedAddress(state.serverIp) && !state.managed.running) {
                throw new Error("Could not reach the sync server.");
            }
            const name = String(args.name ?? "").trim();
            if (!name) throw new Error("Device name cannot be empty");
            state.local = {
                name,
                role: args.role === "consumer" ? "consumer" : "logger",
                active: false,
                uploaded: false,
                lastSyncId: 0,
                lastLogAt: null,
            };
            return null;
        }
        case "check_device_activation":
            await wait(300);
            if (!state.local) return false;
            if (isManagedAddress(state.serverIp)) {
                if (!state.managed.running) throw new Error("Could not reach the sync server.");
                return state.local.active;
            }
            state.local.active = true;
            nextSyncAt = Date.now() + 60_000;
            return true;
        case "sync_device_role": return state.local?.role ?? "logger";
        case "get_devices": return devices();
        case "upload_all_logs":
        case "reupload_all_logs":
            await wait(600);
            if (state.local) {
                const nowSec = Math.floor(Date.now() / 1000);
                state.local.uploaded = true;
                if (state.local.role !== "consumer") {
                    state.local.lastSyncId = Math.max(1, state.local.lastSyncId);
                    state.local.lastLogAt = nowSec;
                    if (!state.serverLogs.some(row => row.device_uuid === LOCAL_UUID)) {
                        state.serverLogs.unshift(
                            {id: 1, device_uuid: LOCAL_UUID, app: "Time Tracker", timestamp: nowSec - 600, duration: 480},
                        );
                    }
                }
                nextSyncAt = Date.now() + 60_000;
            }
            return state.local?.role === "consumer" ? 0 : 1234;
        case "sync":
        case "sync_now":
            if (isManagedAddress(state.serverIp) && !state.managed.running) {
                throw new Error("Could not reach the sync server.");
            }
            if (!state.local?.active) {
                throw new Error("This device is waiting for admin approval.");
            }
            emitDevSync({type: "sync_started"});
            await wait(600);
            nextSyncAt = Date.now() + 60_000;
            emitDevSync({type: "sync-successful"});
            emitDevSync({type: "count_down_to_sync", seconds: 60});
            return null;
        case "get_sync_countdown":
            return state.local?.active && state.local.uploaded
                ? Math.max(0, Math.ceil((nextSyncAt - Date.now()) / 1000))
                : null;
        case "get_sync_level": return state.level;
        case "set_sync_level": state.level = args.level === "full" ? "full" : "standard"; return state.level;
        case "set_is_tracking": remote(args.uuid).tracking = !!args.new; return null;
        case "device_logs": await wait(500); return 250;
        case "unsubscribe_device": remote(args.uuid).tracking = false; return null;
        case "update_device": {
            const target = remote(args.update?.uuid);
            if (typeof args.update?.in_cal === "boolean") target.inCal = args.update.in_cal;
            if (typeof args.update?.in_stats === "boolean") target.inStats = args.update.in_stats;
            return null;
        }
        case "managed_server_status": return managedStatus();
        case "managed_server_setup": {
            if (state.managed.installed && state.managed.running) {
                throw new Error("Stop the sync server before changing its address.");
            }
            const address = String(args.address ?? "").trim();
            const octets = address.split(".");
            const validIpv4 = octets.length === 4 && octets.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
            if (!validIpv4) throw new Error("Enter an IPv4 address for this computer.");
            const port = Number(args.port);
            if (!Number.isInteger(port) || port < 1 || port > 65535) {
                throw new Error("Enter a valid port (1–65535).");
            }
            await wait(state.managed.installed ? 400 : 1200);
            state.managed = {...state.managed, installed: true, running: true, bindIp: address, port};
            return managedStatus();
        }
        case "managed_server_running":
            await wait(400);
            if (!state.managed.installed) throw new Error("Set up a sync server first.");
            state.managed.running = !!args.enabled;
            return managedStatus();
        case "managed_server_check_update":
            await wait(300);
            return managedStatus();
        case "managed_server_update":
            await wait(800);
            if (!state.managed.installed) throw new Error("Set up a sync server first.");
            state.managed = {...state.managed, version: state.managed.latestVersion};
            return managedStatus();
        case "managed_server_devices": {
            const list = state.remotes.map(device => ({
                uuid: device.uuid,
                name: device.name,
                is_active: device.active,
                role: device.role,
                last_sync_id: device.lastSyncId,
                last_log_received_at: device.lastLogAt,
            }));
            if (state.local && isManagedAddress(state.serverIp)) {
                list.unshift({
                    uuid: LOCAL_UUID,
                    name: state.local.name,
                    is_active: state.local.active,
                    role: state.local.role,
                    last_sync_id: state.local.lastSyncId,
                    last_log_received_at: state.local.lastLogAt,
                });
            }
            return list;
        }
        case "managed_server_approve":
            if (args.uuid === LOCAL_UUID && state.local) {
                state.local.active = !!args.active;
                if (state.local.active) nextSyncAt = Date.now() + 60_000;
            } else {
                remote(args.uuid).active = !!args.active;
            }
            return null;
        case "managed_server_update_device": {
            const name = String(args.name ?? "").trim();
            if (!name) throw new Error("Device name cannot be empty");
            const lastSyncId = Number(args.lastSyncId);
            if (!Number.isInteger(lastSyncId)) throw new Error("last_sync_id must be a number");
            if (args.uuid === LOCAL_UUID && state.local) {
                state.local.name = name;
                state.local.lastSyncId = lastSyncId;
            } else {
                const target = remote(args.uuid);
                target.name = name;
                target.lastSyncId = lastSyncId;
            }
            return null;
        }
        case "managed_server_delete_device": {
            const uuid = String(args.uuid ?? "");
            if (uuid === LOCAL_UUID && state.local) {
                state.local = null;
            } else {
                const index = state.remotes.findIndex(device => device.uuid === uuid);
                if (index < 0) throw new Error("Unknown device.");
                state.remotes.splice(index, 1);
            }
            state.serverLogs = state.serverLogs.filter(row => row.device_uuid !== uuid);
            return null;
        }
        case "managed_server_logs": {
            const deviceUuid = typeof args.deviceUuid === "string" && args.deviceUuid.trim() ? args.deviceUuid.trim() : null;
            const limit = Math.min(2000, Math.max(1, Number(args.limit) || 200));
            return state.serverLogs
                .filter(row => !deviceUuid || row.device_uuid === deviceUuid)
                .slice()
                .sort((a, b) => b.timestamp - a.timestamp || b.id - a.id)
                .slice(0, limit);
        }
        case "managed_server_update_log": {
            const deviceUuid = String(args.deviceUuid ?? "");
            const id = Number(args.id);
            const app = String(args.app ?? "").trim();
            const timestamp = Number(args.timestamp);
            const duration = Number(args.duration);
            if (!app || !Number.isInteger(timestamp) || !Number.isInteger(duration) || duration < 0) {
                throw new Error("Enter an app name, integer timestamp, and non-negative duration.");
            }
            const entry = state.serverLogs.find(row => row.device_uuid === deviceUuid && row.id === id);
            if (!entry) throw new Error("Log not found.");
            entry.app = app;
            entry.timestamp = timestamp;
            entry.duration = duration;
            return null;
        }
        case "managed_server_delete_log": {
            const deviceUuid = String(args.deviceUuid ?? "");
            const id = Number(args.id);
            const before = state.serverLogs.length;
            state.serverLogs = state.serverLogs.filter(row => !(row.device_uuid === deviceUuid && row.id === id));
            if (state.serverLogs.length === before) throw new Error("Log not found.");
            return null;
        }
        case "managed_server_perf": {
            const hours = Math.min(24 * 365, Math.max(1, Number(args.hours) || 24));
            const sinceMs = Date.now() - hours * 3_600_000;
            const deviceUuid = typeof args.deviceUuid === "string" && args.deviceUuid.trim() ? args.deviceUuid.trim() : null;
            const rawName = typeof args.name === "string" ? args.name.trim() : "";
            const namePrefix = rawName.endsWith("*") ? rawName.slice(0, -1) : null;
            const filtered = state.serverPerf
                .filter(row => {
                    if (row.at_ms < sinceMs) return false;
                    if (deviceUuid && row.device_uuid !== deviceUuid) return false;
                    if (namePrefix !== null) return row.name.startsWith(namePrefix);
                    if (rawName) return row.name === rawName;
                    return true;
                })
                .map(row => ({...row, device_name: resolveDeviceName(row.device_uuid, row.device_name)}));

            const groups = new Map<string, {name: string; device_name: string; times: number[]; failed: number; last_at_ms: number}>();
            for (const row of filtered) {
                const deviceName = row.device_name ?? row.device_uuid;
                const key = `${row.name}\u0000${deviceName}`;
                const group = groups.get(key) ?? {name: row.name, device_name: deviceName, times: [], failed: 0, last_at_ms: 0};
                group.times.push(row.total_ms);
                if (row.status != null && row.status !== "ok") group.failed += 1;
                group.last_at_ms = Math.max(group.last_at_ms, row.at_ms);
                groups.set(key, group);
            }
            const summary = [...groups.values()]
                .map(group => {
                    const sorted = group.times.slice().sort((a, b) => a - b);
                    return {
                        name: group.name,
                        device_name: group.device_name,
                        count: sorted.length,
                        failed: group.failed,
                        p50_ms: percentile(sorted, 50),
                        p95_ms: percentile(sorted, 95),
                        max_ms: sorted[sorted.length - 1] ?? 0,
                        last_at_ms: group.last_at_ms,
                    };
                })
                .sort((a, b) => b.p95_ms - a.p95_ms);
            const recent = filtered.slice().sort((a, b) => b.at_ms - a.at_ms).slice(0, 50);
            const slowest = filtered.slice().sort((a, b) => b.total_ms - a.total_ms).slice(0, 50);
            return {summary, slowest, recent};
        }
        case "managed_server_backup": await wait(500); return "sync-server/backups/simulated-backup.db";
        case "managed_server_allow_lan": return null;
    }
    throw new Error(`Not simulated: ${command}`);
}

/** Invoke a simulated sync command and persist updated dev state. */
export async function invokeDevSync<T>(command: string, args?: Record<string, any>): Promise<T> {
    try {
        return await run(command, args ?? {}) as T;
    } finally {
        save();
    }
}
