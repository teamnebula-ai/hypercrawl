"""WSGI entrypoint: apply HyperCrawl's existing search egress before engine init."""
import os


def configure(settings, env):
    # The installed Bing engine returns unrelated rows and DuckDuckGo Web fails
    # parsing. CSE is the validated keyless candidate source on this deployment.
    # It answers on direct egress; the inherited proxy pool returns CSE 429s.
    # An explicit empty per-engine proxy map overrides the outgoing default.
    # HyperCrawl retains its independent provider fallback and relevance gate.
    settings['engines'] = [
        {'name': 'google cse', 'engine': 'google_cse', 'shortcut': 'gcs', 'language_support': True,
         'disabled': False, 'network': {'proxies': {}}},
    ]
    raw = (env.get('HYPERCRAWL_SEARXNG_PROXIES') or env.get('HYPERCRAWL_PROXIES')
           or env.get('HYPERCRAWL_RESIDENTIAL_PROXY') or '')
    proxies = [url.strip() for url in raw.split(',') if url.strip()]
    if proxies:
        outgoing = settings.setdefault('outgoing', {})
        outgoing.update(proxies={'all://': proxies}, request_timeout=10.0, max_request_timeout=20.0)


if __name__ != '__main__':
    import searx
    configure(searx.settings, os.environ)
    from searx.webapp import application
