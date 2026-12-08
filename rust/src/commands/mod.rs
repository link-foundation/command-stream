//! Virtual command implementations
//!
//! This module contains implementations of shell commands that run in-process
//! without spawning external processes. These provide faster execution and
//! consistent behavior across platforms.

mod basename;
mod cat;
pub(crate) mod cd;
mod cp;
mod dirname;
mod echo;
mod env;
mod exit;
mod r#false;
#[cfg(feature = "translation")]
mod fy;
mod ls;
mod mkdir;
mod mv;
mod pwd;
mod rm;
mod seq;
mod sleep;
mod tee;
mod test;
mod text;
mod touch;
mod r#true;
mod which;
mod yes;

pub use basename::basename;
pub use cat::cat;
pub use cd::cd;
pub use cp::cp;
pub use dirname::dirname;
pub use echo::echo;
pub use env::env;
pub use exit::exit;
#[cfg(feature = "translation")]
pub use fy::fy;
pub use ls::ls;
pub use mkdir::mkdir;
pub use mv::mv;
pub use pwd::pwd;
pub use r#false::r#false;
pub use r#true::r#true;
pub use rm::rm;
pub use seq::seq;
pub use sleep::sleep;
pub use tee::tee;
pub use test::test;
pub use text::{head, sort, tail, uniq};
pub use touch::touch;
pub use which::which;
pub use yes::yes;

use crate::utils::CommandResult;
use std::collections::HashMap;
use tokio::sync::mpsc;

/// Context for virtual command execution
pub struct CommandContext {
    /// Command arguments (excluding the command name)
    pub args: Vec<String>,
    /// Standard input content
    pub stdin: Option<String>,
    /// Current working directory
    pub cwd: Option<std::path::PathBuf>,
    /// Environment variables
    pub env: Option<HashMap<String, String>>,
    /// Channel to send streaming output
    pub output_tx: Option<mpsc::Sender<StreamChunk>>,
    /// Cancellation check function
    pub is_cancelled: Option<Box<dyn Fn() -> bool + Send + Sync>>,
}

impl std::fmt::Debug for CommandContext {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CommandContext")
            .field("args", &self.args)
            .field("stdin", &self.stdin)
            .field("cwd", &self.cwd)
            .field("env", &self.env)
            .field("output_tx", &self.output_tx.is_some())
            .field("is_cancelled", &self.is_cancelled.is_some())
            .finish()
    }
}

/// A chunk of streaming output
#[derive(Debug, Clone)]
pub enum StreamChunk {
    Stdout(String),
    Stderr(String),
}

impl CommandContext {
    /// Create a new command context with arguments
    pub fn new(args: Vec<String>) -> Self {
        CommandContext {
            args,
            stdin: None,
            cwd: None,
            env: None,
            output_tx: None,
            is_cancelled: None,
        }
    }

    /// Check if the command has been cancelled
    pub fn is_cancelled(&self) -> bool {
        self.is_cancelled.as_ref().map(|f| f()).unwrap_or(false)
    }

    /// Get the current working directory
    pub fn get_cwd(&self) -> std::path::PathBuf {
        self.cwd.clone().unwrap_or_else(|| {
            std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from("/"))
        })
    }
}

/// Type for virtual command handler functions
pub type VirtualCommandHandler =
    fn(
        CommandContext,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = CommandResult> + Send>>;

/// Registry of virtual commands
pub struct VirtualCommandRegistry {
    commands: HashMap<String, VirtualCommandHandler>,
}

impl Default for VirtualCommandRegistry {
    fn default() -> Self {
        Self::new()
    }
}

impl VirtualCommandRegistry {
    /// Create a new empty registry
    pub fn new() -> Self {
        VirtualCommandRegistry {
            commands: HashMap::new(),
        }
    }

    /// Create a registry with all built-in commands registered
    pub fn with_builtins() -> Self {
        let mut registry = Self::new();
        registry.register_builtins();
        registry
    }

    /// Register a virtual command
    pub fn register(&mut self, name: &str, handler: VirtualCommandHandler) {
        self.commands.insert(name.to_string(), handler);
    }

    /// Unregister a virtual command
    pub fn unregister(&mut self, name: &str) -> bool {
        self.commands.remove(name).is_some()
    }

    /// Get a virtual command handler
    pub fn get(&self, name: &str) -> Option<&VirtualCommandHandler> {
        self.commands.get(name)
    }

    /// Check if a command is registered
    pub fn contains(&self, name: &str) -> bool {
        self.commands.contains_key(name)
    }

    /// List all registered command names
    pub fn list(&self) -> Vec<&str> {
        self.commands.keys().map(|s| s.as_str()).collect()
    }

    /// Register all built-in commands
    pub fn register_builtins(&mut self) {
        macro_rules! register {
            ($name:literal, $function:path) => {
                self.register($name, |ctx| Box::pin($function(ctx)));
            };
        }

        register!("echo", echo);
        register!("pwd", pwd);
        register!("cd", cd);
        register!("true", r#true);
        register!("false", r#false);
        register!("sleep", sleep);
        register!("cat", cat);
        register!("ls", ls);
        register!("mkdir", mkdir);
        register!("rm", rm);
        register!("touch", touch);
        register!("cp", cp);
        register!("mv", mv);
        register!("basename", basename);
        register!("dirname", dirname);
        register!("env", env);
        register!("exit", exit);
        register!("which", which);
        register!("yes", yes);
        register!("seq", seq);
        register!("tee", tee);
        register!("test", test);
        register!("head", head);
        register!("tail", tail);
        register!("sort", sort);
        register!("uniq", uniq);
    }
}

/// Global virtual commands enabled flag
static VIRTUAL_COMMANDS_ENABLED: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(true);

/// Enable virtual commands
pub fn enable_virtual_commands() {
    VIRTUAL_COMMANDS_ENABLED.store(true, std::sync::atomic::Ordering::SeqCst);
}

/// Disable virtual commands
pub fn disable_virtual_commands() {
    VIRTUAL_COMMANDS_ENABLED.store(false, std::sync::atomic::Ordering::SeqCst);
}

/// Check if virtual commands are enabled
pub fn are_virtual_commands_enabled() -> bool {
    VIRTUAL_COMMANDS_ENABLED.load(std::sync::atomic::Ordering::SeqCst)
}
