import pathlib
import runpy
import unittest

configure = runpy.run_path(str(pathlib.Path(__file__).with_name('hypercrawl_searxng.py')), run_name='__main__')['configure']


class RuntimeConfigTests(unittest.TestCase):
    def test_existing_serper_key_uses_official_json_engine_and_header_auth(self):
        settings = {'server': {'secret_key': 'fixture'}}
        configure(settings, {'HYPERCRAWL_SERPER_API_KEY': 'fixture-serper-key'})
        engine, = settings['engines']
        self.assertEqual((engine['name'], engine['engine'], engine['method']), ('serper', 'json_engine', 'GET'))
        self.assertEqual(engine['search_url'], 'https://google.serper.dev/search?q={query}')
        self.assertEqual(engine['headers'], {'X-API-KEY': 'fixture-serper-key'})
        self.assertEqual([engine[k] for k in ['results_query', 'url_query', 'title_query', 'content_query']],
                         ['organic', 'link', 'title', 'snippet'])
        self.assertNotIn('fixture-serper-key', engine['search_url'])
        self.assertFalse(engine['language_support'])
        self.assertEqual(settings['server']['secret_key'], 'fixture')

    def test_managed_engine_does_not_redirect_or_inherit_proxy_and_http_retries(self):
        settings = {'outgoing': {'verify': True, 'retries': 3, 'retry_on_http_error': True}}
        configure(settings, {'HYPERCRAWL_SERPER_API_KEY': 'fixture-serper-key',
                             'HYPERCRAWL_PROXIES': 'http://fixture-proxy:1'})
        self.assertEqual(settings['engines'][0]['network'],
                         {'proxies': {}, 'max_redirects': 0, 'retries': 0,
                          'retry_on_http_error': False, 'verify': True})
        self.assertEqual(settings['outgoing']['retries'], 3)
        self.assertTrue(settings['outgoing']['retry_on_http_error'])
        self.assertTrue(settings['outgoing']['verify'])
        self.assertEqual(settings['outgoing']['proxies'], {'all://': ['http://fixture-proxy:1']})

    def test_reconfiguration_replaces_key_in_memory_and_keeps_no_stale_engine(self):
        settings = {}
        configure(settings, {'HYPERCRAWL_SERPER_API_KEY': 'fixture-old'})
        configure(settings, {'HYPERCRAWL_SERPER_API_KEY': 'fixture-new'})
        self.assertEqual(len(settings['engines']), 1)
        self.assertEqual(settings['engines'][0]['headers'], {'X-API-KEY': 'fixture-new'})
        configure(settings, {})
        self.assertEqual(settings['engines'][0]['engine'], 'google_cse')
        self.assertNotIn('headers', settings['engines'][0])

    def test_configures_only_the_validated_public_engine(self):
        settings = {'engines': [{'name': 'bing'}], 'server': {'secret_key': 'fixture'}}
        configure(settings, {})
        self.assertEqual([engine['engine'] for engine in settings['engines']], ['google_cse'])
        self.assertEqual(settings['engines'][0]['network'], {'proxies': {}})
        self.assertNotIn('google', [engine['engine'] for engine in settings['engines']])
        self.assertTrue(all(not engine['disabled'] for engine in settings['engines']))
        self.assertTrue(all(engine['language_support'] for engine in settings['engines']))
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

    def test_engine_egress_stays_direct_without_mutating_global_proxy_pool(self):
        settings = {'server': {'secret_key': 'fixture'}, 'outgoing': {'verify': True}}
        env = {'HYPERCRAWL_PROXIES': 'http://fixture-proxy:1'}
        configure(settings, env)
        self.assertEqual(settings['engines'][0]['network']['proxies'], {})
        self.assertEqual(settings['outgoing']['proxies'], {'all://': ['http://fixture-proxy:1']})
        self.assertTrue(settings['outgoing']['verify'])
        self.assertEqual(settings['server']['secret_key'], 'fixture')

    def test_repeated_configuration_keeps_the_validated_engine_and_route(self):
        settings = {'outgoing': {'proxies': {'all://': ['http://old:1']}}}
        env = {'HYPERCRAWL_RESIDENTIAL_PROXY': 'http://fixture-proxy:1'}
        configure(settings, env)
        first = repr(settings)
        configure(settings, env)
        self.assertEqual(repr(settings), first)
        self.assertEqual(len(settings['engines']), 1)
        self.assertEqual(settings['engines'][0]['network'], {'proxies': {}})

    def test_preserves_existing_egress_without_hypercrawl_proxy(self):
        settings = {'outgoing': {'proxies': {'all://': ['http://custom:1']}}}
        configure(settings, {})
        self.assertEqual(settings['outgoing']['proxies']['all://'], ['http://custom:1'])


if __name__ == '__main__':
    unittest.main()
