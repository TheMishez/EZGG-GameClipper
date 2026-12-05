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
        Self::remove_abandoned(parent);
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

    /// A crash or power cut mid-export leaves its staging folder behind. Remove ones from other
    /// runs of the app that nothing has written to for a while (a live render writes constantly).
    fn remove_abandoned(parent: &Path) {
        let mine = format!(".ezgg-export-{}-", std::process::id());
        let Ok(entries) = fs::read_dir(parent) else { return };
        for entry in entries.flatten() {
            let name = entry.file_name().to_string_lossy().into_owned();
            if !name.starts_with(".ezgg-export-") || name.starts_with(&mine) {
                continue;
            }
            let dir = entry.path();
            let idle = |p: &Path| fs::metadata(p).and_then(|m| m.modified()).ok()
                .and_then(|t| t.elapsed().ok())
                .map_or(true, |age| age > Duration::from_secs(15 * 60));
            let render = dir.join("render.mp4");
            if idle(&dir) && (!render.exists() || idle(&render)) {
                let _ = fs::remove_file(&render);
                let _ = fs::remove_dir(&dir);
            }
        }
    }

    pub fn stage_srt(video: &Path, contents: &str) -> io::Result<Option<Self>> {
        if contents.is_empty() {
            return Ok(None);
        }
        if contents.len() > 8 * 1024 * 1024 ||
            !video.extension().and_then(|ext| ext.to_str()).is_some_and(|ext| ext.eq_ignore_ascii_case("mp4")) {
            return Err(io::Error::new(io::ErrorKind::InvalidInput, "Invalid SRT export destination or size"));
        }
        let staged = Self::new(&video.with_extension("srt"))?;
        fs::write(staged.temporary_file(), contents)?;
        Ok(Some(staged))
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

    // CI installs Node before running these tests. Launch it directly so the
    // fixture owns the pipes and its lifetime does not depend on shell startup.
    fn fixture(script: &str) -> StudioExportWorker {
        let mut command = Command::new("node");
        command.args(["-e", script]);
        StudioExportWorker::spawn(command).expect("launch Studio worker fixture with Node.js on PATH")
    }

    #[test]
    fn timed_out_worker_can_be_stopped_and_replaced() {
        let mut worker = fixture(r#"
            require('node:readline').createInterface({ input: process.stdin })
                .once('line', () => setTimeout(() => {}, 60_000));
        "#);
        let result = worker.request("export_status".into(), Duration::from_millis(150));
        assert_eq!(result.unwrap_err().kind(), io::ErrorKind::TimedOut);
        worker.stop(Duration::ZERO).unwrap();
        assert!(worker.exited().unwrap());

        let mut replacement = fixture(r#"
            require('node:readline').createInterface({ input: process.stdin })
                .on('line', line => process.stdout.write(line + '\n'));
        "#);
        let reply = replacement.request("export_status".into(), Duration::from_secs(10)).unwrap();
        assert_eq!(reply.trim(), "export_status");
        replacement.stop(Duration::from_secs(2)).unwrap();
        assert!(replacement.exited().unwrap());
    }

    #[test]
    fn timeout_also_covers_a_blocked_write() {
        let mut worker = fixture("setTimeout(() => {}, 60_000)");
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
    fn subtitles_publish_next_to_the_video_and_cancel_leaves_the_old_file() {
        let sandbox = StagedExport::new(&std::env::temp_dir().join("ezgg-srt-test.mp4")).unwrap();
        let video = sandbox.temporary_file();
        let destination = video.with_extension("srt");
        {
            let cancelled = StagedExport::stage_srt(&video, "Cancelled").unwrap().unwrap();
            assert!(!destination.exists());
            drop(cancelled);
            assert!(!destination.exists());
        }
        let subtitles = StagedExport::stage_srt(&video, "字幕").unwrap().unwrap();
        assert_eq!(subtitles.publish().unwrap(), destination.as_path());
        let cancelled = StagedExport::stage_srt(&video, "Replacement").unwrap().unwrap();
        drop(cancelled);
        assert_eq!(fs::read_to_string(&destination).unwrap(), "字幕");
        fs::remove_file(destination).unwrap();
    }

    #[test]
    fn worker_exit_without_reply_is_reported() {
        let mut worker = fixture("process.exit(7)");
        let error = worker.request("export_status".into(), Duration::from_secs(10)).unwrap_err();
        assert!(
            matches!(error.kind(), io::ErrorKind::BrokenPipe | io::ErrorKind::UnexpectedEof),
            "expected the worker pipe to close, got {error:?}"
        );
        worker.stop(Duration::ZERO).unwrap();
        assert!(worker.exited().unwrap());
    }
}
