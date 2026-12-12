//! 启动配置：程序本体旁边可选的 launch.local.json。
//!
//! 有这个文件就按里面的实例名与数据目录启动；没有就按默认方式启动。
//! 读取只看本体所在目录，与从哪里启动无关。

use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use serde::Deserialize;

pub(crate) const LAUNCH_CONFIG_FILE: &str = "launch.local.json";
pub(crate) const WEBVIEW2_USER_DATA_FOLDER_ENV: &str = "WEBVIEW2_USER_DATA_FOLDER";

/// 清理可能从父进程继承的 WebView2 全局数据目录环境变量，避免覆盖显式 data_directory 或污染子进程。
pub(crate) fn sanitize_webview_env() {
    std::env::remove_var(WEBVIEW2_USER_DATA_FOLDER_ENV);
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LaunchConfigFile {
    instance: Option<String>,
    data_dir: Option<String>,
    /// 只在开发期给前端开发服务器用；程序本身只校验它。
    dev_server_port: Option<u16>,
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct LaunchConfig {
    instance: Option<String>,
    data_dir: Option<PathBuf>,
}

static CURRENT: OnceLock<LaunchConfig> = OnceLock::new();

/// 读取本体旁边的启动配置，整个进程只读一次。
pub(crate) fn init() -> Result<&'static LaunchConfig, String> {
    let exe_dir = crate::app_layout::current_exe_dir()?;
    let config = load_from_dir(&exe_dir)?;
    Ok(CURRENT.get_or_init(|| config))
}

/// 返回启动时读到的配置；必须先在 main 里调用 init。
pub(crate) fn current() -> &'static LaunchConfig {
    CURRENT.get().expect("启动配置尚未初始化")
}

impl LaunchConfig {
    /// 有实例名时在基础标识后追加实例名，单实例锁因此按实例区分。
    pub(crate) fn desktop_identifier(&self, base: &str) -> String {
        match &self.instance {
            Some(instance) => format!("{base}.{instance}"),
            None => base.to_string(),
        }
    }

    pub(crate) fn data_dir_override(&self) -> Option<&Path> {
        self.data_dir.as_deref()
    }

    /// 实例根目录：指定了数据目录就用它，否则以程序本体为锚。
    pub(crate) fn instance_root(&self) -> Result<PathBuf, String> {
        match self.data_dir_override() {
            Some(dir) => Ok(dir.to_path_buf()),
            None => crate::app_layout::default_instance_root(),
        }
    }

    /// 准备内嵌浏览器内核的数据目录（始终放在实例根目录下），绝不写入全局环境变量。
    pub(crate) fn prepare_webview_data_dir(&self) -> Result<PathBuf, String> {
        let webview_dir = self.instance_root()?.join("webview2");
        fs::create_dir_all(&webview_dir)
            .map_err(|e| format!("创建浏览器内核数据目录 {} 失败: {e}", webview_dir.display()))?;
        Ok(webview_dir)
    }
}

fn load_from_dir(dir: &Path) -> Result<LaunchConfig, String> {
    let path = dir.join(LAUNCH_CONFIG_FILE);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(LaunchConfig::default()),
        Err(error) => return Err(format!("读取启动配置 {} 失败: {error}", path.display())),
    };
    parse(&text).map_err(|error| format!("启动配置 {} 不合法: {error}", path.display()))
}

fn parse(text: &str) -> Result<LaunchConfig, String> {
    let file: LaunchConfigFile = serde_json::from_str(text).map_err(|error| error.to_string())?;
    if file.dev_server_port == Some(0) {
        return Err("devServerPort 不能为 0".to_string());
    }
    let instance = match file.instance {
        None => None,
        Some(raw) => {
            let value = raw.trim();
            if !is_valid_instance(value) {
                return Err(format!(
                    "instance {raw:?} 不合法：只能以字母或数字开头，且只含字母、数字、点、下划线、连字符"
                ));
            }
            Some(value.to_string())
        }
    };
    let data_dir = match file.data_dir {
        None => None,
        Some(raw) => {
            let path = PathBuf::from(raw.trim());
            if raw.trim().is_empty() || !path.is_absolute() {
                return Err(format!("dataDir {raw:?} 必须是绝对路径"));
            }
            Some(path)
        }
    };
    Ok(LaunchConfig { instance, data_dir })
}

