import { invoke } from "@tauri-apps/api/core";

export const daemonGet = <T>(path: string): Promise<T> => invoke<T>("daemon_get", { path });
export const skillarCli = <T>(command: "doctor" | "sync-status" | "sync-reconnect" | "service-install"): Promise<T> => invoke<T>("skillar_cli", { command });
export const sidecarInfo = (): Promise<{ path: string; present: boolean }> => invoke("sidecar_info");
