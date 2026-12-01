"""Explicit isolated GPU acceptance; no board identity, credentials or network."""
import argparse
import json
from pathlib import Path
import sys
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(ROOT / 'worker-runtime'), str(ROOT / 'codex-plugin/agentboard/runtime')]
from antigravity_worker.runner import AntigravityRunner


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ('root', 'model', 'gpu-lock'): parser.add_argument('--' + name, required=True)
    parser.add_argument('--confirm-live', action='store_true')
    args = parser.parse_args()
    if not args.confirm_live:
        print('No model started. Pass --confirm-live for the isolated marker test.')
        return 0
    root = Path(args.root).resolve() / ('gemma-' + uuid.uuid4().hex[:10])
    workspace, state = root / 'workspace', root / 'state'
    workspace.mkdir(parents=True)
    state.mkdir()
    cfg = dict(workspace=str(workspace), codex_home=str(state), mode='execute',
        task_outcomes=True, task_paths=['ready.txt'], scope_planning=False,
        configured_model='gemma-4-26B-A4B-it', turn_timeout_seconds=300,
        authorization='Create only ready.txt containing GEMMA_READY, read it back, and report the observed content.')
    runtime = dict(python=sys.executable, model_path=args.model, gpu_lock=args.gpu_lock)
    runner = AntigravityRunner(cfg, runtime)
    try:
        runner.start(dict(id=1, body='Create ready.txt containing GEMMA_READY and read it back. Finish with the required JSON outcome.',
                          authorized_task=dict(id=1, title='Local GPU acceptance')), str(uuid.uuid4()))
        print(json.dumps(dict(started=True, workspace=str(workspace))), flush=True)
        while True:
            status = runner.status()
            if status != 'running': break
            time.sleep(1)
        marker = workspace / 'ready.txt'
        verified = status == 'completed' and marker.is_file() and marker.read_text().strip() == 'GEMMA_READY'
        result = dict(status=status, verified=verified, answer=runner.answer, workspace=str(workspace))
        (root / 'result.json').write_text(json.dumps(result, indent=2))
        print(json.dumps(result), flush=True)
        return 0 if verified else 1
    finally:
        runner.close()


if __name__ == '__main__': raise SystemExit(main())