fn is_valid_instance(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else {
        return false;
    };
    first.is_ascii_alphanumeric() && chars.all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-'))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsString;
    use std::sync::Mutex;
    use std::time::{SystemTime, UNIX_EPOCH};

    const BASE: &str = "com.fastwindow.aionce";
    static ENV_LOCK: Mutex<()> = Mutex::new(());

    struct WebviewEnvGuard {
        previous: Option<OsString>,
    }

    impl WebviewEnvGuard {
        fn capture() -> Self {
            Self {
                previous: std::env::var_os(WEBVIEW2_USER_DATA_FOLDER_ENV),
            }
        }
    }

    impl Drop for WebviewEnvGuard {
        fn drop(&mut self) {
            match &self.previous {
                Some(value) => std::env::set_var(WEBVIEW2_USER_DATA_FOLDER_ENV, value),
                None => std::env::remove_var(WEBVIEW2_USER_DATA_FOLDER_ENV),
            }
        }
    }

    struct TempDirGuard {
        path: PathBuf,
    }

    impl TempDirGuard {
        fn new(prefix: &str) -> Self {
            let stamp = SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|duration| duration.as_nanos())
                .unwrap_or(0);
            let path = std::env::temp_dir().join(format!(
                "{prefix}-{}-{stamp}",
                std::process::id()
            ));
            fs::create_dir_all(&path).unwrap();
            Self { path }
        }
    }

    impl Drop for TempDirGuard {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.path);
        }
    }

    fn collect_rs_files(dir: &Path, files: &mut Vec<PathBuf>) {
        for entry in fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                collect_rs_files(&path, files);
            } else if path.extension().and_then(|ext| ext.to_str()) == Some("rs") {
                files.push(path);
            }
        }
    }

    #[test]
    fn missing_file_means_default_launch() {
        let dir = std::env::temp_dir().join("launch-config-missing-probe");
        let config = load_from_dir(&dir).unwrap();
        assert_eq!(config, LaunchConfig::default());
        assert_eq!(config.desktop_identifier(BASE), BASE);
        assert_eq!(config.data_dir_override(), None);
    }

    #[test]
    fn instance_extends_identifier() {
        let config = parse(r#"{ "instance": "012-fix", "devServerPort": 20001 }"#).unwrap();
        assert_eq!(config.desktop_identifier(BASE), "com.fastwindow.aionce.012-fix");
    }

    #[test]
    fn absolute_data_dir_is_used() {
        let dir = if cfg!(windows) { r"C:\dev-data\012-fix" } else { "/dev-data/012-fix" };
        let text = serde_json::json!({ "dataDir": dir }).to_string();
        let config = parse(&text).unwrap();
        assert_eq!(config.data_dir_override(), Some(Path::new(dir)));
    }

    #[test]
    fn rejects_invalid_values() {
        assert!(parse(r#"{ "instance": "" }"#).is_err());
        assert!(parse(r#"{ "instance": "../prod" }"#).is_err());
        assert!(parse(r#"{ "dataDir": "relative/path" }"#).is_err());
        assert!(parse(r#"{ "devServerPort": 0 }"#).is_err());
        assert!(parse(r#"{ "unknown": 1 }"#).is_err());
        assert!(parse("not json").is_err());
    }

    #[test]
    fn prepare_webview_data_dir_does_not_set_global_env_and_sanitize_clears_inherited_env() {
        let _lock = ENV_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        let _env_guard = WebviewEnvGuard::capture();
        let temp_dir = TempDirGuard::new("ai-once-webview2-isolation-test");

        let poison_dir = temp_dir.path.join("poison-webview2-env");
        std::env::set_var(WEBVIEW2_USER_DATA_FOLDER_ENV, &poison_dir);
        assert_eq!(
            std::env::var_os(WEBVIEW2_USER_DATA_FOLDER_ENV),
            Some(poison_dir.into_os_string())
        );

        sanitize_webview_env();
        assert_eq!(std::env::var_os(WEBVIEW2_USER_DATA_FOLDER_ENV), None);

        let config = LaunchConfig {
            instance: Some("012-fix".to_string()),
            data_dir: Some(temp_dir.path.clone()),
        };
        let webview_dir = config.prepare_webview_data_dir().unwrap();
        assert_eq!(webview_dir, temp_dir.path.join("webview2"));
        assert!(webview_dir.is_dir());
        assert_eq!(std::env::var_os(WEBVIEW2_USER_DATA_FOLDER_ENV), None);
    }

    #[test]
    fn production_rust_sources_never_set_webview2_user_data_folder_env() {
        let src_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut rs_files = Vec::new();
        collect_rs_files(&src_dir, &mut rs_files);
        assert!(!rs_files.is_empty(), "src 目录下未找到任何 .rs 文件");

        for path in rs_files {
            let content = fs::read_to_string(&path).unwrap();
            let production = content.split("#[cfg(test)]").next().unwrap_or("");
            let mut stripped_lines = Vec::new();
            for (index, raw_line) in production.lines().enumerate() {
                let code = raw_line.split("//").next().unwrap_or("");
                stripped_lines.push(code);
                let sets_env = code.contains("set_var")
                    && (code.contains("WEBVIEW2_USER_DATA_FOLDER")
                        || code.contains("WEBVIEW2_USER_DATA_FOLDER_ENV"));
                assert!(
                    !sets_env,
                    "生产代码禁止调用 set_var 写入 WEBVIEW2_USER_DATA_FOLDER: {}:{}",
                    path.display(),
                    index + 1
                );
            }
            let stripped = stripped_lines.join("\n");
            for statement in stripped.split(';') {
                let sets_env = statement.contains("set_var")
                    && (statement.contains("WEBVIEW2_USER_DATA_FOLDER")
                        || statement.contains("WEBVIEW2_USER_DATA_FOLDER_ENV"));
                assert!(
                    !sets_env,
                    "生产代码禁止多行调用 set_var 写入 WEBVIEW2_USER_DATA_FOLDER: {}",
                    path.display()
                );
            }
        }
    }
}
