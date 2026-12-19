//! The vault as the agent's file tools see it: the files on this Mac, less
//! the notes the author has hidden (and Fuchs's own `.reevik` folder).
//! Hidden notes are never sent to the AI, so to `read`, `search` and `list`
//! they don't exist. The agent has no tools that write; writing is refused
//! here all the same.

use rig_tools::process::{Launcher, Process, Spawn};
use rig_tools::workspace::{Contents, Listing, Local, Stat, Workspace};
use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};

#[derive(Debug)]
pub struct VaultFiles {
    /// Hidden notes and folders, canonical.
    hidden: Vec<PathBuf>,
}

/// A path as the file system names it, links followed; as given when it
/// doesn't exist.
fn canon(p: &Path) -> PathBuf {
    std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf())
}

impl VaultFiles {
    /// The vault at `root`, with `hidden` (absolute paths) left out.
    pub fn new(root: &Path, hidden: &[PathBuf]) -> Self {
        let mut all: Vec<PathBuf> = hidden.iter().map(|h| canon(h)).collect();
        all.push(canon(&root.join(".reevik")));
        VaultFiles { hidden: all }
    }

    fn is_hidden(&self, path: &Path) -> bool {
        let p = canon(path);
        self.hidden.iter().any(|h| p.starts_with(h))
    }

    fn refuse(&self, path: &Path) -> io::Result<()> {
        if self.is_hidden(path) {
            Err(io::Error::new(io::ErrorKind::NotFound, "No such file"))
        } else {
            Ok(())
        }
    }
}

fn read_only() -> io::Error {
    io::Error::new(io::ErrorKind::PermissionDenied, "The vault is read-only to the agent.")
}

impl Workspace for VaultFiles {
    fn stat(&self, path: &Path) -> io::Result<Stat> {
        self.refuse(path)?;
        Local.stat(path)
    }

    fn read(&self, path: &Path, limit: u64) -> io::Result<Contents> {
        self.refuse(path)?;
        Local.read(path, limit)
    }

    fn write(&self, _path: &Path, _bytes: &[u8]) -> io::Result<()> {
        Err(read_only())
    }

    fn remove(&self, _path: &Path) -> io::Result<()> {
        Err(read_only())
    }

    fn rename(&self, _from: &Path, _to: &Path) -> io::Result<()> {
        Err(read_only())
    }

    fn canonical(&self, path: &Path) -> PathBuf {
        Local.canonical(path)
    }

    fn join(&self, base: &Path, path: &Path) -> PathBuf {
        Local.join(base, path)
    }

    fn files(&self, root: &Path, glob: Option<&str>, listing: Listing) -> io::Result<Vec<PathBuf>> {
        self.refuse(root)?;
        Ok(Local.files(root, glob, listing)?.into_iter().filter(|p| !self.is_hidden(p)).collect())
    }

    fn spawn(&self, _launcher: &Launcher, _dir: Option<&Path>, _program: &OsStr, _args: &[OsString], _how: Spawn) -> io::Result<Process> {
        Err(io::Error::new(io::ErrorKind::PermissionDenied, "The agent runs no commands in the vault."))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hidden_notes_and_folders_are_not_there() {
        let root = std::env::temp_dir().join(format!("fuchs-vault-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join("private")).unwrap();
        std::fs::create_dir_all(root.join(".reevik")).unwrap();
        for f in ["open.md", "secret.md", "private/diary.md", ".reevik/hidden.json"] {
            std::fs::write(root.join(f), "text").unwrap();
        }
        let v = VaultFiles::new(&root, &[root.join("secret.md"), root.join("private")]);
        assert!(v.read(&root.join("open.md"), 100).is_ok());
        for f in ["secret.md", "private/diary.md", ".reevik/hidden.json"] {
            assert_eq!(v.read(&root.join(f), 100).unwrap_err().kind(), io::ErrorKind::NotFound, "{f}");
            assert!(v.stat(&root.join(f)).is_err(), "{f}");
        }
        let listed = v.files(&root, None, Listing::All).unwrap();
        assert_eq!(listed, vec![root.join("open.md")]);
        assert!(v.write(&root.join("open.md"), b"x").is_err());
        let _ = std::fs::remove_dir_all(root);
    }
}
