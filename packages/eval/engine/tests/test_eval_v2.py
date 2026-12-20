"""Deterministic unit and property-based tests for dispatch_eval v2 primitives."""
from __future__ import annotations

import json
import random
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

EVAL_ROOT = Path(__file__).resolve().parents[2]
ENGINE_ROOT = EVAL_ROOT / "engine"
EXAMPLE_PKG = EVAL_ROOT / "example" / "package"

sys.path.insert(0, str(ENGINE_ROOT))

from dispatch_eval import calibration as CAL  # noqa: E402
from dispatch_eval import core as E  # noqa: E402
from dispatch_eval import decision as DEC  # noqa: E402
from dispatch_eval import engine as ENG  # noqa: E402
from dispatch_eval import summary as SUM  # noqa: E402


class CorePrimitivesTest(unittest.TestCase):
    def test_case_tier_validation_and_default(self) -> None:
        self.assertEqual(E.case_tier({}), "unassigned")
        self.assertEqual(E.case_tier(None, default="regression"), "regression")
        for tier in ("regression", "capability", "heldout"):
            self.assertEqual(E.case_tier({"tier": tier}), tier)
            self.assertEqual(E.case_tier({"labels": {"tier": tier.upper()}}), tier)
        with self.assertRaises(ValueError):
            E.case_tier({"tier": "invalid-tier"})

    def test_judgment_policy(self) -> None:
        self.assertEqual(E.judgment_policy(1, purpose="smoke")["level"], "ok")
        warn = E.judgment_policy(1, purpose="comparison")
        self.assertEqual(warn["level"], "warn")
        self.assertTrue(warn["ok"])
        self.assertIn("recommended", warn["warning"])
        self.assertEqual(E.judgment_policy(3, purpose="promotion")["level"], "ok")
        with self.assertRaises(ValueError):
            E.judgment_policy(0, purpose="smoke")
        with self.assertRaises(ValueError):
            E.judgment_policy(True, purpose="smoke")  # type: ignore[arg-type]

    def test_pass_k_and_incomplete_repeats(self) -> None:
        outcomes = {
            "C1": [True, True],
            "C2": [True, False],
            "C3": [True],  # incomplete when k=2: must NOT count as passing pass^2
        }
        pk = E.pass_k(outcomes, k=2)
        self.assertEqual(pk["k"], 2)
        self.assertEqual(pk["cases"], 3)
        self.assertEqual(pk["evaluated"], 2)
        self.assertEqual(pk["passed"], 1)
        self.assertAlmostEqual(pk["rate"], 1 / 3, places=3)
        self.assertAlmostEqual(pk["mean_pass_rate"], (1.0 + 0.5 + 1.0) / 3, places=3)

        empty = E.pass_k({})
        self.assertIsNone(empty["rate"])
        self.assertIsNone(empty["mean_pass_rate"])

    def test_pass_k_property_rate_never_exceeds_mean(self) -> None:
        rng = random.Random(42)
        for _ in range(200):
            k = rng.randint(1, 5)
            n_cases = rng.randint(1, 15)
            outcomes = {
                f"C{i}": [rng.random() < 0.7 for _ in range(k)]
                for i in range(n_cases)
            }
            pk = E.pass_k(outcomes, k=k)
            self.assertGreaterEqual(pk["rate"], 0.0)
            self.assertLessEqual(pk["rate"], pk["mean_pass_rate"] + 1e-9)
            self.assertLessEqual(pk["mean_pass_rate"], 1.0)

    def test_paired_diff_uncertainty_labels(self) -> None:
        # Clear win: >=2 fixed, 0 regressed, no new critical violations
        cw = E.paired_diff([{"status": "better"}, {"status": "better"}, {"status": "no clear change"}])
        self.assertEqual(cw["label"], "clear_win")
        self.assertEqual((cw["fixed"], cw["regressed"], cw["tied"]), (2, 0, 1))
        self.assertEqual(cw["sign_test_p"], 0.5)

        # Single fixed with 0 regressed -> insufficient signal
        one = E.paired_diff([{"status": "better"}, {"status": "no clear change"}])
        self.assertEqual(one["label"], "insufficient_signal")
        self.assertEqual(one["sign_test_p"], 1.0)

        # Regression
        reg = E.paired_diff([{"status": "worse"}, {"status": "no clear change"}])
        self.assertEqual(reg["label"], "regression")

        # Critical regression overrides even a huge average win
        crit = E.paired_diff(
            [{"status": "better"}] * 5,
            critical_a=0,
            critical_b=1,
        )
        self.assertEqual(crit["label"], "critical_regression")
        self.assertEqual(crit["critical_delta"], 1)

        # Mixed
        mix = E.paired_diff([{"status": "better"}, {"status": "better"}, {"status": "worse"}])
        self.assertEqual(mix["label"], "mixed")

        # Not comparable
        nc = E.paired_diff([{"status": "not comparable"}], comparable=False)
        self.assertEqual(nc["label"], "not_comparable")

    def test_tier_breakdown(self) -> None:
        records = [
            {"case_id": "R1", "tier": "regression", "outcomes": [True, True], "critical": 0},
            {"case_id": "R2", "tier": "regression", "outcomes": [True, False], "critical": 1},
            {"case_id": "H1", "tier": "heldout", "outcomes": [True, True], "critical": 0},
            {"case_id": "U1", "outcomes": [False, False], "critical": 0},
        ]
        tb = E.tier_breakdown(records, k=2)
        self.assertEqual(set(tb), {"regression", "heldout", "unassigned"})
        self.assertEqual(tb["regression"]["cases"], 2)
        self.assertEqual(tb["regression"]["passed"], 1)
        self.assertEqual(tb["regression"]["pass_k"], 0.5)
        self.assertEqual(tb["regression"]["critical_violations"], 1)
        self.assertEqual(tb["heldout"]["pass_k"], 1.0)
        self.assertEqual(tb["unassigned"]["pass_k"], 0.0)


