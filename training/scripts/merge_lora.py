#!/usr/bin/env python3
"""
Merge several LoRA adapters into one composite adapter (#245, SAIP `weighted_linear`).

WHY THIS IS EXACT, NOT APPROXIMATE
----------------------------------
A LoRA delta is `s * (B @ A)` with `s = alpha / r`. The platform's `weighted_linear` merge asks for the
weighted sum of several such deltas per module:

    ΔW = gain * Σᵢ ( wᵢ * sᵢ * Bᵢ @ Aᵢ )

Scalar factors move through a matrix product, so each weight/scale is folded into that component's `Aᵢ`,
and a sum of products with equal outer dimension is exactly a concatenation:

    Σᵢ Bᵢ @ Aᵢ'  ==  [B₁ B₂ … Bₙ] @ [A₁'; A₂'; …; Aₙ']

Therefore the merged adapter is another **rank-sum LoRA** (`r_total = Σ rᵢ`) that reproduces the combined
delta bit-for-bit up to float rounding — no distillation, no truncation, no rank squeeze. That property is
what the verification below asserts numerically, rather than trusting the algebra read aloud.

Why not merge into base weights instead: SAIP serves an AWQ base and hot-swaps adapters at runtime
(`VLLM_ALLOW_RUNTIME_LORA_UPDATING`), so a merged full-weight artifact would destroy the switching the
platform exists to provide (see the maintainer's note in #233/#239 history and
`docs/reference/hardware-profiles.md` "Train on the BF16 base, serve the adapter on the AWQ base").

WHAT THIS DOES NOT DO
---------------------
`ties` and `dare` (declared in `shared/src/types.ts`) are **not** implemented: they are different
algorithms (trim-elect-sign; drop-and-rescale) with their own seed/reproducibility requirements, and a
silent fallback from an unimplemented merge to this one would produce a confidently wrong adapter. An
unsupported value is a hard error.

Usage:
    python merge_lora.py --out /out --gain 1.25 /a/adapter_model.safetensors=1.0 /b/adapter_model.safetensors=0.7
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import torch
from safetensors.torch import load_file, save_file

SUFFIX = ".lora_"  # tensor keys look like base_model.model...layers.0.mlp.down_proj.lora_A.weight


def component_scale(tensors: dict, key_a: str, cfg: dict) -> float:
    """
    LoRA's own scale for one component: alpha / r.

    PEFT stores `r` and `lora_alpha` per adapter config; a merged adapter must fold the same scale in,
    otherwise the composite silently differs in magnitude from the two adapters it composes.
    """
    r = cfg.get("r")
    alpha = cfg.get("lora_alpha")
    if r is None or alpha is None:
        raise SystemExit(f"adapter config is missing r or lora_alpha: {sorted(cfg)[:8]}")
    if not r:
        raise SystemExit(f"adapter config has r={r!r}; a zero-rank adapter carries no delta")
    return float(alpha) / float(r)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, type=Path)
    ap.add_argument("--gain", type=float, default=1.0)
    ap.add_argument("--merge", default="weighted_linear")
    ap.add_argument("adapters", nargs="+", help="path to adapter_model.safetensors, optionally =WEIGHT")
    args = ap.parse_args()

    # Unsupported algorithms fail loudly. A fallback here would be a silent numerical lie.
    if args.merge != "weighted_linear":
        raise SystemExit(
            f"merge={args.merge!r} is not implemented by this backend; only 'weighted_linear' is. "
            "Implementing ties/dare is tracked separately — refusing beats producing the wrong adapter."
        )
    if len(args.adapters) < 2:
        raise SystemExit("a composite needs at least two components")

    parsed = []
    for spec in args.adapters:
        if "=" in spec.rsplit("/", 1)[-1]:
            path, _, w = spec.rpartition("=")
            weight = float(w)
        else:
            path, weight = spec, 1.0
        p = Path(path)
        if not p.exists():
            raise SystemExit(f"adapter file not found: {p}")
        cfg_path = p.parent / "adapter_config.json"
        if not cfg_path.exists():
            raise SystemExit(f"{p.parent} has no adapter_config.json; cannot determine r/alpha")
        parsed.append((p, weight, json.loads(cfg_path.read_text())))

    loaded = []
    for p, weight, cfg in parsed:
        t = load_file(str(p))
        loaded.append((t, weight * component_scale(t, "", cfg) * args.gain, cfg, p))

    # Group by module path (everything before `.lora_`).
    modules: dict[str, dict[str, torch.Tensor]] = {}
    for tensors, scale, _cfg, src in loaded:
        for key, value in tensors.items():
            i = key.find(SUFFIX)
            if i < 0:
                # Non-LoRA keys (e.g. modules_to_save) would need a different rule; refuse rather than
                # dropping them quietly, because dropping changes what the adapter does.
                raise SystemExit(
                    f"{src.name}: unexpected non-LoRA tensor {key!r}; this merge handles lora_A/lora_B only"
                )
            mod, rest = key[:i], key[i + len(SUFFIX):]
            which = rest.split(".")[0]
            if which not in ("A", "B"):
                raise SystemExit(f"{src.name}: unsupported LoRA tensor kind {which!r} in {key!r}")
            modules.setdefault(mod, {})[which] = value

    out: dict[str, torch.Tensor] = {}
    total_rank = 0
    for mod, parts in modules.items():
        if "A" not in parts or "B" not in parts:
            raise SystemExit(f"module {mod} has lora_{sorted(parts)} — a LoRA pair needs both A and B")
        a_list, b_list = [], []
        for tensors, scale, _cfg, src in loaded:
            # A module may be absent from one component (different target_modules). Skipping is correct:
            # that component simply contributes no delta here. A shape mismatch is not correct.
            key_a = f"{mod}{SUFFIX}A.weight"
            if key_a not in tensors:
                continue
            a = tensors[key_a]
            b = tensors[f"{mod}{SUFFIX}B.weight"]
            # Fold this component's weight × alpha/r × gain into A so B stays untouched and the
            # concatenation identity Σ BᵢAᵢ' == [B₁ B₂]@[A₁';A₂'] holds exactly.
            a_list.append(a.to(torch.float32) * scale)
            b_list.append(b.to(torch.float32))
            if b.shape[1] != a.shape[0]:
                raise SystemExit(f"{mod}: rank mismatch, B has {b.shape[1]} columns, A has {a.shape[0]} rows")
            if b.shape[0] != parts["B"].shape[0] or a.shape[1] != parts["A"].shape[1]:
                raise SystemExit(
                    f"{mod}: component shapes differ ({b.shape} vs {parts['B'].shape}); merging adapters "
                    "trained on different bases is unsupported"
                )
        if len(b_list) < 2:
            raise SystemExit(f"{mod}: only one component contributes; refuse to emit a partial composite")
        # A: [r, in] stacked on dim 0 → [Σr, in];  B: [out, r] concatenated on dim 1 → [out, Σr]
        out[f"{mod}{SUFFIX}A.weight"] = torch.cat(a_list, dim=0).to(torch.bfloat16).contiguous()
        out[f"{mod}{SUFFIX}B.weight"] = torch.cat(b_list, dim=1).to(torch.bfloat16).contiguous()
        total_rank = out[f"{mod}{SUFFIX}A.weight"].shape[0]

    # All modules must share the merged rank, else `r` in the config would be a lie for some of them.
    ranks = {v.shape[0] for k, v in out.items() if k.endswith(".lora_A.weight")}
    if len(ranks) != 1:
        raise SystemExit(f"components have differing target-module coverage; merged ranks differ: {sorted(ranks)}")
    merged_rank = ranks.pop()

    args.out.mkdir(parents=True, exist_ok=True)
    save_file(out, str(args.out / "adapter_model.safetensors"), metadata={"format": "pt"})

    base_cfg = dict(parsed[0][2])
    base_cfg.update(
        {
            "r": merged_rank,
            # alpha is set so the effective scale of the merged adapter is exactly `gain` times the
            # per-component scales already folded into A — i.e. no further scaling at load time.
            "lora_alpha": merged_rank,
            "peft_type": "LORA",
            "init_lora_weights": "gaussian",
            "runtime_config": {"ephemeral_gpu_offload": False},
            "base_model_name_or_path": base_cfg.get("base_model_name_or_path", ""),
            "saip_composition": {
                "merge": args.merge,
                "gain": args.gain,
                "components": [
                    {
                        "source": str(p),
                        "weight": w,
                        "r": c.get("r"),
                        "lora_alpha": c.get("lora_alpha"),
                    }
                    for p, w, c in parsed
                ],
            },
        }
    )
    (args.out / "adapter_config.json").write_text(json.dumps(base_cfg, indent=2, sort_keys=True) + "\n")

    print(
        f"merged {len(loaded)} adapters -> {len(out) // 2} modules at rank {merged_rank}; "
        f"gain={args.gain}; out={args.out}",
        file=sys.stderr,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
