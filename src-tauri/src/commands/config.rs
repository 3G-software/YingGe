use tauri::{AppHandle, Manager, State};
use tracing::info;

use crate::config::{AppConfig, ConfigState};
use crate::error::AppError;

/// 读取当前配置
#[tauri::command]
pub async fn get_config(config_state: State<'_, ConfigState>) -> Result<AppConfig, AppError> {
    Ok(config_state.get())
}

/// 保存配置（同时更新内存状态和磁盘文件）
#[tauri::command]
pub async fn save_config(
    app: AppHandle,
    config_state: State<'_, ConfigState>,
    config: AppConfig,
) -> Result<(), AppError> {
    let app_data_dir = app
        .path()
        .app_data_dir()
        .map_err(|e| AppError::Internal(e.to_string()))?;

    crate::config::save_config(&app_data_dir, &config)?;
    config_state.set(config.clone());

    info!(
        "Config updated — debug_mode={}, language={}",
        config.debug_mode, config.language
    );
    Ok(())
}
