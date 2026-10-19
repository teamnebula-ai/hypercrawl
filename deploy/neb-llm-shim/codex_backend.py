"""Native, tools-free Codex generation. No alternate provider or relay."""
import json
import logging
import os
from pathlib import Path
import signal
import subprocess
import tempfile

LOG = logging.getLogger('neb-llm-shim')
DISABLED = ('hooks', 'plugins', 'apps', 'recommended_plugins', 'skill_mcp_dependency_install',
            'shell_snapshot', 'memories', 'multi_agent', 'browser_use', 'computer_use',
            'shell_tool', 'unified_exec', 'code_mode', 'code_mode_host', 'js_repl',
            'apply_patch_freeform', 'view_image', 'image_generation', 'request_permissions_tool',
            'workspace_dependencies', 'worktrees')


def validate():
    binary = os.environ.get('NEB_LLM_CODEX_BIN', '')
    home = os.environ.get('NEB_LLM_CODEX_HOME', '')
    if not binary or not Path(binary).is_absolute() or not os.access(binary, os.X_OK):
        raise RuntimeError('NEB_LLM_CODEX_BIN must name an executable absolute path')
    if not home or not Path(home).is_absolute() or not (Path(home) / 'auth.json').is_file():
        raise RuntimeError('NEB_LLM_CODEX_HOME must contain an authenticated Codex profile')
    # User-config isolation does not suppress machine-managed configuration.
    for path in ('/etc/codex/config.toml', '/etc/codex/managed_config.toml', '/etc/codex/requirements.toml'):
        if Path(path).exists():
            raise RuntimeError('Native generation requires an isolated Codex system configuration')


def generate(system, prompt, image_path, timeout):
    binary = os.environ['NEB_LLM_CODEX_BIN']
    home = os.environ['NEB_LLM_CODEX_HOME']
    with tempfile.TemporaryDirectory(prefix='native-codex-') as td:
        output = Path(td) / 'answer.txt'
        args = [binary, 'exec', '--ignore-user-config', '--ignore-rules', '--ephemeral',
                '--skip-git-repo-check', '--sandbox', 'read-only', '--color', 'never', '-o', str(output)]
        model = os.environ.get('NEB_LLM_CODEX_MODEL', '').strip()
        if model:
            args += ['--model', model]
        for feature in DISABLED:
            args += ['-c', 'features.' + feature + '=false']
        projects = ','.join(json.dumps(str(p)) + '={trust_level="untrusted"}'
                            for p in (Path(td), *Path(td).parents))
        for setting in ('model_provider="openai"', 'forced_login_method="chatgpt"',
                        'cli_auth_credentials_store="file"', 'approval_policy="never"',
                        'mcp_servers={}', 'web_search="disabled"', 'project_doc_max_bytes=0',
                        'skills.include_instructions=false', 'skills.bundled.enabled=false',
                        'allow_login_shell=false', 'history.persistence="none"',
                        'projects={' + projects + '}', 'developer_instructions=' + json.dumps(system)):
            args += ['-c', setting]
        if image_path:
            args += ['--image', image_path]
        args += ['-']
        env = {'PATH': os.environ.get('PATH', '/usr/local/bin:/usr/bin:/bin'),
               'HOME': td, 'CODEX_HOME': home, 'LANG': 'C.UTF-8'}
        proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True, cwd=td, env=env,
                                start_new_session=True)
        LOG.info('native Codex started pid=%s', proc.pid)
        try:
            proc.communicate(input=prompt, timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate()
            LOG.warning('native Codex timed out pid=%s', proc.pid)
            raise RuntimeError('Codex generation timed out') from None
        if proc.returncode:
            LOG.warning('native Codex failed pid=%s rc=%s', proc.pid, proc.returncode)
            raise RuntimeError('Codex generation failed')
        answer = output.read_text().strip() if output.exists() else ''
        if not answer:
            raise RuntimeError('Codex returned empty output')
        LOG.info('native Codex completed pid=%s output_chars=%s', proc.pid, len(answer))
        return answer
