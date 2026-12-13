"""Tests for the simulator /occt/<filename> static asset route."""

import os
import tempfile
import unittest
from types import SimpleNamespace
from unittest import mock

from sim import server


class OcctRouteTests(unittest.TestCase):
    def test_serves_occt_js_and_wasm_assets(self):
        """[C4] [D9] simulator serves dist/occt assets with JS and WASM MIME types"""
        with tempfile.TemporaryDirectory() as tmp:
            occt_dir = os.path.join(tmp, 'dist', 'occt')
            os.makedirs(occt_dir)
            with open(os.path.join(occt_dir, 'occt-import-js.js'), 'w', encoding='utf-8') as f:
                f.write('var occtimportjs = () => {};')
            with open(os.path.join(occt_dir, 'occt-import-js.wasm'), 'wb') as f:
                f.write(b'\x00asm\x01\x00\x00\x00')

            opts = SimpleNamespace(proxy=None, test_api=False, speed=1.0)
            ctx = server.Context(opts, sim=None)
            with mock.patch.object(server, 'ROOT', tmp):
                client = server.create_app(ctx).test_client()
                with client.get('/occt/occt-import-js.js') as js_res:
                    self.assertEqual(js_res.status_code, 200)
                    self.assertIn('javascript', js_res.content_type)
                with client.get('/occt/occt-import-js.wasm') as wasm_res:
                    self.assertEqual(wasm_res.status_code, 200)
                    self.assertIn('wasm', wasm_res.content_type)
                    self.assertEqual(wasm_res.data[:4], b'\x00asm')
