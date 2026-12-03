use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};

pub struct StudioExportWorker {
    child: Child,
    requests: Option<Sender<Request>>,
}

struct Request {
    command: String,
    reply: Sender<io::Result<String>>,
}

impl StudioExportWorker {
    pub fn spawn(mut process: Command) -> io::Result<Self> {
        let mut child = process
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let mut input = child.stdin.take().expect("piped stdin");
        let mut output = BufReader::new(child.stdout.take().expect("piped stdout"));
        let (send, receive) = mpsc::channel::<Request>();
        let io_thread = thread::Builder::new().name("studio-export-io".into()).spawn(move || {
            for request in receive {
                let result = (|| {
                    writeln!(input, "{}", request.command)?;
                    input.flush()?;
                    let mut reply = String::new();
                    if output.read_line(&mut reply)? == 0 || !reply.ends_with('\n') {
                        return Err(io::Error::from(io::ErrorKind::UnexpectedEof));
                    }
                    Ok(reply)
                })();
                let failed = result.is_err();
                if request.reply.send(result).is_err() || failed {
                    break;
                }
            }
        });
        if let Err(error) = io_thread {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        Ok(Self { child, requests: Some(send) })
    }

    pub fn exited(&mut self) -> io::Result<bool> {
        Ok(self.child.try_wait()?.is_some())
    }

    pub fn request(&self, command: String, timeout: Duration) -> io::Result<String> {
        let (send, receive) = mpsc::channel();
        self.requests.as_ref()
            .ok_or(io::ErrorKind::BrokenPipe)?
            .send(Request { command, reply: send })
            .map_err(|_| io::ErrorKind::BrokenPipe)?;
        match receive.recv_timeout(timeout) {
            Ok(reply) => reply,
            Err(RecvTimeoutError::Timeout) => Err(io::ErrorKind::TimedOut.into()),
            Err(RecvTimeoutError::Disconnected) => Err(io::ErrorKind::BrokenPipe.into()),
        }
    }

    fn wait_for_exit(&mut self, timeout: Duration) -> io::Result<bool> {
        let deadline = Instant::now() + timeout;
        loop {
            if self.exited()? {
                return Ok(true);
            }
            if Instant::now() >= deadline {
                return Ok(false);
            }
            thread::sleep(Duration::from_millis(10));
        }
    }

    pub fn stop(&mut self, grace: Duration) -> io::Result<()> {
        // Dropping the sender closes stdin when the I/O thread isn't blocked.
        self.requests.take();
        if !self.wait_for_exit(grace)? {
            if let Err(error) = self.child.kill() {
                if !self.exited()? {
                    return Err(error);
                }
            }
            if !self.wait_for_exit(Duration::from_secs(2))? {
                return Err(io::ErrorKind::TimedOut.into());
            }
        }
        Ok(())
    }
}

// Keep an incomplete render out of the Clips/Exports folders and preserve any
// previous file at the destination until the replacement is complete.
pub struct StagedExport {
    destination: PathBuf,
    directory: PathBuf,
}

impl StagedExport {
    pub fn new(destination: &Path) -> io::Result<Self> {
        let parent = destination.parent().filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        if destination.file_name().is_none() {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Missing export filename"));
        }
        fs::create_dir_all(parent)?;
        static NEXT: AtomicU64 = AtomicU64::new(0);
        loop {
            let number = NEXT.fetch_add(1, Ordering::Relaxed);
            let directory = parent.join(format!(".ezgg-export-{}-{number}", std::process::id()));
            match fs::create_dir(&directory) {
                Ok(()) => return Ok(Self { destination: destination.into(), directory }),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
                Err(error) => return Err(error),
            }
        }
    }

    pub fn temporary_file(&self) -> PathBuf {
        self.directory.join("render.mp4")
    }

    pub fn publish(&self) -> io::Result<&Path> {
        fs::rename(self.temporary_file(), &self.destination)?;
        Ok(&self.destination)
    }
}

impl Drop for StagedExport {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.temporary_file());
        let _ = fs::remove_dir(&self.directory);
    }
}

#[cfg(test)]
mod studio_worker_tests {
    use super::*;

    fn shell(script: &str) -> Command {
        #[cfg(windows)]
        let mut command = Command::new("powershell.exe");
        #[cfg(windows)]
        command.args(["-NoProfile", "-NonInteractive", "-Command", script]);
        #[cfg(not(windows))]
        let mut command = Command::new("sh");
        #[cfg(not(windows))]
        command.args(["-c", script]);
        command
    }

    #[test]
    fn timed_out_worker_can_be_stopped_and_replaced() {
        #[cfg(windows)]
        let stalled = "[Console]::ReadLine() | Out-Null; Start-Sleep -Seconds 60";
        #[cfg(not(windows))]
        let stalled = "read line; exec sleep 60";
        let mut worker = StudioExportWorker::spawn(shell(stalled)).unwrap();
        let result = worker.request("export_status".into(), Duration::from_millis(150));
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
        worker.stop(Duration::ZERO).unwrap();
        assert!(worker.exited().unwrap());

        #[cfg(windows)]
        let echo = "while ($null -ne ($line = [Console]::ReadLine())) { [Console]::WriteLine($line) }";
        #[cfg(not(windows))]
        let echo = "exec cat";
        let mut replacement = StudioExportWorker::spawn(shell(echo)).unwrap();
        let reply = replacement.request("export_status".into(), Duration::from_secs(10)).unwrap();
        assert_eq!(reply.trim(), "export_status");
        replacement.stop(Duration::from_secs(2)).unwrap();
        assert!(replacement.exited().unwrap());
    }

    #[test]
    fn timeout_also_covers_a_blocked_write() {
        #[cfg(windows)]
        let sleep = "Start-Sleep -Seconds 60";
        #[cfg(not(windows))]
        let sleep = "exec sleep 60";
        let mut worker = StudioExportWorker::spawn(shell(sleep)).unwrap();
        let result = worker.request("x".repeat(1024 * 1024), Duration::from_millis(150));
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
        worker.stop(Duration::ZERO).unwrap();
        assert!(worker.exited().unwrap());
    }

    #[test]
    fn failed_export_keeps_previous_output_and_success_replaces_it() {
        let sandbox = StagedExport::new(&std::env::temp_dir().join("ezgg-worker-test.mp4")).unwrap();
        let destination = sandbox.temporary_file();
        fs::write(&destination, b"previous video").unwrap();

        let failed = StagedExport::new(&destination).unwrap();
        let partial = failed.temporary_file();
        fs::write(&partial, b"partial encode").unwrap();
        drop(failed);
        assert!(!partial.exists());
        assert_eq!(fs::read(&destination).unwrap(), b"previous video");

        let success = StagedExport::new(&destination).unwrap();
        fs::write(success.temporary_file(), b"finished video").unwrap();
        assert_eq!(success.publish().unwrap(), destination.as_path());
        assert_eq!(fs::read(&destination).unwrap(), b"finished video");
    }

    #[test]
    fn worker_exit_without_reply_is_reported() {
        let mut worker = StudioExportWorker::spawn(shell("exit 7")).unwrap();
        let error = worker.request("export_status".into(), Duration::from_secs(10)).unwrap_err();
        assert!(matches!(error.kind(), io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof));
        worker.stop(Duration::ZERO).unwrap();
        assert!(worker.exited().unwrap());
    }
}
