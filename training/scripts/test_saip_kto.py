"""CPU fixture for SAIP's weighted KTO trainer helper (#422).

Run inside the worker image (it needs torch/TRL):

    python -m unittest training/scripts/test_saip_kto.py

with the worker image's PYTHONPATH pointing at the directory containing saip_kto.py.
"""

import unittest
from collections import defaultdict

import torch

import saip_kto


class WeightedKTOLossesTest(unittest.TestCase):
    def test_weights_follow_chosen_and_rejected_indices_before_global_factors(self):
        # labels [True, False, True, False] -> chosen_idx [0, 2], rejected_idx [1, 3]
        weights = torch.tensor([0.2, 0.6, 1.0, 0.4])
        losses = saip_kto.weighted_kto_losses(
            torch.tensor([0.1, 0.2]),
            torch.tensor([0.3, 0.4]),
            weights,
            torch.tensor([0, 2]),
            torch.tensor([1, 3]),
            desirable_weight=1.0,
            undesirable_weight=1.5,
        )
        self.assertTrue(torch.allclose(losses, torch.tensor([0.02, 0.20, 0.27, 0.24])))
        self.assertTrue(torch.allclose(losses.nanmean(), torch.tensor(0.1825)))

    def test_collator_carries_row_weights(self):
        collator = saip_kto.SaipWeightedKTODataCollator(pad_token_id=0)
        batch = collator(
            [
                {"prompt_ids": [1, 2], "completion_ids": [3], "label": True, "weight": 0.5},
                {"prompt_ids": [4], "completion_ids": [5, 6], "label": False, "weight": 0.2},
                {"prompt_ids": [7], "completion_ids": [8], "label": True, "weight": 1.0},
            ]
        )
        self.assertTrue(torch.allclose(batch["weight"], torch.tensor([0.5, 0.2, 1.0])))
        self.assertEqual(batch["label"].tolist(), [True, False, True])

    def test_collator_rejects_a_row_without_a_weight(self):
        collator = saip_kto.SaipWeightedKTODataCollator(pad_token_id=0)
        with self.assertRaises(ValueError):
            collator(
                [
                    {"prompt_ids": [1], "completion_ids": [2], "label": True},
                ]
            )

    def test_collator_rejects_invalid_weights(self):
        collator = saip_kto.SaipWeightedKTODataCollator(pad_token_id=0)
        with self.assertRaises(ValueError):
            collator(
                [
                    {"prompt_ids": [1], "completion_ids": [2], "label": True, "weight": -0.1},
                ]
            )


class _Outputs:
    def __init__(self, batch: int, tokens: int):
        self.log_probs = torch.zeros(batch, tokens)
        self.entropy = torch.zeros(batch, tokens)
        self.mean_logits = torch.zeros(batch, tokens)


class _FakeModel:
    training = True

    def __call__(self, **kwargs):
        batch, tokens = kwargs["input_ids"].shape
        return _Outputs(batch, tokens)


class _FakeAccelerator:
    device = torch.device("cpu")

    def gather_for_metrics(self, value):
        return value

    def unwrap_model(self, model):
        return model


class ComputeLossTest(unittest.TestCase):
    def _trainer(self, desirable_weight=1.0, undesirable_weight=1.5):
        trainer = saip_kto.SaipKTOTrainer.__new__(saip_kto.SaipKTOTrainer)
        trainer.model = _FakeModel()
        trainer.accelerator = _FakeAccelerator()
        trainer.args = object()
        trainer.precompute_ref_logps = True
        trainer.calculate_KL = False
        trainer.loss_type = "kto"
        trainer.beta = 0.1
        trainer.desirable_weight = desirable_weight
        trainer.undesirable_weight = undesirable_weight
        trainer.aux_loss_enabled = False
        trainer._metrics = {"train": defaultdict(list), "eval": defaultdict(list)}
        trainer._total_train_tokens = 0
        trainer._tp_size = 1
        trainer._compute_kl_logps = lambda model, batch: torch.zeros(1)
        return trainer

    def test_kl_pass_excludes_per_example_weight(self):
        trainer = saip_kto.SaipKTOTrainer.__new__(saip_kto.SaipKTOTrainer)
        trainer.calculate_KL = True
        seen = {}

        class Model:
            def __call__(self, **kwargs):
                seen.update(kwargs)
                batch, tokens = kwargs["input_ids"].shape
                return _Outputs(batch, tokens)

        batch = {
            "KL_input_ids": torch.tensor([[1, 2, 3], [4, 5, 6]]),
            "KL_attention_mask": torch.ones(2, 3, dtype=torch.long),
            "KL_completion_mask": torch.tensor([[0, 1, 1], [0, 1, 1]]),
            "weight": torch.tensor([0.5, 1.0]),
            "label": torch.tensor([True, False]),
        }
        out = trainer._compute_kl_logps(Model(), batch)
        self.assertNotIn("weight", seen)
        self.assertEqual(out.shape, (2,))

    def test_compute_loss_multiplies_each_row_loss_before_the_batch_mean(self):
        labels = torch.tensor([True, False, True, False])
        weights = torch.tensor([0.2, 0.6, 1.0, 0.4])
        batch = {
            "input_ids": torch.tensor([[1, 2, 3, 4]] * 4),
            "attention_mask": torch.ones(4, 4, dtype=torch.long),
            "completion_mask": torch.tensor([[0, 0, 1, 1]] * 4),
            "label": labels,
            "weight": weights,
            "ref_logps": torch.zeros(4),
        }
        trainer = self._trainer()
        loss = trainer._compute_loss(trainer.model, batch, return_outputs=False)
        # All log-ratios are 0, so each base KTO loss is 0.5. Class factors are 1.0 / 1.5:
        # chosen: 0.5 * [0.2, 1.0] = [0.10, 0.50]; rejected: 1.5 * 0.5 * [0.6, 0.4] = [0.45, 0.30].
        self.assertTrue(torch.allclose(loss, torch.tensor(0.3375)))

    def test_global_class_factor_still_multiplies_the_row_weight(self):
        labels = torch.tensor([True, False, True, False])
        weights = torch.tensor([0.2, 0.6, 1.0, 0.4])
        batch = {
            "input_ids": torch.tensor([[1, 2, 3, 4]] * 4),
            "attention_mask": torch.ones(4, 4, dtype=torch.long),
            "completion_mask": torch.tensor([[0, 0, 1, 1]] * 4),
            "label": labels,
            "weight": weights,
            "ref_logps": torch.zeros(4),
        }
        trainer = self._trainer(desirable_weight=2.0, undesirable_weight=1.5)
        loss = trainer._compute_loss(trainer.model, batch, return_outputs=False)
        # chosen: 2.0 * 0.5 * [0.2, 1.0] = [0.20, 1.00]; rejected: 0.45, 0.30.
        self.assertTrue(torch.allclose(loss, torch.tensor(0.4875)))

    def test_missing_weight_batch_is_rejected(self):
        batch = {
            "input_ids": torch.tensor([[1, 2, 3, 4]] * 2),
            "attention_mask": torch.ones(2, 4, dtype=torch.long),
            "completion_mask": torch.tensor([[0, 0, 1, 1]] * 2),
            "label": torch.tensor([True, False]),
            "ref_logps": torch.zeros(2),
        }
        trainer = self._trainer()
        with self.assertRaises(ValueError):
            trainer._compute_loss(trainer.model, batch, return_outputs=False)


if __name__ == "__main__":
    unittest.main()
