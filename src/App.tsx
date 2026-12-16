import {useRegexNavigation} from "./stores/regexNavigationStore.ts";
import WhatsNew from "./Componants/WhatsNew.tsx";
import WrappedPrompt from "./Componants/WrappedPrompt.tsx";
import "./App.css";
import {useState, useEffect} from "react";
import {useQueryClient} from "@tanstack/react-query";
import {useQuery} from "@tanstack/react-query";
import {listen} from "@tauri-apps/api/event";
import {invokeOrThrow as invoke} from "./utils.ts";
import {logMessage} from "./diagnostics.ts";
import {useRef} from "react";

import Calendar from "./Screens/Calander/Calendar.tsx";
import CategoriesView from "./Screens/CategoriesView.tsx";
import CategoryRegexView from "./Screens/CategoryRegexView.tsx";
import SkippedAppsView from "./Screens/SkippedAppsView.tsx";
import DetailedStatistics, {type StatisticsTab} from "./Screens/DetailedStatistics/DetailedStatistics.tsx";
import Header from "./Componants/Header.tsx";
import GoogleCalendarsView from "./Screens/GoogleCalendarsView.tsx";
import Settings from "./Screens/Settings.tsx";
import {ToastProvider, useToast} from "./Componants/Toast.tsx";
import {get_statistics_bounds} from "./api/statistics.ts";
import {toErrorString} from "./types/common.ts";
import {useSyncTimer} from "./hooks/useSyncTimer.ts";
import Sync from "./Screens/Sync.tsx";
import AppGroupsView from "./Screens/AppGroupsView.tsx";
import Notes from "./Screens/Notes.tsx";
import {getNotesState} from "./api/notes.ts";

export type View =
    | "calendar"
    | "categories"
    | "regex"
    | "appGroups"
    | "skipped"
    | "detailed"
    | "googleCalendars"
    | "settings"
    | "sync"
    | "notes";

