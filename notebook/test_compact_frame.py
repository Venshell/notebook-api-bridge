import base64
import json
import os
import subprocess
import sys
import unittest
import zlib
from pathlib import Path


@unittest.skipUnless(os.name == 'posix', 'Notebook uses termios')
class CompactFrameTest(unittest.TestCase):
    def test_one_request_then_offset_only(self):
        tag = 'a' * 16
        data = base64.b64encode(bytes(range(250)) * 7).decode()
        lines = [f'QTCX {tag} 12345678 {data}', f'QTCP {tag} 87654321 100 fast', 'QTC_STOP']
        proc = subprocess.run([sys.executable, '-B', '-c',
                               'from worker import worker; worker(lambda body, cancel, append: append(body))'],
                              cwd=Path(__file__).parent, text=True, input='\n'.join(lines)+'\n',
                              capture_output=True, timeout=5, check=True)
        self.assertEqual(proc.stdout.count('QTC_COMMAND_READY v4'), 3)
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
