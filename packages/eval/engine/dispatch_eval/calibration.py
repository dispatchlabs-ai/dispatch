"""Grader calibration: blind stratified export and human-vs-judge agreement scoring.

To prevent anchoring bias, exported labeling packets strip every judge verdict,
finding, score, summary, reason, and stratum label. The judge's ground-truth
side is read from the store (or a separate private key file) only when scoring
completed binary YES/NO human labels.
"""
from __future__ import annotations

import json
import os
import random
from collections import defaultdict
from pathlib import Path

from dispatch_eval import core as E

CALIBRATION_FILE = "calibration.json"
CALIBRATION_SCHEMA_VERSION = 1

# Keys that must never appear in a blind human-labeling item.
ANCHORING_FIELDS = frozenset({
    "stratum", "bucket", "judge_pass", "judge_critical", "judge_verdict",
    "findings", "summary", "reason", "met", "critical", "actions", "scores",
    "metrics", "grader", "grading_version", "passed", "failed",
})


def derive_binary_pass(metrics: dict, measures: list | tuple | None = None) -> bool:
    """Derive a binary pass/fail verdict from computed metrics.

    Prefers an explicit `success` metric when present; otherwise checks that
    no `critical` violation occurred and the primary measure (when
    higher-is-better) equals 1.
    """
    if "success" in metrics and metrics["success"] is not None:
        return bool(metrics["success"])
    if metrics.get("critical"):
        return False
    if measures:
        _, primary_key, hib = measures[0]
        val = metrics.get(primary_key)
        if val is None:
            return False
        return bool(val >= 1.0) if hib else bool(val == 0)
    return False


def normalize_human_label(raw) -> bool:
    """Normalize a binary YES/NO human calibration label."""
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, int) and raw in (0, 1):
        return bool(raw)
    if isinstance(raw, str):
        text = raw.strip().upper()
        if text in ("YES", "Y", "PASS", "TRUE", "1"):
            return True
        if text in ("NO", "N", "FAIL", "FALSE", "0"):
            return False
    raise ValueError(f"invalid human label {raw!r}; expected YES or NO")


def _stratified_pick(records: list[dict], size: int, seed: int) -> list[dict]:
    """Deterministically select up to `size` records balanced across strata."""
    if size <= 0 or not records:
        return []
    rng = random.Random(seed)
    buckets: dict[str, list[dict]] = defaultdict(list)
    for rec in records:
        buckets[rec["stratum"]].append(rec)
    for stratum in sorted(buckets):
        # Sort by stable ID before shuffling so results depend solely on data and seed.
        buckets[stratum].sort(key=lambda r: (r["assessment_id"], r["unit_id"]))
        rng.shuffle(buckets[stratum])
    order = sorted(buckets)
    picked: list[dict] = []
    idx = 0
    while len(picked) < size:
        added = False
        for stratum in order:
            bucket = buckets[stratum]
            if idx < len(bucket):
                picked.append(bucket[idx])
                added = True
                if len(picked) >= size:
                    break
        if not added:
            break
        idx += 1
    rng.shuffle(picked)  # avoid revealing stratum round-robin order to the reviewer
    return picked


def export_calibration_sample(records: list[dict], *, size: int = 20, seed: int = 0) -> tuple[list[dict], dict[str, dict]]:
    """Build a blind human-labeling packet and a separate private judge-verdict key.

    Each input record has:
      {"assessment_id": int, "unit_id": str, "request": ..., "evidence": ...,
       "judge_pass": bool, "judge_critical": bool, "tier": str}

    Returns `(blind_items, key_map)` where `blind_items` carries zero judge verdicts
    or stratum labels to prevent anchoring.
    """
    enriched = []
    for r in records:
        stratum = "critical" if r.get("judge_critical") else ("pass" if r.get("judge_pass") else "fail")
        if r.get("tier") and r["tier"] != E.DEFAULT_TIER:
            stratum = f"{r['tier']}:{stratum}"
        enriched.append({**r, "stratum": stratum})

    chosen = _stratified_pick(enriched, size=size, seed=seed)
    blind_items: list[dict] = []
    key_map: dict[str, dict] = {}
    for n, rec in enumerate(chosen, 1):
        sample_id = f"cal_{n:04d}"
        item = {
            "sample_id": sample_id,
            "assessment_id": rec["assessment_id"],
            "unit_id": rec["unit_id"],
            "request": rec["request"],
            "evidence": rec["evidence"],
            "human_label": None,
            "notes": "",
        }
        # Enforce zero anchoring fields in exported items.
        leaked = ANCHORING_FIELDS & set(item)
        if leaked:
            raise AssertionError(f"blind export leaked anchoring field(s): {sorted(leaked)}")
        blind_items.append(item)
        key_map[sample_id] = {
            "sample_id": sample_id,
            "assessment_id": rec["assessment_id"],
            "unit_id": rec["unit_id"],
            "judge_pass": bool(rec["judge_pass"]),
            "judge_critical": bool(rec.get("judge_critical")),
            "stratum": rec["stratum"],
        }
    return blind_items, key_map