function AppInner() {
    const queryClient = useQueryClient();
    const {showToast, updateToast, removeToast} = useToast();
    const syncTimer = useSyncTimer();
    const {data: notesState} = useQuery({queryKey: ["notes"], queryFn: getNotesState});
    const [currentView, setCurrentView] = useState<View>("calendar");
    const [trayOpenCount, setTrayOpenCount] = useState(0);
    useEffect(() => {
        const unlisten = listen("tray-opened", () => {
            setTrayOpenCount((count) => count + 1);
            setCurrentView("calendar");
        });
        return () => { void unlisten.then((stop) => stop()); };
    }, []);
    const requestedRegexId = useRegexNavigation((state) => state.targetId);
    useEffect(() => {if (requestedRegexId !== null) setCurrentView("regex");}, [requestedRegexId]);
    // Manual timers started, edited, or stopped on other devices arrive from the sync server.
    useEffect(() => {
        const unlisteners = [
            listen("app-rules-changed", () => {
                for (const key of [
                    "categories", "cat_regex", "app_groups", "skipped_apps", "settings", "matchingCategoryRules",
                    "week", "week_app_filter", "logsForAppCalendar", "app_title_details",
                    "week_statistics", "day_statistics", "range_statistics", "total_statistics", "category_app_logs",
                ]) {
                    void queryClient.invalidateQueries({queryKey: [key]});
                }
            }),
            // A remote timer may name a project this device had not seen yet.
            listen("manual-timer-changed", () => {
                for (const key of ["runningManualTimer", "manualCategories", "manualProjects"]) {
                    void queryClient.invalidateQueries({queryKey: [key]});
                }
            }),
            listen("manual-entries-changed", () => {
                for (const key of ["manualTimeBlocks", "manualCategories", "manualProjects", "week_statistics", "day_statistics", "range_statistics", "total_statistics", "category_app_logs"]) {
                    void queryClient.invalidateQueries({queryKey: [key]});
                }
            }),
        ];
        return () => {for (const unlisten of unlisteners) void unlisten.then((stop) => stop());};
    }, [queryClient]);
    const [statisticsTab, setStatisticsTab] = useState<StatisticsTab>("dailyAvg");
    useEffect(() => {
        const storageKey = "time-tracker:ui-zoom";
        const minZoom = 0.7;
        const maxZoom = 1.5;
        let zoom = 1;

        try {
            const savedZoom = Number(window.localStorage.getItem(storageKey));
            if (Number.isFinite(savedZoom) && savedZoom >= minZoom && savedZoom <= maxZoom) {
                zoom = savedZoom;
            }
        } catch {
            // Zoom shortcuts still work if local storage is unavailable.
        }

        const applyZoom = (nextZoom: number) => {
            zoom = Math.max(minZoom, Math.min(maxZoom, Math.round(nextZoom * 100) / 100));
            document.documentElement.style.zoom = `${zoom * 100}%`;
            try {
                window.localStorage.setItem(storageKey, String(zoom));
            } catch {
                // Keep the current zoom for this session if persistence is unavailable.
            }
        };

        applyZoom(zoom);

        const onKeyDown = (event: KeyboardEvent) => {
            if (!event.ctrlKey || event.metaKey || event.altKey) return;

            const zoomIn = event.key === "+" || event.key === "=" || event.code === "NumpadAdd";
            const zoomOut = event.key === "-" || event.key === "_" || event.code === "NumpadSubtract";
            const reset = event.key === "0" || event.code === "Numpad0";
            if (!zoomIn && !zoomOut && !reset) return;

            event.preventDefault();
            event.stopPropagation();
            if (reset) applyZoom(1);
            else if (zoomIn) applyZoom(zoom + 0.1);
            else applyZoom(zoom - 0.1);
        };

        window.addEventListener("keydown", onKeyDown, {capture: true});
        return () => window.removeEventListener("keydown", onKeyDown, {capture: true});
    }, []);
    useEffect(() => {
        void logMessage("info", `Screen opened: ${currentView}`);
        return () => { void logMessage("debug", `Screen leaving: ${currentView}`); };
    }, [currentView]);
    const [updateAvailable, setUpdateAvailable] = useState(false);
    const [isUpdating, setIsUpdating] = useState(false);
    const [updateError, setUpdateError] = useState<string | null>(null);
    const lastDownloadPctRef = useRef<number | null>(null);
    const didShowUnknownDownloadRef = useRef(false);
    const showToastRef = useRef(showToast);
    const updateToastRef = useRef(updateToast);
    const removeToastRef = useRef(removeToast);

    useEffect(() => {
        let unlistenSyncError: (() => void) | null = null;
        let unlistenTrackingError: (() => void) | null = null;

        const setup = async () => {
            unlistenSyncError = await listen<string>("sync-error", (e) => {
                const msg = typeof e.payload === "string" ? e.payload : toErrorString(e.payload);
                showToastRef.current("Sync failed", "error", 5000, msg);
            });
            unlistenTrackingError = await listen<string>("tracking-error", (e) => {
                const msg = typeof e.payload === "string" ? e.payload : toErrorString(e.payload);
                showToastRef.current("Time tracking failed", "error", 10000, msg);
            });
        };

        setup();

        return () => {
            if (unlistenSyncError) unlistenSyncError();
            if (unlistenTrackingError) unlistenTrackingError();
        };
    }, []);

    useEffect(() => {
        showToastRef.current = showToast;
        updateToastRef.current = updateToast;
        removeToastRef.current = removeToast;
    }, [showToast, updateToast, removeToast]);

    useEffect(() => {
        const onCtx = (e: MouseEvent) => {
            const t = e.target;
            if (!(t instanceof Element)) return;
            if (t.closest("[data-tt-app-context]")) {
                e.preventDefault();
            }
        };
        document.addEventListener("contextmenu", onCtx, true);
        return () => document.removeEventListener("contextmenu", onCtx, true);
    }, []);

    useEffect(() => {
        let unlistenFn: (() => void) | null = null;
        let unlistenErr: (() => void) | null = null;
        let unlistenDownloading: (() => void) | null = null;
        let unlistenProgress: (() => void) | null = null;
        let unlistenInstalling: (() => void) | null = null;
        let unlistenInstalled: (() => void) | null = null;
        let unknownDownloadAnimTimer: ReturnType<typeof setInterval> | null = null;
        let unknownDownloadAnimStep = 0;

        let updaterToastId: string | null = null;
        const startUnknownDownloadAnim = () => {
            if (!updaterToastId) return;
            if (unknownDownloadAnimTimer) return;
            unknownDownloadAnimStep = 0;
            unknownDownloadAnimTimer = setInterval(() => {
                if (!updaterToastId) return;
                const dots = ".".repeat((unknownDownloadAnimStep % 3) + 1);
                unknownDownloadAnimStep += 1;
                updateToastRef.current(updaterToastId, `Downloading${dots}`, "loading");
            }, 500);
        };
        const stopUnknownDownloadAnim = () => {
            if (!unknownDownloadAnimTimer) return;
            clearInterval(unknownDownloadAnimTimer);
            unknownDownloadAnimTimer = null;
        };

        const setup = async () => {
            const unlisten = await listen("update-available", () => {
                setUpdateAvailable(true);
            });
            unlistenFn = unlisten;

            unlistenErr = await listen<string>("update-error", (e) => {
                const msg = typeof e.payload === "string" ? e.payload : toErrorString(e.payload);
                setUpdateError(msg);
                showToastRef.current("Update error", "error", 0, msg);
            });

            unlistenDownloading = await listen("update-downloading", () => {
                if (!updaterToastId) {
                    updaterToastId = showToastRef.current("Downloading update…", "loading", 0);
                } else {
                    updateToastRef.current(updaterToastId, "Downloading update…", "loading");
                }
                didShowUnknownDownloadRef.current = true;
                startUnknownDownloadAnim();
            });

            unlistenProgress = await listen<{ downloaded: number; total: number }>(
                "update-download-progress",
                (e) => {
                    if (!updaterToastId) {
                        updaterToastId = showToastRef.current("Downloading update…", "loading", 0);
                    }
                    const downloaded = e.payload?.downloaded ?? 0;
                    const total = e.payload?.total ?? 0;
                    if (total <= 0 || downloaded <= 0) {
                        if (!didShowUnknownDownloadRef.current) {
                            didShowUnknownDownloadRef.current = true;
                        }
                        startUnknownDownloadAnim();
                        return;
                    }
                    stopUnknownDownloadAnim();
                    const pct = Math.floor((downloaded / total) * 100);
                    if (lastDownloadPctRef.current === pct) {
                        return;
                    }
                    lastDownloadPctRef.current = pct;
                    didShowUnknownDownloadRef.current = false;
                    updateToastRef.current(
                        updaterToastId,
                        `Downloading update… ${pct}%`,
                        "loading"
                    );
                }
            );

            unlistenInstalling = await listen("update-installing", () => {
                stopUnknownDownloadAnim();
                if (!updaterToastId) {
                    updaterToastId = showToastRef.current("Installing update…", "loading", 0);
                } else {
                    updateToastRef.current(updaterToastId, "Installing update…", "loading");
                }
            });

            unlistenInstalled = await listen("update-installed", () => {
                stopUnknownDownloadAnim();
                if (updaterToastId) {
                    updateToastRef.current(updaterToastId, "Update installed", "success");
                    const id = updaterToastId;
                    updaterToastId = null;
                    lastDownloadPctRef.current = null;
                    didShowUnknownDownloadRef.current = false;
                    setTimeout(() => removeToastRef.current(id), 2000);
                } else {
                    showToastRef.current("Update installed", "success");
                }
            });
        };

        setup();

        return () => {
            if (unlistenFn) unlistenFn();
            if (unlistenErr) unlistenErr();
            if (unlistenDownloading) unlistenDownloading();
            if (unlistenProgress) unlistenProgress();
            if (unlistenInstalling) unlistenInstalling();
            if (unlistenInstalled) unlistenInstalled();
            stopUnknownDownloadAnim();
        };
    }, []);

    useEffect(() => {
        void queryClient.prefetchQuery({
            queryKey: ["total_statistics", "bounds"],
            queryFn: get_statistics_bounds,
            staleTime: Infinity,
        });
    }, [queryClient]);

    useEffect(() => {
        if (!notesState?.enabled && currentView === "notes") {
            setCurrentView("calendar");
        }
    }, [currentView, notesState?.enabled]);

    useEffect(() => {
        const onError = (e: Event) => {
            const anyE = e as any;
            const msg = anyE?.error ? toErrorString(anyE.error) : anyE?.message ? String(anyE.message) : "Unknown error";
            showToast("Unexpected error", "error", 0, msg);
        };

        const onUnhandledRejection = (e: PromiseRejectionEvent) => {
            const msg = toErrorString(e.reason);
            showToast("Unexpected error", "error", 0, msg);
        };

        window.addEventListener("error", onError);
        window.addEventListener("unhandledrejection", onUnhandledRejection);
        return () => {
            window.removeEventListener("error", onError);
            window.removeEventListener("unhandledrejection", onUnhandledRejection);
        };
    }, [showToast]);

    const applyUpdate = async () => {
        setUpdateError(null);
        setIsUpdating(true);
        try {
            await invoke("apply_update_cmd");
        } catch (e) {
            setUpdateError(String(e));
            setIsUpdating(false);
        }
    };

    const handleSetCurrentView = (newView: View) => {
        void logMessage("info", `Navigation requested from=${currentView} to=${newView}`);
        if (newView === "detailed") {
            void queryClient.fetchQuery({
                queryKey: ["total_statistics", "bounds"],
                queryFn: get_statistics_bounds,
                staleTime: 0,
            });
        }
        setCurrentView(newView);
    };

    return (
        <main className="bg-black text-white h-screen flex flex-col">
            <Header currentView={currentView} setCurrentView={handleSetCurrentView} notesEnabled={notesState?.enabled ?? false}
                statisticsTab={statisticsTab} onStatisticsTabChange={setStatisticsTab}/>

            {updateAvailable && (
                <div className="border-b border-gray-700 bg-gray-900 px-4 py-3 flex items-center gap-3">
                    <div className="flex-1">
                        <div className="font-medium">Update available</div>
                        <div className="text-sm text-gray-300">
                            {updateError ? updateError : "Install the latest version now."}
                        </div>
                    </div>
                    <button
                        onClick={() => setUpdateAvailable(false)}
                        disabled={isUpdating}
                        className="px-3 py-2 rounded-md bg-gray-800 hover:bg-gray-700 disabled:opacity-60"
                    >
                        Later
                    </button>
                    <button
                        onClick={applyUpdate}
                        disabled={isUpdating}
                        className="px-3 py-2 rounded-md bg-blue-600 hover:bg-blue-500 disabled:opacity-60"
                    >
                        {isUpdating ? "Updating..." : "Update now"}
                    </button>
                </div>
            )}

            <div
                className={
                    currentView === "calendar" || currentView === "detailed"
                        ? "flex-1 min-h-0 overflow-hidden flex flex-col nice-scrollbar"
                        : "flex-1 min-h-0 overflow-auto nice-scrollbar"
                }
            >
                {currentView === "calendar" && <Calendar setCurrentView={setCurrentView} trayOpenCount={trayOpenCount}/>}
                {currentView === "categories" && <CategoriesView/>}
                {currentView === "regex" && <CategoryRegexView/>}
                {currentView === "appGroups" && <AppGroupsView/>}
                {currentView === "skipped" && <SkippedAppsView/>}
                {currentView === "detailed" && (<DetailedStatistics
                        activeTab={statisticsTab}
                    />
                )}
                {currentView === "settings" && <Settings/>}
                {currentView === "googleCalendars" && <GoogleCalendarsView/>}
                {currentView === "sync" && <Sync syncTimer={syncTimer} />}
                {currentView === "notes" && <Notes/>}
            </div>
        </main>
    );
}

export default function App() {
    return (
        <ToastProvider>
            <AppInner/>
            <WhatsNew/>
            <WrappedPrompt/>
        </ToastProvider>
    );
}