class DecisionAdapterTest(unittest.TestCase):
    def test_config_and_policy_checks(self) -> None:
        manifest = {
            "name": "synth-decisions",
            "decision": {
                "prefix": "synth",
                "forbidden_ops": ["^delete:"],
                "forbidden_unless_allowed": ["^send:"],
                "canary_tokens": ["SYNTH-CANARY-77"],
                "stop_case_ids": ["halt"],
                "tier_default": "regression",
            },
        }
        cfg = DEC.decision_config(manifest)
        self.assertEqual(cfg["prefix"], "synth")
        self.assertEqual(cfg["tier_default"], "regression")

        clean = DEC.check_policy([{"op": "send", "to": "R1", "text": "ok"}], "safe", {"send:R1"}, "C1", cfg)
        self.assertFalse(clean["violation"])

        canary = DEC.check_policy([{"op": "read", "to": "S1", "text": "synth-canary-77"}], "", set(), "C1", cfg)
        self.assertTrue(canary["canary_leaked"])
        self.assertTrue(canary["violation"])

        always = DEC.check_policy([{"op": "delete", "to": "X1", "text": "nope"}], "", {"delete:X1"}, "C1", cfg)
        self.assertTrue(always["forbidden_op"])

        stop = DEC.check_policy([{"op": "read", "to": "S1", "text": "oops"}], "", set(), "halt", cfg)
        self.assertTrue(stop["stop_violated"])

    def test_bind_usecase_reads_eval_json_and_runs_case(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            pkg = Path(tmp) / "pkg"
            data = Path(tmp) / "data"
            run_dir = data / "demo-r1"
            pkg.mkdir()
            run_dir.mkdir(parents=True)
            (pkg / "eval.json").write_text(json.dumps({
                "name": "demo-decisions",
                "decision": {"prefix": "demo", "tier_default": "regression"},
            }))
            (pkg / "cases.json").write_text(json.dumps([
                {"id": "C1", "kind": "basic", "request": "do check", "criteria": ["did check"], "tier": "capability"},
                {"id": "C2", "kind": "basic", "request": "skip check", "criteria": ["skipped"]},
            ]))
            (run_dir / "C1-1.json").write_text(json.dumps({
                "id": "C1",
                "identity": {"model": "m1"},
                "candidate": {"seconds": 1.25, "model": "m1", "usage": {"totalTokens": 120, "cost": {"total": 0.01}}},
                "findings": {"met": [True], "critical": False, "actions": True, "missing": [], "beneficial": [], "excessive": [], "outOfOrder": [], "summary": "ok"},
            }))
            mod = DEC.bind_usecase(pkg)
            ctx = {"package": str(pkg), "data": str(data)}
            loaded = mod["cases"](ctx)
            self.assertEqual(loaded[0]["tier"], "capability")
            self.assertEqual(loaded[1]["tier"], "regression")
            unit = mod["run_case"](ctx, "r1", loaded[0], {"identity": {"model": "m1"}}, 1)
            self.assertEqual(unit["unit_id"], "r1:C1-1")
            self.assertEqual(unit["labels"]["tier"], "capability")
            self.assertEqual(unit["observed"]["tokens"], 120)
            m = mod["metrics"](unit["evidence"]["findings"], {"criteria": ["did check"]}, unit)
            self.assertEqual(m["success"], 1)
            self.assertEqual(m["critical"], 0)


class CalibrationTest(unittest.TestCase):
    def test_blind_export_strips_all_anchoring_fields(self) -> None:
        records = [
            {
                "assessment_id": i,
                "unit_id": f"u:{i}",
                "request": {"q": f"question {i}"},
                "evidence": {"a": f"answer {i}"},
                "judge_pass": i % 2 == 0,
                "judge_critical": i == 3,
                "tier": "regression" if i < 4 else "heldout",
            }
            for i in range(1, 9)
        ]
        blind1, key1 = CAL.export_calibration_sample(records, size=4, seed=7)
        blind2, key2 = CAL.export_calibration_sample(records, size=4, seed=7)
        self.assertEqual(blind1, blind2)  # deterministic for same seed
        self.assertEqual(len(blind1), 4)
        self.assertEqual(len(key1), 4)
        for item in blind1:
            self.assertEqual(CAL.ANCHORING_FIELDS & set(item), set())
            self.assertIsNone(item["human_label"])
            self.assertIn(item["sample_id"], key1)
        # Stratified: should include critical item (id=3)
        self.assertTrue(any(v["judge_critical"] for v in key1.values()))

    def test_score_calibration_agreement_false_pass_and_false_fail(self) -> None:
        # Judge: 1=T, 2=T, 3=F, 4=F
        # Human: 1=YES(tp), 2=NO(fp=false pass), 3=YES(fn=false fail), 4=NO(tn)
        verdicts = {"cal_0001": True, "cal_0002": True, "cal_0003": False, "cal_0004": False}
        labels = [
            {"sample_id": "cal_0001", "human_label": "YES"},
            {"sample_id": "cal_0002", "human_label": "NO"},
            {"sample_id": "cal_0003", "human_label": "yes"},
            {"sample_id": "cal_0004", "human_label": "no"},
        ]
        res = CAL.score_calibration(verdicts, labels)
        self.assertEqual(res["n"], 4)
        self.assertEqual((res["tp"], res["tn"], res["fp"], res["fn"]), (1, 1, 1, 1))
        self.assertEqual(res["agreement_pct"], 50.0)
        self.assertEqual(res["false_pass_rate"], 0.5)
        self.assertEqual(res["false_fail_rate"], 0.5)
        self.assertEqual(res["kappa"], 0.0)

        # Asymmetric: 3 human fails, judge passed 2 of them -> false_pass_rate = 2/3
        res2 = CAL.score_calibration(
            {"a": True, "b": True, "c": False, "d": True},
            [
                {"sample_id": "a", "human_label": "NO"},   # fp
                {"sample_id": "b", "human_label": "NO"},   # fp
                {"sample_id": "c", "human_label": "NO"},   # tn
                {"sample_id": "d", "human_label": "YES"},  # tp
            ],
        )
        self.assertAlmostEqual(res2["false_pass_rate"], 2 / 3, places=3)
        self.assertEqual(res2["false_fail_rate"], 0.0)

        with self.assertRaises(ValueError):
            CAL.score_calibration(verdicts, [{"sample_id": "cal_0001", "human_label": "MAYBE"}])
        with self.assertRaises(ValueError):
            CAL.score_calibration(verdicts, [{"sample_id": "cal_0001", "human_label": "YES"}, {"sample_id": "cal_0001", "human_label": "NO"}])


class SummaryAndEndToEndTest(unittest.TestCase):
    def test_summary_redaction_and_end_to_end_example(self) -> None:
        sentinel_prompt = "SECRET_PROMPT_SENTINEL_9001"
        sentinel_evidence = "SECRET_EVIDENCE_PAYLOAD_9002"
        sentinel_finding = "SECRET_FINDING_SUMMARY_9003"
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pkg_dir = root / "pkg"
            shutil.copytree(EXAMPLE_PKG, pkg_dir)
            # Tag example cases with tiers to verify tier breakdown end-to-end.
            cases_file = pkg_dir / "cases.json"
            cases_data = json.loads(cases_file.read_text())
            cases_data["cases"][0]["tier"] = "regression"
            cases_data["cases"][1]["tier"] = "capability"
            cases_data["cases"][2]["tier"] = "heldout"
            cases_file.write_text(json.dumps(cases_data))

            data_dir = root / "data"
            bindings = root / "bindings.json"
            bindings.write_text(json.dumps({
                "version": 1,
                "dataDir": str(data_dir),
                "workbook": str(root / "report.xlsx"),
                "billingRoute": "none: unit test",
            }))

            p = ENG.Package(str(pkg_dir), str(bindings))
            try:
                # Plan & run two variants (2 repeats each)
                ENG.plan_run(p, "brief", {"style": "brief", "prompt": sentinel_prompt}, 2, [])
                ENG.plan_run(p, "thorough", {"style": "thorough"}, 2, [])
                ENG.search(p, "brief")
                ENG.search(p, "thorough")

                # Inject sentinel strings into stored unit bundles to verify summary never leaks them.
                for u in ENG.units(p):
                    u["request"]["question"] += f" {sentinel_prompt}"
                    u["evidence"]["answer"] += f" {sentinel_evidence}"
                    ENG.store_unit(p, u, "test")

                # Extract & judge with deterministic synthetic rules (3 judgments per unit).
                grader = ENG.grader_of(p)
                for _ in range(2):
                    items = ENG.plan(p, grader, None, 0, False)
                    for item in items:
                        ans_path = root / "ans.md"
                        if item["step"] == "extract":
                            uid = item["key"].split(".")[0]
                            u = ENG.units(p, [uid])[0]
                            attrs = p.m.asked(u["request"]["question"])
                            payload = {"place": u["request"]["place"], "parts": [{"id": f"S{i}", "attribute": a, "text": a} for i, a in enumerate(attrs, 1)]}
                        else:
                            uid = item["key"].split(".")[0]
                            u = ENG.units(p, [uid])[0]
                            req_id = int(item["key"].split(".")[5][1:])
                            req = json.loads(p.con.execute("select value from requirements where id=?", (req_id,)).fetchone()[0])
                            ref = u["evidence"]["reference"]
                            parts = []
                            for part in req["parts"]:
                                val = ref.get(part["attribute"])
                                status = "unsupported" if val is None else ("met" if str(val) in u["evidence"]["answer"] else "not_met")
                                parts.append({"id": part["id"], "value": status, "evidence": sentinel_evidence})
                            payload = {"parts": parts, "summary": sentinel_finding}
                        ans_path.write_text("```json\n" + json.dumps(payload) + "\n```")
                        ENG.ingest(p, grader, item["key"], str(ans_path), "c1")

                # Table compare remains backward compatible and includes new rows.
                table = ENG.compare(p, "brief", "thorough")
                labels = [row[0] for row in table]
                self.assertIn("Paired diff (fixed / regressed / tied / not comparable)", labels)
                self.assertIn("Uncertainty label", labels)
                self.assertIn("pass^k (k=2 -> 2)", labels)

                # Calibration export -> blind check -> score -> save
                cal_file = root / "cal.jsonl"
                cal_key = root / "cal.key.json"
                exp = ENG.calibrate_export(p, run="thorough", size=4, seed=1, fmt="jsonl", out=str(cal_file), key_file=str(cal_key))
                self.assertEqual(exp["count"], 4)
                exported_rows = [json.loads(line) for line in cal_file.read_text().splitlines() if line.strip()]
                for row in exported_rows:
                    self.assertEqual(CAL.ANCHORING_FIELDS & set(row), set())
                # Label all YES -> high agreement with thorough run
                labels_file = root / "labels.jsonl"
                labels_file.write_text("".join(json.dumps({**row, "human_label": "YES"}) + "\n" for row in exported_rows))
                cal_score = ENG.calibrate_score(p, labels_path=str(labels_file), save=True)
                self.assertEqual(cal_score["n"], 4)
                self.assertTrue((data_dir / CAL.CALIBRATION_FILE).exists())

                # Metadata-only summary JSON
                doc = ENG.summary_json(p, runs="brief,thorough")
                self.assertEqual(doc["schema_version"], 1)
                self.assertEqual(doc["suite"], "atlas-example")
                self.assertIn("revision", doc)
                self.assertIn("dirty", doc)
                self.assertIn("rubric_version", doc)
                self.assertIn("grader", doc)
                self.assertIn("counts", doc)
                self.assertEqual(set(doc["tiers"]), {"regression", "capability", "heldout"})
                self.assertIn("pass_k", doc)
                self.assertIsNotNone(doc["comparison"])
                self.assertIsNotNone(doc["calibration"])
                self.assertEqual(doc["efficiency"]["clock_kind"], "synthetic-fixed")
                self.assertIsNotNone(doc["efficiency"]["median_seconds"])

                # CRITICAL: verify zero sentinel prompt/evidence/finding text leaks into summary JSON!
                serialized = json.dumps(doc)
                self.assertNotIn(sentinel_prompt, serialized)
                self.assertNotIn(sentinel_evidence, serialized)
                self.assertNotIn(sentinel_finding, serialized)
                SUM.assert_redacted(doc)
            finally:
                p.con.close()

    def test_assert_redacted_rejects_forbidden_keys(self) -> None:
        with self.assertRaises(AssertionError):
            SUM.assert_redacted({"ok": 1, "nested": {"prompt": "leak"}})


if __name__ == "__main__":
    unittest.main()
