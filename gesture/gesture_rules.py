"""手势规则入口：所有手形判定都从这里插拔，识别服务与页面不关心具体规则。

对外契约：
- `HandObservation`：MediaPipe 给出的单手 21 个归一化关键点（x, y, z）与左右手标签/置信度。
- `GestureRule.evaluate(hands)`：返回 `RuleResult(valid, score, reason, hand_index)`。
- `register_rule` / `get_rule`：按 `rule_id` 选择规则；`landmark_service.py --rule <id>`。

首版选定规则：`single-finger-heart`（单手拇指与食指交叉的小爱心，左右手均可）。
以后要换/加手形（例如双手大爱心）时，只需新增一个规则类并注册，不要改服务、页面或状态机。
本模块只用标准库，便于独立做合成关键点回归。
"""
from __future__ import annotations

from dataclasses import dataclass, field
from math import hypot
from typing import Callable, Sequence


@dataclass(frozen=True)
class HandObservation:
    """单手观测：landmarks 为 21 个 (x, y, z) 归一化坐标，x/y 对应画面宽/高，z 与 x 同量纲。"""

    landmarks: tuple[tuple[float, float, float], ...]
    handedness: str = "Unknown"
    score: float = 1.0


@dataclass(frozen=True)
class RuleResult:
    valid: bool
    score: float = 0.0
    reason: str = ""
    hand_index: int = -1
    features: dict = field(default_factory=dict)


class GestureRule:
    """规则基类：无状态、纯函数，逐帧对当帧所有手做判定。"""

    rule_id: str = ""
    label: str = ""

    def evaluate(self, hands: Sequence[HandObservation], aspect: float = 1.0) -> RuleResult:
        raise NotImplementedError


_RULES: dict[str, Callable[[], GestureRule]] = {}


def register_rule(rule_id: str) -> Callable[[type[GestureRule]], type[GestureRule]]:
    def decorate(cls: type[GestureRule]) -> type[GestureRule]:
        cls.rule_id = rule_id
        _RULES[rule_id] = cls
        return cls

    return decorate


def get_rule(rule_id: str) -> GestureRule:
    try:
        return _RULES[rule_id]()
    except KeyError as exc:
        raise KeyError(f"unknown gesture rule: {rule_id!r} (available: {', '.join(sorted(_RULES))})") from exc


def rule_ids() -> list[str]:
    return sorted(_RULES)


def _clamp(value: float, lo: float, hi: float) -> float:
    return lo if value < lo else hi if value > hi else value


def _dist2(a: tuple[float, float], b: tuple[float, float]) -> float:
    return hypot(a[0] - b[0], a[1] - b[1])


def _cross(ax: float, ay: float, bx: float, by: float) -> float:
    return ax * by - ay * bx


def _clamp01(value: float) -> float:
    return 0.0 if value < 0.0 else 1.0 if value > 1.0 else value


# 阈值集中放置，方便用真实样例回归时微调；单位均为“手尺度 s = 腕点(0) → 中指根(9) 的二维距离”。
FINGER_HEART_PARAMS = {
    "min_detection_score": 0.55,
    "min_frame_margin": -0.035,   # 归一化坐标允许轻微出界；出界太多说明关键点被截断/外推，不可信
    "max_frame_margin": 1.035,
    "min_hand_scale": 0.030,      # 手在画面中的尺度下限（占画面高度比例），太小关键点不可信
    "max_hand_scale": 0.90,
    # 中指/无名指必须收拢，小指可略松；握拳时食指也被收拢，会在 index 条件被拒
    "curl_ratio_max": 0.74,
    "curl_pinky_ratio_max": 0.82,
    "curl_tip_closer": 0.95,      # 指尖到腕距离 < PIP 到腕距离 × 该系数
    # 食指/拇指抬起（不屈进掌心）
    "index_tip_reach_min": 0.95,  # 食指尖到腕 / s
    "thumb_tip_reach_min": 0.85,  # 拇指尖到腕 / s
    "distal_min_len": 0.13,       # 末节指骨（DIP→TIP / IP→TIP）长度 / s
    # 两指指尖靠近只是必要条件，绝不单独判为交叉
    "tip_gap_max": 0.58,
    # 食指末节 (7→8) 与拇指末节 (3→4) 的二维相交参数：真正 X 形交叉必须落在两段内部
    "cross_t_min": 0.06,
    "cross_max": 0.97,
    "cross_both_near_tip": 0.90,  # 两段都在接近末端才相交 → 更像捏合/OK/指尖相碰，不算交叉
    "cross_sin_min": 0.38,        # 两末节夹角正弦下限，排除近似共线的对顶捏合
    # 深度可信度：MediaPipe z 与 x 同量纲，用相对手尺度的阈值排除明显离谱的深度
    "depth_tip_gap_max": 0.65,
    "depth_distal_max": 0.90,
    "depth_span_max": 2.20,
}


