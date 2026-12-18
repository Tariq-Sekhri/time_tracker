import {useEffect, useMemo, useRef, useState} from "react";
import {QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient} from "@tanstack/react-query";
import {
    createSyncApi,
    type Device,
    type DeviceRole,
    type SyncInvoker,
    type SyncLevel,
} from "../api/sync.ts";
import {ManagedServer, TailscaleHint, useManagedServerStatus} from "./ManagedServer.tsx";
import {useToast} from "../Componants/Toast.tsx";
import {toErrorString} from "../types/common.ts";
import type {useSyncTimer} from "../hooks/useSyncTimer.ts";
import {invokeOrThrow} from "../utils.ts";
import {
    getDevLocalIpDetected,
    getDevTailscaleRunning,
    invokeDevSync,
    resetDevSync,
    setDevLocalIpDetected,
    setDevTailscaleRunning,
    subscribeDevSyncEvents,
} from "../devSync.ts";

function formatCountdown(seconds: number) {
    const mins = Math.floor(seconds / 60);
    const secs = seconds % 60;
    return `${mins}:${String(secs).padStart(2, "0")}`;
}

export default function Sync({syncTimer}: {syncTimer: ReturnType<typeof useSyncTimer>}) {
    const isDemo = import.meta.env.VITE_DEMO === "true";
    const {data: version, isPending} = useQuery({queryKey: ["app_version"], queryFn: () => invokeOrThrow<string>("get_app_version")});
    if (isPending) return <div className="p-6 text-gray-400">Loading...</div>;
    if (!isDemo && version?.endsWith("-dev")) return <DevSyncSandbox />;
    return <SyncControls syncTimer={syncTimer} />;
}

function useDevSyncTimer(): ReturnType<typeof useSyncTimer> {
    const queryClient = useQueryClient();
    const [countdownSeconds, setCountdownSeconds] = useState<number | null>(null);
    const [isSyncing, setIsSyncing] = useState(false);

    useEffect(() => {
        return subscribeDevSyncEvents((event) => {
            if (event.type === "sync_started") {
                setIsSyncing(true);
                setCountdownSeconds(null);
            } else if (event.type === "sync-successful") {
                setIsSyncing(false);
                void queryClient.invalidateQueries();
            } else if (event.type === "count_down_to_sync") {
                setIsSyncing(false);
                setCountdownSeconds(event.seconds);
            }
        });
    }, [queryClient]);

    useEffect(() => {
        if (countdownSeconds === null || countdownSeconds <= 0 || isSyncing) return;
        const timer = window.setTimeout(() => {
            const next = countdownSeconds - 1;
            if (next <= 0) {
                setCountdownSeconds(0);
                void invokeDevSync("sync_now").catch(() => {});
            } else {
                setCountdownSeconds(next);
            }
        }, 1000);
        return () => window.clearTimeout(timer);
    }, [countdownSeconds, isSyncing]);

    return {countdownSeconds, isSyncing, isWaitingForServer: false, setCountdownSeconds, setIsSyncing};
}

function DevSyncControls({
    devTailscaleOn,
    devLocalIpOn,
    onToggleDevTailscale,
    onToggleDevLocalIp,
    onResetSimulation,
}: {
    devTailscaleOn: boolean;
    devLocalIpOn: boolean;
    onToggleDevTailscale: () => void;
    onToggleDevLocalIp: () => void;
    onResetSimulation: () => void;
}) {
    const devSyncTimer = useDevSyncTimer();
    return (
        <SyncControls
            syncTimer={devSyncTimer}
            invoke={invokeDevSync}
            isDevSimulated
            devTailscaleOn={devTailscaleOn}
            devLocalIpOn={devLocalIpOn}
            onToggleDevTailscale={onToggleDevTailscale}
            onToggleDevLocalIp={onToggleDevLocalIp}
            onResetSimulation={onResetSimulation}
        />
    );
}

function DevSyncSandbox() {
    const [devClient] = useState(() => new QueryClient({defaultOptions: {queries: {retry: false}}}));
    const [simKey, setSimKey] = useState(0);
    const [tailscaleOn, setTailscaleOn] = useState(() => getDevTailscaleRunning());
    const [localIpOn, setLocalIpOn] = useState(() => getDevLocalIpDetected());

    const onToggleDevTailscale = () => {
        const next = !tailscaleOn;
        setDevTailscaleRunning(next);
        setTailscaleOn(next);
        void devClient.invalidateQueries({queryKey: ["sync", "managedServer"]});
    };

    const onToggleDevLocalIp = () => {
        const next = !localIpOn;
        setDevLocalIpDetected(next);
        setLocalIpOn(next);
        void devClient.invalidateQueries({queryKey: ["sync", "managedServer"]});
    };

    const onResetSimulation = () => {
        resetDevSync();
        setTailscaleOn(true);
        setLocalIpOn(true);
        devClient.clear();
        setSimKey((k) => k + 1);
    };

    return (
        <QueryClientProvider client={devClient}>
            <DevSyncControls
                key={simKey}
                devTailscaleOn={tailscaleOn}
                devLocalIpOn={localIpOn}
                onToggleDevTailscale={onToggleDevTailscale}
                onToggleDevLocalIp={onToggleDevLocalIp}
                onResetSimulation={onResetSimulation}
            />
        </QueryClientProvider>
    );
}

