import pathlib
import runpy
import unittest

configure = runpy.run_path(str(pathlib.Path(__file__).with_name('hypercrawl_searxng.py')), run_name='__main__')['configure']


class RuntimeConfigTests(unittest.TestCase):
    def test_replaces_bing_only_with_existing_cse_engine(self):
        settings = {'engines': [{'name': 'bing'}], 'server': {'secret_key': 'fixture'}}
        configure(settings, {})
        self.assertEqual(settings['engines'][0]['engine'], 'google_cse')
        self.assertFalse(settings['engines'][0]['disabled'])
        self.assertEqual(settings['server']['secret_key'], 'fixture')

    def test_proxy_precedence_and_rotation(self):
        for env, expected in [
            ({'HYPERCRAWL_SEARXNG_PROXIES': ' http://x:1 ,http://y:2 ', 'HYPERCRAWL_PROXIES': 'http://z:3'}, ['http://x:1', 'http://y:2']),
            ({'HYPERCRAWL_PROXIES': 'http://x:1', 'HYPERCRAWL_RESIDENTIAL_PROXY': 'http://z:3'}, ['http://x:1']),
            ({'HYPERCRAWL_RESIDENTIAL_PROXY': 'http://z:3'}, ['http://z:3']),
        ]:
            with self.subTest(env=env):
                settings = {'outgoing': {'pool_maxsize': 20}}
                configure(settings, env)
                self.assertEqual(settings['outgoing']['proxies'], {'all://': expected})
                self.assertEqual(settings['outgoing']['pool_maxsize'], 20)
                self.assertEqual(settings['outgoing']['request_timeout'], 10)

    def test_preserves_existing_egress_without_hypercrawl_proxy(self):
        settings = {'outgoing': {'proxies': {'all://': ['http://custom:1']}}}
        configure(settings, {})
        self.assertEqual(settings['outgoing']['proxies']['all://'], ['http://custom:1'])


if __name__ == '__main__':
    unittest.main()
