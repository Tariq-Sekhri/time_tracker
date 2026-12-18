// Dev builds (npm start) keep sync off in the backend. This simulates the sync commands in the
// page so the Sync screen can be tried end to end. Nothing here reaches a network.
import type {Device, DeviceRole, SyncLevel} from "./api/sync.ts";

type Managed = {installed: boolean; running: boolean; bindIp: string | null; port: number};
type Remote = {uuid: string; name: string; role: DeviceRole; tracking: boolean; active: boolean; inCal: boolean; inStats: boolean};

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
    local: {name: string; role: DeviceRole; active: boolean; uploaded: boolean} | null;
    remotes: Remote[];
    level: SyncLevel;
};

function initial(): State {
    return {
        serverIp: null,
        managed: {installed: false, running: false, bindIp: null, port: 8765},
        tailscaleRunning: true,
        localIpDetected: true,
        local: null,
        remotes: [
            {uuid: "dev-laptop", name: "Laptop", role: "logger", tracking: false, active: true, inCal: true, inStats: true},
            {uuid: "dev-phone", name: "Phone", role: "logger", tracking: false, active: false, inCal: true, inStats: true},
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
        return {
            ...base,
            ...parsed,
            managed: {...base.managed, ...(parsed.managed ?? {})},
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

function managedStatus() {
    const {installed, running, bindIp, port} = state.managed;
    const localIp = state.localIpDetected ? LAN_IP : null;
    const tsIp = state.tailscaleRunning ? TAILNET_IP : null;
    const primaryIp = bindIp === "0.0.0.0" ? (localIp ?? tsIp) : bindIp;
    return {
        supported: true, firewall_supported: true, installed, running,
        address: installed && primaryIp ? `http://${primaryIp}:${port}` : null,
        local_address: installed ? `http://127.0.0.1:${port}` : null,
        suggested_ip: localIp, tailscale_ip: tsIp, bind_ip: bindIp, port,
    };
}

function remote(uuid: unknown): Remote {
    const found = state.remotes.find(device => device.uuid === uuid);
    if (!found) throw new Error("Unknown device.");
    return found;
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
            state.local = {name, role: args.role === "consumer" ? "consumer" : "logger", active: false, uploaded: false};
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
                state.local.uploaded = true;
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
            state.managed = {installed: true, running: true, bindIp: address, port};
            return managedStatus();
        }
        case "managed_server_running":
            await wait(400);
            if (!state.managed.installed) throw new Error("Set up a sync server first.");
            state.managed.running = !!args.enabled;
            return managedStatus();
        case "managed_server_devices": {
            const list = state.remotes.map(device => ({uuid: device.uuid, name: device.name, is_active: device.active, role: device.role}));
            if (state.local && isManagedAddress(state.serverIp)) {
                list.unshift({uuid: LOCAL_UUID, name: state.local.name, is_active: state.local.active, role: state.local.role});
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
