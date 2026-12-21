"""Private Linux Notebook shell worker."""
import base64
import json
import os
import secrets
import selectors
import signal
import subprocess
import threading
import time
from contextlib import ExitStack

from worker import worker


def monitor(job, cancel, limit, output, closed=None):
    deadline = time.monotonic() + limit
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(job.stdout, selectors.EVENT_READ)
            while True:
                if cancel.is_set() or (closed and closed.is_set()):
                    return 130, 'Command canceled'
                if time.monotonic() >= deadline:
                    return 124, 'Command timed out'
                if selector.get_map():
                    if selector.select(0.12):
                        data = os.read(job.stdout.fileno(), 4096)
                        if data:
                            output(data)
                        else:
                            selector.unregister(job.stdout)
                else:
                    status = job.poll()
                    if status is not None:
                        return status if status >= 0 else 128 - status, None
                    cancel.wait(0.12)
    finally:
        try:
            os.killpg(job.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        job.stdout.close()
        job.wait()


class Task:
    def __init__(self, process, limit):
        self.log = bytearray()
        self.cancel = threading.Event()
        self.status = None
        self.thread = threading.Thread(target=self.run, args=(process, limit), daemon=True)

    def run(self, process, limit):
        def write(data):
            self.log.extend(data)
            del self.log[:-32768]

        try:
            self.status, _ = monitor(process, self.cancel, limit, write)
        except OSError:
            self.status = 125

    def tail(self):
        status = 'running' if self.status is None else f'exit {self.status}'
        return (status + '\n').encode() + bytes(self.log)[-32768:]


class Session:
    def __init__(self):
        self.cwd = os.getcwd()
        self.env = dict(os.environ)
        self.tasks = {}
        self.lock = threading.Lock()
        self.closed = threading.Event()

    def close(self):
        self.closed.set()
        with self.lock:
            for task in self.tasks.values():
                task.cancel.set()
            for task in self.tasks.values():
                task.thread.join()

    def __call__(self, body, cancel, append):
        def send(record):
            append((json.dumps(record, separators=(',', ':')) + '\n').encode('ascii'))

        def output(data):
            for start in range(0, len(data), 4096):
                send({'output': base64.b64encode(data[start:start + 4096]).decode('ascii')})

        with self.lock:
            if self.closed.is_set() or cancel.is_set():
                code, error = 130, 'Command canceled'
            else:
                try:
                    request = json.loads(body or b'null')
                except (TypeError, ValueError):
                    request = None
                code, error = self.execute(request, cancel, output)
            send({'exit': code, **({'error': error} if error else {})})

    def execute(self, request, cancel, output):
        invalid = 2, 'Invalid command, cwd or timeout'
        if not isinstance(request, dict):
            return invalid
        if set(request) == {'tail'}:
            handle = request['tail']
            if not isinstance(handle, str) or handle not in self.tasks:
                return 2, 'Unknown task'
            output(self.tasks[handle].tail())
            return 0, None
        background = request.pop('background', False)
        if type(background) is not bool or set(request) != {'command', 'cwd', 'timeout'}:
            return invalid
        command, cwd, limit = (request[k] for k in ('command', 'cwd', 'timeout'))
        if (not isinstance(command, str) or not command.strip() or '\0' in command or
                (cwd is not None and (not isinstance(cwd, str) or not cwd.startswith('/') or '\0' in cwd)) or
                type(limit) is not int or not 1 <= limit <= 300):
            return invalid
        evict = None
        if background and len(self.tasks) >= 8:
            evict = next((k for k, task in self.tasks.items() if not task.thread.is_alive()), None)
            if evict is None:
                return 125, 'Too many running tasks'

        env = {k: v for k, v in self.env.items() if k not in {'BASH_ENV', 'ENV'}}
        with ExitStack() as stack:
            try:
                if not background:
                    # Keep exported values off the output stream and filesystem.
                    import fcntl
                    fd = os.memfd_create('session', os.MFD_ALLOW_SEALING | os.MFD_CLOEXEC)
                    stack.callback(os.close, fd)
                    os.ftruncate(fd, 512 * 1024)
                    fcntl.fcntl(fd, fcntl.F_ADD_SEALS, fcntl.F_SEAL_GROW)
                    command = (f"trap '/usr/bin/readlink -z /proc/$$/cwd >&{fd} && /usr/bin/env -0 >&{fd} && builtin printf done >&{fd}' EXIT\n"
                               + command)
                job = subprocess.Popen(['/bin/bash', '--noprofile', '--norc', '-c', command],
                                       cwd=cwd or self.cwd, env=env, stdin=subprocess.DEVNULL,
                                       pass_fds=() if background else (fd,),
                                       stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
            except (OSError, UnicodeError):
                return 126, 'Cannot start Bash in the requested Notebook directory'
            if background:
                handle = secrets.token_hex(8)
                task = Task(job, limit)
                try:
                    task.thread.start()
                except RuntimeError:
                    task.cancel.set()
                    monitor(job, task.cancel, limit, output)
                    return 125, 'Cannot start task monitor'
                if evict:
                    del self.tasks[evict]
                self.tasks[handle] = task
                output((handle + '\n').encode())
                return 0, None
            code, notice = monitor(job, cancel, limit, output, self.closed)
            if not notice and not cancel.is_set():
                size = os.lseek(fd, 0, os.SEEK_CUR)
                snapshot = os.pread(fd, min(size, 512 * 1024), 0)
                if snapshot.endswith(b'\0done'):
                    directory, _, snapshot = snapshot.partition(b'\0')
                    pairs = [os.fsdecode(item).partition('=') for item in snapshot[:-5].split(b'\0')]
                    state = {k: v for k, sep, v in pairs if sep and k}
                    if os.path.isabs(directory):
                        self.cwd, self.env = os.fsdecode(directory), state
                        return code, None
                return code or 125, 'Shell session state unavailable'
            return code, notice


if __name__ == '__main__':
    session = Session()
    try:
        worker(session)
    finally:
        session.close()
