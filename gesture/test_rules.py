"""合成关键点与状态机回归（不接触摄像头）。

手形由 `make_hand(pose, ...)` 在局部 2D 坐标（以腕点到中指根距离为 1）构造 21 点，
再按画面尺度/位置/左右手镜像/旋转/抖动/遮挡/深度噪声 映射到归一化坐标，覆盖：
- 正例：左手/右手小爱心（拇指食指末节交叉，其余三指收拢）、不同尺度/位置、旋转（手倾斜/翻转）、镜像、深度噪声
- 负例：正常捏合/OK（指尖相触或对顶）、张手、握拳、V/耶、食指单独竖起、拇指单独竖起、双手靠近、其它手指未收拢
- 时序：稳定约 0.5s 才触发、短时遮挡/丢帧在缓冲内保持、松手超过缓冲回树、未满 0.5s 抖动不触发
"""
from __future__ import annotations

import math
import random
import sys
import os
from dataclasses import replace

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)

from gesture_rules import HandObservation, analyze_finger_heart, get_rule, rule_ids  # noqa: E402
from gesture_engine import GestureEngine  # noqa: E402


def _rot(x, y, deg):
    a = math.radians(deg)
    c, s = math.cos(a), math.sin(a)
    return x * c - y * s, x * s + y * c


