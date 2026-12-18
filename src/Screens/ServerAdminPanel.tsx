import {useMemo, useState} from "react";
import {useMutation, useQuery, useQueryClient} from "@tanstack/react-query";
import type {SyncInvoker} from "../api/sync.ts";
import {invokeOrThrow} from "../utils.ts";
import {toErrorString} from "../types/common.ts";

export type ServerDevice = {
    uuid: string;
    name: string;
    is_active: boolean;
    role: "logger" | "consumer" | "integration";
    last_sync_id: number;
    last_log_received_at: number | null;
};

type ManagedLog = {
    id: number;
    device_uuid: string;
    app: string;
    timestamp: number;
    duration: number;
};

type ManagedPerfRow = {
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

type ManagedPerfSummary = {
    name: string;
    device_name: string;
    count: number;
    failed: number;
    p50_ms: number;
    p95_ms: number;
    max_ms: number;
    last_at_ms: number;
};

type ManagedPerfReport = {
    summary: ManagedPerfSummary[];
    slowest: ManagedPerfRow[];
    recent: ManagedPerfRow[];
};

type AdminTab = "devices" | "logs" | "perf";

const devicesKey = ["sync", "managedDevices"];
const primaryBtn = "rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500 disabled:opacity-50";
const secondaryBtn = "rounded border border-gray-700 bg-gray-800 px-3 py-1.5 text-xs font-medium text-gray-200 hover:bg-gray-700 disabled:opacity-50";
const dangerBtn = "rounded border border-red-700/60 bg-gray-800 px-3 py-1.5 text-xs font-medium text-red-300 hover:bg-gray-700 disabled:opacity-50";
const inputCls = "rounded border border-gray-700 bg-gray-900 px-2.5 py-1.5 text-sm text-white";

function formatTimestampSec(seconds: number | null): string {
    if (seconds == null || !Number.isFinite(seconds) || seconds <= 0) return "No logs received";
    return new Date(seconds * 1000).toLocaleString();
}

function formatTimestampMs(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return "—";
    return new Date(ms).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
    });
}

function formatDuration(seconds: number): string {
    if (!Number.isFinite(seconds) || seconds < 0) return "0s";
    const hrs = Math.floor(seconds / 3600);
    const mins = Math.floor((seconds % 3600) / 60);
    const secs = Math.floor(seconds % 60);
    if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
    if (mins > 0) return `${mins}m ${secs}s`;
    return `${secs}s`;
}

/** Local server administration UI for managing registered devices, server logs, and performance metrics. */
export function ServerAdminPanel({
    running,
    invoke = invokeOrThrow,
    onDevicesChanged,
}: {
    running: boolean;
    invoke?: SyncInvoker;
    onDevicesChanged?: () => void;
}) {
    const [tab, setTab] = useState<AdminTab>("devices");
    const [logsDeviceFilter, setLogsDeviceFilter] = useState("");

    const devicesQuery = useQuery({
        queryKey: devicesKey,
        queryFn: () => invoke<ServerDevice[]>("managed_server_devices"),
        enabled: running,
        refetchInterval: 5000,
    });

    const devices = devicesQuery.data ?? [];
    const pendingCount = devices.filter(device => !device.is_active).length;

    const openLogsForDevice = (uuid: string) => {
        setLogsDeviceFilter(uuid);
        setTab("logs");
    };

    const tabClass = (target: AdminTab) =>
        tab === target
            ? primaryBtn
            : secondaryBtn;

    return (
        <section className="rounded-lg border border-gray-800 bg-gray-900 overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4 border-b border-gray-800">
                <div>
                    <h2 className="text-lg font-semibold">Admin panel</h2>
                    <p className="text-sm text-gray-400 mt-0.5">
                        Manage devices, server logs, and performance on your local server.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-1.5" role="tablist" aria-label="Server admin sections">
                    <button
                        type="button"
                        role="tab"
                        aria-selected={tab === "devices"}
                        className={`${tabClass("devices")} inline-flex items-center gap-1.5`}
                        onClick={() => setTab("devices")}
                    >
                        <span>Devices</span>
                        {running && pendingCount > 0 && (
                            <span className="rounded-full bg-amber-900/50 px-1.5 py-0.5 text-[11px] font-medium text-amber-300">
                                {pendingCount} waiting
                            </span>
                        )}
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={tab === "logs"}
                        className={tabClass("logs")}
                        onClick={() => setTab("logs")}
                    >
                        Logs
                    </button>
                    <button
                        type="button"
                        role="tab"
                        aria-selected={tab === "perf"}
                        className={tabClass("perf")}
                        onClick={() => setTab("perf")}
                    >
                        Performance
                    </button>
                </div>
            </div>

            {!running ? (
                <div className="p-5 text-sm text-gray-400">
                    Start your local sync server to use the admin panel.
                </div>
            ) : tab === "devices" ? (
                <DevicesTab
                    devices={devices}
                    isPending={devicesQuery.isPending}
                    isFetching={devicesQuery.isFetching}
                    error={devicesQuery.error}
                    onRefresh={() => void devicesQuery.refetch()}
                    onOpenLogs={openLogsForDevice}
                    invoke={invoke}
                    onDevicesChanged={onDevicesChanged}
                />
            ) : tab === "logs" ? (
                <LogsTab
                    devices={devices}
                    deviceFilter={logsDeviceFilter}
                    onChangeDeviceFilter={setLogsDeviceFilter}
                    invoke={invoke}
                />
            ) : (
                <PerfTab
                    devices={devices}
                    invoke={invoke}
                />
            )}
        </section>
    );
}

