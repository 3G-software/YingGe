import { create } from "zustand";
import { getConfig, saveConfig, type AppConfig } from "../services/configBridge";

interface ConfigState {
  config: AppConfig | null;
  loading: boolean;
  // 加载配置（启动时调用一次）
  loadConfig: () => Promise<void>;
  // 更新并持久化配置
  updateConfig: (patch: Partial<AppConfig>) => Promise<void>;
}

const DEFAULT_CONFIG: AppConfig = {
  debugMode: false,
  language: "zh-CN",
  defaultPageSize: 50,
  thumbnailSize: 256,
};

export const useConfigStore = create<ConfigState>((set, get) => ({
  config: null,
  loading: false,

  loadConfig: async () => {
    set({ loading: true });
    try {
      const config = await getConfig();
      set({ config, loading: false });
    } catch (e) {
      console.error("[ConfigStore] Failed to load config:", e);
      set({ config: DEFAULT_CONFIG, loading: false });
    }
  },

  updateConfig: async (patch) => {
    const current = get().config ?? DEFAULT_CONFIG;
    const next = { ...current, ...patch };
    set({ config: next });
    try {
      await saveConfig(next);
    } catch (e) {
      console.error("[ConfigStore] Failed to save config:", e);
      // 回滚
      set({ config: current });
      throw e;
    }
  },
}));

/** 读取当前是否为调试模式（同步，供 logger 使用） */
export function isDebugMode(): boolean {
  return useConfigStore.getState().config?.debugMode ?? false;
}