def score_calibration(judge_verdicts: dict[str, bool], human_labels: list[dict]) -> dict:
    """Compare binary human YES/NO labels against judge pass/fail verdicts.

    `judge_verdicts` maps `sample_id` or `str(assessment_id)` -> `bool` (judge passed).
    Computes overall agreement %, false-pass rate (judge passed, human failed),
    false-fail rate (judge failed, human passed), and Cohen's kappa.
    """
    if not human_labels:
        raise ValueError("human_labels is empty")
    tp = tn = fp = fn = 0
    seen: set[str] = set()
    for row in human_labels:
        if not isinstance(row, dict):
            raise ValueError(f"expected object row in human_labels, got {type(row).__name__}")
        sid = row.get("sample_id")
        aid = row.get("assessment_id")
        if sid is not None and str(sid) in judge_verdicts:
            lookup = str(sid)
        elif aid is not None and str(aid) in judge_verdicts:
            lookup = str(aid)
        else:
            raise ValueError(f"no judge verdict found for calibration row {sid or aid!r}")
        if lookup in seen:
            raise ValueError(f"duplicate calibration label for {lookup!r}")
        seen.add(lookup)
        if "human_label" not in row:
            raise ValueError(f"missing human_label for {lookup!r}")
        human = normalize_human_label(row["human_label"])
        judge = bool(judge_verdicts[lookup])
        if judge and human:
            tp += 1
        elif not judge and not human:
            tn += 1
        elif judge and not human:
            fp += 1
        else:
            fn += 1

    n = tp + tn + fp + fn
    agree = (tp + tn) / n
    human_fail = fp + tn
    human_pass = tp + fn
    judge_pass = tp + fp
    judge_fail = tn + fn

    p_expected = ((judge_pass / n) * (human_pass / n)) + ((judge_fail / n) * (human_fail / n))
    kappa = None if p_expected >= 1.0 else round((agree - p_expected) / (1.0 - p_expected), 4)

    return {
        "schema_version": CALIBRATION_SCHEMA_VERSION,
        "calibrated_at": E.iso(E.now_utc()),
        "n": n,
        "tp": tp,
        "tn": tn,
        "fp": fp,
        "fn": fn,
        "human_pass": human_pass,
        "human_fail": human_fail,
        "judge_pass": judge_pass,
        "judge_fail": judge_fail,
        "agreement": round(agree, 4),
        "agreement_pct": round(agree * 100.0, 1),
        "false_pass_count": fp,
        "false_fail_count": fn,
        "false_pass_rate": round(fp / human_fail, 4) if human_fail > 0 else None,
        "false_fail_rate": round(fn / human_pass, 4) if human_pass > 0 else None,
        "false_pass_share": round(fp / n, 4),
        "false_fail_share": round(fn / n, 4),
        "kappa": kappa,
    }


def write_private(path: Path, text: str) -> None:
    """Write text to `path` with owner-only (0600) permissions."""
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        fh.write(text)


def load_label_rows(path: Path) -> list[dict]:
    """Load human label rows from JSON (list or {'items': [...]}) or JSONL."""
    raw = path.read_text(encoding="utf-8").strip()
    if not raw:
        return []
    if path.suffix.lower() == ".jsonl":
        return [json.loads(line) for line in raw.splitlines() if line.strip()]
    data = json.loads(raw)
    if isinstance(data, dict) and isinstance(data.get("items"), list):
        return data["items"]
    if isinstance(data, list):
        return data
    raise ValueError(f"{path}: expected JSON list, object with 'items', or JSONL")
