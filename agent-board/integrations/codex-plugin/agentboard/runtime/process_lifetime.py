"""Own worker process lifetime; this is not a filesystem or network sandbox."""
import contextlib
import os
from pathlib import Path
import signal
import subprocess
import sys
import time


class WindowsJob:
    def __init__(self):
        import ctypes as c
        from ctypes import wintypes as w
        self.api = c.WinDLL('kernel32', use_last_error=True)
        class Basic(c.Structure):
            _fields_ = [('processTime', c.c_int64), ('jobTime', c.c_int64), ('flags', w.DWORD),
                        ('minWorking', c.c_size_t), ('maxWorking', c.c_size_t), ('active', w.DWORD),
                        ('affinity', c.c_size_t), ('priority', w.DWORD), ('scheduling', w.DWORD)]
        class Limits(c.Structure):
            _fields_ = [('basic', Basic), ('io', c.c_uint64 * 6),
                        ('processMemory', c.c_size_t), ('jobMemory', c.c_size_t),
                        ('peakProcessMemory', c.c_size_t), ('peakJobMemory', c.c_size_t)]
        for name, args, result in [
            ('CreateJobObjectW', [c.c_void_p, w.LPCWSTR], w.HANDLE),
            ('SetInformationJobObject', [w.HANDLE, c.c_int, c.c_void_p, w.DWORD], w.BOOL),
            ('AssignProcessToJobObject', [w.HANDLE, w.HANDLE], w.BOOL),
            ('OpenProcess', [w.DWORD, w.BOOL, w.DWORD], w.HANDLE),
            ('CloseHandle', [w.HANDLE], w.BOOL),
            ('QueryInformationJobObject', [w.HANDLE, c.c_int, c.c_void_p, w.DWORD, c.c_void_p], w.BOOL),
            ('IsProcessInJob', [w.HANDLE, w.HANDLE, c.POINTER(w.BOOL)], w.BOOL),
            ('WaitForSingleObject', [w.HANDLE, w.DWORD], w.DWORD),
        ]:
            fn = getattr(self.api, name)
            fn.argtypes, fn.restype = args, result
        self.handle = self.api.CreateJobObjectW(None, None)
        if not self.handle:
            raise c.WinError(c.get_last_error())
        limits = Limits()
        # No breakaway permission: ordinary descendants stay owned even if the harness exits.
        limits.basic.flags = 0x2000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.api.SetInformationJobObject(self.handle, 9, c.byref(limits), c.sizeof(limits)):
            error = c.WinError(c.get_last_error())
            self.close()
            raise error

    def assign(self, pid):
        import ctypes as c
        handle = self.api.OpenProcess(0x0101, False, pid)  # SET_QUOTA | TERMINATE
        if not handle:
            raise c.WinError(c.get_last_error())
        try:
            if not self.api.AssignProcessToJobObject(self.handle, handle):
                raise c.WinError(c.get_last_error())
        finally:
            self.api.CloseHandle(handle)

    def _member_handles(self):
        import ctypes as c
        from ctypes import wintypes as w
        capacity = 16
        while capacity <= 65536:
            class Members(c.Structure):
                _fields_ = [('assigned', w.DWORD), ('count', w.DWORD),
                            ('pids', c.c_size_t * capacity)]
            members = Members()
            if self.api.QueryInformationJobObject(self.handle, 3, c.byref(members), c.sizeof(members), None):
                break
            if c.get_last_error() != 234:  # ERROR_MORE_DATA
                raise c.WinError(c.get_last_error())
            capacity *= 2
        else:
            raise RuntimeError('Owned job process inventory exceeded its bound')
        handles = []
        try:
            for pid in members.pids[:members.count]:
                handle = self.api.OpenProcess(0x100000 | 0x1000, False, pid)
                if not handle:
                    if c.get_last_error() == 87:  # Already exited before opening.
                        continue
                    raise c.WinError(c.get_last_error())
                belongs = w.BOOL()
                if not self.api.IsProcessInJob(handle, self.handle, c.byref(belongs)):
                    error = c.WinError(c.get_last_error())
                    self.api.CloseHandle(handle)
                    raise error
                if belongs.value:
                    handles.append(handle)
                else:
                    self.api.CloseHandle(handle)
            return handles
        except BaseException:
            for handle in handles:
                self.api.CloseHandle(handle)
            raise

    def close(self):
        if not self.handle:
            return
        handles = []
        try:
            # Keep process handles before closing the job: termination is asynchronous,
            # and waiting only for the bootstrap can leave the child's cwd locked.
            # Membership validation prevents a recycled PID from becoming our wait target.
            try:
                handles = self._member_handles()
            finally:
                handle, self.handle = self.handle, None
                self.api.CloseHandle(handle)
            deadline = time.monotonic() + 3
            for handle in handles:
                remaining = max(0, int((deadline - time.monotonic()) * 1000))
                result = self.api.WaitForSingleObject(handle, remaining)
                if result == 258:
                    raise TimeoutError('Owned job process did not finish termination')
                if result != 0:
                    raise OSError('Could not verify owned job process termination')
        finally:
            for handle in handles:
                self.api.CloseHandle(handle)


class ProcessLifetime:
    def __init__(self, command, **options):
        self.job = WindowsJob() if os.name == 'nt' else None
        self.closed = False
        self.ended = False
        self.contained = False
        self.process = None
        try:
            if self.job:
                # Assigning an already-running harness races its first tool launch. A trusted
                # bootstrap waits for one byte before spawning the harness, so failure never runs the harness.
                self.process = subprocess.Popen([sys.executable, '-I', str(Path(__file__).resolve()),
                    '--gate', *command], creationflags=subprocess.CREATE_NO_WINDOW, **options)
                self.job.assign(self.process.pid)
                self.contained = True
                self.process.stdin.write('G')
                self.process.stdin.flush()
            else:
                self.process = subprocess.Popen(command, start_new_session=True, **options)
        except BaseException:
            self.close()
            if self.process:
                for stream in (self.process.stdin, self.process.stdout, self.process.stderr):
                    if stream:
                        stream.close()
            raise

    def close(self):
        """Return True only when the whole process tree is known to have ended."""
        if self.closed:
            return self.ended
        self.closed = True
        self.ended = False
        if self.job:
            self.job.close()
        elif self.process:
            # Process groups cover cooperating POSIX tools, not deliberate setsid escape.
            with contextlib.suppress(ProcessLookupError):
                os.killpg(self.process.pid, signal.SIGKILL)
        if self.process:
            if self.process.poll() is None:
                self.process.kill()
            self.process.wait(timeout=3)
        # Closing the only handle of a kill-on-close job terminates every member, so none
        # can start another effect, and breakaway is not permitted. A POSIX group kill
        # cannot prove the same.
        self.ended = self.contained
        return self.ended


if __name__ == '__main__':
    if len(sys.argv) < 3 or sys.argv[1] != '--gate' or os.read(0, 1) != b'G':
        raise SystemExit(78)
    raise SystemExit(subprocess.call(sys.argv[2:], stdin=sys.stdin, stdout=sys.stdout, stderr=sys.stderr, creationflags=subprocess.CREATE_NO_WINDOW))
