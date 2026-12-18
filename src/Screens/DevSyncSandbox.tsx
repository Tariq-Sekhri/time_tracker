import {type ReactNode, useEffect, useState} from "react";
import {QueryClient, QueryClientProvider, useQueryClient} from "@tanstack/react-query";
import type {SyncInvoker} from "../api/sync.ts";
import type {useSyncTimer} from "../hooks/useSyncTimer.ts";
import {
    getDevLocalIpDetected,
    getDevTailscaleRunning,
    invokeDevSync,
    resetDevSync,
    setDevLocalIpDetected,
    setDevTailscaleRunning,
    subscribeDevSyncEvents,
} from "../devSync.ts";

export type DevSyncRenderProps = {
    syncTimer: ReturnType<typeof useSyncTimer>;
    invoke: SyncInvoker;
    isDevSimulated: true;
    devTailscaleOn: boolean;
    devLocalIpOn: boolean;
    onToggleDevTailscale: () => void;
    onToggleDevLocalIp: () => void;
    onResetSimulation: () => void;
};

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
    render,
}: {
    devTailscaleOn: boolean;
    devLocalIpOn: boolean;
    onToggleDevTailscale: () => void;
    onToggleDevLocalIp: () => void;
    onResetSimulation: () => void;
    render: (props: DevSyncRenderProps) => ReactNode;
}) {
    const devSyncTimer = useDevSyncTimer();
    return render({
        syncTimer: devSyncTimer,
        invoke: invokeDevSync,
        isDevSimulated: true,
        devTailscaleOn,
        devLocalIpOn,
        onToggleDevTailscale,
        onToggleDevLocalIp,
        onResetSimulation,
    });
}

/** Dev-only sandbox providing an isolated React Query cache and simulated sync backend. */
export default function DevSyncSandbox({render}: {render: (props: DevSyncRenderProps) => ReactNode}) {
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
                render={render}
            />
        </QueryClientProvider>
    );
}
