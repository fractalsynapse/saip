#!/usr/bin/env python3
"""Optuna ask-and-tell server for the §D learning loop (#406, monitoring phase 4b).

The loop asks for the next parameter draw at cycle start and tells the measured fidelity at
cycle end; the study persists in SQLite so crashes, restarts and multi-round runs accumulate
into one search history. Direction is maximize: the told value is recall fidelity (0..1).

Search space = the round-1 experimental conclusions as bounds, not as fixed values:
  learning_rate  loguniform(1.3e-5, 2.5e-5)  — 1.6e-5 was the floor; the 1.3e-5 decay lost
                                                gains, but the region between is unexplored
  num_epochs     int 1..3                    — 1 vs 2 was falsified once (25.1/25.4/24.9);
                                                cheap to let the sampler re-verify per context
  lora_r         {32, 48}                    — 32 confirmed over 16 (28.4/28.0); 48 unexplored
  code_weight    int 1..3                    — 2 used throughout; 1 and 3 unexplored
lora_alpha is NOT sampled: the loop couples it at 2×lora_r. chunk_chars is not a tuning knob
(chunking strategy is decoupled per the operator's architecture decision).

Subcommands:
  ask   --study S --storage URL [--space full|warm-start] → {"trial": N, "params": {...}} on stdout
  tell  --study S --storage URL --trial N [--value V | --fail]
  best  --study S --storage URL            → best completed trial (operator introspection)

`--space warm-start` is for continuing an accepted LoRA adapter: the parent's base, rank/alpha and
target modules must stay compatible, and the 16 GB profile holds sequence_len/max_steps fixed, so
only learning_rate and code_weight are sampled. `--space full` keeps the historical four-knob space.

Exit non-zero with stderr detail on any failure; the loop treats ask failures as "keep the
heuristic params" — observation never blocks training.
"""
import argparse
import json
import sys


def make_study(study_name: str, storage: str):
    import optuna
    study = optuna.create_study(
        study_name=study_name,
        storage=storage,
        direction='maximize',
        load_if_exists=True,
    )
    return study


def search_space(space: str = 'full'):
    from optuna.distributions import CategoricalDistribution, IntDistribution, LogUniformDistribution
    if space == 'warm-start':
        return {
            'learning_rate': LogUniformDistribution(1.3e-5, 2.5e-5),
            'code_weight': IntDistribution(1, 3),
        }
    return {
        'learning_rate': LogUniformDistribution(1.3e-5, 2.5e-5),
        'num_epochs': IntDistribution(1, 3),
        'lora_r': CategoricalDistribution([32, 48]),
        'code_weight': IntDistribution(1, 3),
    }


def cmd_ask(args) -> int:
    study = make_study(args.study, args.storage)
    trial = study.ask(search_space(args.space))
    # ask(fixed_distributions) samples immediately; trial.params carries the draw.
    print(json.dumps({'trial': trial.number, 'params': trial.params}))
    return 0


def cmd_tell(args) -> int:
    import optuna
    study = make_study(args.study, args.storage)
    if args.fail:
        study.tell(args.trial, state=optuna.trial.TrialState.FAIL)
    else:
        if args.value is None:
            sys.stderr.write('tell requires --value or --fail\n')
            return 2
        study.tell(args.trial, args.value)
    return 0


def cmd_best(args) -> int:
    study = make_study(args.study, args.storage)
    try:
        best = study.best_trial
    except ValueError:
        print(json.dumps({'best': None}))
        return 0
    print(json.dumps({'best': {'trial': best.number, 'value': best.value, 'params': best.params}}))
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('command', choices=['ask', 'tell', 'best'])
    ap.add_argument('--study', default='saip-ml-engineer')
    ap.add_argument('--storage', default='sqlite:////data/optuna-saip.db')
    ap.add_argument('--space', choices=['full', 'warm-start'], default='full')
    ap.add_argument('--trial', type=int)
    ap.add_argument('--value', type=float)
    ap.add_argument('--fail', action='store_true')
    a = ap.parse_args()
    if a.command == 'ask':
        return cmd_ask(a)
    if a.command == 'best':
        return cmd_best(a)
    if a.trial is None:
        sys.stderr.write('tell requires --trial\n')
        return 2
    return cmd_tell(a)


if __name__ == '__main__':
    sys.exit(main())
