"""Exercise request admission through HTTP, without invoking a model."""
import concurrent.futures
from collections import deque
import json
import sys
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))
import neb_llm_shim as shim


class TestCursorCapacity(unittest.TestCase):
    def setUp(self):
        self.release = threading.Event()
        self.entered = {name: threading.Event() for name in ('bg1', 'bg2', 'bg3')}
        self.patch = patch.multiple(
            shim, BACKEND='cursor', TOKEN='interactive-token', TIMEOUT_S=2,
            _slots=threading.Semaphore(3), _background_slots=threading.Semaphore(2),
            _google_settings=lambda: ('audience', {'background@example.test'}),
            _google_caller=lambda token, *args: token == 'verified-google-token',
            call_cursor=self.generate, create=True,
        )
        self.patch.start()
        self.server = ThreadingHTTPServer(('127.0.0.1', 0), shim.Handler)
        # Supply transport peers independently of any request-supplied headers.
        self.peers = deque()
        accept = self.server.get_request
        def get_request():
            connection, address = accept()
            if self.peers:
                address = (self.peers.popleft(), address[1])
            return connection, address
        self.server.get_request = get_request
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.pool = concurrent.futures.ThreadPoolExecutor(max_workers=4)

    def tearDown(self):
        self.release.set()
        self.pool.shutdown(wait=True)
        self.server.shutdown()
        self.server.server_close()
        self.patch.stop()

    def generate(self, system, prompt, image, timeout):
        if prompt in self.entered:
            self.entered[prompt].set()
            if not self.release.wait(4):
                raise RuntimeError('test did not release background work')
        return 'answer'

    def request(self, prompt, token='verified-google-token', headers=None):
        request = urllib.request.Request(
            f'http://127.0.0.1:{self.server.server_port}/llm/generate',
            data=json.dumps({'prompt': prompt}).encode(),
            headers={'Authorization': f'Bearer {token}',
                     'Content-Type': 'application/json', **(headers or {})},
        )
        try:
            response = urllib.request.urlopen(request, timeout=5)
        except urllib.error.HTTPError as error:
            response = error
        with response:
            return response.status, json.load(response)

    def test_google_backlog_leaves_capacity_for_bearer_requests(self):
        running = [self.pool.submit(self.request, name) for name in ('bg1', 'bg2')]
        for name in ('bg1', 'bg2'):
            self.assertTrue(self.entered[name].wait(1))
        waiting = self.pool.submit(self.request, 'bg3')
        self.assertFalse(self.entered['bg3'].wait(0.2),
                         'background work consumed the reserved interactive slot')
        interactive = self.pool.submit(self.request, 'preview', 'interactive-token')
        self.assertEqual(interactive.result(timeout=1),
                         (200, {'text': 'answer', 'via': 'cursor'}))
        self.release.set()
        self.assertEqual([future.result()[0] for future in running + [waiting]],
                         [200, 200, 200])

    def test_remote_shared_bearer_cannot_take_local_proxy_slot(self):
        shim._slots = threading.Semaphore(2)
        shim._background_slots = threading.Semaphore(1)
        self.peers.extend(['10.128.0.16', '10.128.0.17', '127.0.0.1'])
        spoofed = {'X-Forwarded-For': '127.0.0.1'}
        running = self.pool.submit(self.request, 'bg1', 'interactive-token', spoofed)
        self.assertTrue(self.entered['bg1'].wait(1))
        waiting = self.pool.submit(self.request, 'bg2', 'interactive-token', spoofed)
        self.assertFalse(self.entered['bg2'].wait(0.2))
        preview = self.pool.submit(self.request, 'preview', 'interactive-token')
        self.assertEqual(preview.result(timeout=1),
                         (200, {'text': 'answer', 'via': 'cursor'}))
        self.release.set()
        self.assertEqual([running.result()[0], waiting.result()[0]], [200, 200])

    def test_global_queue_timeout_releases_background_permit(self):
        shim.TIMEOUT_S = 0.05
        shim._slots = threading.Semaphore(0)
        self.assertEqual(self.request('preview')[0], 503)
        self.assertTrue(shim._background_slots.acquire(blocking=False))
        self.assertTrue(shim._background_slots.acquire(blocking=False))
        self.assertFalse(shim._background_slots.acquire(blocking=False))

    def test_generation_failure_releases_both_permits(self):
        shim._slots = threading.Semaphore(1)
        shim._background_slots = threading.Semaphore(1)
        with patch.object(shim, 'call_cursor', side_effect=RuntimeError('failed')):
            self.assertEqual(self.request('preview')[0], 502)
        self.assertEqual(self.request('preview')[0], 200)

    def test_unverified_caller_cannot_enter_either_pool(self):
        with patch.object(shim, 'call_cursor') as generate:
            self.assertEqual(self.request('preview', 'unverified')[0], 401)
            generate.assert_not_called()

    def test_auth_class_resets_between_requests(self):
        handler = object.__new__(shim.Handler)
        handler.headers = {'authorization': 'Bearer verified-google-token'}
        self.assertTrue(handler._authed())
        self.assertTrue(handler._google_authenticated)
        handler.headers = {'authorization': 'Bearer interactive-token'}
        self.assertTrue(handler._authed())
        self.assertFalse(handler._google_authenticated)


if __name__ == '__main__':
    unittest.main()
