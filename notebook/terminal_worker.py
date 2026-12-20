"""Explicitly started, private Notebook shell worker; no HTTP or model integration."""
import base64
import json
import os
import selectors
import signal
import subprocess
import time
from pathlib import Path

from worker import worker


def run_command(body, cancel, append):
    def send(record):
        append((json.dumps(record, separators=(',', ':')) + '\n').encode('ascii'))

    try:
        request = json.loads(body or b'null')
        if not isinstance(request, dict) or set(request) != {'command', 'cwd', 'timeout'}:
            raise ValueError
        command, cwd, limit = (request[k] for k in ('command', 'cwd', 'timeout'))
        if (not isinstance(command, str) or not command.strip() or '\0' in command or
                (cwd is not None and (not isinstance(cwd, str) or not cwd.startswith('/') or '\0' in cwd)) or
                type(limit) is not int or not 1 <= limit <= 300):
            raise ValueError
    except (TypeError, ValueError):
        send({'exit': 2, 'error': 'Invalid command, cwd or timeout'})
        return
    if cancel.is_set():
        send({'exit': 130, 'error': 'Command canceled'})
        return
    env = {k: v for k, v in os.environ.items() if k not in {'BASH_ENV', 'ENV'} }
    try:
        job = subprocess.Popen(['/bin/bash', '--noprofile', '--norc', '-c', command],
                               cwd=cwd or str(Path.cwd()), env=env, stdin=subprocess.DEVNULL,
                               stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True)
    except OSError:
        send({'exit': 126, 'error': 'Cannot start Bash in the requested Notebook directory'})
        return
    deadline = time.monotonic() + limit
    notice = None
    exit_code = 125
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(job.stdout, selectors.EVENT_READ)
            while True:
                if cancel.is_set():
                    exit_code, notice = 130, 'Command canceled'
                    break
                if time.monotonic() >= deadline:
                    exit_code, notice = 124, 'Command timed out'
                    break
                if selector.get_map():
                    if selector.select(0.12):
                        data = os.read(job.stdout.fileno(), 4096)
                        if data:
                            send({'output': base64.b64encode(data).decode('ascii')})
                        else:
                            selector.unregister(job.stdout)
                else:
                    status = job.poll()
                    if status is not None:
                        exit_code = status if status >= 0 else 128 - status
                        break
                    cancel.wait(0.12)
    finally:
        try:
            os.killpg(job.pid, signal.SIGKILL)
        except ProcessLookupError:
            pass
        job.stdout.close()
        job.wait()
    send({'exit': exit_code, **({'error': notice} if notice else {})})


if __name__ == '__main__':
    worker(run_command)
