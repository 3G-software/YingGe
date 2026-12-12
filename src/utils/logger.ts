/**
 * 轻量日志工具。
 * 调试模式开启时向控制台输出，关闭时静默（error 级别始终输出）。
 *
 * 用法：
 *   import { logger } from "@/utils/logger";
 *   logger.debug("[MyComponent] data loaded", data);
 *   logger.info("[Bridge] invoke result", result);
 *   logger.warn("[Store] unexpected state");
 *   logger.error("[API] request failed", err);
 */

import { isDebugMode } from "../stores/configStore";

type LogArgs = unknown[];

function tag(level: string, module?: string): string {
  const ts = new Date().toISOString().slice(11, 23); // HH:MM:SS.mmm
  return module ? `[${ts}][${level}]${module}` : `[${ts}][${level}]`;
}

export const logger = {
  debug(message: string, ...args: LogArgs): void {
    if (isDebugMode()) {
      console.debug(tag("DEBUG"), message, ...args);
    }
  },

  info(message: string, ...args: LogArgs): void {
    if (isDebugMode()) {
      console.info(tag("INFO"), message, ...args);
    }
  },

  warn(message: string, ...args: LogArgs): void {
    if (isDebugMode()) {
      console.warn(tag("WARN"), message, ...args);
    }
  },

  /** error 级别无论调试模式是否开启都会输出 */
  error(message: string, ...args: LogArgs): void {
    console.error(tag("ERROR"), message, ...args);
  },
};
