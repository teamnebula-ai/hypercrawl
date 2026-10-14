#!/usr/bin/env bash
set -euo pipefail
if [ "$#" != 1 ] || [ ! -d "$1/scripts" ] || [ ! -f "$1/.mcp.json" ]; then
  echo "Usage: install-collector-stdio.sh /absolute/path/to/installed/hypercrawl/plugin" >&2
  exit 1
fi
HC_REPO_DIR="$(cd -- "$(dirname -- "$0")/../.." && pwd)"
HC_NODE_PATH="$(command -v node)"
python3 - "$1" "$HC_REPO_DIR" "$HC_NODE_PATH" <<'PYCODE'
import json,os,pathlib,shlex,sys,tempfile
plugin,repo,node=map(pathlib.Path,sys.argv[1:])
p=plugin/'.mcp.json'
data=json.loads(p.read_text())
server=data['mcpServers']['hypercrawl']
if server.get('command') != '/bin/zsh' or server.get('cwd','.') != '.':
    raise SystemExit('Expected the installed HyperCrawl zsh launcher and plugin cwd; refusing unrelated configuration')
wrapper=plugin/'scripts/run-hypercrawl-local.sh'
wrapper.write_text('#!/bin/zsh\nset -eu\ncd '+shlex.quote(str(repo))+'\nexec '+shlex.quote(str(node))+' --import tsx deploy/gcp/local-stdio.ts\n')
wrapper.chmod(0o755)
server['args']=[str(wrapper.resolve())]
fd,name=tempfile.mkstemp(dir=p.parent,prefix='.mcp-')
try:
    with os.fdopen(fd,'w') as out: json.dump(data,out,indent=2);out.write('\n')
    os.chmod(name,p.stat().st_mode & 0o777)
    os.replace(name,p)
finally:
    pathlib.Path(name).unlink(missing_ok=True)
PYCODE
