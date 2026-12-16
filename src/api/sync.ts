import { invokeOrThrow } from "../utils.ts";

export type SyncInvoker = <T>(command: string, args?: Record<string, any>) => Promise<T>;

export type DeviceState =
    | { Local: { token: string } }
    | { Remote: { is_tracking: boolean } };

export type DeviceRole = "logger" | "consumer";

export type SyncLevel = "standard" | "full";

export type Device = {
    role?: DeviceRole | "integration";
    uuid: string;
    name: string;
    state: DeviceState;
    last_sync_id: number;
    is_active: boolean;
    in_cal: boolean;
    in_stats: boolean;
    available_on_server: boolean;
    has_local_logs: boolean;
};

export type UpdateDevice = {
    uuid: string;
    in_cal?: boolean;
    in_stats?: boolean;
};

/** Create a typed sync API bound to the given command invoker. */
export function createSyncApi(invoke: SyncInvoker = invokeOrThrow) {
    return {
        getServerIp: (): Promise<string | null> => invoke<string | null>("get_server_ip"),
        setServerIp: async (serverIp: string): Promise<void> => {
            await invoke("set_server_ip", { serverIp });
        },
        checkSyncServer: (ip: string): Promise<string> => invoke<string>("check", { ip }),
        getLocalDeviceName: (): Promise<string> => invoke<string>("get_local_device_name"),
        registerDevice: async (name: string, role: DeviceRole): Promise<void> => {
            await invoke("register", { name, role });
        },
        checkDeviceActivation: (): Promise<boolean> => invoke<boolean>("check_device_activation"),
        uploadAllLogs: (): Promise<number> => invoke<number>("upload_all_logs"),
        reuploadAllLogs: (): Promise<number> => invoke<number>("reupload_all_logs"),
        getSyncCountdown: (): Promise<number | null> => invoke<number | null>("get_sync_countdown"),
        syncNow: async (): Promise<void> => {
            await invoke("sync_now");
        },
        syncLogs: async (): Promise<void> => {
            await invoke("sync");
        },
        getSyncLevel: (): Promise<SyncLevel> => invoke<SyncLevel>("get_sync_level"),
        setSyncLevel: (level: SyncLevel): Promise<SyncLevel> => invoke<SyncLevel>("set_sync_level", { level }),
        getDevices: (): Promise<Device[]> => invoke<Device[]>("get_devices"),
        fetchDeviceLogs: (deviceUuid?: string): Promise<number> =>
            invoke<number>("device_logs", { deviceUuid: deviceUuid ?? null }),
        setIsTracking: async (isTracking: boolean, uuid: string): Promise<void> => {
            await invoke("set_is_tracking", { new: isTracking, uuid });
        },
        unsubscribeDevice: async (uuid: string): Promise<void> => {
            await invoke("unsubscribe_device", { uuid });
        },
        updateDevice: async (update: UpdateDevice): Promise<void> => {
            await invoke("update_device", { update });
        },
        getSyncDeviceRole: (): Promise<DeviceRole> => invoke<DeviceRole>("sync_device_role"),
    };
}

const defaultSyncApi = createSyncApi();

export const {
    getServerIp,
    setServerIp,
    checkSyncServer,
    getLocalDeviceName,
    registerDevice,
    checkDeviceActivation,
    uploadAllLogs,
    reuploadAllLogs,
    getSyncCountdown,
    syncNow,
    syncLogs,
    getSyncLevel,
    setSyncLevel,
    getDevices,
    fetchDeviceLogs,
    setIsTracking,
    unsubscribeDevice,
    updateDevice,
} = defaultSyncApi;

export function isRemoteDeviceTracked(device: Device): boolean {
    return "Remote" in device.state && device.state.Remote.is_tracking;
}

export function isLocalDevice(device: Device): boolean {
    return "Local" in device.state;
}

export function getCalendarDevices(devices: Device[]): Device[] {
    return devices.filter((device) => isLocalDevice(device) || isRemoteDeviceTracked(device));
}

export function buildDeviceUuidsForFilter(
    devices: Device[],
    include: (device: Device) => boolean,
): string[] | null {
    if (devices.length === 0) return null;
    return devices.filter(include).map((d) => d.uuid);
}
