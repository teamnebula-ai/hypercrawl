# HyperCrawl source guide

This guide describes source revision `2d3ab3d9c627de13a78398e821445493ca401356`. It consolidates the architecture, API, data, browser, platform and operations topics from the proposed wiki refresh in PR #198.

| Page | Use it for |
| --- | --- |
| [Quickstart](quickstart.md) | Install prerequisites, local commands and validation |
| [Architecture](architecture.md) | Package boundaries and the acquisition ladder |
| [API and data](api-and-data.md) | MCP, REST, tenant identity and persistence |
| [Workflows and operations](workflows-and-operations.md) | Browsers, platforms, sessions, providers and deployment |

Maintainers authored these pages from the repository source. This commit does not record a teamwiki generator run or hook installation. When source changes, compare the affected handlers and tests, update the matching pages, check relative links and revise the snapshot SHA. Keep credentials, session contents and operator paths out of documentation.

The snapshot describes code available in this repair stack. To assess an installation, verify its running revision, configuration and requested data path. A documentation commit or health response cannot establish a successful crawl.

Start with the [root README](../README.md). The [usage reference](../docs/USAGE.md) and [GCP deployment guide](../deploy/gcp/README.md) contain longer procedures.
