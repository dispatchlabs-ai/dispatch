"""Metadata-only summary JSON export (schema_version: 1).

Contains strictly aggregated metadata: suite, revision, dirty flag, model/variant,
rubric version, grader, counts, tiers, pass^k, critical violations, paired
comparison (when requested), calibration summary (when present), and efficiency
(tokens, cost_usd, median_seconds, clock_kind).

Zero prompts, tool payloads, client message bodies, evidence, or raw traces are
ever included.
"""
from __future__ import annotations

import json
import statistics
from pathlib import Path
from typing import Any

from dispatch_eval import core as E
from dispatch_eval.calibration import CALIBRATION_FILE

SUMMARY_SCHEMA_VERSION = 1

# Keys forbidden anywhere in a summary JSON tree (defense in depth against leaks).
FORBIDDEN_SUMMARY_KEYS = frozenset({
    "prompt", "prompts", "system", "system_prompt", "instructions",
    "evidence", "request", "messages", "tool_calls", "tool_results",
    "payload", "raw_trace", "trace", "transcript", "answer", "answers",
    "body", "findings", "summary_text",
})


def _sanitize_variant(variant: Any) -> dict:
    """Keep only non-sensitive metadata fields from a run variant dict."""
    if not isinstance(variant, dict):
        return {}
    out: dict = {}
    for k, v in variant.items():
        if str(k).lower() in FORBIDDEN_SUMMARY_KEYS:
            continue
        if isinstance(v, dict):
            out[str(k)] = _sanitize_variant(v)
        elif isinstance(v, (str, int, float, bool)) or v is None:
            out[str(k)] = v
        elif isinstance(v, list):
            out[str(k)] = [x for x in v if isinstance(x, (str, int, float, bool)) or x is None]
    return out


def _calibration_metadata(raw: dict | None) -> dict | None:
    if not isinstance(raw, dict):
        return None
    allow = (
        "schema_version", "calibrated_at", "n",
        "agreement", "agreement_pct",
        "false_pass_rate", "false_fail_rate",
        "false_pass_count", "false_fail_count",
        "false_pass_share", "false_fail_share",
        "kappa",
    )
    return {k: raw.get(k) for k in allow if k in raw}


def assert_redacted(obj: Any, path: str = "$") -> None:
    """Verify no forbidden content key appears anywhere in the summary object."""
    if isinstance(obj, dict):
        for k, v in obj.items():
            if str(k).lower() in FORBIDDEN_SUMMARY_KEYS:
                raise AssertionError(f"summary leaked forbidden key {k!r} at {path}")
            assert_redacted(v, f"{path}.{k}")
    elif isinstance(obj, list):
        for i, item in enumerate(obj):
            assert_redacted(item, f"{path}[{i}]")


def load_calibration(data_dir: Path, path: str | Path | None = None) -> dict | None:
    target = Path(path) if path else (data_dir / CALIBRATION_FILE)
    if not target.exists():
        return None
    return _calibration_metadata(json.loads(target.read_text(encoding="utf-8")))


def summarize_efficiency(observed_list: list[dict], clock_kind: str | None) -> dict:
    tokens_vals = [int(o["tokens"]) for o in observed_list if o and o.get("tokens") is not None]
    cost_vals = [float(o["cost_usd"]) for o in observed_list if o and o.get("cost_usd") is not None]
    secs_vals = [float(o["seconds"]) for o in observed_list if o and o.get("seconds") is not None]
    return {
        "tokens": sum(tokens_vals) if tokens_vals else None,
        "cost_usd": round(sum(cost_vals), 6) if cost_vals else None,
        "median_seconds": round(float(statistics.median(secs_vals)), 4) if secs_vals else None,
        "clock_kind": clock_kind,
    }


def build_summary(
    *,
    suite: str,
    evidence_class: str,
    revision: str | None,
    dirty: bool,
    model: str | None,
    variant: dict | None,
    run: str | None,
    rubric_version: dict,
    grader: dict,
    counts: dict,
    tiers: dict,
    pass_k_summary: dict,
    critical_violations: int,
    comparison: dict | None,
    calibration: dict | None,
    efficiency: dict,
    warnings: list[str] | None = None,
) -> dict:
    """Assemble and validate a schema-v1 metadata-only summary JSON document."""
    doc = {
        "schema_version": SUMMARY_SCHEMA_VERSION,
        "generated_at": E.iso(E.now_utc()),
        "suite": suite,
        "evidence_class": evidence_class,
        "revision": revision,
        "dirty": bool(dirty),
        "model": model,
        "variant": _sanitize_variant(variant),
        "run": run,
        "rubric_version": {
            "extract": rubric_version.get("extract"),
            "judge": rubric_version.get("judge"),
            "prompt_version": rubric_version.get("prompt_version"),
            "schema_version": rubric_version.get("schema_version"),
            "metric_version": rubric_version.get("metric_version"),
        },
        "grader": {
            "id": grader.get("id"),
            "judgments_per_unit": grader.get("judgments_per_unit"),
        },
        "counts": {
            "units": int(counts.get("units") or 0),
            "cases": int(counts.get("cases") or 0),
            "repeats": int(counts.get("repeats") or 0),
            "assessed": int(counts.get("assessed") or 0),
            "failed": int(counts.get("failed") or 0),
            "unassessed": int(counts.get("unassessed") or 0),
            "pending": int(counts.get("pending") or 0),
            "requirements": int(counts.get("requirements") or 0),
            "failures": int(counts.get("failures") or 0),
        },
        "tiers": tiers,
        "pass_k": pass_k_summary,
        "critical_violations": int(critical_violations),
        "comparison": comparison,
        "calibration": _calibration_metadata(calibration),
        "efficiency": {
            "tokens": efficiency.get("tokens"),
            "cost_usd": efficiency.get("cost_usd"),
            "median_seconds": efficiency.get("median_seconds"),
            "clock_kind": efficiency.get("clock_kind"),
        },
        "warnings": list(warnings or []),
    }
    assert_redacted(doc)
    return doc
