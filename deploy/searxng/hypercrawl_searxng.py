"""WSGI entrypoint: apply HyperCrawl's existing search egress before engine init."""
import os


def configure(settings, env):
    # Reuse only the already configured HyperCrawl provider. The official JSON
    # engine keeps the key in a header in memory, never in a URL/settings file.
    # This is the SAME Serper upstream as HyperCrawl's fallback, not extra
    # redundancy. CSE's public surface can reject this host with anti-abuse 429s.
    key = (env.get('HYPERCRAWL_SERPER_API_KEY') or '').strip()
    if key:
        settings['engines'] = [
            {'name': 'serper', 'engine': 'json_engine', 'shortcut': 'sp', 'disabled': False,
             'language_support': False, 'method': 'GET',
             'search_url': 'https://google.serper.dev/search?q={query}',
             'headers': {'X-API-KEY': key}, 'results_query': 'organic',
             'url_query': 'link', 'title_query': 'title', 'content_query': 'snippet',
             'network': {'proxies': {}, 'max_redirects': 0, 'retries': 0,
                         'retry_on_http_error': False, 'verify': True}},
        ]
    else:
        # Preserve the keyless installation path, with honest passive readiness.
        # Bing's unrelated rows and DuckDuckGo's parse/challenge failures do not
        # provide useful redundancy on this deployment and remain excluded.
        settings['engines'] = [
            {'name': 'google cse', 'engine': 'google_cse', 'shortcut': 'gcs',
             'language_support': True, 'disabled': False, 'network': {'proxies': {}}},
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
