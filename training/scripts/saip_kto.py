"""SAIP's KTO trainer with per-example loss weights.

The pinned Axolotl/TRL pair exposes only the two global class factors
(``kto_desirable_weight`` / ``kto_undesirable_weight``); TRL's KTO loss does not read a
per-example weight column. This module adds a collator that carries the dataset's ``weight``
field into the batch and a trainer that multiplies each example's KTO loss by that weight
before the batch mean.

The ``_compute_loss`` implementation below is adapted from TRL 1.17.1
(``trl/trainer/kto_trainer.py``; Copyright 2020-2026 The HuggingFace Team, Apache-2.0),
with the per-example weighting added and the weight column excluded from model kwargs.
The version is checked at import so a worker image with a different trainer cannot silently
use a loss that ignores the weights.
"""

from __future__ import annotations

import importlib.metadata
import math
import warnings

import torch
import torch.nn.functional as F
from accelerate.utils import is_peft_model
from trl.models.utils import disable_gradient_checkpointing
from trl.trainer.kto_trainer import DataCollatorForUnpairedPreference
from trl.trainer.utils import use_adapter

EXPECTED_TRL_VERSION = "1.17.1"

try:
    _TRL_VERSION = importlib.metadata.version("trl")
except importlib.metadata.PackageNotFoundError:  # pragma: no cover - the image always installs trl
    _TRL_VERSION = "not installed"

if _TRL_VERSION != EXPECTED_TRL_VERSION:
    raise RuntimeError(
        "SaipKTOTrainer requires TRL "
        f"{EXPECTED_TRL_VERSION} (the version whose KTO loss it extends); found {_TRL_VERSION}. "
        "Rebuild the worker image from training/Dockerfile.worker instead of training unweighted."
    )

from axolotl.core.trainers.trl import AxolotlKTOTrainer  # noqa: E402


def weighted_kto_losses(
    chosen_losses: torch.Tensor,
    rejected_losses: torch.Tensor,
    weights: torch.Tensor,
    chosen_idx: torch.Tensor,
    rejected_idx: torch.Tensor,
    desirable_weight: float,
    undesirable_weight: float,
) -> torch.Tensor:
    """Apply each row's weight to its KTO loss, then concatenate the two classes.

    ``chosen_losses`` and ``rejected_losses`` are in the same order as ``chosen_idx`` and
    ``rejected_idx``. The global class factors still apply after the row weight; the caller's
    ``nanmean`` is therefore a mean of ``class_factor * row_weight * base_loss`` per example.
    """
    chosen = desirable_weight * chosen_losses * weights.index_select(0, chosen_idx)
    rejected = undesirable_weight * rejected_losses * weights.index_select(0, rejected_idx)
    return torch.cat((chosen, rejected), 0)


class SaipWeightedKTODataCollator(DataCollatorForUnpairedPreference):
    """TRL's unpaired preference collator plus the per-example KTO weight."""

    def torch_call(self, examples: list[dict]) -> dict:
        output = super().torch_call(examples)
        weights: list[float] = []
        for example in examples:
            if "weight" not in example or example["weight"] is None:
                raise ValueError(
                    "KTO row has no weight; refusing to silently train it unweighted. "
                    "Re-export the dataset with the current weighted_kto strategy."
                )
            raw = example["weight"]
            try:
                weight = float(raw)
            except (TypeError, ValueError) as exc:
                raise ValueError(f"KTO row has non-numeric weight {raw!r}") from exc
            if not math.isfinite(weight) or weight < 0:
                raise ValueError(f"KTO row has invalid weight {raw!r}; expected a finite value >= 0")
            weights.append(weight)
        output["weight"] = torch.tensor(weights, dtype=torch.float32)
        return output