function DevicesTab({
    devices,
    isPending,
    isFetching,
    error,
    onRefresh,
    onOpenLogs,
    invoke,
    onDevicesChanged,
}: {
    devices: ServerDevice[];
    isPending: boolean;
    isFetching: boolean;
    error: unknown;
    onRefresh: () => void;
    onOpenLogs: (uuid: string) => void;
    invoke: SyncInvoker;
    onDevicesChanged?: () => void;
}) {
    const queryClient = useQueryClient();
    const [editingUuid, setEditingUuid] = useState<string | null>(null);
    const [editName, setEditName] = useState("");
    const [editLastSyncId, setEditLastSyncId] = useState("0");
    const [confirmDeleteUuid, setConfirmDeleteUuid] = useState<string | null>(null);

    const mutateDevice = useMutation({
        mutationFn: async ({command, args}: {command: string; args: Record<string, unknown>}) => {
            await invoke<void>(command, args);
            return command;
        },
        onSuccess: async (command) => {
            setEditingUuid(null);
            setConfirmDeleteUuid(null);
            await queryClient.invalidateQueries({queryKey: devicesKey});
            if (command === "managed_server_delete_device") {
                await queryClient.invalidateQueries({queryKey: ["sync", "managedLogs"]});
            }
            onDevicesChanged?.();
        },
    });

    const pendingCount = devices.filter(device => !device.is_active).length;
    const activeError = mutateDevice.error ?? error;

    return (
        <div className="p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-gray-400">
                    {pendingCount} waiting · {devices.length} total
                </p>
                <button type="button" className={secondaryBtn} disabled={isFetching} onClick={onRefresh}>
                    {isFetching ? "Refreshing..." : "Refresh"}
                </button>
            </div>

            {activeError ? (
                <p role="alert" className="text-sm text-rose-300">{toErrorString(activeError)}</p>
            ) : null}

            {isPending ? (
                <p className="text-sm text-gray-400">Loading devices…</p>
            ) : devices.length === 0 ? (
                <p className="text-sm text-gray-400">Waiting for a device to connect.</p>
            ) : (
                <div className="space-y-3">
                    {devices.map(device => {
                        const isEditing = editingUuid === device.uuid;
                        const isDeleting = confirmDeleteUuid === device.uuid;
                        return (
                            <div key={device.uuid} className="rounded-lg border border-gray-800 bg-gray-800/40 p-4 space-y-3">
                                <div className="flex flex-wrap items-start justify-between gap-3">
                                    <div className="min-w-0 space-y-1">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="font-medium text-white">{device.name}</span>
                                            <span className="text-xs capitalize text-gray-400">· {device.role}</span>
                                            <span
                                                className={`px-2 py-0.5 rounded-full text-xs font-medium ${
                                                    device.is_active
                                                        ? "bg-green-900/50 text-green-300"
                                                        : "bg-amber-900/50 text-amber-300"
                                                }`}
                                            >
                                                {device.is_active ? "Active" : "Waiting for approval"}
                                            </span>
                                        </div>
                                        <div className="text-xs font-mono text-gray-500 break-all">{device.uuid}</div>
                                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-gray-400 pt-0.5">
                                            <span>Last sync ID: <span className="font-mono text-gray-300">{device.last_sync_id}</span></span>
                                            <span>Last log: <span className="text-gray-300">{formatTimestampSec(device.last_log_received_at)}</span></span>
                                        </div>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2 shrink-0">
                                        <button
                                            type="button"
                                            className={device.is_active ? secondaryBtn : primaryBtn}
                                            disabled={mutateDevice.isPending}
                                            onClick={() => mutateDevice.mutate({
                                                command: "managed_server_approve",
                                                args: {uuid: device.uuid, active: !device.is_active},
                                            })}
                                        >
                                            {device.is_active ? "Deactivate" : "Approve"}
                                        </button>
                                        <button
                                            type="button"
                                            className={secondaryBtn}
                                            disabled={mutateDevice.isPending}
                                            onClick={() => {
                                                mutateDevice.reset();
                                                setConfirmDeleteUuid(null);
                                                if (isEditing) {
                                                    setEditingUuid(null);
                                                } else {
                                                    setEditName(device.name);
                                                    setEditLastSyncId(String(device.last_sync_id));
                                                    setEditingUuid(device.uuid);
                                                }
                                            }}
                                        >
                                            {isEditing ? "Close" : "Edit"}
                                        </button>
                                        <button
                                            type="button"
                                            className={secondaryBtn}
                                            disabled={mutateDevice.isPending}
                                            onClick={() => onOpenLogs(device.uuid)}
                                        >
                                            Logs
                                        </button>
                                        <button
                                            type="button"
                                            className={dangerBtn}
                                            disabled={mutateDevice.isPending}
                                            onClick={() => {
                                                mutateDevice.reset();
                                                setEditingUuid(null);
                                                setConfirmDeleteUuid(isDeleting ? null : device.uuid);
                                            }}
                                        >
                                            Delete
                                        </button>
                                    </div>
                                </div>

                                {isEditing && (
                                    <form
                                        className="grid gap-3 sm:grid-cols-[1fr_10rem_auto] items-end pt-3 border-t border-gray-800"
                                        onSubmit={(event) => {
                                            event.preventDefault();
                                            mutateDevice.mutate({
                                                command: "managed_server_update_device",
                                                args: {
                                                    uuid: device.uuid,
                                                    name: editName,
                                                    lastSyncId: Number(editLastSyncId),
                                                },
                                            });
                                        }}
                                    >
                                        <label className="space-y-1 text-xs text-gray-300">
                                            <span>Device name</span>
                                            <input
                                                type="text"
                                                className={`${inputCls} w-full`}
                                                value={editName}
                                                onChange={(e) => setEditName(e.target.value)}
                                                required
                                            />
                                        </label>
                                        <label className="space-y-1 text-xs text-gray-300">
                                            <span>Last sync ID</span>
                                            <input
                                                type="number"
                                                className={`${inputCls} w-full`}
                                                value={editLastSyncId}
                                                onChange={(e) => setEditLastSyncId(e.target.value)}
                                                required
                                            />
                                        </label>
                                        <div className="flex gap-2">
                                            <button type="submit" className={primaryBtn} disabled={mutateDevice.isPending}>
                                                Save
                                            </button>
                                            <button
                                                type="button"
                                                className={secondaryBtn}
                                                disabled={mutateDevice.isPending}
                                                onClick={() => setEditingUuid(null)}
                                            >
                                                Cancel
                                            </button>
                                        </div>
                                    </form>
                                )}

                                {isDeleting && (
                                    <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-gray-800 text-sm">
                                        <span className="text-red-300">
                                            Delete device and all its logs from the server?
                                        </span>
                                        <div className="flex gap-2">
                                            <button
                                                type="button"
                                                className={secondaryBtn}
                                                disabled={mutateDevice.isPending}
                                                onClick={() => setConfirmDeleteUuid(null)}
                                            >
                                                Cancel
                                            </button>
                                            <button
                                                type="button"
                                                className={dangerBtn}
                                                disabled={mutateDevice.isPending}
                                                onClick={() => mutateDevice.mutate({
                                                    command: "managed_server_delete_device",
                                                    args: {uuid: device.uuid},
                                                })}
                                            >
                                                Confirm delete
                                            </button>
                                        </div>
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>
            )}
        </div>
    );
}

function LogsTab({
    devices,
    deviceFilter,
    onChangeDeviceFilter,
    invoke,
}: {
    devices: ServerDevice[];
    deviceFilter: string;
    onChangeDeviceFilter: (uuid: string) => void;
    invoke: SyncInvoker;
}) {
    const queryClient = useQueryClient();
    const [editingKey, setEditingKey] = useState<string | null>(null);
    const [editApp, setEditApp] = useState("");
    const [editTimestamp, setEditTimestamp] = useState("");
    const [editDuration, setEditDuration] = useState("");
    const [deletingKey, setDeletingKey] = useState<string | null>(null);

    const deviceNames = useMemo(() => {
        const map = new Map<string, string>();
        for (const device of devices) map.set(device.uuid, device.name);
        return map;
    }, [devices]);

    const logsQuery = useQuery({
        queryKey: ["sync", "managedLogs", deviceFilter],
        queryFn: () => invoke<ManagedLog[]>("managed_server_logs", {
            deviceUuid: deviceFilter || null,
            limit: 200,
        }),
    });

    const mutateLog = useMutation({
        mutationFn: async ({command, args}: {command: string; args: Record<string, unknown>}) => {
            await invoke<void>(command, args);
        },
        onSuccess: async () => {
            setEditingKey(null);
            setDeletingKey(null);
            await queryClient.invalidateQueries({queryKey: ["sync", "managedLogs"]});
        },
    });

    const logs = logsQuery.data ?? [];
    const activeError = mutateLog.error ?? logsQuery.error;

    return (
        <div className="p-5 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                    <label className="flex items-center gap-2 text-sm text-gray-300">
                        <span>Device</span>
                        <select
                            className={inputCls}
                            value={deviceFilter}
                            onChange={(e) => {
                                setEditingKey(null);
                                setDeletingKey(null);
                                onChangeDeviceFilter(e.target.value);
                            }}
                        >
                            <option value="">All devices</option>
                            {devices.map(device => (
                                <option key={device.uuid} value={device.uuid}>{device.name}</option>
                            ))}
                        </select>
                    </label>
                    <span className="text-xs text-gray-400">
                        Showing up to 200 newest rows
                    </span>
                </div>
                <button
                    type="button"
                    className={secondaryBtn}
                    disabled={logsQuery.isFetching}
                    onClick={() => void logsQuery.refetch()}
                >
                    {logsQuery.isFetching ? "Refreshing..." : "Refresh"}
                </button>
            </div>

            {activeError ? (
                <p role="alert" className="text-sm text-rose-300">{toErrorString(activeError)}</p>
            ) : null}

            {logsQuery.isPending ? (
                <p className="text-sm text-gray-400">Loading server logs…</p>
            ) : logs.length === 0 ? (
                <p className="text-sm text-gray-400">No logs recorded on the server.</p>
            ) : (
                <div className="max-h-[28rem] overflow-auto rounded-lg border border-gray-800 nice-scrollbar">
                    <div className="divide-y divide-gray-800">
                        {logs.map(log => {
                            const rowKey = `${log.device_uuid}:${log.id}`;
                            const isEditing = editingKey === rowKey;
                            const isDeleting = deletingKey === rowKey;
                            const deviceName = deviceNames.get(log.device_uuid) ?? log.device_uuid;
                            return (
                                <div key={rowKey} className="bg-gray-950/30 px-3.5 py-2.5 space-y-2 text-sm">
                                    <div className="flex flex-wrap items-center justify-between gap-2">
                                        <div className="min-w-0 space-y-0.5">
                                            <div className="flex flex-wrap items-center gap-2">
                                                <span className="font-mono text-xs text-gray-500">#{log.id}</span>
                                                <span className="font-medium text-white break-all">{log.app}</span>
                                                <span className="text-xs text-gray-400">· {deviceName}</span>
                                            </div>
                                            <div className="flex flex-wrap gap-x-3 text-xs text-gray-400">
                                                <span>{formatTimestampSec(log.timestamp)}</span>
                                                <span>Duration: <span className="text-gray-200">{formatDuration(log.duration)}</span> ({log.duration}s)</span>
                                            </div>
                                        </div>
                                        <div className="flex items-center gap-2 shrink-0">
                                            <button
                                                type="button"
                                                className={secondaryBtn}
                                                disabled={mutateLog.isPending}
                                                onClick={() => {
                                                    mutateLog.reset();
                                                    setDeletingKey(null);
                                                    if (isEditing) {
                                                        setEditingKey(null);
                                                    } else {
                                                        setEditApp(log.app);
                                                        setEditTimestamp(String(log.timestamp));
                                                        setEditDuration(String(log.duration));
                                                        setEditingKey(rowKey);
                                                    }
                                                }}
                                            >
                                                {isEditing ? "Close" : "Edit"}
                                            </button>
                                            <button
                                                type="button"
                                                className={dangerBtn}
                                                disabled={mutateLog.isPending}
                                                onClick={() => {
                                                    mutateLog.reset();
                                                    setEditingKey(null);
                                                    setDeletingKey(isDeleting ? null : rowKey);
                                                }}
                                            >
                                                Delete
                                            </button>
                                        </div>
                                    </div>

                                    {isEditing && (
                                        <form
                                            className="grid gap-2.5 sm:grid-cols-[1fr_9rem_7rem_auto] items-end pt-2 border-t border-gray-800"
                                            onSubmit={(event) => {
                                                event.preventDefault();
                                                mutateLog.mutate({
                                                    command: "managed_server_update_log",
                                                    args: {
                                                        deviceUuid: log.device_uuid,
                                                        id: log.id,
                                                        app: editApp,
                                                        timestamp: Number(editTimestamp),
                                                        duration: Number(editDuration),
                                                    },
                                                });
                                            }}
                                        >
                                            <label className="space-y-1 text-xs text-gray-300">
                                                <span>App</span>
                                                <input
                                                    type="text"
                                                    className={`${inputCls} w-full`}
                                                    value={editApp}
                                                    onChange={(e) => setEditApp(e.target.value)}
                                                    required
                                                />
                                            </label>
                                            <label className="space-y-1 text-xs text-gray-300">
                                                <span>Timestamp</span>
                                                <input
                                                    type="number"
                                                    className={`${inputCls} w-full`}
                                                    value={editTimestamp}
                                                    onChange={(e) => setEditTimestamp(e.target.value)}
                                                    required
                                                />
                                            </label>
                                            <label className="space-y-1 text-xs text-gray-300">
                                                <span>Duration (s)</span>
                                                <input
                                                    type="number"
                                                    min={0}
                                                    className={`${inputCls} w-full`}
                                                    value={editDuration}
                                                    onChange={(e) => setEditDuration(e.target.value)}
                                                    required
                                                />
                                            </label>
                                            <div className="flex gap-2">
                                                <button type="submit" className={primaryBtn} disabled={mutateLog.isPending}>Save</button>
                                                <button type="button" className={secondaryBtn} disabled={mutateLog.isPending} onClick={() => setEditingKey(null)}>Cancel</button>
                                            </div>
                                        </form>
                                    )}

                                    {isDeleting && (
                                        <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-gray-800 text-xs">
                                            <span className="text-red-300">Delete this log from the server?</span>
                                            <div className="flex gap-2">
                                                <button type="button" className={secondaryBtn} disabled={mutateLog.isPending} onClick={() => setDeletingKey(null)}>Cancel</button>
                                                <button
                                                    type="button"
                                                    className={dangerBtn}
                                                    disabled={mutateLog.isPending}
                                                    onClick={() => mutateLog.mutate({
                                                        command: "managed_server_delete_log",
                                                        args: {deviceUuid: log.device_uuid, id: log.id},
                                                    })}
                                                >
                                                    Confirm delete
                                                </button>
                                            </div>
                                        </div>
                                    )}
                                </div>
                            );
                        })}
                    </div>
                </div>
            )}
        </div>
    );
}

function PerfTab({
    devices,
    invoke,
}: {
    devices: ServerDevice[];
    invoke: SyncInvoker;
}) {
    const [hoursInput, setHoursInput] = useState("24");
    const [nameInput, setNameInput] = useState("");
    const [deviceInput, setDeviceInput] = useState("");
    const [filter, setFilter] = useState({hours: 24, name: "", deviceUuid: ""});
    const [detailView, setDetailView] = useState<"recent" | "slowest">("recent");

    const perfQuery = useQuery({
        queryKey: ["sync", "managedPerf", filter],
        queryFn: () => invoke<ManagedPerfReport>("managed_server_perf", {
            hours: filter.hours,
            name: filter.name.trim() || null,
            deviceUuid: filter.deviceUuid || null,
        }),
    });

    const applyFilter = () => {
        const parsed = Number(hoursInput);
        const hours = Number.isFinite(parsed) && parsed >= 1 ? Math.min(8760, Math.floor(parsed)) : 24;
        setHoursInput(String(hours));
        setFilter({hours, name: nameInput.trim(), deviceUuid: deviceInput});
    };

    const clearFilter = () => {
        setHoursInput("24");
        setNameInput("");
        setDeviceInput("");
        setFilter({hours: 24, name: "", deviceUuid: ""});
    };

    const report = perfQuery.data;
    const detailRows = detailView === "slowest" ? (report?.slowest ?? []) : (report?.recent ?? []);
    const hasCustomFilter = filter.hours !== 24 || filter.name !== "" || filter.deviceUuid !== "";

    return (
        <div className="p-5 space-y-5">
            <form
                className="flex flex-wrap items-end gap-3"
                onSubmit={(event) => {
                    event.preventDefault();
                    applyFilter();
                }}
            >
                <label className="space-y-1 text-xs text-gray-300">
                    <span>Hours</span>
                    <input
                        type="number"
                        min={1}
                        max={8760}
                        className={`${inputCls} w-20`}
                        value={hoursInput}
                        onChange={(e) => setHoursInput(e.target.value)}
                    />
                </label>
                <label className="space-y-1 text-xs text-gray-300 flex-1 min-w-44">
                    <span>Name (end with * for prefix)</span>
                    <input
                        type="text"
                        className={`${inputCls} w-full`}
                        placeholder="e.g. sync.*"
                        value={nameInput}
                        onChange={(e) => setNameInput(e.target.value)}
                    />
                </label>
                <label className="space-y-1 text-xs text-gray-300">
                    <span>Device</span>
                    <select
                        className={inputCls}
                        value={deviceInput}
                        onChange={(e) => {
                            const nextDevice = e.target.value;
                            setDeviceInput(nextDevice);
                            setFilter(prev => ({...prev, deviceUuid: nextDevice}));
                        }}
                    >
                        <option value="">All devices</option>
                        {devices.map(device => (
                            <option key={device.uuid} value={device.uuid}>{device.name}</option>
                        ))}
                    </select>
                </label>
                <div className="flex gap-2">
                    <button type="submit" className={primaryBtn} disabled={perfQuery.isFetching}>
                        {perfQuery.isFetching ? "Loading..." : "Refresh"}
                    </button>
                    {hasCustomFilter && (
                        <button type="button" className={secondaryBtn} onClick={clearFilter}>
                            Clear
                        </button>
                    )}
                </div>
            </form>

            {perfQuery.isError ? (
                <p role="alert" className="text-sm text-rose-300">{toErrorString(perfQuery.error)}</p>
            ) : perfQuery.isPending ? (
                <p className="text-sm text-gray-400">Loading performance metrics…</p>
            ) : (
                <>
                    <div className="space-y-2">
                        <h3 className="text-sm font-medium text-gray-200">Summary (by p95)</h3>
                        {report && report.summary.length > 0 ? (
                            <div className="overflow-x-auto rounded-lg border border-gray-800">
                                <table className="w-full text-left text-xs">
                                    <thead className="bg-gray-950/60 text-gray-400 uppercase tracking-wide">
                                        <tr>
                                            <th className="px-3 py-2">Name</th>
                                            <th className="px-3 py-2">Device</th>
                                            <th className="px-3 py-2">Count</th>
                                            <th className="px-3 py-2">Failed</th>
                                            <th className="px-3 py-2">p50</th>
                                            <th className="px-3 py-2">p95</th>
                                            <th className="px-3 py-2">Max</th>
                                            <th className="px-3 py-2">Last</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-800">
                                        {report.summary.map(row => (
                                            <tr key={`${row.name}:${row.device_name}`} className="bg-gray-950/20">
                                                <td className="px-3 py-2 font-mono">
                                                    <button
                                                        type="button"
                                                        className="text-blue-300 hover:underline text-left"
                                                        onClick={() => {
                                                            setNameInput(row.name);
                                                            setFilter(prev => ({...prev, name: row.name}));
                                                        }}
                                                    >
                                                        {row.name}
                                                    </button>
                                                </td>
                                                <td className="px-3 py-2 text-gray-300">{row.device_name}</td>
                                                <td className="px-3 py-2 tabular-nums">{row.count}</td>
                                                <td className="px-3 py-2 tabular-nums">{row.failed}</td>
                                                <td className="px-3 py-2 tabular-nums">{Math.round(row.p50_ms)} ms</td>
                                                <td className="px-3 py-2 tabular-nums">{Math.round(row.p95_ms)} ms</td>
                                                <td className="px-3 py-2 tabular-nums">{Math.round(row.max_ms)} ms</td>
                                                <td className="px-3 py-2 text-gray-400 whitespace-nowrap">{formatTimestampMs(row.last_at_ms)}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        ) : (
                            <p className="text-sm text-gray-400">No performance samples in this window.</p>
                        )}
                    </div>

                    <div className="space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <h3 className="text-sm font-medium text-gray-200">
                                {detailView === "slowest" ? "Slowest samples" : "Recent samples"}
                            </h3>
                            <div className="flex gap-1.5">
                                <button
                                    type="button"
                                    className={detailView === "recent" ? primaryBtn : secondaryBtn}
                                    onClick={() => setDetailView("recent")}
                                >
                                    Recent
                                </button>
                                <button
                                    type="button"
                                    className={detailView === "slowest" ? primaryBtn : secondaryBtn}
                                    onClick={() => setDetailView("slowest")}
                                >
                                    Slowest
                                </button>
                            </div>
                        </div>
                        {detailRows.length > 0 ? (
                            <div className="max-h-72 overflow-auto rounded-lg border border-gray-800 nice-scrollbar">
                                <table className="w-full text-left text-xs">
                                    <thead className="bg-gray-950/60 text-gray-400 uppercase tracking-wide">
                                        <tr>
                                            <th className="px-3 py-2">At</th>
                                            <th className="px-3 py-2">Name</th>
                                            <th className="px-3 py-2">Device</th>
                                            <th className="px-3 py-2">ms</th>
                                            <th className="px-3 py-2">Status</th>
                                            <th className="px-3 py-2">Stages</th>
                                            <th className="px-3 py-2">Notes</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-800">
                                        {detailRows.map((row, idx) => (
                                            <tr key={`${row.device_uuid}:${row.at_ms}:${row.name}:${idx}`} className="bg-gray-950/20">
                                                <td className="px-3 py-2 text-gray-400 whitespace-nowrap">{formatTimestampMs(row.at_ms)}</td>
                                                <td className="px-3 py-2 font-mono">{row.name}</td>
                                                <td className="px-3 py-2 text-gray-300">{row.device_name ?? row.device_uuid}</td>
                                                <td className="px-3 py-2 tabular-nums">{Math.round(row.total_ms)}</td>
                                                <td className="px-3 py-2 text-gray-300">{row.status ?? ""}</td>
                                                <td className="px-3 py-2 font-mono text-gray-400 max-w-xs truncate" title={row.stages}>{row.stages}</td>
                                                <td className="px-3 py-2 font-mono text-gray-400 max-w-xs truncate" title={row.notes}>{row.notes}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        ) : (
                            <p className="text-sm text-gray-400">No samples match this filter.</p>
                        )}
                    </div>
                </>
            )}
        </div>
    );
}