def make_hand(
    pose: str = "finger_heart",
    *,
    handedness: str = "Right",
    scale: float = 0.16,
    cx: float = 0.5,
    cy: float = 0.52,
    rotation: float = 0.0,
    mirror: bool = False,
    aspect: float = 4 / 3,
    z_bias: float = 0.0,
    z_noise: float = 0.0,
    z_tip_offset: float = 0.0,
    seed: int = 1,
    det_score: float = 0.96,
):
    """返回 (x,y,z)*21 的归一化关键点；局部坐标系 y 向下，scale 是腕点→中指根占画面高度的比例。"""
    rnd = random.Random(seed)
    # 21 点局部坐标（x 向右，y 向下，单位 = 腕点(0)→中指根(9) 距离）
    # 默认右手掌心朝向摄像头、手指向上。拇指在左（负 x），小指在右（正 x）。
    P = {
        0: (0.0, 0.0),      # wrist
        1: (-0.38, 0.16),   # thumb CMC
        2: (-0.62, 0.36),   # thumb MCP
        3: (-0.80, 0.52),   # thumb IP
        4: (-0.88, 0.68),   # thumb TIP
        5: (-0.30, 0.84),   # index MCP
        6: (-0.40, 1.10),   # index PIP
        7: (-0.46, 1.32),   # index DIP
        8: (-0.50, 1.52),   # index TIP
        9: (0.0, 1.0),      # middle MCP
        10: (0.0, 1.28),    # middle PIP
        11: (0.0, 1.50),    # middle DIP
        12: (0.0, 1.68),    # middle TIP
        13: (0.28, 0.96),   # ring MCP
        14: (0.36, 1.18),   # ring PIP
        15: (0.40, 1.30),   # ring DIP
        16: (0.42, 1.40),   # ring TIP
        17: (0.52, 0.86),   # pinky MCP
        18: (0.64, 1.02),   # pinky PIP
        19: (0.70, 1.12),   # pinky DIP
        20: (0.74, 1.20),   # pinky TIP
    }
    # 掌面深度：手指略朝摄像头（z 负）
    Z = {i: -0.04 - 0.02 * (i in (8, 12, 16, 20)) for i in range(21)}

    def curl_other_fingers():
        # 中指/无名指/小指收拢（小爱心时其余三指握起）
        for ids, dx in (((9, 10, 11, 12), 0.0), ((13, 14, 15, 16), 0.26), ((17, 18, 19, 20), 0.50)):
            P[ids[0]] = (dx, 0.84 + abs(dx) * 0.06)
            P[ids[1]] = (dx, 0.98); P[ids[2]] = (dx, 0.86); P[ids[3]] = (dx, 0.74)

    if pose in ("finger_heart", "finger_heart_tight", "finger_heart_left"):
        # 拇指末节 (3→4) 水平向右，食指末节 (7→8) 斜向左下：两段在各自中部偏后 (t≈0.45, u≈0.45) 形成 X 交叉
        # 交叉点 P=(-0.45,1.12)；其余三指收拢
        curl_other_fingers()
        P[5] = (-0.30, 0.80); P[6] = (-0.26, 0.86)
        if pose == "finger_heart_tight":
            # 更小、更紧的爱心（末节更短、交叉点更高）
            px, py = -0.45, 1.05
            rx, ry = -0.26, 0.30
            sx, sy = 0.34, 0.0
            P[7] = (px - 0.40 * rx, py - 0.40 * ry)
            P[8] = (px + 0.60 * rx, py + 0.60 * ry)
            P[6] = (P[7][0] + 0.08, P[7][1] - 0.10)
            P[3] = (px - 0.45 * sx, py - 0.45 * sy)
            P[4] = (px + 0.55 * sx, py + 0.55 * sy)
            P[2] = (-0.64, 0.62); P[1] = (-0.38, 0.18)
        else:
            px, py = -0.45, 1.12
            rx, ry = -0.30, 0.35
            sx, sy = 0.42, 0.0
            P[7] = (px - 0.45 * rx, py - 0.45 * ry)
            P[8] = (px + 0.55 * rx, py + 0.55 * ry)
            P[6] = (P[7][0] + 0.09, P[7][1] - 0.10)
            P[3] = (px - 0.45 * sx, py - 0.45 * sy)
            P[4] = (px + 0.55 * sx, py + 0.55 * sy)
            P[2] = (-0.64, 0.66); P[1] = (-0.38, 0.18)
        Z[3] = 0.02; Z[4] = -0.12; Z[7] = -0.02; Z[8] = -0.10
    elif pose == "finger_heart_parallel":
        # 模拟 MediaPipe VIDEO 追踪下的真实比心：拇指与食指末节近乎平行贴合/重叠，
        # 2D 中不再形成明显 X 交叉，但指尖靠近、两指同向、其余三指收拢
        curl_other_fingers()
        P[1] = (-0.38, 0.16); P[2] = (-0.58, 0.52)
        P[3] = (-0.42, 1.25); P[4] = (-0.45, 1.50)
        P[5] = (-0.36, 0.84); P[6] = (-0.42, 1.12); P[7] = (-0.44, 1.34); P[8] = (-0.47, 1.58)
        Z[3] = 0.02; Z[4] = -0.10; Z[7] = -0.02; Z[8] = -0.08
    elif pose == "pinch":
        # 正常捏合/OK：食指尖与拇指尖相抵，末节不交叉
        curl_other_fingers()
        P[6] = (-0.34, 1.06); P[7] = (-0.46, 1.22); P[8] = (-0.60, 1.02)
        P[2] = (-0.58, 0.38); P[3] = (-0.80, 0.54); P[4] = (-0.68, 0.94)
        Z[3] = 0.02; Z[4] = -0.10; Z[7] = -0.02; Z[8] = -0.10
    elif pose == "pinch_end_on":
        # 对顶捏合：两末节几乎共线、指尖相抵（模拟 OK 的另一形态）
        curl_other_fingers()
        P[6] = (-0.34, 1.02); P[7] = (-0.44, 1.16); P[8] = (-0.56, 1.32)
        P[2] = (-0.58, 0.36); P[3] = (-0.68, 0.58); P[4] = (-0.58, 0.98)
        # 让 7→8 与 3→4 都指向同一接触点 (约 -0.60, 1.0)
        P[7] = (-0.40, 1.28); P[8] = (-0.62, 1.00)
        P[3] = (-0.80, 0.60); P[4] = (-0.62, 1.00)
        Z[3] = 0.0; Z[4] = -0.08; Z[7] = 0.0; Z[8] = -0.08
    elif pose == "open":
        # 五指张开（食指/拇指分开且伸直，其他手指也伸直）
        P[5] = (-0.32, 0.84); P[6] = (-0.56, 1.02); P[7] = (-0.78, 1.18); P[8] = (-1.00, 1.30)
        P[1] = (-0.38, 0.16); P[2] = (-0.68, 0.30); P[3] = (-0.94, 0.44); P[4] = (-1.16, 0.56)
        P[9] = (0.0, 1.0); P[10] = (0.02, 1.28); P[11] = (0.03, 1.52); P[12] = (0.04, 1.74)
        P[13] = (0.28, 0.96); P[14] = (0.46, 1.22); P[15] = (0.60, 1.42); P[16] = (0.70, 1.58)
        P[17] = (0.52, 0.86); P[18] = (0.76, 1.02); P[19] = (0.94, 1.14); P[20] = (1.06, 1.22)
    elif pose == "fist":
        # 握拳：四指收拢，拇指收在拳外
        for ids, dx in (((5, 6, 7, 8), -0.28), ((9, 10, 11, 12), 0.0), ((13, 14, 15, 16), 0.26), ((17, 18, 19, 20), 0.50)):
            P[ids[0]] = (dx, 0.84 + abs(dx) * 0.06)
            P[ids[1]] = (dx, 0.98)
            P[ids[2]] = (dx, 0.86)
            P[ids[3]] = (dx, 0.74)
        P[1] = (-0.36, 0.18); P[2] = (-0.52, 0.40); P[3] = (-0.50, 0.60); P[4] = (-0.42, 0.70)
    elif pose == "victory":
        # V 手势：食指/中指伸直，拇指收拢
        curl_other_fingers()
        P[1] = (-0.34, 0.18); P[2] = (-0.48, 0.34); P[3] = (-0.50, 0.50); P[4] = (-0.44, 0.60)
        P[5] = (-0.28, 0.84); P[6] = (-0.40, 1.08); P[7] = (-0.52, 1.28); P[8] = (-0.62, 1.48)
        P[9] = (0.0, 1.0); P[10] = (0.06, 1.28); P[11] = (0.10, 1.50); P[12] = (0.14, 1.68)
    elif pose == "index_only":
        # 食指竖起，其余收拢，拇指收拢
        curl_other_fingers()
        P[1] = (-0.34, 0.18); P[2] = (-0.48, 0.34); P[3] = (-0.50, 0.50); P[4] = (-0.44, 0.60)
    elif pose == "thumb_only":
        # 只竖拇指（点赞），其他四指收拢
        for ids, dx in (((5, 6, 7, 8), -0.28), ((9, 10, 11, 12), 0.0), ((13, 14, 15, 16), 0.26), ((17, 18, 19, 20), 0.50)):
            P[ids[0]] = (dx, 0.84 + abs(dx) * 0.06)
            P[ids[1]] = (dx, 0.98); P[ids[2]] = (dx, 0.86); P[ids[3]] = (dx, 0.74)
        P[1] = (-0.38, 0.16); P[2] = (-0.56, 0.20); P[3] = (-0.70, 0.06); P[4] = (-0.78, -0.10)
    elif pose == "heart_pinky_out":
        # 小爱心但小指未收拢（应拒绝）
        curl_other_fingers()
        px, py = -0.45, 1.12
        rx, ry = -0.30, 0.35
        sx, sy = 0.42, 0.0
        P[7] = (px - 0.45 * rx, py - 0.45 * ry); P[8] = (px + 0.55 * rx, py + 0.55 * ry)
        P[6] = (P[7][0] + 0.09, P[7][1] - 0.10)
        P[3] = (px - 0.45 * sx, py - 0.45 * sy); P[4] = (px + 0.55 * sx, py + 0.55 * sy)
        P[2] = (-0.64, 0.66); P[1] = (-0.38, 0.18)
        P[17] = (0.52, 0.86); P[18] = (0.70, 1.02); P[19] = (0.86, 1.14); P[20] = (0.98, 1.22)
    elif pose == "heart_index_straight_over_thumb":
        # 拇指食指只是靠近但未交叉（食指伸直向上，拇指指尖抵到食指中部）
        curl_other_fingers()
        P[5] = (-0.30, 0.84); P[6] = (-0.36, 1.08); P[7] = (-0.40, 1.30); P[8] = (-0.42, 1.52)
        P[1] = (-0.38, 0.16); P[2] = (-0.56, 0.36); P[3] = (-0.62, 0.56); P[4] = (-0.42, 0.86)
    else:
        raise ValueError(f"unknown pose {pose}")

    # 左右手/镜像：右手默认拇指在左（x<0）；左手默认镜像 x -> -x
    if handedness == "Left":
        P = {i: (-x, y) for i, (x, y) in P.items()}
    # 整体旋转（手倾斜 / 摄像头方向变化）
    if rotation:
        P = {i: _rot(x, y, rotation) for i, (x, y) in P.items()}
    # 水平镜像画面（摄像头镜像或图片镜像）：只翻转 x 坐标，不改变几何关系
    if mirror:
        P = {i: (-x, y) for i, (x, y) in P.items()}

    pts = []
    for i in range(21):
        lx, ly = P[i]
        # 局部单位 -> 画面高度单位；x 归一化需除以 aspect
        nx = cx + (lx * scale) / aspect
        ny = cy + ly * scale
        nz = (Z[i] * scale) / aspect + z_bias + (rnd.uniform(-1, 1) * z_noise if z_noise else 0.0)
        if z_tip_offset and i in (3, 4):
            nz += z_tip_offset
        pts.append((nx, ny, nz))
    return tuple(pts)


