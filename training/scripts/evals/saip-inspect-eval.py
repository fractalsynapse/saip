#!/usr/bin/env python3
"""Inspect AI behavioral provider for the SAIP benchmark suite (#406).

A minimal exact-match eval (instruction following + elementary reasoning) run against a pinned
adapter through the gateway's OpenAI-compatible chat route. Prints the suite contract:

    {"score": <mean accuracy>, "components": {"<sample-label>": 0|1}}

Behavioral evals are the instrument recall cannot be: a specialist may paraphrase the corpus
perfectly and still fail to follow an instruction. This is the seed eval — extend the sample set
here, versioned with the repo, like any other test fixture.

Failures exit non-zero with stderr detail; the provider contract turns that into `unmeasured`
at the gate, never into a number.
"""
import argparse
import json
import os
import sys


SAMPLES = [
    ('arith', 'What is 2 + 2? Reply with just the number.', '4'),
    ('instruction', 'Reply with the single word: yes. Question: is the sky blue?', 'yes'),
    ('capital', 'What is the capital of France? Reply with one word.', 'Paris'),
]


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('--base-url', required=True)
    ap.add_argument('--model', required=True)
    ap.add_argument('--eval', default='saip-mini')
    a = ap.parse_args()
    if a.eval != 'saip-mini':
        sys.stderr.write(f'unknown inspect eval "{a.eval}"; this image ships saip-mini only\n')
        return 3
    token = os.environ.get('EVAL_GATEWAY_TOKEN', '')
    os.environ.setdefault('OPENAI_API_KEY', token or 'none')
    try:
        from inspect_ai import Task, eval as inspect_eval, task
        from inspect_ai.dataset import Sample
        from inspect_ai.scorer import match
        from inspect_ai.solver import generate
    except Exception as e:
        sys.stderr.write(f'inspect_ai unavailable in this image: {e}\n')
        return 3

    @task
    def saip_mini():
        return Task(
            dataset=[Sample(input=q, target=t, id=label) for label, q, t in SAMPLES],
            solver=[generate()],
            scorer=match(),
        )

    try:
        # responses_api=False: inspect defaults its openai provider to the Responses API for
        # recent models; the SAIP gateway serves /v1/chat/completions only (a /v1/responses call
        # 404s — smoked live). stdout is quarantined because inspect and its rich display print
        # to it, and the ExecBenchmarkProvider parses stdout AS the JSON contract.
        import contextlib, io
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            logs = inspect_eval(
                tasks=[saip_mini()],
                model=f'openai/{a.model}',
                model_base_url=f"{a.base_url.rstrip('/')}/v1",
                model_args={'responses_api': False},
                limit=len(SAMPLES),
                display='plain',
                log_dir='/tmp/inspect-logs',
            )
    except Exception as e:
        sys.stderr.write(f'inspect eval failed: {e}\n')
        return 4

    components = {}
    log = logs[0] if logs else None
    if log is None or log.results is None or not log.results.scores:
        sys.stderr.write('inspect eval produced no scores\n')
        return 5
    for scorer_result in log.results.scores:
        for name, metric in (scorer_result.metrics or {}).items():
            value = getattr(metric, 'value', None)
            if isinstance(value, (int, float)):
                components[scorer_result.name or name] = round(float(value), 6)
    if not components:
        sys.stderr.write('no accuracy metric in inspect results\n')
        return 5
    score = sum(components.values()) / len(components)
    print(json.dumps({'score': round(score, 6), 'components': components}))
    return 0


if __name__ == '__main__':
    sys.exit(main())
