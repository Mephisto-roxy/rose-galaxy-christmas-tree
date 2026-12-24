"""生成手势联调用的合成关键点回放文件（仅测试输入，不涉及摄像头/真实画面）。

用法： .venv\\Scripts\\python.exe gesture\\qa\\gen_replay.py <输出目录>
生成：
  replay_heart_hold.json   持续比心（不同左右手/尺度/位置/镜像/轻微旋转抖动混合）→ 0.5s 后一直保持
  replay_release.json      6s 比心 → 3s 无手（松手/丢帧）→ 循环
  replay_intermittent.json 2s 比心 → 0.2s 遮挡(缓冲内) → 2s 比心 → 0.8s 松手(超缓冲) → 循环
  replay_negative.json     捏合/对顶/张手/握拳/V/单食指/单拇指/小指未收拢/双手靠近/低置信度/出界/深度离谱 混合 → 始终不触发
  replay_quick_gesture.json 0.4s 比心 + 0.4s 松开 循环 → 未满 0.5s 不应触发
  replay_order.json        两只手时顺序互换、一只手/丢一帧、左手/右手镜像交替 → 保持有效
"""
from __future__ import annotations

import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.dirname(HERE))

from test_rules import make_hand  # noqa: E402

DT = 1.0 / 30.0
ASPECT = 4.0 / 3.0


def hand(pose="finger_heart", **kw):
    kw.setdefault("aspect", ASPECT)
    score = kw.pop("score", 0.96)
    handedness = kw.pop("handedness", "Right")
    return {
        "landmarks": [list(p) for p in make_hand(pose, handedness=handedness, **kw)],
        "handedness": handedness,
        "score": score,
    }


def frame(hands, dt=DT):
    return {"hands": hands, "dt": dt, "aspect": ASPECT}