def analyze_finger_heart(hand: HandObservation, aspect: float = 1.0) -> dict:
    """提取单手小爱心特征；返回 dict（测试可直接读取各分项与判定原因）。"""
    p = FINGER_HEART_PARAMS
    feats: dict = {"valid": False, "score": 0.0, "reason": "invalid"}

    lms = hand.landmarks
    if not isinstance(lms, (tuple, list)) or len(lms) != 21:
        feats["reason"] = "bad_landmarks"
        return feats
    try:
        pts = [(float(x), float(y), float(z)) for x, y, z in lms]
    except (TypeError, ValueError):
        feats["reason"] = "bad_landmarks"
        return feats
    if any(not all(v == v and abs(v) != float("inf") for v in pt) for pt in pts):
        feats["reason"] = "non_finite"
        return feats
    if not (aspect > 0.1 and aspect < 10.0):
        aspect = 1.0

    # 归一化 x 乘画面纵横比，换算成以画面高度为单位的各向同性 xy；z 与归一化 x 同量纲 → 同样乘 aspect
    P = [(x * aspect, y, z * aspect) for x, y, z in pts]
    XY = [(x, y) for x, y, _ in P]

    # 画面边界：关键点大量出界说明手被截断或属外推，易造成假阳性
    margin_lo, margin_hi = p["min_frame_margin"], p["max_frame_margin"]
    if any(not (margin_lo <= x / aspect <= margin_hi and margin_lo <= y <= margin_hi) for x, y, _ in P):
        feats["reason"] = "out_of_frame"
        return feats

    det_score = _clamp(float(hand.score), 0.0, 1.0)
    feats["det_score"] = det_score
    if det_score < p["min_detection_score"]:
        feats["reason"] = "low_detection_score"
        return feats

    scale = _dist2(XY[0], XY[9])
    feats["scale"] = scale
    if scale < p["min_hand_scale"]:
        feats["reason"] = "hand_too_small"
        return feats
    if scale > p["max_hand_scale"]:
        feats["reason"] = "hand_too_large"
        return feats

    # ---- 其余三指收拢（中指、无名指必须；小指可略松）----
    def finger_ratio(ids: tuple[int, int, int, int]) -> tuple[float, float, float]:
        mcp, pip, dip, tip = ids
        chain = _dist2(XY[mcp], XY[pip]) + _dist2(XY[pip], XY[dip]) + _dist2(XY[dip], XY[tip])
        straight = _dist2(XY[mcp], XY[tip])
        ratio = straight / chain if chain > 1e-9 else 1.0
        wrist_tip = _dist2(XY[0], XY[tip]) / scale
        wrist_pip = _dist2(XY[0], XY[pip]) / scale
        return ratio, wrist_tip, wrist_pip

    ratios, wrist_tips, tip_closer = {}, {}, {}
    for name, ids in (("middle", (9, 10, 11, 12)), ("ring", (13, 14, 15, 16)), ("pinky", (17, 18, 19, 20))):
        ratio, wt, wp = finger_ratio(ids)
        ratios[name] = ratio
        wrist_tips[name] = wt
        tip_closer[name] = wt < wp * p["curl_tip_closer"]
    feats.update({"ratios": ratios, "wrist_tips": wrist_tips, "tip_closer": tip_closer})

    middle_ring_curled = (
        ratios["middle"] <= p["curl_ratio_max"]
        and ratios["ring"] <= p["curl_ratio_max"]
        and tip_closer["middle"]
        and tip_closer["ring"]
    )
    pinky_curled = (
        ratios["pinky"] <= p["curl_pinky_ratio_max"] and tip_closer["pinky"]
    ) or wrist_tips["pinky"] <= 1.02
    feats["pinky_curled"] = pinky_curled
    if not (middle_ring_curled and pinky_curled):
        feats["reason"] = "other_fingers_not_curled"
        return feats

    # ---- 食指、拇指抬起且末节足够长 ----
    index_tip_reach = _dist2(XY[0], XY[8]) / scale
    thumb_tip_reach = _dist2(XY[0], XY[4]) / scale
    index_distal = _dist2(XY[7], XY[8]) / scale
    thumb_distal = _dist2(XY[3], XY[4]) / scale
    feats.update({
        "index_reach": index_tip_reach,
        "thumb_reach": thumb_tip_reach,
        "index_distal": index_distal,
        "thumb_distal": thumb_distal,
    })
    if index_tip_reach < p["index_tip_reach_min"]:
        feats["reason"] = "index_curled"   # 握拳 / 食指收进掌心
        return feats
    if thumb_tip_reach < p["thumb_tip_reach_min"]:
        feats["reason"] = "thumb_tucked"
        return feats
    if index_distal < p["distal_min_len"] or thumb_distal < p["distal_min_len"]:
        feats["reason"] = "distal_too_short"
        return feats

    # ---- 指尖靠近（仅作为必要条件，不是交叉证据）----
    tip_gap = _dist2(XY[8], XY[4]) / scale
    feats["tip_gap"] = tip_gap
    if tip_gap > p["tip_gap_max"]:
        feats["reason"] = "tips_not_close"
        return feats

    # ---- 拇指末节 (3→4) 与食指末节 (7→8) 真正 X 形交叉 ----
    ax, ay = XY[7]
    bx, by = XY[8]
    cx, cy = XY[3]
    dx, dy = XY[4]
    rx, ry = bx - ax, by - ay
    sx, sy = dx - cx, dy - cy
    r_len, s_len = hypot(rx, ry), hypot(sx, sy)
    denom = _cross(rx, ry, sx, sy)
    feats["sin_theta"] = 0.0
    if r_len <= 1e-9 or s_len <= 1e-9 or abs(denom) <= 1e-12:
        feats["reason"] = "segments_parallel"
        return feats
    sin_theta = abs(denom) / (r_len * s_len)
    # t: 沿食指 DIP→TIP；u: 沿拇指 IP→TIP。两者均在 (0,1) 内才是末节相交。
    cax, cay = cx - ax, cy - ay
    t = _cross(cax, cay, sx, sy) / denom
    u = _cross(cax, cay, rx, ry) / denom
    feats.update({"sin_theta": sin_theta, "t": t, "u": u})
    if not (p["cross_t_min"] <= t <= p["cross_max"] and p["cross_t_min"] <= u <= p["cross_max"]):
        feats["reason"] = "no_distal_cross"
        return feats
    if t >= p["cross_both_near_tip"] and u >= p["cross_both_near_tip"]:
        # 两指在各自末端才碰到（指尖相抵/捏合/OK），不是交叉穿过
        feats["reason"] = "touch_not_cross"
        return feats
    if sin_theta < p["cross_sin_min"]:
        feats["reason"] = "too_collinear"  # 对顶捏合，两末节近似共线
        return feats

    # ---- 深度可信度（MediaPipe 相对 z）----
    z = [pt[2] for pt in P]
    z_tip_gap = abs(z[8] - z[4]) / scale
    z_index_distal = abs(z[8] - z[7]) / scale
    z_thumb_distal = abs(z[4] - z[3]) / scale
    z_span = (max(z) - min(z)) / scale
    feats.update({
        "z_tip_gap": z_tip_gap,
        "z_index_distal": z_index_distal,
        "z_thumb_distal": z_thumb_distal,
        "z_span": z_span,
    })
    if z_tip_gap > p["depth_tip_gap_max"] or z_span > p["depth_span_max"]:
        feats["reason"] = "depth_unreliable"
        return feats
    if z_index_distal > p["depth_distal_max"] or z_thumb_distal > p["depth_distal_max"]:
        feats["reason"] = "depth_unreliable"
        return feats

    # ---- 通过全部几何条件，给出置信度 ----
    cross_conf = _clamp01((sin_theta - p["cross_sin_min"]) / 0.42)
    worst_curl = max(ratios["middle"], ratios["ring"])
    curl_conf = _clamp01((p["curl_ratio_max"] - worst_curl) / 0.20) if worst_curl < p["curl_ratio_max"] else 0.0
    depth_conf = _clamp01(1.0 - 0.6 * max(0.0, z_tip_gap - 0.15) / 0.5 - 0.25 * max(0.0, max(z_index_distal, z_thumb_distal) - 0.35) / 0.55)
    score = _clamp01(0.45 * det_score + 0.20 * cross_conf + 0.20 * curl_conf + 0.15 * depth_conf)
    feats.update({
        "valid": True,
        "reason": "finger_heart",
        "score": round(score, 4),
        "cross_conf": round(cross_conf, 4),
        "curl_conf": round(curl_conf, 4),
        "depth_conf": round(depth_conf, 4),
    })
    return feats


@register_rule("single-finger-heart")
class SingleFingerHeartRule(GestureRule):
    """单手拇指+食指交叉小爱心：任一只手满足即有效；左右手、镜像、检测列表顺序均不影响。"""

    label = "单手拇指食指交叉小爱心"

    def evaluate(self, hands: Sequence[HandObservation], aspect: float = 1.0) -> RuleResult:
        best: RuleResult | None = None
        first_reason = "no_hands"
        for idx, hand in enumerate(hands):
            feats = analyze_finger_heart(hand, aspect)
            if feats["valid"]:
                cand = RuleResult(True, float(feats["score"]), "finger_heart", idx, feats)
                if best is None or cand.score > best.score:
                    best = cand
            elif idx == 0:
                first_reason = str(feats.get("reason", "invalid"))
        if best is not None:
            return best
        return RuleResult(False, 0.0, first_reason)


__all__ = [
    "FINGER_HEART_PARAMS",
    "GestureRule",
    "HandObservation",
    "RuleResult",
    "SingleFingerHeartRule",
    "analyze_finger_heart",
    "get_rule",
    "register_rule",
    "rule_ids",
]