def obs(pose="finger_heart", **kw):
    h = kw.get("handedness", "Right")
    return HandObservation(landmarks=make_hand(pose, **kw), handedness=h, score=kw.get("det_score", 0.96))


def summarize(name, hands, expect, aspect=4 / 3):
    rule = get_rule("single-finger-heart")
    res = rule.evaluate(hands, aspect=aspect)
    ok = res.valid == expect
    reason = res.reason if not res.valid else f"valid score={res.score}"
    if not ok:
        print(f"FAIL {name}: expected {expect}, got valid={res.valid} reason={reason} feats={res.features if hasattr(res,'features') else ''}")
    return ok, res


def test_geometry():
    failures = 0
    total = 0

    def check(name, hands, expect, aspect=4 / 3):
        nonlocal failures, total
        total += 1
        ok, res = summarize(name, hands, expect, aspect)
        if not ok:
            failures += 1
            if hands:
                feats = analyze_finger_heart(hands[0], aspect)
                print("   feats:", {k: feats[k] for k in ("valid", "reason", "scale", "tip_gap", "t", "u", "sin_theta", "ratios", "index_reach", "thumb_reach", "index_distal", "thumb_distal", "z_tip_gap", "z_span") if k in feats})
        return res

    # ---- 正例：左右手、镜像、尺度、位置、旋转、深度噪声 ----
    for hand in ("Right", "Left"):
        for mirror in (False, True):
            check(f"heart {hand} mirror={mirror}", [obs("finger_heart", handedness=hand, mirror=mirror, seed=3)], True)
    for scale in (0.06, 0.09, 0.12, 0.16, 0.22, 0.30, 0.40):
        cy = 0.5 if scale <= 0.22 else 0.32
        check(f"heart scale={scale}", [obs("finger_heart", scale=scale, cx=0.5, cy=cy, seed=5)], True)
    for cx, cy in ((0.3, 0.35), (0.7, 0.4), (0.25, 0.65), (0.75, 0.7), (0.5, 0.5)):
        check(f"heart pos=({cx},{cy})", [obs("finger_heart", scale=0.14, cx=cx, cy=cy, seed=7)], True)
    for rot in (-35, -20, 0, 20, 35, 60, -60):
        check(f"heart rot={rot}", [obs("finger_heart", scale=0.15, rotation=rot, seed=9)], True)
    for noise in (0.01, 0.03):
        for seed in range(1, 8):
            check(f"heart z_noise={noise} seed={seed}", [obs("finger_heart", scale=0.16, z_noise=noise, seed=seed)], True)
    check("heart tight", [obs("finger_heart_tight", scale=0.16, seed=11)], True)
    for hand in ("Right", "Left"):
        for mirror in (False, True):
            check(f"tracked parallel heart {hand} mirror={mirror}",
                  [obs("finger_heart_parallel", handedness=hand, mirror=mirror, scale=0.14, seed=13)], True)
    check("heart wide aspect", [obs("finger_heart", scale=0.16, aspect=16 / 9)], True, aspect=16 / 9)
    check("heart tall aspect", [obs("finger_heart", scale=0.16, aspect=3 / 4)], True, aspect=3 / 4)
    # 两只手：一只手小爱心、另一只张开/握拳（列表顺序互换），仍应有效
    check("heart + open hand (heart first)", [obs("finger_heart", handedness="Right"), obs("open", handedness="Left")], True)
    check("heart + open hand (heart second)", [obs("open", handedness="Left"), obs("finger_heart", handedness="Right")], True)
    check("two hearts", [obs("finger_heart", handedness="Left", cx=0.3), obs("finger_heart", handedness="Right", cx=0.7)], True)

    # ---- 负例：常见误触 ----
    for pose in ("pinch", "pinch_end_on", "open", "fist", "victory", "index_only", "thumb_only",
                 "heart_index_straight_over_thumb", "heart_pinky_out"):
        for hand in ("Right", "Left"):
            check(f"negative {pose} {hand}", [obs(pose, handedness=hand, seed=13)], False)
    # 两只手都张开/握拳/捏合靠近（避免双手靠近误触）
    check("two open hands close", [obs("open", handedness="Left", cx=0.42), obs("open", handedness="Right", cx=0.58)], False)
    check("two pinches close", [obs("pinch", handedness="Left", cx=0.42), obs("pinch", handedness="Right", cx=0.58)], False)
    check("two fists close", [obs("fist", handedness="Left", cx=0.42), obs("fist", handedness="Right", cx=0.58)], False)
    check("no hands", [], False)
    # 低检测置信度、出界、手太小、深度离谱
    check("low det score", [obs("finger_heart", det_score=0.30)], False)
    check("out of frame", [obs("finger_heart", scale=0.3, cx=0.95, cy=0.5)], False)
    check("too small", [obs("finger_heart", scale=0.015)], False)
    check("z bias too large", [obs("finger_heart", z_tip_offset=0.15, scale=0.16)], False)
    check("z noise large", [obs("finger_heart", z_bias=0.0, z_noise=0.12, scale=0.16, seed=17)], False)
    # 手掌尺度归一化：同一手势在大尺度/小尺度、长宽比变化下都有效
    return total, failures