def heart_frame(i, *, hand_side=None, scale=None, cx=None, cy=None, rot=None, mirror=None, seed=None):
    # 每帧在合理范围内抖动，模拟真实关键点的小幅波动；左右手、尺度、位置、旋转、镜像轮换
    side = hand_side or ("Right" if (i // 10) % 2 == 0 else "Left")
    sc = scale if scale is not None else (0.11 + 0.02 * ((i // 15) % 3))  # 0.11 / 0.13 / 0.15
    cxv = cx if cx is not None else (0.42 + 0.04 * ((i // 12) % 4))     # 0.42..0.54
    cyv = cy if cy is not None else 0.52
    r = rot if rot is not None else (((i % 21) - 10) * 1.2)              # ±12°
    mir = mirror if mirror is not None else ((i // 23) % 2 == 1)
    return frame([hand("finger_heart", handedness=side, scale=sc, cx=cxv, cy=cyv, rotation=r, mirror=mir,
                       z_noise=0.004, seed=(seed if seed is not None else i + 1))])


def main():
    out = sys.argv[1] if len(sys.argv) > 1 else os.path.join(HERE, "replays")
    os.makedirs(out, exist_ok=True)
    meta = {"rule": "single-finger-heart", "holdMs": 500, "graceMs": 280, "loop": True}

    # 1) 持续比心：每 10 帧左右换手/尺度/位置/镜像/旋转，含偶尔右手+左手列表顺序变化
    frames = []
    for i in range(90):
        if i % 30 in (10, 11, 12):
            # 两只手：一只比心、一只张开，顺序轮换（模拟返回顺序变化）
            if (i // 30) % 2 == 0:
                frames.append(frame([hand("finger_heart", handedness="Right", scale=0.13, cx=0.46, cy=0.52, seed=i + 1),
                                     hand("open", handedness="Left", scale=0.13, cx=0.72, cy=0.52, seed=i + 500)]))
            else:
                frames.append(frame([hand("open", handedness="Left", scale=0.13, cx=0.28, cy=0.52, seed=i + 500),
                                     hand("finger_heart", handedness="Right", scale=0.13, cx=0.54, cy=0.52, seed=i + 1)]))
        else:
            frames.append(heart_frame(i))
    with open(os.path.join(out, "replay_heart_hold.json"), "w", encoding="utf-8") as fh:
        json.dump({**meta, "frames": frames}, fh)

    # 2) 6s 比心 → 3s 无手（循环）
    frames = [heart_frame(i) for i in range(180)] + [frame([]) for _ in range(90)]
    with open(os.path.join(out, "replay_release.json"), "w", encoding="utf-8") as fh:
        json.dump({**meta, "frames": frames}, fh)

    # 3) 2s 比心 → 0.2s 遮挡 → 2s 比心 → 0.8s 松手 → 循环
    frames = ([heart_frame(i) for i in range(60)] + [frame([]) for _ in range(6)]
              + [heart_frame(i + 100) for i in range(60)] + [frame([]) for _ in range(24)])
    with open(os.path.join(out, "replay_intermittent.json"), "w", encoding="utf-8") as fh:
        json.dump({**meta, "frames": frames}, fh)

    # 4) 负例混合：每个 pose 4 帧，持续循环，始终不应触发
    neg_poses = [
        ("pinch", {}), ("pinch_end_on", {}), ("open", {}), ("fist", {}), ("victory", {}),
        ("index_only", {}), ("thumb_only", {}), ("heart_pinky_out", {}), ("heart_index_straight_over_thumb", {}),
    ]
    frames = []
    k = 0
    for pose, kw in neg_poses:
        for j in range(4):
            for side in ("Right", "Left"):
                frames.append(frame([hand(pose, handedness=side, scale=0.14, cx=0.5, cy=0.52, seed=k + 1, **kw)]))
                k += 1
    # 双手靠近：两张张开的手、两个捏合、两个握拳
    for pose in ("open", "pinch", "fist", "victory"):
        for j in range(4):
            frames.append(frame([
                hand(pose, handedness="Left", scale=0.12, cx=0.42, cy=0.52, seed=k + 1),
                hand(pose, handedness="Right", scale=0.12, cx=0.58, cy=0.52, seed=k + 2),
            ]))
            k += 2
    # 低置信度 / 出界 / 手太小 / 深度离谱 / 无手
    for j in range(6):
        frames.append(frame([hand("finger_heart", scale=0.14, cx=0.5, cy=0.52, score=0.30, seed=k + 1)])); k += 1
        frames.append(frame([hand("finger_heart", scale=0.30, cx=0.95, cy=0.5, seed=k + 1)])); k += 1
        frames.append(frame([hand("finger_heart", scale=0.015, cx=0.5, cy=0.52, seed=k + 1)])); k += 1
        frames.append(frame([hand("finger_heart", scale=0.16, cx=0.5, cy=0.52, z_tip_offset=0.15, seed=k + 1)])); k += 1
        frames.append(frame([])); k += 1
    with open(os.path.join(out, "replay_negative.json"), "w", encoding="utf-8") as fh:
        json.dump({**meta, "frames": frames}, fh)

    # 5) 快速抖动：0.4s 比心 + 0.4s 松开（循环）
    frames = [heart_frame(i) for i in range(12)] + [frame([]) for _ in range(12)]
    with open(os.path.join(out, "replay_quick_gesture.json"), "w", encoding="utf-8") as fh:
        json.dump({**meta, "frames": frames}, fh)

    # 6) 左右手/顺序/尺度/丢一帧交替：始终有效
    frames = []
    for i in range(120):
        if i % 40 == 39:
            # 单帧只识别到另一只张开的左手（右手短暂丢失）→ 缓冲内不松手
            frames.append(frame([hand("open", handedness="Left", scale=0.13, cx=0.35, cy=0.52, seed=i + 500)]))
        elif i % 40 in (0, 1, 2):
            # 小尺度左手
            frames.append(frame([hand("finger_heart", handedness="Left", scale=0.07, cx=0.5, cy=0.52, rotation=8, mirror=True, seed=i + 1)]))
        elif i % 40 in (10, 11, 12):
            # 大尺度右手（画面上方）
            frames.append(frame([hand("finger_heart", handedness="Right", scale=0.26, cx=0.5, cy=0.34, rotation=-10, seed=i + 1)]))
        elif i % 40 in (20, 21, 22):
            # 两只手：左张开 + 右比心，顺序反过来
            frames.append(frame([hand("open", handedness="Left", scale=0.12, cx=0.25, cy=0.52, seed=i + 500),
                                 hand("finger_heart", handedness="Right", scale=0.14, cx=0.56, cy=0.52, seed=i + 1)]))
        elif i % 40 in (30, 31, 32):
            frames.append(frame([hand("finger_heart", handedness="Left", scale=0.14, cx=0.44, cy=0.52, mirror=True, seed=i + 1),
                                 hand("open", handedness="Right", scale=0.12, cx=0.75, cy=0.52, seed=i + 500)]))
        else:
            frames.append(heart_frame(i))
    with open(os.path.join(out, "replay_order.json"), "w", encoding="utf-8") as fh:
        json.dump({**meta, "frames": frames}, fh)

    # 7) 过渡中途松手：1.5s 比心 + 3s 无手（循环）→ 爱心尚未完全成形即松手，应连续反向回树
    frames = [heart_frame(i) for i in range(45)] + [frame([]) for _ in range(90)]
    with open(os.path.join(out, "replay_early_release.json"), "w", encoding="utf-8") as fh:
        json.dump({**meta, "frames": frames}, fh)

    # 8) 模拟 VIDEO 追踪下拇指/食指平行贴合的比心（真实摄像头常见），应正常触发
    frames = []
    for i in range(60):
        side = "Right" if (i // 20) % 2 == 0 else "Left"
        frames.append(frame([hand(
            "finger_heart_parallel", handedness=side,
            scale=0.14 + 0.02 * ((i // 15) % 2),
            cx=0.48 + 0.04 * ((i // 12) % 2), cy=0.52,
            rotation=((i % 15) - 7) * 1.5, seed=i + 1,
        )]))
    with open(os.path.join(out, "replay_tracked_heart.json"), "w", encoding="utf-8") as fh:
        json.dump({**meta, "frames": frames}, fh)

    print("generated replay files in", out)


if __name__ == "__main__":
    main()
