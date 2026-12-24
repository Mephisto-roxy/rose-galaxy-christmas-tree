"""手势时序状态机：稳定保持才触发，短暂丢帧/松手有缓冲，不做点击锁存。

输入是逐帧规则结果（由 `GestureRule.evaluate` 算出的 valid），输出供页面使用的单一“是否保持”状态：
- 规则连续有效满 `hold_seconds`（默认 0.50s）才 `engaged=True`（期间 phase=arming）。
- engaged 时若规则失效/丢帧/遮挡，进入 `grace`（默认 0.28s，范围 200–350ms），这期间 engaged 仍为 True，
  页面保持爱心；缓冲内恢复有效则无缝继续 holding；超过缓冲才 engaged=False，页面随后平滑回树。
- 未 engaged 时短暂有效不足 0.5s 就失效 → 回到 idle，下一次重新计时。
- 只有时间（单调时钟）和每帧输入驱动，没有额外定时器/线程；多次快速开关或重新开始只需 reset()。
"""
from __future__ import annotations

from dataclasses import dataclass, field
import time
from typing import Sequence

from gesture_rules import GestureRule, HandObservation, RuleResult


@dataclass
class GestureState:
    rule: str
    engaged: bool = False
    phase: str = "idle"        # idle | arming | holding | grace
    raw_valid: bool = False
    score: float = 0.0
    reason: str = ""
    hand_count: int = 0
    handedness: list[str] = field(default_factory=list)
    hold_ms: int = 0
    grace_ms: int = 0
    frames: int = 0

    def snapshot(self) -> dict:
        return {
            "rule": self.rule,
            "engaged": self.engaged,
            "phase": self.phase,
            "rawValid": self.raw_valid,
            "score": round(self.score, 4),
            "reason": self.reason,
            "hands": self.hand_count,
            "handedness": list(self.handedness),
            "holdMs": self.hold_ms,
            "graceMs": self.grace_ms,
        }


class GestureEngine:
    def __init__(
        self,
        rule: GestureRule,
        hold_seconds: float = 0.50,
        grace_seconds: float = 0.28,
        clock=time.monotonic,
    ) -> None:
        if hold_seconds < 0 or grace_seconds < 0:
            raise ValueError("hold_seconds and grace_seconds must be >= 0")
        self.rule = rule
        self.hold_seconds = float(hold_seconds)
        self.grace_seconds = float(grace_seconds)
        self.clock = clock
        self.state = GestureState(rule=rule.rule_id)
        self._valid_since: float | None = None
        self._lost_since: float | None = None
        self._engaged_valid_since: float | None = None

    def reset(self) -> None:
        self._valid_since = None
        self._lost_since = None
        self._engaged_valid_since = None
        self.state = GestureState(rule=self.rule.rule_id)

    def update(
        self,
        hands: Sequence[HandObservation],
        ts: float | None = None,
        aspect: float = 1.0,
    ) -> GestureState:
        now = self.clock() if ts is None else float(ts)
        result: RuleResult = self.rule.evaluate(hands, aspect)
        st = self.state
        st.frames += 1
        st.raw_valid = bool(result.valid)
        st.score = float(result.score)
        st.reason = result.reason
        st.hand_count = len(hands)
        st.handedness = [str(h.handedness) for h in hands]

        if result.valid:
            self._lost_since = None
            if st.engaged:
                st.phase = "holding"
                st.grace_ms = 0
                if self._engaged_valid_since is None:
                    self._engaged_valid_since = now
                st.hold_ms = max(0, int(round((now - self._engaged_valid_since) * 1000)))
            else:
                if self._valid_since is None:
                    self._valid_since = now
                held = max(0.0, now - self._valid_since)
                if held >= self.hold_seconds:
                    st.engaged = True
                    st.phase = "holding"
                    self._engaged_valid_since = self._valid_since
                    st.hold_ms = int(round(held * 1000))
                    st.grace_ms = 0
                else:
                    st.phase = "arming"
                    st.hold_ms = int(round(held * 1000))
                    st.grace_ms = 0
        else:
            self._valid_since = None
            if st.engaged:
                if self._lost_since is None:
                    self._lost_since = now
                gap = max(0.0, now - self._lost_since)
                if gap >= self.grace_seconds:
                    st.engaged = False
                    st.phase = "idle"
                    self._lost_since = None
                    self._engaged_valid_since = None
                    st.hold_ms = 0
                    st.grace_ms = int(round(gap * 1000))
                else:
                    st.phase = "grace"
                    st.grace_ms = int(round(gap * 1000))
                    if self._engaged_valid_since is not None:
                        st.hold_ms = max(0, int(round((now - self._engaged_valid_since) * 1000)))
            else:
                st.engaged = False
                st.phase = "idle"
                st.hold_ms = 0
                st.grace_ms = 0
                self._engaged_valid_since = None
        return st

    def snapshot(self) -> dict:
        return self.state.snapshot()
