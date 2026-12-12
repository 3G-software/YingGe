import { invoke } from "@tauri-apps/api/core";

export interface AppConfig {
  debugMode: boolean;
  language: string;
  defaultPageSize: number;
  thumbnailSize: number;
}

export const getConfig = () => invoke<AppConfig>("get_config");

export const saveConfig = (config: AppConfig) =>
  invoke<void>("save_config", { config });
