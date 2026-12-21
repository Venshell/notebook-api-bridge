import base64
import json
import os
import subprocess
import sys
import unittest
import zlib
from pathlib import Path


class CommandDisplayTest(unittest.TestCase):
    def test_history_survives_two_result_view(self):
        from worker import CommandDisplay
        display = CommandDisplay()
        for index in range(3):
            raw = (f'first-{index}\n' + 'line\n' * 50 + f'last-{index}\x1b[3J').encode()
            body = json.dumps({'output': base64.b64encode(raw).decode()}) + '\n{"exit":7}\n'
            rendered = display.render(str(index) * 16, body.encode(), 80, 37)
            history, view = rendered.split('\x1b[H')
            self.assertNotIn('\x1b[3J', rendered)
            self.assertIn(f'first-{index}', history)
            self.assertIn(f'last-{index}', history)
        self.assertNotIn('last-0', view)
        self.assertIn('last-1', view)
        self.assertIn('last-2', view)
        self.assertEqual(view.count('exit 7'), 2)


@unittest.skipUnless(os.name == 'posix', 'Notebook uses termios')
class CompactFrameTest(unittest.TestCase):
    def test_receipt_must_match_last_packet(self):
        import pty
        master, slave = pty.openpty()
        tag = 'b' * 16
        body = base64.b64encode(b'{"command":"true","timeout":5,"cwd":null}').decode()
        proc = subprocess.Popen([sys.executable, '-B', '-u', 'terminal_worker.py'],
                                cwd=Path(__file__).parent, stdin=slave, stdout=subprocess.PIPE, bufsize=0)
        try:
            import select
            def read_line():
                self.assertTrue(select.select([proc.stdout], [], [], 5)[0])
                line = proc.stdout.readline()
                self.assertTrue(line)
                return line
            self.assertIn(b'READY v5', read_line())
            size = 0
            for attempt in range(20):
                request = (f'QTCP {tag} 12345678 {size} fast' if attempt
                           else f'QTCX {tag} 12345678 {body}')
                os.write(master, (request + '\n').encode())
                pieces = []
                while True:
                    line = read_line()
                    if b'READY' in line:
                        break
                    if b' END ' not in line:
                        pieces.append(line.split()[2])
                packet = json.loads(base64.b64decode(b''.join(pieces)))
                size += len(base64.b64decode(packet['data']))
                if packet['done']:
                    break
            self.assertTrue(packet['done'])
            ack = f'QTCA {tag} 12345678 {size}\n'
            os.write(master, (ack.replace('12345678', 'aaaaaaaa') +
                              f'QTCA {tag} 12345678 0\n' + ack + ack + 'QTC_STOP\n').encode())
            result, _ = proc.communicate(timeout=5)
            self.assertEqual(result.count(b'\x1b[H'), 1)
            self.assertIn(b'exit 0', result)
        finally:
            os.close(master)
            os.close(slave)
            if proc.poll() is None:
                proc.kill()
                proc.communicate()

    def test_one_request_then_offset_only(self):
        tag = 'a' * 16
        data = base64.b64encode(bytes(range(250)) * 7).decode()
        lines = [f'QTCX {tag} 12345678 {data}', f'QTCP {tag} 87654321 100 fast', 'QTC_STOP']
        proc = subprocess.run([sys.executable, '-B', '-c',
                               'from worker import worker; worker(lambda body, cancel, append: append(body))'],
                              cwd=Path(__file__).parent, text=True, input='\n'.join(lines)+'\n',
                              capture_output=True, timeout=5, check=True)
        self.assertEqual(proc.stdout.count('QTC_COMMAND_READY v5'), 3)
        for nonce, offset in [('12345678', 0), ('87654321', 100)]:
            rows = [line.split() for line in proc.stdout.splitlines()
                    if line.startswith(f'QTC_{tag}_{nonce} ')]
            self.assertEqual(rows[-1][1:], ['END', str(len(rows)-1)])
            reply = json.loads(base64.b64decode(''.join(row[2] for row in rows[:-1])))
            block = base64.b64decode(reply['data'])
            if reply.get('codec') == 'deflate':
                block = zlib.decompress(block, -15)
            self.assertTrue(block)
            self.assertEqual(block, base64.b64decode(data)[offset:offset+len(block)])
