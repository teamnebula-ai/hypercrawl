"""WSGI entrypoint: apply HyperCrawl's existing search egress before engine init."""
import os


def configure(settings, env):
    # Google is intentionally absent here. The generic SearXNG Google engine is
    # denied from the production egress, which reports a suspended upstream on
    # every request and needlessly degrades the node. Keep two independent
    # public engines so a Google access policy cannot take the private fallback
    # path down with it. HyperCrawl applies its deterministic per-row relevance
    # gate after this ladder, so Bing and DuckDuckGo remain safe fallbacks for
    # broad queries.
    settings['engines'] = [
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
