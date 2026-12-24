/* 纯浏览器手势识别：OpenCV.js 处理本地视频帧 + MediaPipe Tasks Vision Hand Landmarker。
 * 所有画面只在本机浏览器内存中处理，不上传、不保存、不输出；不请求音频。
 * 规则与时序状态机与 gesture/gesture_rules.py、gesture/gesture_engine.py 保持一致。
 */
(function (global) {
  'use strict';

  const RULE_ID = 'single-finger-heart';
  const RULE_LABEL = '单手拇指食指交叉小爱心';
  const HOLD_SECONDS = 0.50;
  const GRACE_SECONDS = 0.28;
  const PROCESS_WIDTH = 640;
  const PROCESS_HEIGHT = 480;
  const FRAME_INTERVAL_MS = 50;
  const STALE_HAND_MS = 400;
  const MODEL_TIMEOUT_MS = 90000;
  const FRAME_TIMEOUT_MS = 15000;
  const scriptUrl = global.document?.currentScript?.src;
  const workerUrl = scriptUrl && new URL('browser_worker.js', scriptUrl);

  const HAND_CONNECTIONS = [
    [0, 1], [1, 2], [2, 3], [3, 4],
    [0, 5], [5, 6], [6, 7], [7, 8],
    [5, 9], [9, 10], [10, 11], [11, 12],
    [9, 13], [13, 14], [14, 15], [15, 16],
    [13, 17], [0, 17], [17, 18], [18, 19], [19, 20],
  ];

  const REASON_LABELS = {
    out_of_frame: '手太靠边',
    hand_too_small: '手离镜头太远',
    hand_too_large: '手离镜头太近',
    low_detection_score: '试试稍转手掌',
    other_fingers_not_curled: '其余三指请收拢',
    index_curled: '食指请伸直',
    thumb_tucked: '拇指请伸出',
    tips_not_close: '指尖再靠近些',
    no_distal_cross: '拇指和食指需交叉',
    touch_not_cross: '指尖相碰不算交叉',
    too_collinear: '两指需要交叉成角',
    depth_unreliable: '请正对手掌',
    distal_too_short: '手指未完全展开',
    segments_parallel: '拇指和食指需交叉',
  };

  function hintForReason(reason) {
    return REASON_LABELS[String(reason || '')] || '';
  }

  function drawSkeleton(canvas, hands = [], aspect = 4 / 3) {
    if (!canvas) return;
    const context = canvas.getContext('2d');
    if (!context) return;
    const width = canvas.width;
    const height = canvas.height;
    context.clearRect(0, 0, width, height);
    if (!hands.length) return;
    const frameAspect = Number.isFinite(aspect) && aspect > 0 ? aspect : 4 / 3;
    const frameWidth = Math.min(width - 12, (height - 12) * frameAspect);
    const frameHeight = frameWidth / frameAspect;
    const offsetX = (width - frameWidth) / 2;
    const offsetY = (height - frameHeight) / 2;
    context.lineCap = 'round';
    context.lineJoin = 'round';
    for (const points of hands) {
      if (!Array.isArray(points) || points.length !== 21) continue;
      const px = points.map(([x]) => offsetX + x * frameWidth);
      const py = points.map(([, y]) => offsetY + y * frameHeight);
      if (!px.every(Number.isFinite) || !py.every(Number.isFinite)) continue;
      for (const [start, end] of HAND_CONNECTIONS) {
        const highlight = start >= 1 && end <= 8;
        context.strokeStyle = highlight ? 'rgba(255, 214, 170, 0.98)' : 'rgba(246, 198, 228, 0.92)';
        context.lineWidth = highlight ? 4 : 2.8;
        context.beginPath();
        context.moveTo(px[start], py[start]);
        context.lineTo(px[end], py[end]);
        context.stroke();
      }
      for (let index = 0; index < 21; index += 1) {
        const highlight = index === 4 || index === 8;
        context.fillStyle = highlight ? '#ffe6b0' : '#fff2fa';
        context.beginPath();
        context.arc(px[index], py[index], highlight ? 5 : 3.4, 0, Math.PI * 2);
        context.fill();
      }
    }
  }

  const FINGER_HEART_PARAMS = {
    min_detection_score: 0.55,
    min_frame_margin: -0.035,
    max_frame_margin: 1.035,
    min_hand_scale: 0.030,
    max_hand_scale: 0.90,
    curl_ratio_max: 0.78,
    curl_pinky_ratio_max: 0.85,
    curl_tip_closer: 0.95,
    index_tip_reach_min: 0.95,
    thumb_tip_reach_min: 0.85,
    distal_min_len: 0.10,
    tip_gap_max: 0.85,
    cross_t_min: 0.06,
    cross_max: 0.97,
    cross_both_near_tip: 0.90,
    cross_sin_min: 0.38,
    // 真实摄像头比心常见：拇指 (2→3 或 3→4) 跨过食指中节 (6→7)，
    // 两指末节在 2D 投影里往往平行/不相交，但指尖靠近且已形成交叉
    mid_cross_t_min: 0.02,
    mid_cross_t_max: 0.995,
    mid_cross_u_min: 0.05,
    mid_cross_u_max: 0.88,
    mid_cross_sin_min: 0.30,
    // 兜底：VIDEO 追踪下拇指与食指常呈平行贴合/重叠，2D 里不相交；
    // 两指末节同向、指尖足够近，且不是“指尖对指尖”的捏合/OK 时按比心处理
    fallback_tip_gap_max: 0.55,
    fallback_dot_min: 0.15,
    pinch_ratio_max: 2.20,
    depth_tip_gap_max: 0.65,
    depth_distal_max: 0.90,
    depth_span_max: 2.20,
  };

  function clamp(value, lo, hi) {
    return value < lo ? lo : value > hi ? hi : value;
  }
  function clamp01(value) {
    return value < 0 ? 0 : value > 1 ? 1 : value;
  }
  function dist2(a, b) {
    return Math.hypot(a[0] - b[0], a[1] - b[1]);
  }
  function cross(ax, ay, bx, by) {
    return ax * by - ay * bx;
  }
  function round4(value) {
    return Math.round(value * 10000) / 10000;
  }

  function analyzeFingerHeart(hand, aspect = 1.0) {
    const p = FINGER_HEART_PARAMS;
    const feats = { valid: false, score: 0.0, reason: 'invalid' };
    const lms = hand && hand.landmarks;
    if (!Array.isArray(lms) || lms.length !== 21) {
      feats.reason = 'bad_landmarks';
      return feats;
    }
    const pts = [];
    for (const lm of lms) {
      if (!lm || lm.length < 2) { feats.reason = 'bad_landmarks'; return feats; }
      const x = Number(lm[0]);
      const y = Number(lm[1]);
      const z = Number(lm[2] === undefined ? 0 : lm[2]);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
        feats.reason = 'non_finite';
        return feats;
      }
      pts.push([x, y, z]);
    }
    if (!(aspect > 0.1 && aspect < 10.0)) aspect = 1.0;

    const P = pts.map(([x, y, z]) => [x * aspect, y, z * aspect]);
    const XY = P.map(([x, y]) => [x, y]);
    const marginLo = p.min_frame_margin;
    const marginHi = p.max_frame_margin;
    if (P.some(([x, y]) => !(x / aspect >= marginLo && x / aspect <= marginHi && y >= marginLo && y <= marginHi))) {
      feats.reason = 'out_of_frame';
      return feats;
    }

    const detScore = clamp(Number(hand.score === undefined ? 0 : hand.score), 0, 1);
    feats.det_score = detScore;
    if (detScore < p.min_detection_score) {
      feats.reason = 'low_detection_score';
      return feats;
    }

    const scale = dist2(XY[0], XY[9]);
    feats.scale = scale;
    if (scale < p.min_hand_scale) { feats.reason = 'hand_too_small'; return feats; }
    if (scale > p.max_hand_scale) { feats.reason = 'hand_too_large'; return feats; }

    function fingerRatio(ids) {
      const [mcp, pip, dip, tip] = ids;
      const chain = dist2(XY[mcp], XY[pip]) + dist2(XY[pip], XY[dip]) + dist2(XY[dip], XY[tip]);
      const straight = dist2(XY[mcp], XY[tip]);
      const ratio = chain > 1e-9 ? straight / chain : 1.0;
      const wristTip = dist2(XY[0], XY[tip]) / scale;
      const wristPip = dist2(XY[0], XY[pip]) / scale;
      return [ratio, wristTip, wristPip];
    }

    const ratios = {};
    const wristTips = {};
    const tipCloser = {};
    for (const [name, ids] of [['middle', [9, 10, 11, 12]], ['ring', [13, 14, 15, 16]], ['pinky', [17, 18, 19, 20]]]) {
      const [ratio, wt, wp] = fingerRatio(ids);
      ratios[name] = ratio;
      wristTips[name] = wt;
      tipCloser[name] = wt < wp * p.curl_tip_closer;
    }
    feats.ratios = ratios;
    feats.wrist_tips = wristTips;
    feats.tip_closer = tipCloser;

    const middleRingCurled = ratios.middle <= p.curl_ratio_max && ratios.ring <= p.curl_ratio_max
      && tipCloser.middle && tipCloser.ring;
    const pinkyCurled = (ratios.pinky <= p.curl_pinky_ratio_max && tipCloser.pinky) || wristTips.pinky <= 1.02;
    feats.pinky_curled = pinkyCurled;
    if (!(middleRingCurled && pinkyCurled)) {
      feats.reason = 'other_fingers_not_curled';
      return feats;
    }

    const indexTipReach = dist2(XY[0], XY[8]) / scale;
    const thumbTipReach = dist2(XY[0], XY[4]) / scale;
    const indexDistal = dist2(XY[7], XY[8]) / scale;
    const thumbDistal = dist2(XY[3], XY[4]) / scale;
    Object.assign(feats, {
      index_reach: indexTipReach,
      thumb_reach: thumbTipReach,
      index_distal: indexDistal,
      thumb_distal: thumbDistal,
    });
    if (indexTipReach < p.index_tip_reach_min) { feats.reason = 'index_curled'; return feats; }
    if (thumbTipReach < p.thumb_tip_reach_min) { feats.reason = 'thumb_tucked'; return feats; }
    if (indexDistal < p.distal_min_len || thumbDistal < p.distal_min_len) {
      feats.reason = 'distal_too_short';
      return feats;
    }

    const tipGap = dist2(XY[8], XY[4]) / scale;
    feats.tip_gap = tipGap;
    if (tipGap > p.tip_gap_max) { feats.reason = 'tips_not_close'; return feats; }

    // 形态 1：食指末节 (7→8) 与拇指末节 (3→4) 真正 X 形交叉
    function segIntersection(a, b, c, d) {
      const rx = b[0] - a[0];
      const ry = b[1] - a[1];
      const sx = d[0] - c[0];
      const sy = d[1] - c[1];
      const rLen = Math.hypot(rx, ry);
      const sLen = Math.hypot(sx, sy);
      const denom = cross(rx, ry, sx, sy);
      if (rLen <= 1e-9 || sLen <= 1e-9 || Math.abs(denom) <= 1e-12) return null;
      const sinTheta = Math.abs(denom) / (rLen * sLen);
      const cax = c[0] - a[0];
      const cay = c[1] - a[1];
      const t = cross(cax, cay, sx, sy) / denom;
      const u = cross(cax, cay, rx, ry) / denom;
      return { t, u, sinTheta };
    }

    const distal = segIntersection(XY[7], XY[8], XY[3], XY[4]);
    let distalOk = false;
    const distalT = distal ? distal.t : 0;
    const distalU = distal ? distal.u : 0;
    const distalSin = distal ? distal.sinTheta : 0;
    if (distal && distalT >= p.cross_t_min && distalT <= p.cross_max
        && distalU >= p.cross_t_min && distalU <= p.cross_max
        && !(distalT >= p.cross_both_near_tip && distalU >= p.cross_both_near_tip)
        && distalSin >= p.cross_sin_min) {
      distalOk = true;
    }
    Object.assign(feats, { sin_theta: distalSin, t: distalT, u: distalU });

    // 形态 2：拇指 (2→3 / 3→4) 跨过食指近节/中节 (5→6 或 6→7)
    let midOk = false;
    let midBest = null;
    for (const [ta, tb] of [[2, 3], [3, 4]]) {
      for (const [ia, ib] of [[5, 6], [6, 7]]) {
        const inter = segIntersection(XY[ta], XY[tb], XY[ia], XY[ib]);
        if (!inter) continue;
        if (inter.t >= p.mid_cross_t_min && inter.t <= p.mid_cross_t_max
            && inter.u >= p.mid_cross_u_min && inter.u <= p.mid_cross_u_max
            && inter.sinTheta >= p.mid_cross_sin_min) {
          midOk = true;
          midBest = inter;
          break;
        }
      }
      if (midOk) break;
    }
    // 形态 3（兜底）：VIDEO 模式下两指常平行贴合，2D 不相交；排除指尖对指尖的捏合
    const tdx = XY[4][0] - XY[3][0];
    const tdy = XY[4][1] - XY[3][1];
    const idx = XY[8][0] - XY[7][0];
    const idy = XY[8][1] - XY[7][1];
    const tLen = Math.hypot(tdx, tdy);
    const iLen = Math.hypot(idx, idy);
    const distalDot = tLen > 1e-9 && iLen > 1e-9 ? (tdx * idx + tdy * idy) / (tLen * iLen) : 0;
    const thumbToIndexDip = dist2(XY[4], XY[7]) / scale;
    const indexToThumbDip = dist2(XY[8], XY[3]) / scale;
    const pinchRatioThumb = thumbToIndexDip / Math.max(tipGap, 1e-6);
    const pinchRatioIndex = indexToThumbDip / Math.max(tipGap, 1e-6);
    const tipPinch = pinchRatioThumb > p.pinch_ratio_max && pinchRatioIndex > p.pinch_ratio_max;
    const closeCrossOk = tipGap <= p.fallback_tip_gap_max && !tipPinch && distalDot >= p.fallback_dot_min;
    Object.assign(feats, {
      distal_dot: distalDot,
      pinch_ratio_thumb: pinchRatioThumb,
      pinch_ratio_index: pinchRatioIndex,
      tip_pinch: tipPinch,
      close_cross: closeCrossOk,
    });
    feats.cross_kind = distalOk ? 'distal' : (midOk ? 'middle' : (closeCrossOk ? 'close' : ''));
    if (midBest) Object.assign(feats, { mid_t: midBest.t, mid_u: midBest.u, mid_sin_theta: midBest.sinTheta });
    if (!distalOk && !midOk && !closeCrossOk) {
      if (tipPinch) {
        feats.reason = 'touch_not_cross';
      } else if (distal) {
        if (distalT >= p.cross_t_min && distalT <= p.cross_max
            && distalU >= p.cross_t_min && distalU <= p.cross_max
            && distalT >= p.cross_both_near_tip && distalU >= p.cross_both_near_tip) {
          feats.reason = 'touch_not_cross';
        } else if (distalSin < p.cross_sin_min) {
          feats.reason = 'too_collinear';
        } else {
          feats.reason = 'no_distal_cross';
        }
      } else {
        feats.reason = 'segments_parallel';
      }
      return feats;
    }

    const z = P.map((pt) => pt[2]);
    const zTipGap = Math.abs(z[8] - z[4]) / scale;
    const zIndexDistal = Math.abs(z[8] - z[7]) / scale;
    const zThumbDistal = Math.abs(z[4] - z[3]) / scale;
    const zSpan = (Math.max(...z) - Math.min(...z)) / scale;
    Object.assign(feats, {
      z_tip_gap: zTipGap,
      z_index_distal: zIndexDistal,
      z_thumb_distal: zThumbDistal,
      z_span: zSpan,
    });
    if (zTipGap > p.depth_tip_gap_max || zSpan > p.depth_span_max) {
      feats.reason = 'depth_unreliable';
      return feats;
    }
    if (zIndexDistal > p.depth_distal_max || zThumbDistal > p.depth_distal_max) {
      feats.reason = 'depth_unreliable';
      return feats;
    }

    let crossConf;
    if (distalOk) {
      crossConf = clamp01((distalSin - p.cross_sin_min) / 0.42);
    } else if (midOk && midBest) {
      crossConf = clamp01((midBest.sinTheta - p.mid_cross_sin_min) / 0.42);
    } else {
      const gapConf = clamp01((p.fallback_tip_gap_max - tipGap) / 0.35);
      crossConf = clamp01(0.5 + 0.5 * distalDot) * gapConf;
    }
    const worstCurl = Math.max(ratios.middle, ratios.ring);
    const curlConf = worstCurl < p.curl_ratio_max ? clamp01((p.curl_ratio_max - worstCurl) / 0.20) : 0.0;
    const depthConf = clamp01(1.0 - 0.6 * Math.max(0, zTipGap - 0.15) / 0.5 - 0.25 * Math.max(0, Math.max(zIndexDistal, zThumbDistal) - 0.35) / 0.55);
    const score = clamp01(0.45 * detScore + 0.20 * crossConf + 0.20 * curlConf + 0.15 * depthConf);
    Object.assign(feats, {
      valid: true,
      reason: 'finger_heart',
      score: round4(score),
      cross_conf: round4(crossConf),
      curl_conf: round4(curlConf),
      depth_conf: round4(depthConf),
    });
    return feats;
  }

  class SingleFingerHeartRule {
    constructor() {
      this.rule_id = RULE_ID;
      this.label = RULE_LABEL;
    }
    evaluate(hands, aspect = 1.0) {
      let best = null;
      let firstReason = 'no_hands';
      const list = Array.isArray(hands) ? hands : [];
      for (let idx = 0; idx < list.length; idx++) {
        const feats = analyzeFingerHeart(list[idx], aspect);
        if (feats.valid) {
          const cand = { valid: true, score: Number(feats.score), reason: 'finger_heart', hand_index: idx, features: feats };
          if (!best || cand.score > best.score) best = cand;
        } else if (idx === 0) {
          firstReason = String(feats.reason || 'invalid');
        }
      }
      if (best) return best;
      return { valid: false, score: 0.0, reason: firstReason, hand_index: -1, features: {} };
    }
  }

  class GestureEngine {
    constructor(rule, holdSeconds = HOLD_SECONDS, graceSeconds = GRACE_SECONDS, clock = () => performance.now() / 1000) {
      if (holdSeconds < 0 || graceSeconds < 0) throw new Error('hold_seconds and grace_seconds must be >= 0');
      this.rule = rule;
      this.holdSeconds = Number(holdSeconds);
      this.graceSeconds = Number(graceSeconds);
      this.clock = clock;
      this.state = {
        rule: rule.rule_id,
        engaged: false,
        phase: 'idle',
        rawValid: false,
        score: 0.0,
        reason: '',
        hand_count: 0,
        handedness: [],
        hold_ms: 0,
        grace_ms: 0,
        frames: 0,
      };
      this.validSince = null;
      this.lostSince = null;
      this.engagedValidSince = null;
    }
    reset() {
      this.validSince = null;
      this.lostSince = null;
      this.engagedValidSince = null;
      this.state = {
        rule: this.rule.rule_id, engaged: false, phase: 'idle', rawValid: false, score: 0.0,
        reason: '', hand_count: 0, handedness: [], hold_ms: 0, grace_ms: 0, frames: 0,
      };
    }
    update(hands, ts, aspect = 1.0) {
      const now = ts === undefined || ts === null ? this.clock() : Number(ts);
      const result = this.rule.evaluate(hands, aspect);
      const st = this.state;
      const list = Array.isArray(hands) ? hands : [];
      st.frames += 1;
      st.rawValid = !!result.valid;
      st.score = Number(result.score);
      st.reason = result.reason;
      st.hand_count = list.length;
      st.handedness = list.map((h) => String(h.handedness || 'Unknown'));

      if (result.valid) {
        this.lostSince = null;
        if (st.engaged) {
          st.phase = 'holding';
          st.grace_ms = 0;
          if (this.engagedValidSince === null) this.engagedValidSince = now;
          st.hold_ms = Math.max(0, Math.round((now - this.engagedValidSince) * 1000));
        } else {
          if (this.validSince === null) this.validSince = now;
          const held = Math.max(0, now - this.validSince);
          if (held >= this.holdSeconds) {
            st.engaged = true;
            st.phase = 'holding';
            this.engagedValidSince = this.validSince;
            st.hold_ms = Math.round(held * 1000);
            st.grace_ms = 0;
          } else {
            st.phase = 'arming';
            st.hold_ms = Math.round(held * 1000);
            st.grace_ms = 0;
          }
        }
      } else {
        this.validSince = null;
        if (st.engaged) {
          if (this.lostSince === null) this.lostSince = now;
          const gap = Math.max(0, now - this.lostSince);
          if (gap >= this.graceSeconds) {
            st.engaged = false;
            st.phase = 'idle';
            this.lostSince = null;
            this.engagedValidSince = null;
            st.hold_ms = 0;
            st.grace_ms = Math.round(gap * 1000);
          } else {
            st.phase = 'grace';
            st.grace_ms = Math.round(gap * 1000);
            if (this.engagedValidSince !== null) {
              st.hold_ms = Math.max(0, Math.round((now - this.engagedValidSince) * 1000));
            }
          }
        } else {
          st.engaged = false;
          st.phase = 'idle';
          st.hold_ms = 0;
          st.grace_ms = 0;
          this.engagedValidSince = null;
        }
      }
      return st;
    }
    snapshot() {
      const st = this.state;
      return {
        rule: st.rule,
        engaged: st.engaged,
        phase: st.phase,
        rawValid: st.rawValid,
        score: round4(st.score),
        reason: st.reason,
        hands: st.hand_count,
        handedness: st.handedness.slice(),
        holdMs: st.hold_ms,
        graceMs: st.grace_ms,
      };
    }
  }

  function stopTracks(stream) {
    for (const track of stream?.getTracks() || []) track.stop();
  }

  function mapGetUserMediaError(error) {
    const name = String((error && error.name) || '');
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      return {
        code: 'permission_denied',
        message: '摄像头访问被拒绝。请检查浏览器对此站点的摄像头权限及 Windows 相机隐私设置，再点手势开关重试',
      };
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return { code: 'camera_not_found', message: '未检测到可用的摄像头设备，请连接摄像头后重试' };
    }
    if (name === 'NotReadableError' || name === 'TrackStartError') {
      return { code: 'camera_unreadable', message: '摄像头无法读取。请关闭相机应用或其他正在使用相机的程序，再点手势开关重试' };
    }
    if (name === 'OverconstrainedError' || name === 'ConstraintNotSatisfiedError') {
      return { code: 'camera_constraints', message: '摄像头不支持当前分辨率要求，请更换摄像头或重试' };
    }
    if (name === 'AbortError') {
      return { code: 'camera_aborted', message: '摄像头启动被中断，请手动点击重试' };
    }
    return {
      code: 'camera_unavailable',
      message: '无法打开摄像头：请检查设备连接、浏览器权限以及是否被其他程序占用后重试',
    };
  }

  class BrowserGestureSession {
    constructor(options) {
      this.options = options;
      this.skeletonCanvas = options.skeletonCanvas || null;
      this.lifetime = new AbortController();
      this.stopped = false;
      this.frameRequest = 0;
      this.framePending = false;
      this.frameEpoch = 0;
      this.lastVideoTime = -1;
      this.lastFrameAt = -Infinity;
      this.framesProcessed = 0;
      this.validFrames = 0;
    }

    stop() {
      if (this.stopped) return;
      this.stopped = true;
      this.lifetime.abort();
      clearTimeout(this.timeout);
      clearTimeout(this.replayTimer);
      clearTimeout(this.trackingTimeout);
      this.cancelFrame();
      this.worker?.terminate();
      this.worker = null;
      this.replayTick = null;
      this.replayEngine = null;
      drawSkeleton(this.skeletonCanvas);
      stopTracks(this.stream);
      this.stream = null;
      if (this.video) {
        this.video.pause();
        this.video.srcObject = null;
        this.video = null;
      }
      if (this.canvas) {
        this.canvas.width = 1;
        this.canvas.height = 1;
        this.canvas = null;
        this.context = null;
      }
    }

    fail(code, message) {
      if (this.stopped) return;
      this.stop();
      this.options.onError?.(code, message);
    }

    async start() {
      const signal = this.lifetime.signal;
      document.addEventListener('visibilitychange', () => this.handleVisibility(), { signal });
      if (this.options.replay) {
        await this.startReplay();
        return;
      }
      if (!global.isSecureContext) {
        this.fail('insecure_context', '请用 http://127.0.0.1:4175/ 或 HTTPS 打开页面，再开启手势');
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia || !global.Worker || !global.OffscreenCanvas) {
        this.fail('unsupported', '当前浏览器缺少摄像头或本地识别支持，请使用新版 Chrome 或 Edge');
        return;
      }

      this.options.onProgress?.('permission');
      let stream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: 'user',
            width: { ideal: PROCESS_WIDTH },
            height: { ideal: PROCESS_HEIGHT },
            frameRate: { ideal: 30 },
          },
        });
      } catch (error) {
        const { code, message } = mapGetUserMediaError(error);
        this.fail(code, message);
        return;
      }
      if (this.stopped) {
        stopTracks(stream);
        return;
      }
      this.stream = stream;
      const videoTracks = stream.getVideoTracks();
      if (!videoTracks.some(track => track.readyState === 'live')) {
        this.fail('camera_lost', '摄像头未提供视频画面，请检查设备后重试');
        return;
      }
      for (const track of videoTracks) {
        track.addEventListener('ended', () => {
          this.fail('camera_lost', '摄像头已断开，请检查设备后点手势开关重试');
        }, { signal });
      }
      this.options.onProgress?.('model');
      this.canvas = document.createElement('canvas');
      this.context = this.canvas.getContext('2d', { willReadFrequently: true });
      if (!this.context) {
        this.fail('canvas_failed', '浏览器无法处理摄像头画面，请使用新版 Chrome 或 Edge');
        return;
      }
      try {
        this.worker = new Worker(workerUrl, { name: 'hand-gesture' });
      } catch {
        this.fail('deps_missing', '无法启动本地识别组件，请通过本机预览打开后重试');
        return;
      }
      this.worker.addEventListener('message', event => this.handleWorkerMessage(event.data), { signal });
      this.worker.addEventListener('error', () => {
        this.fail('deps_missing', '无法运行本地识别组件，请检查 gesture 目录后点手势开关重试');
      }, { signal });
      this.timeout = setTimeout(() => {
        this.fail('model_timeout', '本地识别组件加载超时，请检查 gesture 目录后点手势开关重试');
      }, MODEL_TIMEOUT_MS);
    }

    handleWorkerMessage(message) {
      if (this.stopped) return;
      if (message.type === 'error') {
        this.fail(message.code, message.message);
        return;
      }
      if (message.type === 'prepared') {
        clearTimeout(this.timeout);
        this.video = document.createElement('video');
        this.video.muted = true;
        this.video.playsInline = true;
        this.video.srcObject = this.stream;
        this.options.onProgress?.('frame');
        if (!document.hidden) this.startVideo();
        return;
      }
      if (message.type !== 'result') return;
      this.framePending = false;
      if (document.hidden || message.epoch !== this.frameEpoch) return;
      this.framesProcessed += 1;
      if (message.validFrame) {
        this.validFrames += 1;
        if (this.validFrames === 1) {
          this.emitReady('camera', {
            width: this.video.videoWidth,
            height: this.video.videoHeight,
            frameWidth: message.width,
            frameHeight: message.height,
            source: 'camera',
          });
        }
      }
      if (this.validFrames) {
        this.armFrameTimeout();
        this.presentTracking(message.state, message.skeleton, message.aspect, message.frameAt);
      }
      this.options.onStats?.({
        source: 'camera',
        framesProcessed: this.framesProcessed,
        validFrames: this.validFrames,
        opencv: true,
        mediapipe: true,
      });
    }

    emitReady(source, camera = null) {
      this.options.onReady?.({
        source,
        camera,
        rule: RULE_ID,
        holdMs: HOLD_SECONDS * 1000,
        graceMs: GRACE_SECONDS * 1000,
      });
    }

    resetTracking() {
      clearTimeout(this.trackingTimeout);
      drawSkeleton(this.skeletonCanvas);
      this.options.onState?.({ phase: 'idle', engaged: false, hands: 0 });
    }

    presentTracking(state, skeleton, aspect, frameAt = performance.now()) {
      clearTimeout(this.trackingTimeout);
      const remaining = STALE_HAND_MS - (performance.now() - frameAt);
      if (remaining <= 0) {
        this.resetTracking();
        this.worker?.postMessage({ type: 'reset' });
        return;
      }
      drawSkeleton(this.skeletonCanvas, skeleton, aspect);
      this.options.onState?.(state);
      if (state.hands || state.engaged) {
        this.trackingTimeout = setTimeout(() => {
          this.resetTracking();
          this.worker?.postMessage({ type: 'reset' });
        }, remaining);
      }
    }

    startVideo() {
      this.armFrameTimeout();
      this.lastVideoTime = -1;
      const epoch = this.frameEpoch;
      this.video.play().catch(() => {
        if (!document.hidden && epoch === this.frameEpoch) {
          this.fail('camera_unreadable', '浏览器未能播放摄像头画面，请检查相机后点手势开关重试');
        }
      });
      this.scheduleFrame();
    }

    armFrameTimeout() {
      clearTimeout(this.timeout);
      this.timeout = setTimeout(() => {
        this.fail('camera_timeout', '未收到摄像头画面，请检查设备或关闭占用相机的应用，再点手势开关重试');
      }, FRAME_TIMEOUT_MS);
    }

    handleVisibility() {
      if (document.hidden) {
        this.frameEpoch += 1;
        this.cancelFrame();
        if (this.video) {
          this.video.pause();
          clearTimeout(this.timeout);
        }
        this.worker?.postMessage({ type: 'reset' });
        clearTimeout(this.replayTimer);
        this.replayEngine?.reset();
        this.resetTracking();
      } else if (this.video) {
        this.startVideo();
      } else {
        this.replayTick?.();
      }
    }

    cancelFrame() {
      if (!this.frameRequest) return;
      if (this.video?.cancelVideoFrameCallback) this.video.cancelVideoFrameCallback(this.frameRequest);
      else cancelAnimationFrame(this.frameRequest);
      this.frameRequest = 0;
    }

    scheduleFrame() {
      const video = this.video;
      const nextFrame = (now, metadata) => {
        this.frameRequest = 0;
        if (this.stopped || document.hidden) return;
        const videoTime = metadata?.mediaTime ?? video.currentTime;
        if (!this.framePending && now - this.lastFrameAt >= FRAME_INTERVAL_MS
            && video.readyState >= 2 && video.videoWidth && video.videoHeight
            && videoTime !== this.lastVideoTime) {
          try {
            this.submitFrame(now, videoTime);
          } catch {
            this.fail('inference_failed', '无法处理摄像头画面，请点手势开关重试');
            return;
          }
        }
        this.scheduleFrame();
      };
      this.frameRequest = video.requestVideoFrameCallback
        ? video.requestVideoFrameCallback(nextFrame)
        : requestAnimationFrame(nextFrame);
    }

    submitFrame(now, videoTime) {
      const { video, canvas, context, worker } = this;
      const scale = Math.min(1, PROCESS_WIDTH / video.videoWidth, PROCESS_HEIGHT / video.videoHeight);
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      context.drawImage(video, 0, 0, width, height);
      const { data } = context.getImageData(0, 0, width, height);
      this.lastVideoTime = videoTime;
      this.lastFrameAt = now;
      this.framePending = true;
      worker.postMessage({ type: 'frame', data, width, height, now, epoch: this.frameEpoch }, [data.buffer]);
    }

    async startReplay() {
      const name = this.options.replay;
      this.options.onProgress?.('replay');
      let spec;
      try {
        if (!/^replay_[a-z_]+\.json$/.test(name)) throw new Error('invalid replay name');
        const url = new URL(`qa/replays/${name}`, scriptUrl);
        const response = await fetch(url, { signal: this.lifetime.signal });
        if (!response.ok) throw new Error('replay missing');
        spec = await response.json();
        if (!Array.isArray(spec.frames) || !spec.frames.length) throw new Error('no replay frames');
      } catch {
        this.fail('replay_invalid', '无法读取本地测试回放，请检查合成回放文件');
        return;
      }
      if (this.stopped) return;
      this.replayEngine = new GestureEngine(new SingleFingerHeartRule());
      let index = 0;
      let timestamp = 0;
      this.replayTick = () => {
        if (this.stopped || document.hidden) return;
        const frame = spec.frames[index];
        const delay = (frame.dt || 1 / 30) * 1000;
        this.replayEngine.update(frame.hands, timestamp, frame.aspect);
        this.presentTracking(this.replayEngine.snapshot(), frame.hands.map(hand => hand.landmarks), frame.aspect);
        timestamp += delay / 1000;
        index += 1;
        if (index === spec.frames.length) index = 0;
        this.replayTimer = setTimeout(this.replayTick, delay);
      };
      this.emitReady('synthetic');
      this.replayTick();
    }
  }

  const api = {
    RULE_ID,
    RULE_LABEL,
    HOLD_SECONDS,
    GRACE_SECONDS,
    FINGER_HEART_PARAMS,
    hintForReason,
    analyzeFingerHeart,
    SingleFingerHeartRule,
    GestureEngine,
    createSession(options = {}) {
      return new BrowserGestureSession(options);
    },
  };

  global.BrowserGesture = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
