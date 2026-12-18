import {useEffect, useRef, useState} from "react";
import {openUrl} from "@tauri-apps/plugin-opener";
import {useMutation, useQuery, useQueryClient} from "@tanstack/react-query";
import type {SyncInvoker} from "../api/sync.ts";
import {invokeOrThrow} from "../utils.ts";
import {toErrorString} from "../types/common.ts";
import {ServerAdminPanel} from "./ServerAdminPanel.tsx";

type ServerStatus = {
    supported: boolean;
    firewall_supported: boolean;
    installed: boolean;
    running: boolean;
    address: string | null;
    local_address: string | null;
    suggested_ip: string | null;
    tailscale_ip: string | null;
    bind_ip: string | null;
    port: number;
    installed_version: string | null;
    latest_version: string | null;
    update_available: boolean;
};

const button = "rounded bg-gray-700 px-3 py-2 text-sm hover:bg-gray-600 disabled:opacity-50";
const primary = "rounded bg-blue-600 px-3 py-2 text-sm font-medium hover:bg-blue-500 disabled:opacity-50";
const statusKey = ["sync", "managedServer"];

/** Format a server host IP for display; default port 8765 is omitted so bare IPs match client defaults. */
function formatHostAddress(ip: string, port: number | string): string {
    const parsed = Number(port);
    if (!Number.isFinite(parsed) || parsed <= 0 || parsed === 8765) return ip;
    return `${ip}:${parsed}`;
}

function TailscaleLink() {
    return (
        <button
            type="button"
            className="text-blue-300 underline hover:text-blue-200"
            onClick={() => void openUrl("https://tailscale.com/download")}
        >
            Tailscale
        </button>
    );
}

export function useManagedServerStatus(enabled = true, invoke: SyncInvoker = invokeOrThrow) {
    return useQuery({
        queryKey: statusKey,
        queryFn: () => invoke<ServerStatus>("managed_server_status"),
        refetchInterval: 5000,
        enabled,
    });
}

export function TailscaleHint({
    tailscaleDetected,
    hosting = false,
}: {
    tailscaleDetected?: boolean;
    hosting?: boolean;
} = {}) {
    if (tailscaleDetected === true) {
        return (
            <div className="rounded-lg border border-emerald-800/60 bg-emerald-950/25 px-3.5 py-2.5 text-sm">
                <div className="font-medium text-emerald-300">Tailscale detected</div>
                <p className="mt-0.5 text-xs text-gray-300">
                    Devices on the same network sync directly, and Tailscale lets you sync from anywhere.
                </p>
            </div>
        );
    }
    if (tailscaleDetected === false) {
        return (
            <div className="rounded-lg border border-blue-800/70 bg-blue-950/30 p-3.5 text-sm space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-medium text-blue-200">Tailscale not detected</span>
                    <span className="rounded-full bg-blue-900/60 px-2 py-0.5 text-xs font-medium text-blue-200">
                        Recommended
                    </span>
                </div>
                <p className="text-gray-300">
                    {hosting
                        ? "Without Tailscale, only devices on the same network can sync. It's recommended to download Tailscale on this computer and your other devices to sync from anywhere."
                        : "Devices on the same network sync directly. To sync from anywhere, it's recommended to download Tailscale on each device."}
                </p>
                <button
                    type="button"
                    className="rounded bg-blue-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-blue-500"
                    onClick={() => void openUrl("https://tailscale.com/download")}
                >
                    Download Tailscale
                </button>
            </div>
        );
    }
    return <p className="text-sm text-gray-400">
        Devices on the same network sync directly. To sync from anywhere, install{" "}
        <TailscaleLink />{" "}
        on each device.
    </p>;
}