function SyncControls({
    syncTimer,
    invoke = invokeOrThrow,
    isDevSimulated = false,
    devTailscaleOn = true,
    devLocalIpOn = true,
    onToggleDevTailscale,
    onToggleDevLocalIp,
    onResetSimulation,
}: {
    syncTimer: ReturnType<typeof useSyncTimer>;
    invoke?: SyncInvoker;
    isDevSimulated?: boolean;
    devTailscaleOn?: boolean;
    devLocalIpOn?: boolean;
    onToggleDevTailscale?: () => void;
    onToggleDevLocalIp?: () => void;
    onResetSimulation?: () => void;
}) {
    const isDemo = import.meta.env.VITE_DEMO === "true";
    const syncApi = useMemo(() => createSyncApi(invoke), [invoke]);
    const queryClient = useQueryClient();
    const {showToast} = useToast();
    const {countdownSeconds, isSyncing, isWaitingForServer, setIsSyncing, setCountdownSeconds} = syncTimer;
    const [ipInput, setIpInput] = useState("");
    const [serverError, setServerError] = useState<string | null>(null);
    const [registerError, setRegisterError] = useState<string | null>(null);
    const [trackingError, setTrackingError] = useState<string | null>(null);
    const [showRegisterConfirm, setShowRegisterConfirm] = useState(false);
    const [unsubscribeConfirm, setUnsubscribeConfirm] = useState<{ uuid: string; name: string } | null>(
        null,
    );
    const [selectedRole, setRole] = useState<DeviceRole>();
    const {data: savedRole} = useQuery({
        queryKey: ["sync", "role"],
        queryFn: syncApi.getSyncDeviceRole,
        enabled: !isDemo,
    });
    const role = selectedRole ?? savedRole ?? "logger";
    const syncLevelQuery = useQuery({
        queryKey: ["sync", "level"],
        queryFn: syncApi.getSyncLevel,
    });
    const syncLevel = syncLevelQuery.data ?? "standard";
    const [deviceNameInput, setDeviceNameInput] = useState("");
    const [deviceNameInitialized, setDeviceNameInitialized] = useState(false);
    const [isChangingServer, setIsChangingServer] = useState(false);
    const [pendingDeviceUuids, setPendingDeviceUuids] = useState<Set<string>>(() => new Set());
    const initialUploadAttemptedRef = useRef(false);

    const serverIpQuery = useQuery({
        queryKey: ["sync", "serverIp"],
        queryFn: syncApi.getServerIp,
    });

    const checkMutation = useMutation({
        mutationFn: async (address: string) => {
            // The demo keeps its own simulated connection checks.
            await syncApi.setServerIp(isDemo ? await syncApi.checkSyncServer(address) : address);
        },
        onSuccess: async () => {
            await Promise.all([
                queryClient.invalidateQueries({queryKey: ["sync", "serverIp"]}),
                queryClient.invalidateQueries({queryKey: ["sync", "devices"]}),
            ]);
            setServerError(null);
            setIpInput("");
            setIsChangingServer(false);
        },
        onError: (e: unknown) => {
            setServerError(toErrorString(e));
        },
    });

    const devicesQuery = useQuery({
        queryKey: ["sync", "devices"],
        queryFn: syncApi.getDevices,
        enabled: !!serverIpQuery.data,
    });

    const defaultDeviceNameQuery = useQuery({
        queryKey: ["sync", "defaultDeviceName"],
        queryFn: syncApi.getLocalDeviceName,
        enabled: !!serverIpQuery.data,
    });

    const initialUploadMutation = useMutation({
        mutationFn: syncApi.reuploadAllLogs,
        onSuccess: async (count) => {
            await queryClient.invalidateQueries({queryKey: ["sync", "devices"]});
            showToast(`Uploaded ${count} logs`, "success");
        },
        onError: (e: unknown) => {
            void queryClient.invalidateQueries({queryKey: ["sync", "devices"]});
            showToast("Failed to upload logs", "error", 5000, toErrorString(e));
        },
    });

    const syncNowMutation = useMutation({
        mutationFn: syncApi.syncNow,
        onSuccess: async () => {
            await queryClient.invalidateQueries({queryKey: ["sync", "devices"]});
            showToast("Synced", "success");
        },
        onError: (e: unknown) => {
            setIsSyncing(false);
            void queryClient.invalidateQueries({queryKey: ["sync", "devices"]});
            showToast("Sync failed", "error", 5000, toErrorString(e));
        },
    });

    const syncLevelMutation = useMutation({
        mutationFn: syncApi.setSyncLevel,
        onSuccess: async (savedLevel) => {
            queryClient.setQueryData(["sync", "level"], savedLevel);
            await queryClient.invalidateQueries({queryKey: ["sync", "level"]});
            showToast(savedLevel === "full" ? "Full sync enabled" : "Standard sync enabled", "success");
            if (savedLevel === "full" && isRegistered && isActive && !isPreparingSync && !syncNowMutation.isPending && !isSyncing) {
                syncNowMutation.mutate();
            }
        },
        onError: (e: unknown) => {
            showToast("Could not update sync level", "error", 5000, toErrorString(e));
        },
    });

    const registerMutation = useMutation({
        mutationFn: async (name: string) => {
            await syncApi.registerDevice(name, role);
        },
        onSuccess: async () => {
            await queryClient.invalidateQueries({queryKey: ["sync", "devices"]});
            setRegisterError(null);
            setShowRegisterConfirm(false);
            void queryClient.invalidateQueries({queryKey: ["sync", "role"]});
            showToast("Registered. Waiting for admin approval.", "success");
        },
        onError: (e: unknown) => {
            void queryClient.invalidateQueries({queryKey: ["sync", "devices"]});
            setRegisterError(toErrorString(e));
        },
    });

    const activationMutation = useMutation({
        mutationFn: syncApi.checkDeviceActivation,
        onSuccess: async (active) => {
            await queryClient.invalidateQueries({queryKey: ["sync", "devices"]});
            showToast(active ? "Device approved" : "Still waiting for admin approval", active ? "success" : "info");
        },
        onError: (e: unknown) => {
            void queryClient.invalidateQueries({queryKey: ["sync", "devices"]});
            showToast("Could not check approval", "error", 5000, toErrorString(e));
        },
    });

    const subscribeMutation = useMutation({
        mutationFn: async ({uuid, deviceName}: {uuid: string; deviceName: string}) => {
            await syncApi.setIsTracking(true, uuid);
            const count = await syncApi.fetchDeviceLogs(uuid);
            return {count, deviceName};
        },
        onMutate: ({uuid}) => {
            setPendingDeviceUuids((prev) => new Set(prev).add(uuid));
        },
        onSuccess: async (result) => {
            await queryClient.invalidateQueries({queryKey: ["sync", "devices"]});
            setTrackingError(null);
            showToast(`Added ${result.count} logs from ${result.deviceName}`, "success");
        },
        onError: (e: unknown) => {
            setTrackingError(toErrorString(e));
        },
        onSettled: (_result, _error, variables) => {
            setPendingDeviceUuids((prev) => {
                const next = new Set(prev);
                next.delete(variables.uuid);
                return next;
            });
        },
    });

    const unsubscribeMutation = useMutation({
        mutationFn: async ({uuid}: {uuid: string}) => {
            await syncApi.unsubscribeDevice(uuid);
        },
        onMutate: ({uuid}) => {
            setPendingDeviceUuids((prev) => new Set(prev).add(uuid));
        },
        onSuccess: async () => {
            await queryClient.invalidateQueries({queryKey: ["sync", "devices"]});
            setTrackingError(null);
            setUnsubscribeConfirm(null);
            showToast("Unsubscribed and removed local logs for this device", "success");
        },
        onError: (e: unknown) => {
            setTrackingError(toErrorString(e));
        },
        onSettled: (_result, _error, variables) => {
            setPendingDeviceUuids((prev) => {
                const next = new Set(prev);
                next.delete(variables.uuid);
                return next;
            });
        },
    });
    const serverIp = serverIpQuery.data ?? null;
    const showServerConfig = !!serverIp && !isChangingServer;
    const managedStatus = useManagedServerStatus(!isDemo, invoke);
    const tailscaleDetected = managedStatus.data ? !!managedStatus.data.tailscale_ip : undefined;
    const isHostingLocal = !isDemo && managedStatus.data?.installed === true;
    const isConnectedToLocalServer = useMemo(() => {
        const managed = managedStatus.data;
        if (!isHostingLocal || !serverIp || !managed) return false;
        const normalizeUrl = (value: string) => value.trim().replace(/\/+$/, "");
        const normalized = normalizeUrl(serverIp);
        const candidates = [
            managed.local_address,
            managed.suggested_ip ? `http://${managed.suggested_ip}:${managed.port}` : null,
            managed.tailscale_ip ? `http://${managed.tailscale_ip}:${managed.port}` : null,
        ].filter((item): item is string => !!item);
        return candidates.some(candidate => normalizeUrl(candidate) === normalized);
    }, [isHostingLocal, serverIp, managedStatus.data]);
    const canHost = !managedStatus.isError && (managedStatus.data?.supported ?? true);
    const [setupChoice, setSetupChoice] = useState<"connect" | "host" | null>(null);
    // A new device answers one question first: connect to an existing server, or host one here.
    const choosingSetup = !isDemo && !serverIp && !isChangingServer && managedStatus.data?.installed !== true;
    const setupStep = choosingSetup ? (canHost ? setupChoice : "connect") : null;
    const isChecking = checkMutation.isPending;

    const localDevice = useMemo(() => {
        const devices = devicesQuery.data ?? [];
        return devices.find((device: Device) => "Local" in device.state) ?? null;
    }, [devicesQuery.data]);

    const remoteDevices = useMemo(() => {
        const devices = devicesQuery.data ?? [];
        return devices.filter((device: Device) => {
            if (!("Remote" in device.state)) return false;
            if (device.available_on_server) return true;
            if (device.state.Remote.is_tracking) return true;
            return device.has_local_logs;
        });
    }, [devicesQuery.data]);

    useEffect(() => {
        initialUploadAttemptedRef.current = false;
    }, [localDevice?.uuid]);

    const isRegistered = !!localDevice;
    const isActive = !!localDevice?.is_active;
    const needsInitialUpload = isRegistered && isActive && localDevice.last_sync_id === -1;
    const isPreparingSync =
        registerMutation.isPending ||
        initialUploadMutation.isPending ||
        (needsInitialUpload && !initialUploadMutation.isError);

    useEffect(() => {
        if (!needsInitialUpload || initialUploadAttemptedRef.current || registerMutation.isPending) {
            return;
        }
        initialUploadAttemptedRef.current = true;
        initialUploadMutation.mutate();
    }, [needsInitialUpload, registerMutation.isPending]);

    useEffect(() => {
        if (isRegistered || deviceNameInitialized || !defaultDeviceNameQuery.data) return;
        setDeviceNameInput(defaultDeviceNameQuery.data);
        setDeviceNameInitialized(true);
    }, [defaultDeviceNameQuery.data, deviceNameInitialized, isRegistered]);

    useEffect(() => {
        if (devicesQuery.isLoading || !isRegistered || isPreparingSync) return;
        void syncApi.getSyncCountdown().then((seconds) => {
            if (seconds !== null) setCountdownSeconds(seconds);
        });
    }, [devicesQuery.isLoading, isRegistered, isPreparingSync, setCountdownSeconds, syncApi]);

    useEffect(() => {
        if (devicesQuery.isLoading) return;
        if (!isRegistered || isPreparingSync) {
            setIsSyncing(false);
            setCountdownSeconds(null);
        }
    }, [devicesQuery.isLoading, isRegistered, isPreparingSync, setIsSyncing, setCountdownSeconds]);

    const onCheck = () => {
        const ip = ipInput.trim();
        if (!ip) {
            setServerError("Enter a server address");
            return;
        }
        setServerError(null);
        checkMutation.mutate(ip);
    };

    const onConfirmRegister = () => {
        const name = deviceNameInput.trim();
        if (!name) {
            setRegisterError("Enter a device name");
            return;
        }
        setRegisterError(null);
        registerMutation.mutate(name);
    };

    const onOpenRegisterConfirm = () => {
        const name = deviceNameInput.trim();
        if (!name) {
            setRegisterError("Enter a device name");
            return;
        }
        setRegisterError(null);
        setShowRegisterConfirm(true);
    };

    if (serverIpQuery.isLoading) {
        return (
            <div className="p-6 text-white h-full overflow-y-auto nice-scrollbar">
                <div className="text-gray-400">Loading server settings...</div>
            </div>
        );
    }

    function changeServerClicked() {
        setIsChangingServer(true);
        setIpInput(serverIp ?? "");
    }

    function syncNowClicked() {
        if (syncNowMutation.isPending || isSyncing || isPreparingSync) return;
        syncNowMutation.mutate();
    }

    const syncCountdownLabel = isPreparingSync
        ? "Uploading…"
        : isSyncing
          ? "Syncing…"
          : countdownSeconds !== null
            ? isWaitingForServer
              ? `Waiting for server · retry in ${formatCountdown(countdownSeconds)}`
              : formatCountdown(countdownSeconds)
            : "—";

    return (
        <div className="p-6 text-white h-full overflow-y-auto nice-scrollbar">
            <div className="max-w-3xl mx-auto space-y-5">
                <div className="flex flex-wrap items-center gap-3">
                    <h1 className="text-2xl font-bold">Sync</h1>
                    {isHostingLocal && (
                        <span className="px-2.5 py-0.5 rounded-full text-xs font-medium bg-emerald-900/50 text-emerald-300">
                            Hosting locally
                        </span>
                    )}
                </div>
                {isDemo && <p className="text-sm text-amber-200 bg-amber-900/20 border border-amber-800 rounded-lg p-4">Simulated sync: these devices and their activity are fictional. Try subscriptions and Sync Now. Changes last until you reload; no server is contacted.</p>}
                {isDevSimulated && (
                    <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-amber-200 bg-amber-900/20 border border-amber-800 rounded-lg p-4">
                        <p>
                            Backend sync is disabled in dev mode. This screen is a local UI simulation — no server is contacted and your dev database is untouched.
                        </p>
                        <div className="flex flex-wrap items-center gap-2 shrink-0">
                            {onToggleDevTailscale && (
                                <button
                                    type="button"
                                    onClick={onToggleDevTailscale}
                                    className="px-3 py-1.5 rounded border border-amber-700/50 bg-gray-800 hover:bg-gray-700 text-amber-200 text-xs font-medium"
                                >
                                    {devTailscaleOn ? "Tailscale: Detected" : "Tailscale: Not detected"}
                                </button>
                            )}
                            {onToggleDevLocalIp && (
                                <button
                                    type="button"
                                    onClick={onToggleDevLocalIp}
                                    className="px-3 py-1.5 rounded border border-amber-700/50 bg-gray-800 hover:bg-gray-700 text-amber-200 text-xs font-medium"
                                >
                                    {devLocalIpOn ? "Local IP: Detected" : "Local IP: None"}
                                </button>
                            )}
                            {onResetSimulation && (
                                <button
                                    type="button"
                                    onClick={onResetSimulation}
                                    className="px-3 py-1.5 rounded border border-amber-700/50 bg-gray-800 hover:bg-gray-700 text-amber-200 text-xs font-medium"
                                >
                                    Reset simulation
                                </button>
                            )}
                        </div>
                    </div>
                )}

                {choosingSetup && setupStep === null && (
                    <section className="bg-gray-900 rounded-lg border border-gray-800 p-5 space-y-4">
                        <h2 className="text-lg font-semibold">Do you already have a sync server?</h2>
                        <div className="grid gap-3 sm:grid-cols-2">
                            <button type="button" onClick={() => setSetupChoice("connect")}
                                className="rounded-lg border border-gray-700 bg-gray-800 p-4 text-left hover:border-blue-500 hover:bg-gray-800/70">
                                <div className="font-medium">Yes, connect to it</div>
                                <div className="mt-1 text-sm text-gray-400">Enter the address shown on the computer running it.</div>
                            </button>
                            <button type="button" onClick={() => setSetupChoice("host")}
                                className="rounded-lg border border-gray-700 bg-gray-800 p-4 text-left hover:border-blue-500 hover:bg-gray-800/70">
                                <div className="font-medium">No, host one on this computer</div>
                                <div className="mt-1 text-sm text-gray-400">Download the sync server here. Your other devices sync with this computer.</div>
                            </button>
                        </div>
                        <TailscaleHint tailscaleDetected={tailscaleDetected} />
                    </section>
                )}
                {!isDemo && (!choosingSetup || setupStep === "host") && <ManagedServer
                    hasServerConnection={!!serverIp}
                    setupMode={choosingSetup}
                    invoke={invoke}
                    onCancelSetup={() => setSetupChoice(null)}
                    onDevicesChanged={() => void queryClient.invalidateQueries({queryKey: ["sync", "devices"]})} />}
                {choosingSetup && setupStep !== "connect" ? null : isHostingLocal && !serverIp && !isChangingServer ? (
                    <section className="bg-gray-900 rounded-lg border border-gray-800 p-5 space-y-4">
                        <div>
                            <h2 className="text-lg font-semibold">Sync this computer with your local server</h2>
                            <p className="text-sm text-gray-400 mt-1">
                                Your sync server is running on this computer. Connect this computer so its activity syncs with your other devices.
                            </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <button
                                type="button"
                                onClick={() => {
                                    const localAddress = managedStatus.data?.local_address;
                                    if (!localAddress) return;
                                    setServerError(null);
                                    checkMutation.mutate(localAddress);
                                }}
                                disabled={!managedStatus.data?.running || !managedStatus.data?.local_address || isChecking}
                                className="px-4 py-2 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-sm font-medium text-white"
                            >
                                {isChecking ? "Connecting..." : "Connect this computer"}
                            </button>
                            <button
                                type="button"
                                onClick={() => {
                                    setServerError(null);
                                    setIsChangingServer(true);
                                }}
                                className="px-4 py-2 rounded bg-gray-700 hover:bg-gray-600 text-sm text-white"
                            >
                                Connect to a different server instead
                            </button>
                        </div>
                        {!managedStatus.data?.running && (
                            <p className="text-xs text-gray-400">Start your sync server above to connect.</p>
                        )}
                    </section>
                ) : !showServerConfig ? (
                    <section className="bg-gray-900 rounded-lg border border-gray-800 p-5 space-y-4">
                        <div>
                            <h2 className="text-lg font-semibold">{choosingSetup ? "Connect to your sync server" : "Connect to server"}</h2>
                            <p className="text-sm text-gray-400 mt-1">
                                {isDemo ? "The demo server address is fixed. You can try the form, then cancel to return." : "Enter the address shown on the computer hosting your sync server."}
                            </p>
                        </div>
                        <div className="flex gap-2">
                            <input
                                type="text"
                                value={ipInput}
                                onChange={(e) => setIpInput(e.target.value)}
                                placeholder={isDemo ? "Server IP" : "Server address"}
                                className="flex-1 px-3 py-2 rounded bg-gray-800 border border-gray-700 text-white"
                            />
                            <button
                                type="button"
                                onClick={onCheck}
                                disabled={isChecking}
                                className="px-4 py-2 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-60 shrink-0"
                            >
                                {isChecking ? "Checking..." : "Connect"}
                            </button>
                            {(serverIp || isHostingLocal) && <button type="button" onClick={() => {setIsChangingServer(false); setServerError(null); setIpInput("");}} className="px-4 py-2 rounded bg-gray-700 hover:bg-gray-600">Cancel</button>}
                            {choosingSetup && canHost && <button type="button" onClick={() => {setSetupChoice(null); setServerError(null);}} className="px-4 py-2 rounded bg-gray-700 hover:bg-gray-600">Back</button>}
                        </div>
                        {!isDemo && choosingSetup && <TailscaleHint tailscaleDetected={tailscaleDetected} />}
                    </section>
                ) : (
                    <>
                        <section className="bg-gray-900 rounded-lg border border-gray-800 p-5">
                            <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
                                <div className="min-w-0">
                                    <div className="text-xs font-medium uppercase tracking-wide text-gray-500">
                                        {isHostingLocal && isConnectedToLocalServer ? "This computer · Local server" : "Server"}
                                    </div>
                                    <div className="mt-1 font-mono text-sm truncate">{serverIp}</div>
                                </div>

                                {isRegistered && isActive && !isPreparingSync ? (
                                    <div className="flex items-center gap-3 sm:gap-4 shrink-0">
                                        <div className="text-right">
                                            <div className="text-xs font-medium uppercase tracking-wide text-gray-500">
                                                Next sync
                                            </div>
                                            <div className="mt-1 font-mono text-2xl tabular-nums leading-none">
                                                {syncCountdownLabel}
                                            </div>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={syncNowClicked}
                                            disabled={syncNowMutation.isPending || isSyncing}
                                            className="px-4 py-2 rounded bg-amber-700 hover:bg-amber-600 disabled:opacity-60 text-sm font-medium whitespace-nowrap"
                                        >
                                            {syncNowMutation.isPending || isSyncing ? "Syncing..." : "Sync Now"}
                                        </button>
                                    </div>
                                ) : isPreparingSync ? (
                                    <div className="text-right shrink-0">
                                        <div className="text-xs font-medium uppercase tracking-wide text-gray-500">
                                            Preparing sync
                                        </div>
                                        <div className="mt-1 text-sm text-amber-300">Uploading logs…</div>
                                    </div>
                                ) : null}

                                <button
                                    type="button"
                                    onClick={changeServerClicked}
                                    className="px-3 py-1.5 rounded text-sm text-gray-300 hover:text-white hover:bg-gray-800 shrink-0 self-start sm:self-center"
                                >
                                    {isHostingLocal && isConnectedToLocalServer ? "Switch server" : "Change server"}
                                </button>
                            </div>
                        </section>

                        <section className="bg-gray-900 rounded-lg border border-gray-800 overflow-hidden">
                            <div className="flex items-center justify-between gap-3 px-5 py-4 border-b border-gray-800">
                                <h2 className="text-lg font-semibold">Local device</h2>
                                <span
                                    className={`px-2.5 py-0.5 rounded-full text-xs font-medium ${
                                        isRegistered && isActive
                                            ? "bg-green-900/50 text-green-300"
                                            : isRegistered
                                              ? "bg-amber-900/50 text-amber-300"
                                            : "bg-red-900/50 text-red-300"
                                    }`}
                                >
                                    {isRegistered && isActive
                                        ? "Active"
                                        : isRegistered
                                          ? "Waiting for approval"
                                          : "Unregistered"}
                                </span>
                            </div>

                            <div className="px-5 py-4 space-y-4">
                                {isRegistered ? (
                                    <dl className="space-y-3">
                                        <div>
                                            <dt className="text-xs font-medium uppercase tracking-wide text-gray-500">
                                                Device name
                                            </dt>
                                            <dd className="mt-0.5 font-medium">{localDevice?.name} <span className="text-sm text-gray-400">· {localDevice?.role === "consumer" ? "Consumer" : "Logger"}</span></dd>
                                        </div>
                                        {localDevice ? (
                                            <div>
                                                <dt className="text-xs font-medium uppercase tracking-wide text-gray-500">
                                                    Local UUID
                                                </dt>
                                                <dd className="mt-0.5 text-sm font-mono text-gray-300 break-all">
                                                    {localDevice.uuid}
                                                </dd>
                                            </div>
                                        ) : null}
                                    </dl>
                                ) : (
                                    <>
                                        <div>
                                            <label className="text-xs font-medium uppercase tracking-wide text-gray-500 block mb-1.5">
                                                Device name
                                            </label>
                                            <input
                                                type="text"
                                                value={deviceNameInput}
                                                onChange={(e) => setDeviceNameInput(e.target.value)}
                                                placeholder={
                                                    defaultDeviceNameQuery.isLoading ? "Loading..." : "Device name"
                                                }
                                                disabled={
                                                    defaultDeviceNameQuery.isLoading || registerMutation.isPending
                                                }
                                                className="w-full px-3 py-2 rounded bg-gray-800 border border-gray-700 text-white disabled:opacity-60"
                                            />
                                        </div>
                                        {!isDemo && <label className="block space-y-1 text-sm">
                                            <span>Device role</span>
                                            <select value={role} onChange={event => setRole(event.target.value as DeviceRole)}
                                                className="block rounded border border-gray-700 bg-gray-800 px-3 py-2 text-white">
                                                <option value="logger">Logger · record and share activity</option>
                                                <option value="consumer">Consumer · view other devices’ activity</option>
                                            </select>
                                        </label>}
                                        <button
                                            type="button"
                                            onClick={onOpenRegisterConfirm}
                                            disabled={
                                                registerMutation.isPending || !serverIp || !deviceNameInput.trim()
                                            }
                                            className="px-4 py-2 rounded bg-blue-600 hover:bg-blue-500 disabled:opacity-60 text-sm font-medium"
                                        >
                                            Register this device
                                        </button>
                                    </>
                                )}
                                {isRegistered && !isActive ? (
                                    <div className="rounded-lg border border-amber-800/70 bg-amber-950/30 p-4">
                                        <p className="text-sm text-amber-200">
                                            An admin must activate this device before it can upload, sync, or view
                                            server devices.
                                        </p>
                                        <button
                                            type="button"
                                            onClick={() => activationMutation.mutate()}
                                            disabled={activationMutation.isPending}
                                            className="mt-3 px-4 py-2 rounded bg-amber-700 hover:bg-amber-600 disabled:opacity-60 text-sm font-medium"
                                        >
                                            {activationMutation.isPending ? "Checking..." : "Check approval"}
                                        </button>
                                    </div>
                                ) : null}
                                {needsInitialUpload && initialUploadMutation.isError ? (
                                    <button
                                        type="button"
                                        onClick={() => initialUploadMutation.mutate()}
                                        disabled={initialUploadMutation.isPending}
                                        className="px-4 py-2 rounded bg-amber-700 hover:bg-amber-600 disabled:opacity-60 text-sm font-medium"
                                    >
                                        Retry initial upload
                                    </button>
                                ) : null}
                                {registerError ? (
                                    <div className="text-sm text-red-400">{registerError}</div>
                                ) : null}
                            </div>
                        </section>

                        <section className="bg-gray-900 rounded-lg border border-gray-800 overflow-hidden">
                            <div className="px-5 py-4 border-b border-gray-800">
                                <h2 className="text-lg font-semibold">Sync level</h2>
                                <p className="text-sm text-gray-400 mt-0.5">
                                    Choose what data is shared with the sync server.
                                </p>
                            </div>
                            <div className="px-5 py-4 space-y-3">
                                <label className="block space-y-1.5 text-sm">
                                    <span className="text-xs font-medium uppercase tracking-wide text-gray-500 block">
                                        Sync level
                                    </span>
                                    <select
                                        aria-label="Sync level"
                                        value={syncLevel}
                                        disabled={syncLevelQuery.isLoading || syncLevelMutation.isPending}
                                        onChange={(event) => syncLevelMutation.mutate(event.target.value as SyncLevel)}
                                        className="w-full rounded border border-gray-700 bg-gray-800 px-3 py-2 text-white disabled:opacity-60"
                                    >
                                        <option value="standard">Standard · logs, AFK evidence, manual timers, and notes</option>
                                        <option value="full">Full sync · also sync categories, matching rules, app groups, skipped apps, and grouping settings</option>
                                    </select>
                                </label>
                                <p className="text-xs text-gray-400">
                                    {syncLevel === "full"
                                        ? "Full sync keeps categories, subcategories, regex matching rules, app groups, skipped apps, and calendar grouping settings synchronized across Full-sync devices."
                                        : "Standard sync keeps activity logs, AFK evidence, manual timers, and notes synchronized without modifying your local rules or settings."}
                                </p>
                            </div>
                        </section>

                        {isActive ? (
                        <section className="bg-gray-900 rounded-lg border border-gray-800 overflow-hidden">
                            <div className="flex items-start justify-between gap-3 px-5 py-4 border-b border-gray-800">
                                <div>
                                    <h2 className="text-lg font-semibold">Other devices</h2>
                                    <p className="text-sm text-gray-400 mt-0.5">
                                        Subscribe to a logger to download its activity.
                                    </p>
                                </div>
                                <button
                                    type="button"
                                    onClick={() => devicesQuery.refetch()}
                                    disabled={devicesQuery.isFetching || !serverIp}
                                    className="px-3 py-1.5 rounded bg-gray-800 hover:bg-gray-700 disabled:opacity-60 text-sm shrink-0"
                                >
                                    {devicesQuery.isFetching ? "Refreshing..." : "Refresh"}
                                </button>
                            </div>

                            <div className="px-5 py-4">
                                {devicesQuery.isLoading ? (
                                    <div className="text-sm text-gray-400">Loading devices...</div>
                                ) : devicesQuery.isError ? (
                                    <div className="text-sm text-red-400">{toErrorString(devicesQuery.error)}</div>
                                ) : remoteDevices.length === 0 ? (
                                    <div className="text-sm text-gray-400">No other devices on the server yet.</div>
                                ) : (
                                    <ul className="divide-y divide-gray-800 rounded-lg border border-gray-800 overflow-hidden">
                                        {remoteDevices.map((device) => {
                                            const isTracking =
                                                "Remote" in device.state
                                                    ? device.state.Remote.is_tracking
                                                    : false;
                                            const isLogger = !device.role || device.role === "logger";
                                            const canSubscribe = isLogger && device.available_on_server && !isTracking;
                                            const canUnsubscribe =
                                                isTracking ||
                                                ((!device.available_on_server || !isLogger) && device.has_local_logs);
                                            const isPendingForDevice = pendingDeviceUuids.has(device.uuid);
                                            return (
                                                <li
                                                    key={device.uuid}
                                                    className="flex items-center justify-between gap-4 bg-gray-800/40 px-4 py-3"
                                                >
                                                    <div className="min-w-0">
                                                        <div className="font-medium truncate">{device.name} <span className="text-sm font-normal text-gray-400">
                                                            · {isLogger ? "Logger" : device.role === "consumer" ? "Consumer" : "Integration"}
                                                        </span></div>
                                                        <div className="text-xs text-gray-500 font-mono truncate mt-0.5">
                                                            {device.uuid}
                                                        </div>
                                                        {!device.available_on_server && isTracking ? (
                                                            <div className="text-xs text-amber-400/90 mt-1">
                                                                No longer on server — tracking paused
                                                            </div>
                                                        ) : null}
                                                    </div>
                                                    {canSubscribe || canUnsubscribe ? (
                                                        <button
                                                            type="button"
                                                            disabled={isPendingForDevice}
                                                            onClick={() => {
                                                                if (canUnsubscribe) {
                                                                    setUnsubscribeConfirm({
                                                                        uuid: device.uuid,
                                                                        name: device.name,
                                                                    });
                                                                    return;
                                                                }
                                                                subscribeMutation.mutate({
                                                                    uuid: device.uuid,
                                                                    deviceName: device.name,
                                                                });
                                                            }}
                                                            className={`shrink-0 px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                                                                canUnsubscribe
                                                                    ? "bg-blue-600/20 border-blue-500/60 text-blue-300 hover:bg-blue-600/30"
                                                                    : "bg-gray-900 border-gray-600 text-gray-300 hover:bg-gray-800"
                                                            } disabled:opacity-60`}
                                                        >
                                                            {isPendingForDevice
                                                                ? canUnsubscribe
                                                                    ? "Unsubscribing..."
                                                                    : "Downloading..."
                                                                : canUnsubscribe
                                                                  ? isTracking
                                                                      ? "Subscribed"
                                                                      : "Remove logs"
                                                                  : "Subscribe"}
                                                        </button>
                                                    ) : null}
                                                </li>
                                            );
                                        })}
                                    </ul>
                                )}
                                {trackingError ? (
                                    <div className="text-sm text-red-400 mt-3">{trackingError}</div>
                                ) : null}
                            </div>
                        </section>
                        ) : null}
                    </>
                )}

                {serverError ? <div className="text-sm text-red-400">{serverError}</div> : null}
            </div>

            {unsubscribeConfirm ? (
                <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50">
                    <div className="bg-gray-900 p-6 rounded-lg max-w-md w-full mx-4 border border-gray-700">
                        <h3 className="text-xl font-bold mb-4 text-white">Unsubscribe from device?</h3>
                        <p className="text-gray-300 mb-4">
                            This will stop syncing from{" "}
                            <span className="font-medium text-white">{unsubscribeConfirm.name}</span> and delete all
                            of its logs stored on this machine.
                        </p>
                        <div className="flex gap-3 justify-end">
                            <button
                                type="button"
                                onClick={() => setUnsubscribeConfirm(null)}
                                disabled={unsubscribeMutation.isPending}
                                className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded text-white disabled:opacity-50"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={() => unsubscribeMutation.mutate({uuid: unsubscribeConfirm.uuid})}
                                disabled={unsubscribeMutation.isPending}
                                className="px-4 py-2 bg-red-700 hover:bg-red-600 rounded text-white disabled:opacity-50"
                            >
                                {unsubscribeMutation.isPending ? "Unsubscribing..." : "Unsubscribe"}
                            </button>
                        </div>
                        {trackingError ? <div className="text-sm text-red-400 mt-4">{trackingError}</div> : null}
                    </div>
                </div>
            ) : null}

            {showRegisterConfirm ? (
                <div className="fixed inset-0 bg-black/70 flex items-center justify-center z-50">
                    <div className="bg-gray-900 p-6 rounded-lg max-w-md w-full mx-4 border border-gray-700">
                        <h3 className="text-xl font-bold mb-4 text-white">Register this device?</h3>
                        <p className="text-gray-300 mb-4">
                            {role === "consumer" ? "View activity from other devices as " : "Upload this device’s activity as "}
                            <span className="font-medium text-white">{deviceNameInput.trim()}</span>.
                        </p>
                        <div className="flex gap-3 justify-end">
                            <button
                                type="button"
                                onClick={() => setShowRegisterConfirm(false)}
                                disabled={registerMutation.isPending}
                                className="px-4 py-2 bg-gray-700 hover:bg-gray-600 rounded text-white disabled:opacity-50"
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={onConfirmRegister}
                                disabled={registerMutation.isPending}
                                className="px-4 py-2 bg-blue-600 hover:bg-blue-500 rounded text-white disabled:opacity-50"
                            >
                                {registerMutation.isPending ? "Registering..." : "Register"}
                            </button>
                        </div>
                        {registerError ? <div className="text-sm text-red-400 mt-4">{registerError}</div> : null}
                    </div>
                </div>
            ) : null}
        </div>
    );
}
