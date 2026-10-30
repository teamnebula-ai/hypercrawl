"""Cursor ask-mode generation. One headless agent, no writes, no fallback."""
import logging
from contextlib import contextmanager
import fcntl
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import tempfile
import threading
import time

LOG = logging.getLogger('neb-llm-shim')
ASK = ('Follow the instructions and answer the prompt in this JSON. '
       'Return only the answer text. Do not edit files or run commands.\n')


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


def _stop_group(proc):
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass


def _reap_workers(proc, cleanup):
    proc.wait()
    cleanup()


@contextmanager
def _cache_slot(deadline):
    # Cache downloads only. Keep authentication, prompts and chat state in the
    # request's temporary home. Separate locked slots avoid concurrent git/npm
    # writers sharing a Cursor plugin cache, including across shim processes.
    root = _auth_file().parent / 'generation-cache'
    _private(root)
    slots = max(1, int(os.environ.get('NEB_LLM_MAX_INFLIGHT', '2')))
    while time.monotonic() < deadline:
        for index in range(slots):
            cache = root / str(index)
            _private(cache)
            lock = (cache / 'lock').open('a')
            os.chmod(cache / 'lock', 0o600)
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                lock.close()
                continue
            try:
                yield cache
            finally:
                lock.close()
            return
        time.sleep(min(0.05, max(0, deadline - time.monotonic())))
    raise RuntimeError('Cursor generation timed out waiting for a cache slot')


def generate(system, prompt, image_path, timeout):
    binary = _binary()
    auth = _auth_file()
    deadline = time.monotonic() + timeout
    with _cache_slot(deadline) as cache, tempfile.TemporaryDirectory(prefix='native-cursor-') as td:
        root = Path(td)
        work = root / 'work'
        home = root / 'home'
        _private(work)
        _private(home)
        # Standard stdin avoids model tool calls just to read prompt files and
        # Linux's per-argument limit. Cursor's system override is internal-only.
        if image_path:
            shutil.copyfile(image_path, work / 'image.png')
            prompt += '\n\nThe screenshot is image.png.'
        _private(home / '.cursor')
        for relative, name in [('.cursor/plugins', 'plugins'), ('.npm', 'npm'),
                               ('.cache', 'runtime'), ('.cursor/skills-cursor', 'skills')]:
            _private(cache / name)
            os.symlink(cache / name, home / relative)
        config_root = home / '.config'
        config = config_root / 'cursor'
        _private(config_root)
        _private(config)
        # The CLI reads this symlink. The login file stays in the real home.
        os.symlink(auth, config / 'auth.json')
        args = [str(binary), '-p', '--output-format', 'text', '--trust',
                '--sandbox', 'disabled', '--workspace', str(work), '--mode', 'ask',
                '--allowed-tools', 'read_tool_call']
        model = os.environ.get('NEB_LLM_CURSOR_MODEL', '').strip()
        if model:
            args += ['--model', model]
        env = {
            'PATH': str(binary.parent) + ':/usr/local/bin:/usr/bin:/bin',
            'HOME': str(home),
            'TMPDIR': str(home),
            'LANG': 'C.UTF-8',
        }
        proc = subprocess.Popen(args, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                stderr=subprocess.PIPE, text=True, cwd=work, env=env,
                                start_new_session=True)
        cleanup_lock = threading.Lock()
        cleaned = False

        def cleanup():
            nonlocal cleaned
            with cleanup_lock:
                if not cleaned:
                    _stop_group(proc)
                    cleaned = True

        # Watch leader exit independently of pipe EOF: detached workers can
        # retain those pipes. A single communicate also drains large stdin.
        reaper = threading.Thread(target=_reap_workers, args=(proc, cleanup), daemon=True)
        reaper.start()
        LOG.info('Cursor ask started pid=%s', proc.pid)
        try:
            input_text = ASK + json.dumps({'instructions': system, 'prompt': prompt},
                                         ensure_ascii=False)
            stdout, _stderr = proc.communicate(input=input_text,
                                               timeout=max(0.001, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            LOG.warning('Cursor ask timed out pid=%s', proc.pid)
            raise RuntimeError('Cursor generation timed out') from None
        finally:
            # Cursor can exit while its worker/LSP children stay alive. They
            # belong to this request even after their parent has exited.
            cleanup()
            proc.communicate(timeout=5)
            reaper.join(timeout=5)
        if proc.returncode:
            LOG.warning('Cursor ask failed pid=%s rc=%s', proc.pid, proc.returncode)
            raise RuntimeError('Cursor generation failed')
        answer = stdout.strip()
        if not answer:
            raise RuntimeError('Cursor returned empty output')
        LOG.info('Cursor ask completed pid=%s output_chars=%s', proc.pid, len(answer))
        return answer
