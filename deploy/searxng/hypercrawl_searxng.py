"""WSGI entrypoint: apply HyperCrawl's existing search egress before engine init."""
import os


def configure(settings, env):
    # Google CSE is SearXNG's public, keyless Custom Search scraper, distinct
    # from its generic Google engine (which remains excluded). Bing can return
    # first-word-only results while DuckDuckGo fails parsing; CSE provides an
    # independent candidate pool without introducing a paid API fallback.
    # HyperCrawl still applies its deterministic scope and relevance filters.
    settings['engines'] = [
        {'name': 'google cse', 'engine': 'google_cse', 'shortcut': 'gcs', 'language_support': True, 'disabled': False},
        {'name': 'bing', 'engine': 'bing', 'shortcut': 'bi', 'language_support': True, 'disabled': False},
        {'name': 'duckduckgo', 'engine': 'duckduckgo_web', 'shortcut': 'ddg', 'language_support': True, 'disabled': False},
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
