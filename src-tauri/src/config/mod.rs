use serde::{Deserialize, Serialize};
use std::path::Path;
use std::sync::{Arc, RwLock};
use tracing::{debug, info, warn};

use crate::error::AppError;

/// 应用全局配置
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppConfig {
    /// 是否开启调试模式（前后端均打印详细日志）
    pub debug_mode: bool,
    /// 界面语言，如 "zh-CN" / "en"
    pub language: String,
    /// 单页默认资产数量
    pub default_page_size: u32,
    /// 缩略图最大边长（像素）
    pub thumbnail_size: u32,
}

impl Default for AppConfig {
    fn default() -> Self {
        Self {
            debug_mode: false,
            language: "zh-CN".to_string(),
            default_page_size: 50,
            thumbnail_size: 256,
        }
    }
}

/// 线程安全的共享配置句柄
#[derive(Clone)]
pub struct ConfigState(pub Arc<RwLock<AppConfig>>);

impl ConfigState {
    pub fn new(config: AppConfig) -> Self {
        Self(Arc::new(RwLock::new(config)))
    }

    pub fn get(&self) -> AppConfig {
        self.0.read().expect("config lock poisoned").clone()
    }

    pub fn set(&self, config: AppConfig) {
        let mut guard = self.0.write().expect("config lock poisoned");
        *guard = config;
    }

    pub fn is_debug(&self) -> bool {
        self.0.read().expect("config lock poisoned").debug_mode
    }
}

fn config_path(app_data_dir: &Path) -> std::path::PathBuf {
    app_data_dir.join("config.json")
}

/// 从磁盘加载配置，文件不存在时返回默认值
pub fn load_config(app_data_dir: &Path) -> AppConfig {
    let path = config_path(app_data_dir);
    if !path.exists() {
        info!("Config file not found, using defaults");
        return AppConfig::default();
    }
    match std::fs::read_to_string(&path) {
        Ok(json) => match serde_json::from_str::<AppConfig>(&json) {
            Ok(cfg) => {
                info!("Loaded config from {:?}", path);
                cfg
            }
            Err(e) => {
                warn!("Failed to parse config: {e}, using defaults");
                AppConfig::default()
            }
        },
        Err(e) => {
            warn!("Failed to read config file: {e}, using defaults");
            AppConfig::default()
        }
    }
}

/// 将配置写入磁盘
pub fn save_config(app_data_dir: &Path, config: &AppConfig) -> Result<(), AppError> {
    let path = config_path(app_data_dir);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let json = serde_json::to_string_pretty(config)?;
    std::fs::write(&path, json)?;
    debug!("Config saved to {:?}", path);
    Ok(())
}
