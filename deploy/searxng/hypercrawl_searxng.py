"""WSGI entrypoint: apply HyperCrawl's existing search egress before engine init."""
import os


def configure(settings, env):
    # Bing returned first-word-only and unrelated pages for real research queries.
    # Google CSE is an existing SearXNG engine and preserves those queries.
    settings['engines'] = [{
        'name': 'google cse', 'engine': 'google_cse', 'shortcut': 'gcse', 'disabled': False,
    }]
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
