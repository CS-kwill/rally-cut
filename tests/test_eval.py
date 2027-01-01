import json
import numpy as np
import pytest
from rally_cut.eval import load_groundtruth, evaluate_cuts, timeline_iou


def test_load_groundtruth(tmp_path):
    gt = {
        "total": 100.0,
        "groups": [[[4, 8]], [[28, 35], [40, 48]]],
        "nonpoints": [[17, 24]],
    }
    p = tmp_path / "gt.json"
    p.write_text(json.dumps(gt), encoding="utf-8")
    g = load_groundtruth(str(p))
    assert g.total == 100.0
    assert g.groups == [[(4.0, 8.0)], [(28.0, 35.0), (40.0, 48.0)]]
    assert g.nonpoints == [(17.0, 24.0)]


def _gt():
    from rally_cut.eval import GroundTruth
    return GroundTruth(total=100.0,
                       groups=[[(10.0, 20.0)], [(40.0, 50.0)], [(70.0, 80.0)]],
                       nonpoints=[(25.0, 35.0)])


def test_evaluate_cuts_perfect():
    m = evaluate_cuts([(10, 20), (40, 50), (70, 80)], _gt())
    assert m["recall"] == 1.0
    assert m["precision"] == 1.0
    assert m["f1"] == 1.0
    assert m["nonpoint_fp"] == 0
    assert abs(m["removed"] - 0.7) < 1e-9


def test_evaluate_cuts_miss_and_fp():
    # 포인트 1개만 커버 + 비포인트 1개 오검출
    m = evaluate_cuts([(10, 20), (25, 35)], _gt())
    assert abs(m["recall"] - 1/3) < 1e-9
    assert abs(m["precision"] - 0.5) < 1e-9
    assert m["nonpoint_fp"] == 1


def test_evaluate_cuts_half_coverage_counts():
    # 그룹의 50%+ 커버 시 회수로 인정
    m = evaluate_cuts([(14.9, 20.0)], _gt())   # 10~20의 51%
    assert abs(m["recall"] - 1/3) < 1e-9


def test_evaluate_cuts_empty():
    m = evaluate_cuts([], _gt())
    assert m["recall"] == 0 and m["precision"] == 0 and m["f1"] == 0


def test_timeline_iou():
    a = [(0.0, 10.0)]
    b = [(5.0, 15.0)]
    assert abs(timeline_iou(a, b) - 5.0/15.0) < 1e-9


def test_timeline_iou_disjoint_and_empty():
    assert timeline_iou([(0, 1)], [(2, 3)]) == 0.0
    assert timeline_iou([], [(2, 3)]) == 0.0


def test_load_groundtruth_cutpoint_format(tmp_path):
    import json
    from rally_cut.eval import load_groundtruth
    p = tmp_path / "gt.json"
    p.write_text(json.dumps({"video": "x", "dur": 60.0,
                             "segments": [{"start": 1, "end": 5}, {"start": 10, "end": 20}]}))
    gt = load_groundtruth(str(p))
    assert gt.total == 60.0
    assert gt.groups == [[(1.0, 5.0)], [(10.0, 20.0)]]


def test_coverage_report_counts_truncation_that_recall_hides():
    from rally_cut.eval import GroundTruth, coverage_report, evaluate_cuts
    gt = GroundTruth(total=100.0, nonpoints=[],
                     groups=[[(10.0, 20.0)], [(30.0, 40.0)], [(60.0, 70.0)]])
    kept = [(9.0, 21.0), (30.4, 37.0)]  # 온전 / 끝 3초 잘림 / 누락
    c = coverage_report(kept, gt)
    assert (c["complete"], c["truncated"], c["missed"]) == (1, 1, 1)
    assert abs(c["dead_s"] - 2.0) < 1e-9
    assert abs(c["lost_s"] - 13.4) < 1e-9
    assert evaluate_cuts(kept, gt)["recall"] == 2 / 3


def test_cli_eval_prints_report(tmp_path, capsys):
    import json
    from rally_cut.cli import main
    from rally_cut.cutlist import write_cutlist
    from rally_cut.segments import Segment
    cuts, gt = tmp_path / "cuts.csv", tmp_path / "gt.json"
    write_cutlist(str(cuts), [Segment(9, 21), Segment(50, 52)], min_keep_duration=8)
    gt.write_text(json.dumps({"dur": 60, "segments": [{"start": 10, "end": 20}]}))
    assert main(["eval", str(cuts), str(gt)]) == 0
    assert "온전 1" in capsys.readouterr().out
