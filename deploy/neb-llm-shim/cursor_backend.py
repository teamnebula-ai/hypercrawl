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


def _binary() -> Path:
    binary = os.environ.get('NEB_LLM_CURSOR_BIN', '')
    path = Path(binary)
    if not binary or not path.is_absolute() or not os.access(path, os.X_OK):
        raise RuntimeError('NEB_LLM_CURSOR_BIN must name an executable absolute path')
    return path


def _auth_file() -> Path:
    raw = os.environ.get('NEB_LLM_CURSOR_AUTH_FILE', '')
    path = Path(raw)
    if not raw or not path.is_absolute() or not path.is_file():
        raise RuntimeError('NEB_LLM_CURSOR_AUTH_FILE must name the Cursor CLI login file')
    return path


def validate():
    _binary()
    _auth_file()


def _private(path: Path) -> None:
    path.mkdir(parents=True, exist_ok=True)
    os.chmod(path, 0o700)


def generate(system, prompt, image_path, timeout):
    binary = _binary()
    auth = _auth_file()
    with tempfile.TemporaryDirectory(prefix='native-cursor-') as td:
        root = Path(td)
        work = root / 'work'
        home = root / 'home'
        _private(work)
        _private(home)
        (work / 'instructions.txt').write_text(system)
        (work / 'prompt.txt').write_text(prompt)
        instruction = ASK
        if image_path:
            shutil.copyfile(image_path, work / 'image.png')
            instruction += ' The screenshot is image.png.'
        config_root = home / '.config'
        config = config_root / 'cursor'
        _private(config_root)
        _private(config)
        # The CLI reads this symlink. The login file stays in the real home.
        os.symlink(auth, config / 'auth.json')
        args = [str(binary), '-p', '--output-format', 'text', '--trust',
                '--sandbox', 'disabled', '--workspace', str(work), '--mode', 'ask']
        model = os.environ.get('NEB_LLM_CURSOR_MODEL', '').strip()
        if model:
            args += ['--model', model]
        args.append(instruction)
        env = {
            'PATH': str(binary.parent) + ':/usr/local/bin:/usr/bin:/bin',
            'HOME': str(home),
            'TMPDIR': str(home),
            'LANG': 'C.UTF-8',
        }
        proc = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True, cwd=work, env=env,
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
