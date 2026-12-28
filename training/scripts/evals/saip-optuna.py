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
import os
import sys


PARAMETER_SPACE_VERSION = '2026-12-28.1'


def make_study(study_name: str, storage: str, args=None):
    import optuna
    sampler = optuna.samplers.TPESampler(seed=int(os.environ.get('SAIP_OPTUNA_SEED', '0')))
    study = optuna.create_study(
        study_name=study_name,
        storage=storage,
        direction='maximize',
        sampler=sampler,
        load_if_exists=True,
    )
    if args is not None:
        existing = study.user_attrs
        objective = getattr(args, 'objective', None) or os.environ.get('SAIP_OPTUNA_OBJECTIVE')
        parent = getattr(args, 'parent', None) or os.environ.get('SAIP_OPTUNA_PARENT')
        data_window = getattr(args, 'data_window', None) or getattr(args, 'dataset_sha', None) or os.environ.get('SAIP_OPTUNA_DATA_WINDOW')
        metadata = {
            'saip.objective': objective or existing.get('saip.objective') or 'knowledge-recall',
            'saip.space': args.space,
            'saip.search_bounds': json.dumps({k: str(v) for k, v in search_space(args.space).items()}, sort_keys=True),
            'saip.parameter_space_version': PARAMETER_SPACE_VERSION,
            'saip.sampler': 'TPESampler',
            'saip.seed': int(os.environ.get('SAIP_OPTUNA_SEED', '0')),
            'saip.parent': parent if parent is not None else existing.get('saip.parent', ''),
            'saip.data_window': data_window if data_window is not None else existing.get('saip.data_window', ''),
        }
        for key, value in metadata.items():
            study.set_user_attr(key, value)
    return study


def _set_trial_fields(study, number: int, attrs='{}', metrics='{}'):
    import optuna
    attrs_obj = json.loads(attrs or '{}')
    metrics_obj = json.loads(metrics or '{}')
    trial_id = study._storage.get_trial_id_from_study_id_trial_number(study._study_id, number)
    for key, value in attrs_obj.items():
        if value is None:
            continue
        study._storage.set_trial_user_attr(trial_id, str(key), value)
    for key, value in metrics_obj.items():
        if isinstance(value, (int, float)):
            study._storage.set_trial_user_attr(trial_id, f'numeric.{key}', float(value))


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
    study = make_study(args.study, args.storage, args)
    trial = study.ask(search_space(args.space))
    trial.set_user_attr('saip.space', args.space)
    trial.set_user_attr('saip.parameter_space_version', PARAMETER_SPACE_VERSION)
    _set_trial_fields(study, trial.number, args.attrs, '{}')
    print(json.dumps({'trial': trial.number, 'params': trial.params}))
    return 0


def cmd_tell(args) -> int:
    import optuna
    study = make_study(args.study, args.storage, args)
    if args.fail:
        state = optuna.trial.TrialState.FAIL
    elif args.prune:
        state = optuna.trial.TrialState.PRUNED
    else:
        state = None
        if args.value is None:
            sys.stderr.write('tell requires --value, --fail or --prune\n')
            return 2
    # Trial attrs/metrics must be written while the trial is still RUNNING; Optuna rejects
    # updates after the terminal state is recorded.
    _set_trial_fields(study, args.trial, args.attrs, args.metrics)
    if state is not None:
        study.tell(args.trial, state=state)
    else:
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


def cmd_status(args) -> int:
    study = make_study(args.study, args.storage, args)
    trials = study.get_trials(deepcopy=False)
    latest = max(trials, key=lambda t: t.number) if trials else None
    best = None
    try:
        best = study.best_trial
    except ValueError:
        best = None
    counts = {}
    for trial in trials:
        counts[trial.state.name] = counts.get(trial.state.name, 0) + 1
    running = [trial.number for trial in trials if trial.state.name == 'RUNNING']
    print(json.dumps({
        'best': {'trial': best.number, 'value': best.value} if best else None,
        'latest': {'trial': latest.number, 'state': latest.state.name, 'value': latest.value} if latest else None,
        'running': running,
        'counts': counts,
    }))
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument('command', choices=['ask', 'tell', 'best', 'status'])
    ap.add_argument('--study', default='saip-ml-engineer')
    ap.add_argument('--storage', default='sqlite:////data/optuna-saip.db')
    ap.add_argument('--space', choices=['full', 'warm-start'], default='full')
    ap.add_argument('--trial', type=int)
    ap.add_argument('--value', type=float)
    ap.add_argument('--fail', action='store_true')
    ap.add_argument('--prune', action='store_true')
    ap.add_argument('--attrs', default='{}')
    ap.add_argument('--metrics', default='{}')
    ap.add_argument('--objective', default=None)
    ap.add_argument('--parent', default=None)
    ap.add_argument('--dataset-sha', default=None)
    ap.add_argument('--data-window', default=None)
    a = ap.parse_args()
    if a.command == 'ask':
        return cmd_ask(a)
    if a.command == 'best':
        return cmd_best(a)
    if a.command == 'status':
        return cmd_status(a)
    if a.trial is None:
        sys.stderr.write('tell requires --trial\n')
        return 2
    return cmd_tell(a)


if __name__ == '__main__':
    sys.exit(main())
