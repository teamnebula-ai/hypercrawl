"""Cursor ask-mode generation. One headless agent, no writes, no fallback."""
import logging
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile

LOG = logging.getLogger('neb-llm-shim')
ASK = (
    'Read instructions.txt and prompt.txt. Follow the instructions and answer the prompt. '
    'Return only the answer text. Do not edit files or run commands.'
)


def validate():
    binary = os.environ.get('NEB_LLM_CURSOR_BIN', '')
    key = os.environ.get('CURSOR_API_KEY', '')
    if not binary or not Path(binary).is_absolute() or not os.access(binary, os.X_OK):
        raise RuntimeError('NEB_LLM_CURSOR_BIN must name an executable absolute path')
    if not key or key.strip() != key or len(key) < 8:
        raise RuntimeError('CURSOR_API_KEY must be set for Cursor generation')


def generate(system, prompt, image_path, timeout):
    binary = os.environ['NEB_LLM_CURSOR_BIN']
    key = os.environ['CURSOR_API_KEY']
    with tempfile.TemporaryDirectory(prefix='native-cursor-') as td:
        root = Path(td)
        (root / 'instructions.txt').write_text(system)
        (root / 'prompt.txt').write_text(prompt)
        instruction = ASK
        if image_path:
            shutil.copyfile(image_path, root / 'image.png')
            instruction += ' The screenshot is image.png.'
        args = [binary, '-p', '--mode', 'ask', '--output-format', 'text',
                '--sandbox', 'enabled', '--workspace', td]
        model = os.environ.get('NEB_LLM_CURSOR_MODEL', '').strip()
        if model:
            args += ['--model', model]
        args.append(instruction)
        env = {
            'PATH': str(Path(binary).parent) + ':/usr/local/bin:/usr/bin:/bin',
            'HOME': td,
            'TMPDIR': td,
            'LANG': 'C.UTF-8',
            'CURSOR_API_KEY': key,
        }
        proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True, cwd=td, env=env,
                                start_new_session=True)
        LOG.info('Cursor ask started pid=%s', proc.pid)
        try:
            stdout, _stderr = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate()
            LOG.warning('Cursor ask timed out pid=%s', proc.pid)
            raise RuntimeError('Cursor generation timed out') from None
        if proc.returncode:
            LOG.warning('Cursor ask failed pid=%s rc=%s', proc.pid, proc.returncode)
            raise RuntimeError('Cursor generation failed')
        answer = stdout.strip()
        if not answer:
            raise RuntimeError('Cursor returned empty output')
        LOG.info('Cursor ask completed pid=%s output_chars=%s', proc.pid, len(answer))
        return answer
