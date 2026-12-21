import base64
import json
import os
import subprocess
import sys
import threading
import time
import unittest
from pathlib import Path

from terminal_worker import Session


@unittest.skipUnless(os.name == 'posix' and Path('/bin/bash').exists(), 'Linux notebook worker')
class CommandTest(unittest.TestCase):
    def setUp(self):
        self.session = Session()
        self.addCleanup(self.session.close)

    def run_shell(self, command, *, cwd=None, timeout=5):
        records = []
        self.session(json.dumps({'command': command, 'cwd': cwd, 'timeout': timeout}).encode(),
                    threading.Event(), lambda data: records.append(json.loads(data)))
        output = b''.join(base64.b64decode(r['output']) for r in records if 'output' in r)
        return output, records[-1]

    def test_reads_stdout_stderr_and_exit_status(self):
        output, result = self.run_shell('pwd; printf "hello"; printf "error" >&2; exit 9', cwd='/tmp')
        self.assertEqual(output, b'/tmp\nhelloerror')
        self.assertEqual(result['exit'], 9)

    def test_timeout_stops_child_and_preserves_output(self):
        started = time.monotonic()
        output, result = self.run_shell('printf before; sleep 30', timeout=1)
        self.assertEqual(output, b'before')
        self.assertEqual(result['exit'], 124)
        self.assertLess(time.monotonic() - started, 5)

    def test_session_and_timeout(self):
        self.run_shell('cd /tmp; export TEST_QTC="hello world"')
        self.run_shell('cd /; unset TEST_QTC; sleep 30', timeout=1)
        self.assertEqual(self.run_shell('pwd; printf "%s" "$TEST_QTC"')[0], b'/tmp\nhello world')
        self.run_shell('unset TEST_QTC')
        self.assertEqual(self.run_shell('echo "$TEST_QTC"')[0], b'\n')

    def test_background_snapshot(self):
        def request(body):
            records = []
            self.session(json.dumps(body).encode(), threading.Event(),
                         lambda data: records.append(json.loads(data)))
            self.assertEqual(records[-1], {'exit': 0})
            self.assertTrue(all(len(json.dumps(row)) < 8192 for row in records))
            return b''.join(base64.b64decode(row['output']) for row in records[:-1])

        self.run_shell('cd /tmp; export TEST_QTC=yes')
        handle = request(dict(command='head -c 40000 /dev/zero; pwd; echo "$TEST_QTC"; exit 7',
                              cwd=None, timeout=5, background=True)).decode().strip()
        self.assertRegex(handle, r'^[a-f0-9]{16}$')
        self.session.tasks[handle].thread.join(6)
        self.assertEqual(request(dict(tail=handle)), b'exit 7\n' + b'\0' * (32768 - 9) + b'/tmp\nyes\n')

    def test_worker_protocol_is_separate_and_streaming(self):
        script = Path(__file__).with_name('terminal_worker.py')
        env = dict(os.environ, PYTHONIOENCODING='utf8')
        payload = base64.b64encode(json.dumps({'command': 'printf hello; exit 7',
                                              'cwd': None, 'timeout': 5}).encode()).decode()
        job = subprocess.Popen([sys.executable, '-u', str(script)], env=env, text=True,
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        try:
            self.assertEqual(job.stdout.readline().strip(), 'QTC_COMMAND_READY v5')
            tag, nonce = 'abcdef1234567890', '1234abcd'
            job.stdin.write(f'Q5B {tag}\nQ5R {tag}\nQTCB {tag}\nQTCI {tag} 0 {payload}\nQTCR {tag}\n')
            job.stdin.flush()
            output = b''
            for _ in range(20):
                job.stdin.write(f'QTCP {tag} {nonce} {len(output)} fast\n')
                job.stdin.flush()
                pieces = []
                while True:
                    line = job.stdout.readline().strip()
                    if line == 'QTC_COMMAND_READY v5':
                        break
                    self.assertTrue(line.startswith(f'QTC_{tag}_{nonce} '))
                    _, index, data = line.split()
                    if index != 'END':
                        pieces.append(data)
                packet = json.loads(base64.b64decode(''.join(pieces)))
                part = base64.b64decode(packet['data'])
                if packet.get('codec') == 'deflate':
                    import zlib
                    part = zlib.decompress(part, -15)
                output += part
                if packet['done']:
                    break
                time.sleep(0.07)
            else:
                self.fail('worker did not finish')
            first, last = (json.loads(r) for r in output.splitlines())
            self.assertEqual(base64.b64decode(first['output']), b'hello')
            self.assertEqual(last, {'exit': 7})
        finally:
            if job.poll() is None:
                job.stdin.write('QTC_STOP\n')
                job.stdin.flush()
            job.communicate(timeout=5)