def test_timeline():
    failures = 0
    total = 0

    def check(name, cond, detail=""):
        nonlocal failures, total
        total += 1
        if not cond:
            failures += 1
            print(f"FAIL timeline {name}: {detail}")

    rule = get_rule("single-finger-heart")
    clock = [0.0]

    def tick(eng, pose, dt=1 / 30, hands=None, aspect=4 / 3):
        clock[0] += dt
        if hands is None:
            hands = [] if pose is None else [obs(pose, seed=int(clock[0] * 1000) % 97 + 1)]
        # 状态对象每帧被原地更新，测试里保存快照副本
        return replace(eng.update(hands, ts=clock[0], aspect=aspect))

    # 1) 稳定 0.5s 才触发（30fps，帧间隔 33.3ms）
    eng = GestureEngine(rule, hold_seconds=0.50, grace_seconds=0.28)
    states = []
    for _ in range(40):
        states.append(tick(eng, "finger_heart"))
    first_engaged = next((i for i, s in enumerate(states) if s.engaged), None)
    t_engaged = (first_engaged + 1) / 30 if first_engaged is not None else None
    check("hold needs ~0.5s", first_engaged is not None and 0.49 <= t_engaged <= 0.56, f"first engaged at frame {first_engaged} t={t_engaged}")
    check("arming before engage", all(s.phase == "arming" for s in states[:first_engaged]), str([s.phase for s in states[:6]]))

    # 2) 有效持续保持 holding
    for _ in range(20):
        s = tick(eng, "finger_heart")
    check("holding stays engaged", s.engaged and s.phase == "holding" and s.hold_ms >= 1000, str(s))

    # 3) 短时遮挡/丢帧（0.2s < 0.28s 缓冲）→ 保持 engaged，恢复后无缝 holding
    for _ in range(6):   # 0.2s
        s = tick(eng, None)
    check("short dropout keeps engaged in grace", s.engaged and s.phase == "grace", str(s))
    s = tick(eng, "finger_heart")
    check("recovers from short dropout", s.engaged and s.phase == "holding", str(s))

    # 4) 松手后 0.28s 缓冲内仍 engaged，超过即解除
    grace_states = []
    for _ in range(12):  # 0.4s
        grace_states.append(tick(eng, None))
    still = [s for s in grace_states if s.engaged]
    dropped = next((i for i, s in enumerate(grace_states) if not s.engaged), None)
    check("grace lasts ~0.28s", dropped is not None and 7 <= dropped <= 10 and all(s.phase == "grace" for s in still),
          f"dropped frame {dropped} engaged frames {len(still)}")
    check("released idle", not grace_states[-1].engaged and grace_states[-1].phase == "idle", str(grace_states[-1]))

    # 5) 未满 0.5s 的抖动/快速比心不触发
    eng = GestureEngine(rule, hold_seconds=0.50, grace_seconds=0.28)
    saw_engaged = False
    for _ in range(12):  # 0.4s
        saw_engaged |= tick(eng, "finger_heart").engaged
    for _ in range(3):
        saw_engaged |= tick(eng, None).engaged
    for _ in range(12):
        saw_engaged |= tick(eng, "finger_heart").engaged
    check("flutter <0.5s never engages", not saw_engaged)
    # 连续累计：中间丢一帧会重置 arming
    eng = GestureEngine(rule, hold_seconds=0.50, grace_seconds=0.28)
    for _ in range(12): tick(eng, "finger_heart")
    s = tick(eng, None)
    check("drop during arming resets", not s.engaged and s.phase == "idle", str(s))
    for _ in range(12):
        s = tick(eng, "finger_heart")
    check("re-arm after drop needs full hold", not s.engaged, str(s))

    # 6) 松手路径：pinch/open/fist 都是失效 → 缓冲后回树
    for neg in ("pinch", "open", "fist"):
        eng = GestureEngine(rule, hold_seconds=0.50, grace_seconds=0.28)
        for _ in range(30): tick(eng, "finger_heart")
        for _ in range(14): s = tick(eng, neg)
        check(f"release path via {neg}", not s.engaged and s.phase == "idle", str(s))

    # 7) 单帧丢帧/手返回顺序变化不打断
    eng = GestureEngine(rule, hold_seconds=0.50, grace_seconds=0.28)
    for _ in range(30): tick(eng, "finger_heart")
    s = tick(eng, None, hands=[obs("open", handedness="Left")])
    check("single lost hand frame keeps engaged", s.engaged and s.phase == "grace", str(s))
    s = tick(eng, None, hands=[obs("open", handedness="Left"), obs("finger_heart", handedness="Right")])
    check("returns with hand order swapped", s.engaged and s.phase == "holding", str(s))

    # 8) 可配置缓冲 0.20s / 0.35s 边界
    for grace in (0.20, 0.35):
        eng = GestureEngine(rule, hold_seconds=0.50, grace_seconds=grace)
        for _ in range(30): tick(eng, "finger_heart")
        frames_to_drop = 0
        while True:
            frames_to_drop += 1
            s = tick(eng, None, dt=0.02)
            if not s.engaged or frames_to_drop > 100:
                break
        t_drop = (frames_to_drop - 1) * 0.02   # 从首次失效帧起算的保持缓冲时长
        check(f"grace configurable {grace}", abs(t_drop - grace) <= 0.025, f"t_drop={t_drop:.3f} frames={frames_to_drop}")
    return total, failures


if __name__ == "__main__":
    print("registered rules:", rule_ids())
    gt, gf = test_geometry()
    tt, tf = test_timeline()
    print(f"geometry cases: {gt - gf}/{gt} passed, failures={gf}")
    print(f"timeline cases: {tt - tf}/{tt} passed, failures={tf}")
    if gf or tf:
        raise SystemExit(1)
    print("ALL GESTURE RULE TESTS PASSED")