export function ManagedServer({
    hasServerConnection,
    setupMode = false,
    onCancelSetup,
    onDevicesChanged,
    invoke = invokeOrThrow,
}: {
    hasServerConnection: boolean;
    /** Open straight into setup, as the answer to "host one on this computer". */
    setupMode?: boolean;
    onCancelSetup?: () => void;
    onDevicesChanged?: () => void;
    invoke?: SyncInvoker;
}) {
    const queryClient = useQueryClient();
    const [editing, setEditing] = useState(false);
    const [showControls, setShowControls] = useState(true);
    const [port, setPort] = useState("8765");
    const [showPortEdit, setShowPortEdit] = useState(false);
    const [feedback, setFeedback] = useState<string>();
    const status = useManagedServerStatus(true, invoke);
    const server = status.data;
    const openedSetup = useRef(false);
    useEffect(() => {
        if (!setupMode || openedSetup.current || !server || server.installed) return;
        openedSetup.current = true;
        setPort(String(server.port));
        setShowPortEdit(false);
        setEditing(true);
    }, [setupMode, server]);
    const manage = useMutation({
        mutationFn: async ({command, args}: {command: string; args?: Record<string, unknown>}) => {
            setFeedback(undefined);
            return invoke<ServerStatus>(command, args);
        },
        onSuccess: (updated, {command}) => {
            queryClient.setQueryData(statusKey, updated);
            setEditing(false);
            if (updated.running) setShowControls(true);
            if (command === "managed_server_check_update") {
                if (updated.update_available && updated.latest_version) {
                    setFeedback(`Update available: v${updated.latest_version}`);
                } else if (updated.installed_version) {
                    setFeedback(`Server is up to date (v${updated.installed_version}).`);
                }
            } else if (command === "managed_server_update") {
                if (updated.installed_version) {
                    setFeedback(`Sync server updated to v${updated.installed_version}.`);
                }
                void queryClient.invalidateQueries({queryKey: ["sync"]});
            }
        },
        onSettled: () => void queryClient.invalidateQueries({queryKey: statusKey}),
    });
    const admin = useMutation({
        mutationFn: async ({command, args}: {command: string; args?: Record<string, unknown>}) => {
            setFeedback(undefined);
            return invoke<string | null>(command, args);
        },
        onSuccess: (path, {command}) => {
            if (path) setFeedback(`Backup saved to ${path}`);
            if (command === "managed_server_allow_lan") setFeedback("Allowed on private Windows networks.");
        },
    });

    if (status.isError && !server) {
        return <p role="alert" className="text-sm text-rose-300">{toErrorString(status.error)}</p>;
    }
    if (!server?.supported || (hasServerConnection && !server.installed)) return null;
    const busy = manage.isPending || admin.isPending;
    const pendingCommand = manage.isPending ? manage.variables?.command : undefined;
    const error = manage.error ?? admin.error;
    const listeningAll = !server.bind_ip || server.bind_ip === "0.0.0.0";
    const detectedAddresses = [
        server.suggested_ip
            ? {
                kind: "local",
                label: "Your local IP",
                adminCaption: "Same network",
                ip: server.suggested_ip,
                copiedLabel: "Local IP copied.",
            }
            : null,
        server.tailscale_ip
            ? {
                kind: "tailscale",
                label: "Your Tailscale IP",
                adminCaption: "From anywhere",
                ip: server.tailscale_ip,
                copiedLabel: "Tailscale IP copied.",
            }
            : null,
    ].filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    const copyText = (value: string, copiedMessage: string) => {
        void navigator.clipboard.writeText(value).then(
            () => setFeedback(copiedMessage),
            () => setFeedback("Select the address to copy it."),
        );
    };

    return <>
        <section className="space-y-4 rounded-lg border border-gray-800 bg-gray-900 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-2.5">
                    <h2 className="text-lg font-semibold">
                        {server.installed ? "Sync server on this computer" : "Host a sync server on this computer"}
                    </h2>
                    {server.installed && (
                        <>
                            <span
                                className={`px-2.5 py-0.5 rounded-full text-xs font-medium ${
                                    server.running
                                        ? "bg-green-900/50 text-green-300"
                                        : "bg-gray-800 text-gray-300"
                                }`}
                            >
                                {server.running ? "Running" : "Stopped"}
                            </span>
                            {server.installed_version && (
                                <span className="rounded-full bg-gray-800 px-2.5 py-0.5 font-mono text-xs text-gray-300">
                                    v{server.installed_version}
                                </span>
                            )}
                        </>
                    )}
                </div>
                {!editing && !setupMode && (server.installed
                    ? <button type="button" className={button} onClick={() => setShowControls(!showControls)} aria-expanded={showControls}>
                        {showControls ? "Hide controls" : "Show controls"}
                    </button>
                    : <button type="button" className={primary} onClick={() => {
                        manage.reset();
                        setPort(String(server.port));
                        setShowPortEdit(false);
                        setEditing(true);
                    }}>Set up a sync server</button>)}
            </div>
            {editing && <form className="space-y-3" onSubmit={(event) => {
                event.preventDefault();
                // The server listens on every interface, so both addresses below work.
                manage.mutate({command: "managed_server_setup", args: {address: "0.0.0.0", port: Number(port)}});
            }}>
                <div className="space-y-2">
                    {server.suggested_ip ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-800 bg-gray-950/60 px-3.5 py-2.5 text-sm">
                            <span>
                                Your local IP is{" "}
                                <code className="select-all font-mono text-white">{formatHostAddress(server.suggested_ip, port)}</code>
                            </span>
                            <span className="text-xs text-gray-400">Same network</span>
                        </div>
                    ) : (
                        <p className="text-sm text-gray-400">
                            No local network IP detected right now. This computer can still connect locally.
                        </p>
                    )}
                    {server.tailscale_ip && (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-800 bg-gray-950/60 px-3.5 py-2.5 text-sm">
                            <span>
                                Your Tailscale IP is{" "}
                                <code className="select-all font-mono text-white">{formatHostAddress(server.tailscale_ip, port)}</code>
                            </span>
                            <span className="text-xs text-gray-400">Sync from anywhere</span>
                        </div>
                    )}
                </div>
                {server.tailscale_ip ? (
                    <p className="text-sm text-gray-400">
                        Devices on the same network can use your local IP. Devices with{" "}
                        <TailscaleLink />{" "}
                        can sync from anywhere using your Tailscale IP.
                    </p>
                ) : (
                    <TailscaleHint tailscaleDetected={false} hosting />
                )}
                {!showPortEdit && !server.installed ? (
                    <div>
                        <button
                            type="button"
                            className="text-xs text-gray-400 hover:text-gray-200"
                            onClick={() => setShowPortEdit(true)}
                        >
                            Port {port} · Change
                        </button>
                    </div>
                ) : (
                    <label className="block space-y-1 text-sm"><span>Port</span>
                        <input
                            className="w-28 rounded border border-gray-700 bg-gray-900 px-3 py-2 text-white"
                            type="number"
                            min={1}
                            max={65535}
                            value={port}
                            onChange={event => setPort(event.target.value)}
                            required
                        />
                    </label>
                )}
                <div className="flex flex-wrap gap-2">
                    <button className={primary} disabled={busy}>{manage.isPending ? "Preparing server…" : server.installed ? "Save and start" : "Download and start"}</button>
                    <button type="button" className={button} disabled={busy} onClick={() => {
                        manage.reset();
                        setEditing(false);
                        if (!server.installed) onCancelSetup?.();
                    }}>{setupMode && !server.installed ? "Back" : "Cancel"}</button>
                </div>
            </form>}
            {server.installed && showControls && !editing && <div className="space-y-4">
                {listeningAll ? (
                    <div className="space-y-2">
                        {detectedAddresses.length > 0 ? detectedAddresses.map(entry => {
                            const formatted = formatHostAddress(entry.ip, server.port);
                            return (
                                <div key={entry.kind} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-gray-800 bg-gray-950/40 px-3.5 py-2.5">
                                    <div className="space-y-0.5">
                                        <div className="text-sm font-medium">{entry.label}</div>
                                        <div className="text-xs text-gray-400">{entry.adminCaption}</div>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2">
                                        <code className="select-all break-all rounded bg-gray-950 px-3 py-1.5 text-sm">{formatted}</code>
                                        <button type="button" className={button} onClick={() => copyText(formatted, entry.copiedLabel)}>Copy</button>
                                    </div>
                                </div>
                            );
                        }) : (
                            <p className="text-sm text-gray-400">No local network IP is currently detected.</p>
                        )}
                        {!server.tailscale_ip && <TailscaleHint tailscaleDetected={false} hosting />}
                    </div>
                ) : server.address ? (
                    <div className="flex flex-wrap items-center gap-2">
                        <code className="select-all break-all rounded bg-gray-950 px-3 py-2 text-sm">{server.address}</code>
                        <button type="button" className={button} onClick={() => copyText(server.address!, "Address copied.")}>Copy address</button>
                    </div>
                ) : null}
                <div className="flex flex-wrap gap-2">
                    <button type="button" className={button} disabled={busy} onClick={() => manage.mutate({command: "managed_server_running", args: {enabled: !server.running}})}>
                        {pendingCommand === "managed_server_running" ? "Working…" : server.running ? "Stop server" : "Start server"}
                    </button>
                    {server.update_available && server.latest_version && (
                        <button type="button" className={primary} disabled={busy} onClick={() => manage.mutate({command: "managed_server_update"})}>
                            {pendingCommand === "managed_server_update" ? "Updating…" : `Update server (v${server.latest_version})`}
                        </button>
                    )}
                    <button type="button" className={button} disabled={busy} onClick={() => manage.mutate({command: "managed_server_check_update"})}>
                        {pendingCommand === "managed_server_check_update" ? "Checking…" : "Check for updates"}
                    </button>
                    {!server.running && <button type="button" className={button} disabled={busy} onClick={() => {
                        manage.reset();
                        setPort(String(server.port));
                        setShowPortEdit(true);
                        setEditing(true);
                    }}>Change port</button>}
                    {server.running && <button type="button" className={button} disabled={busy} onClick={() => admin.mutate({command: "managed_server_backup"})}>Create backup</button>}
                    {server.firewall_supported && server.bind_ip && !server.bind_ip.startsWith("127.") &&
                        <button type="button" className={button} disabled={busy} onClick={() => admin.mutate({command: "managed_server_allow_lan"})}>Allow through Windows firewall</button>}
                </div>
            </div>}
            {feedback && <p role="status" className="select-text break-all text-sm text-gray-300">{feedback}</p>}
            {error && <p role="alert" className="text-sm text-rose-300">{toErrorString(error)}</p>}
        </section>
        {server.installed && !editing && (
            <ServerAdminPanel
                running={server.running}
                invoke={invoke}
                onDevicesChanged={onDevicesChanged}
            />
        )}
    </>;
}
