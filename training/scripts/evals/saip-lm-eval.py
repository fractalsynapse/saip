#!/usr/bin/env python3
"""lm-evaluation-harness provider for the SAIP benchmark suite (#406).

Runs a pinned adapter (served by the inference gateway, OpenAI-compatible) through lm-eval's
openai-chat-completions backend and prints the suite contract on stdout:

    {"score": <mean of per-task primary metrics>, "components": {"<task>": <metric>}}

Any failure exits non-zero with the reason on stderr — the ExecBenchmarkProvider treats a
non-zero exit, a malformed body, or a missing numeric score as a named suite failure, and the
calling gate records `unmeasured`. A partial answer is never a number.

The bearer token arrives as EVAL_GATEWAY_TOKEN in the environment (forwarded by name from the
gateway process, #244 rule) and is handed to lm-eval as OPENAI_API_KEY; it never appears in argv.
"""
import argparse
import json
import os
import sys


def primary_metric(task_results: dict):
    """First recognised accuracy-style metric, else any numeric metric.

    Keys are '<metric>,<filter>': gsm8k reports exact_match with strict-match/flexible-extract
    filters (not ',none') — smoked live. strict-match first: it is the conservative reading.
    """
    preferred = (
        'exact_match,strict-match', 'acc,none', 'exact_match,none', 'acc_norm,none',
        'exact_match,flexible-extract', 'acc_mutual_info,none',
    )
    for key in preferred:
        v = task_results.get(key)
        if isinstance(v, (int, float)):
            return key.split(',')[0], float(v)
    for key, v in task_results.items():
        if isinstance(v, (int, float)) and key != 'alias':
            return key.split(',')[0], float(v)
    return None, None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--base-url', required=True, help='inference gateway base, e.g. http://host.docker.internal:8711')
    ap.add_argument('--model', required=True, help='pinned serve id, e.g. ml-engineer@000008')
    ap.add_argument('--tasks', default='gsm8k')  # generative: loglikelihood tasks (lambada) cannot run on chat completions
    ap.add_argument('--limit', type=int, default=10)
    a = ap.parse_args()

    token = os.environ.get('EVAL_GATEWAY_TOKEN', '')
    os.environ.setdefault('OPENAI_API_KEY', token or 'none')
    try:
        import lm_eval
        import lm_eval.tasks  # not auto-imported by the package; TaskManager lives here
        from lm_eval.models.openai_completions import OpenAIChatCompletion
    except Exception as e:  # missing package is a named provider failure, not a score
        sys.stderr.write(f'lm_eval unavailable in this image: {e}\n')
        return 3
    try:
        # lm-eval 0.4.13: the chat backend class is OpenAIChatCompletion(base_url=..., **model kwargs);
        # evaluate() takes task_dict (a list of task names) — the task_manager/task_list shape from
        # older docs no longer exists. Verified against the installed signature, not remembered.
        lm = OpenAIChatCompletion(
            model=a.model,
            base_url=f"{a.base_url.rstrip('/')}/v1/chat/completions",
            max_gen_toks=64,
            batch_size=1,
        )
        # 0.4.13: evaluate() wants the TaskDict from TaskManager.load_task_or_group(...),
        # not a bare task-name list ('list' object has no attribute 'items' — smoked live).
        task_manager = lm_eval.tasks.TaskManager()
        task_dict = task_manager.load_task_or_group(a.tasks.split(','))
        # stdout quarantined: lm_eval prints its results table there, and the
        # ExecBenchmarkProvider parses stdout AS the JSON contract.
        import contextlib, io
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            results = lm_eval.evaluate(
                lm=lm,
                task_dict=task_dict,
                limit=a.limit or None,
                # chat-completions backends require the chat template to be applied by lm-eval
                # (0.4.13 refuses without it); a benign EOS-string warning may still print.
                apply_chat_template=True,
            )
    except Exception as e:
        sys.stderr.write(f'lm_eval run failed: {e}\n')
        return 4

    components = {}
    for task, res in (results.get('results') or {}).items():
        name, value = primary_metric(res or {})
        if value is not None:
            components[task] = round(value, 6)
    if not components:
        sys.stderr.write(f'no accuracy-style metric found in lm_eval results for tasks {a.tasks}\n')
        return 5
    score = sum(components.values()) / len(components)
    print(json.dumps({'score': round(score, 6), 'components': components}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