class SaipKTOTrainer(AxolotlKTOTrainer):
    """Axolotl's KTO trainer that reads ``weight`` from every batch and applies it per example."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        collator = getattr(self, "data_collator", None)
        if isinstance(collator, SaipWeightedKTODataCollator):
            return
        if not isinstance(collator, DataCollatorForUnpairedPreference):
            raise RuntimeError(
                "SaipKTOTrainer requires TRL's DataCollatorForUnpairedPreference for weighted "
                f"KTO, found {type(collator).__name__}; refusing to train without per-example weights"
            )
        weighted = SaipWeightedKTODataCollator(
            pad_token_id=collator.pad_token_id,
            max_length=collator.max_length,
            pad_to_multiple_of=collator.pad_to_multiple_of,
        )
        self.data_collator = weighted
        if getattr(self, "train_data_collator", None) is collator:
            self.train_data_collator = weighted
        if getattr(self, "eval_data_collator", None) in (collator, None):
            self.eval_data_collator = weighted

    def _compute_kl_logps(self, model, batch):
        """TRL's KL-input pass with SAIP's per-example ``weight`` column excluded.

        TRL 1.17.1's own ``_compute_kl_logps`` knows every non-model key except ``weight`` (that
        column is SAIP's, not TRL's). With ``remove_unused_columns: false`` the extra tensor reaches
        the model and Qwen3.5's linear-attention path forwards it to ``causal_conv1d_fn``, where it
        collides with the kernel's positional ``weight`` argument. Filtering here keeps the KL pass
        aligned with the main forward in ``_compute_loss``.
        """
        KL_logps = None
        if self.calculate_KL:
            _non_model_keys = {
                "input_ids",
                "attention_mask",
                "completion_mask",
                "KL_completion_mask",
                "KL_token_type_ids",
                "KL_mm_token_type_ids",
                "label",
                "weight",
                "ref_logps",
                "ref_KL_logps",
            }
            KL_model_kwargs = {k: v for k, v in batch.items() if k not in _non_model_keys}
            KL_model_kwargs["input_ids"] = KL_model_kwargs.pop("KL_input_ids")
            KL_model_kwargs["attention_mask"] = KL_model_kwargs.pop("KL_attention_mask")
            KL_model_kwargs["use_cache"] = False
            # KL sequences have different widths from the main completion after flush_left; override token-type
            # tensors with the KL-specific ones the collator built for exactly this purpose.
            if "KL_token_type_ids" in batch:
                KL_model_kwargs["token_type_ids"] = batch["KL_token_type_ids"]
            if "KL_mm_token_type_ids" in batch:
                KL_model_kwargs["mm_token_type_ids"] = batch["KL_mm_token_type_ids"]

            KL_labels = batch["KL_input_ids"].masked_fill(batch["KL_completion_mask"] == 0, -100)
            with torch.no_grad():
                KL_per_token_logps = model(**KL_model_kwargs, labels=KL_labels, fused_lm_head=True).log_probs
            # Prompt-learning PEFT prepends virtual tokens to the outputs; keep the positions of the real tokens
            KL_logps = KL_per_token_logps[:, -(KL_labels.size(1) - 1) :].sum(-1)
        return KL_logps

    def _compute_loss(self, model, inputs, return_outputs):
        """Compute the weighted KTO loss and other metrics for the given batch of inputs."""
        mode = "train" if self.model.training else "eval"
        batch = {k: (v.to(self.accelerator.device) if isinstance(v, torch.Tensor) else v) for k, v in inputs.items()}
        row_weights = batch.get("weight")
        if row_weights is None:
            raise ValueError(
                "KTO batch has no per-example weight column; refusing to silently train unweighted"
            )
        row_weights = row_weights.to(device=self.accelerator.device, dtype=torch.float32)
        if row_weights.numel() != len(batch["label"]):
            raise ValueError(
                "KTO batch has a different number of per-example weights and labels: "
                f"{row_weights.numel()} vs {len(batch['label'])}"
            )

        labels = batch["label"]
        num_chosen = labels.sum().to(self.accelerator.device)
        num_rejected = (len(labels) - num_chosen).to(self.accelerator.device)

        KL_logps = self._compute_kl_logps(model, batch)

        _non_model_keys = {
            "completion_mask",
            "KL_input_ids",
            "KL_attention_mask",
            "KL_completion_mask",
            "KL_token_type_ids",
            "KL_mm_token_type_ids",
            "label",
            "weight",
            "ref_logps",
            "ref_KL_logps",
        }
        model_kwargs = {k: v for k, v in batch.items() if k not in _non_model_keys}
        model_kwargs["use_cache"] = False
        if self.aux_loss_enabled:
            model_kwargs["output_router_logits"] = True
        completion_labels = batch["input_ids"].masked_fill(batch["completion_mask"] == 0, -100)
        outputs = model(**model_kwargs, labels=completion_labels, fused_lm_head=True)
        # Prompt-learning PEFT prepends virtual tokens to the outputs; keep the positions of the real tokens
        seq_len = batch["input_ids"].size(1) - 1
        per_token_logps = outputs.log_probs[:, -seq_len:]
        completion_logps = per_token_logps.sum(-1)

        if completion_logps.shape[0] != len(batch["label"]):
            raise ValueError(
                "There is a mismatch between the number of examples in this batch and the number of "
                "examples for which an output sequence was predicted."
            )

        device = per_token_logps.device
        bool_labels = torch.as_tensor(batch["label"], dtype=torch.bool, device=device)
        chosen_idx = torch.nonzero(bool_labels, as_tuple=False).view(-1)
        rejected_idx = torch.nonzero(~bool_labels, as_tuple=False).view(-1)

        chosen_logps = completion_logps.index_select(0, chosen_idx)
        rejected_logps = completion_logps.index_select(0, rejected_idx)

        if self.precompute_ref_logps:
            ref_chosen_logps = batch["ref_logps"].index_select(0, chosen_idx)
            ref_rejected_logps = batch["ref_logps"].index_select(0, rejected_idx)
            if self.calculate_KL:
                ref_KL_logps = batch["ref_KL_logps"]
            else:
                ref_KL_logps = None
        else:
            ref_model_kwargs = {k: v for k, v in model_kwargs.items() if k != "output_router_logits"}
            with torch.no_grad(), disable_gradient_checkpointing(self.model, self.args.gradient_checkpointing_kwargs):
                if is_peft_model(self.model) and self.ref_model is None:
                    ref_model_unwrapped = self.accelerator.unwrap_model(self.model)
                    with use_adapter(
                        ref_model_unwrapped, adapter_name="ref" if "ref" in ref_model_unwrapped.peft_config else None
                    ):
                        ref_KL_logps = self._compute_kl_logps(self.model, batch)
                        ref_outputs = self.model(**ref_model_kwargs, labels=completion_labels, fused_lm_head=True)
                else:
                    ref_KL_logps = self._compute_kl_logps(self.ref_model, batch)
                    ref_outputs = self.ref_model(**ref_model_kwargs, labels=completion_labels, fused_lm_head=True)
            ref_per_token_logps = ref_outputs.log_probs[:, -seq_len:]
            ref_completion_logps = ref_per_token_logps.sum(-1)
            ref_chosen_logps = ref_completion_logps.index_select(0, chosen_idx)
            ref_rejected_logps = ref_completion_logps.index_select(0, rejected_idx)

        if self.calculate_KL:
            kl = (KL_logps - ref_KL_logps).mean().detach()
            kl = self.accelerator.gather_for_metrics(kl).mean().clamp(min=0)
        else:
            kl = torch.zeros(1).to(chosen_logps.device)
        # Chosen losses
        if chosen_logps.shape[0] != 0 or ref_chosen_logps.shape[0] != 0:
            chosen_logratios = chosen_logps - ref_chosen_logps

            if self.loss_type == "kto":
                # Eqn (7) of the KTO paper (https://huggingface.co/papers/2402.01306)
                chosen_losses = 1 - F.sigmoid(self.beta * (chosen_logratios - kl))
            elif self.loss_type == "apo_zero_unpaired":
                # Unpaired variant of Eqn (7) of the APO paper (https://huggingface.co/papers/2408.06266)
                # Use this loss when you believe the chosen outputs are better than your model's default output
                chosen_losses = 1 - F.sigmoid(self.beta * chosen_logratios)

            chosen_rewards = self.beta * chosen_logratios.detach()

        else:
            # lists can't be empty -- if they are, then accelerate.gather will hang
            chosen_losses = torch.Tensor([]).to(self.accelerator.device)
            chosen_rewards = torch.Tensor([]).to(self.accelerator.device)
        # Rejected losses
        if rejected_logps.shape[0] != 0 or ref_rejected_logps.shape[0] != 0:
            rejected_logratios = rejected_logps - ref_rejected_logps

            if self.loss_type == "kto":
                rejected_losses = 1 - F.sigmoid(self.beta * (kl - rejected_logratios))
            elif self.loss_type == "apo_zero_unpaired":
                rejected_losses = F.sigmoid(self.beta * rejected_logratios)

            rejected_rewards = self.beta * rejected_logratios.detach()
        else:
            # lists can't be empty -- if they are, then accelerate.gather will hang
            rejected_losses = torch.Tensor([]).to(self.accelerator.device)
            rejected_rewards = torch.Tensor([]).to(self.accelerator.device)
        losses = weighted_kto_losses(
            chosen_losses,
            rejected_losses,
            row_weights,
            chosen_idx,
            rejected_idx,
            self.desirable_weight,
            self.undesirable_weight,
        )

        self._metrics[mode]["kl"].append(kl.item())

        # Entropy
        per_token_entropy = outputs.entropy[:, -seq_len:].detach()
        mask = batch["completion_mask"][:, 1:]
        entropy_sum = (per_token_entropy * mask).sum()
        total_tokens = mask.sum()

        # Gather counts across ranks and weight-average
        entropy_sum = self.accelerator.gather_for_metrics(entropy_sum).sum()
        total_tokens = self.accelerator.gather_for_metrics(total_tokens).sum()
        entropy = (entropy_sum / total_tokens).item() if total_tokens > 0 else 0.0
        self._metrics[mode]["entropy"].append(entropy)

        # Number of tokens
        if mode == "train":
            num_tokens_in_batch = self.accelerator.gather_for_metrics(batch["attention_mask"].sum()).sum().item()
            self._total_train_tokens += num_tokens_in_batch // self._tp_size
        self._metrics[mode]["num_tokens"] = [self._total_train_tokens]

        # Average logits for chosen and rejected completions
        shift_completion_mask = batch["completion_mask"][:, 1:]
        mean_logits = outputs.mean_logits[:, -seq_len:]
        chosen_mean_logits = mean_logits.index_select(0, chosen_idx)
        rejected_mean_logits = mean_logits.index_select(0, rejected_idx)
        chosen_mask = shift_completion_mask.index_select(0, chosen_idx)
        rejected_mask = shift_completion_mask.index_select(0, rejected_idx)
        total_chosen_logits = chosen_mean_logits[chosen_mask.bool()].sum()
        total_chosen_tokens = chosen_mask.sum()
        total_rejected_logits = rejected_mean_logits[rejected_mask.bool()].sum()
        total_rejected_tokens = rejected_mask.sum()
        total_chosen_logits = self.accelerator.gather_for_metrics(total_chosen_logits).sum().item()
        total_chosen_tokens = self.accelerator.gather_for_metrics(total_chosen_tokens).sum().item()
        total_rejected_logits = self.accelerator.gather_for_metrics(total_rejected_logits).sum().item()
        total_rejected_tokens = self.accelerator.gather_for_metrics(total_rejected_tokens).sum().item()
        if total_chosen_tokens > 0:
            self._metrics[mode]["logits/chosen"].append(total_chosen_logits / total_chosen_tokens)
        if total_rejected_tokens > 0:
            self._metrics[mode]["logits/rejected"].append(total_rejected_logits / total_rejected_tokens)

        all_num_chosen = self.accelerator.gather_for_metrics(num_chosen).sum().item()
        all_num_rejected = self.accelerator.gather_for_metrics(num_rejected).sum().item()

        if all_num_chosen > 0:
            self._metrics[mode]["rewards/chosen"].append(
                self.accelerator.gather_for_metrics(chosen_rewards.nansum()).nansum().item() / all_num_chosen
            )
            self._metrics[mode]["logps/chosen"].append(
                self.accelerator.gather_for_metrics(chosen_logps.nansum()).nansum().item() / all_num_chosen
            )

        if all_num_rejected > 0:
            self._metrics[mode]["rewards/rejected"].append(
                self.accelerator.gather_for_metrics(rejected_rewards.nansum()).nansum().item() / all_num_rejected
            )
            self._metrics[mode]["logps/rejected"].append(
                self.accelerator.gather_for_metrics(rejected_logps.nansum()).nansum().item() / all_num_rejected
            )

        if all_num_chosen > 0 and all_num_rejected > 0:
            self._metrics[mode]["rewards/margins"].append(
                self._metrics[mode]["rewards/chosen"][-1] - self._metrics[mode]["rewards/rejected"][-1]
            )

        loss = losses.nanmean()
        if self.aux_loss_enabled:
            aux_loss = outputs.aux_loss
            loss = loss + self.router_aux_loss_coef * aux_loss
            self._metrics[mode]["aux_loss"].append(self.accelerator.gather_for_metrics(aux_loss).mean().item())

        if return_outputs:
            warnings.warn(
                "`return_outputs=True`, and the logits it passes to `compute_metrics`, are deprecated and will be removed "
                "in v2.0.0. The fused LM head does not build the logits, so they are recomputed with an extra forward pass.",
                FutureWarning,
                stacklevel=2,
            )
            with torch.no_grad():
                outputs = model(**model_kwargs)
        return (loss, outputs) if return_outputs else loss
