// shot-engine.js — a free shot detector that runs in the browser. No AI service, no per-game cost.
//
// The coach marks the rim once (its left and right edges). The engine then:
//   1. follows the rim from frame to frame, because phone video pans and zooms
//   2. looks for the ball (moving orange pixels) in a box around the rim
//   3. turns the ball's path past the rim into shot candidates
//   4. hands each candidate to a "judge", which says make / miss / unsure
//
// Step 4 is the switch. LocalJudge is free and uses the ball path and net movement.
// ApiJudge sends the same candidate's rim close-ups to a server function that asks a
// vision model. Everything else stays the same, so moving to a paid model later is one line:
//   scanClip(video, taps, { judge: ApiJudge('/functions/v1/tm-ai-shots', headers) })
//
// Everything is measured in "rim widths": each frame is rescaled so the rim is S pixels wide,
// which makes the thresholds the same for a close phone clip and a far-court one.
(function (global) {
  'use strict';

  const S = 32;                     // rim width in work pixels
  const TW = 3 * S, TH = 1.5 * S;   // rim template size (work px)
  const ROI_L = 3, ROI_R = 3, ROI_T = 3.5, ROI_B = 2;   // box around the rim, in rim widths
  const BALL_D = 0.52;              // ball diameter / rim inner diameter (9.4in / 18in)

  // ---------- small helpers ----------
  function canvas(w, h) {
    const c = document.createElement('canvas'); c.width = Math.round(w); c.height = Math.round(h);
    return { c, x: c.getContext('2d', { willReadFrequently: true }) };
  }
  function toGray(rgba, n) {
    const g = new Float32Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) g[i] = 0.299 * rgba[j] + 0.587 * rgba[j + 1] + 0.114 * rgba[j + 2];
    return g;
  }
  function median(a) { if (!a.length) return 0; const s = a.slice().sort((p, q) => p - q); return s[s.length >> 1]; }

  // Draw a region of the video, centred on (cx,cy) in video pixels, at k work-px per video-px.
  function grab(video, ctx, cx, cy, k, w, h) {
    ctx.c.width !== w && (ctx.c.width = w); ctx.c.height !== h && (ctx.c.height = h);
    ctx.x.fillStyle = '#000'; ctx.x.fillRect(0, 0, w, h);
    ctx.x.drawImage(video, cx - w / 2 / k, cy - h / 2 / k, w / k, h / k, 0, 0, w, h);
    return ctx.x.getImageData(0, 0, w, h).data;
  }

  // ---------- 1. rim tracker ----------
  class RimTracker {
    constructor() { this.t = canvas(TW, TH); this.s = canvas(TW, TH); }
    init(video, left, right) {
      this.w = Math.hypot(right.x - left.x, right.y - left.y);
      this.k = this.k0 = S / this.w;
      this.cx = (left.x + right.x) / 2; this.cy = (left.y + right.y) / 2;
      this.T = toGray(grab(video, this.t, this.cx, this.cy, this.k, TW, TH), TW * TH);
      this.T0 = this.T.slice();
      this.good = 8; this.lost = false; this.lostCount = 0; this.n = 0; this.score = 0;
    }
    // Sum of absolute differences of template T at offset (dx,dy) inside search image G.
    sad(G, GW, R, T, dx, dy, step) {
      let s = 0, n = 0;
      for (let y = 0; y < TH; y += step) {
        const gy = (y + R + dy) * GW + R + dx, ty = y * TW;
        for (let x = 0; x < TW; x += step) { s += Math.abs(G[gy + x] - T[ty + x]); n++; }
      }
      return s / n;
    }
    search(video, T, R) {
      const GW = TW + 2 * R, GH = TH + 2 * R;
      const G = toGray(grab(video, this.s, this.cx, this.cy, this.k, GW, GH), GW * GH);
      let best = 1e9, bx = 0, by = 0;
      for (let dy = -R; dy <= R; dy += 2) for (let dx = -R; dx <= R; dx += 2) {
        const v = this.sad(G, GW, R, T, dx, dy, 2); if (v < best) { best = v; bx = dx; by = dy; }
      }
      let fx = bx, fy = by; best = 1e9;
      for (let dy = by - 2; dy <= by + 2; dy++) for (let dx = bx - 2; dx <= bx + 2; dx++) {
        if (Math.abs(dx) > R || Math.abs(dy) > R) continue;
        const v = this.sad(G, GW, R, T, dx, dy, 1); if (v < best) { best = v; fx = dx; fy = dy; }
      }
      return { score: best, dx: fx, dy: fy, G, GW };
    }
    // Whole-picture search for the rim as the coach marked it (T0), used after it was lost:
    // a phone that pans to the other end and back brings the rim back somewhere else entirely.
    // Tries a few sizes too, because phones zoom in and out.
    reacquire(video) {
      if (!this.full) this.full = canvas(8, 8);
      const T = this.T0;
      let best = 1e9, bx = 0, by = 0, bk = this.k;
      for (const z of [0.7, 0.85, 1, 1.2, 1.45]) {
        const k = this.k0 * z;
        const W = Math.round(video.videoWidth * k), H = Math.round(video.videoHeight * k);
        this.full.c.width = W; this.full.c.height = H;
        this.full.x.drawImage(video, 0, 0, W, H);
        const G = toGray(this.full.x.getImageData(0, 0, W, H).data, W * H);
        for (let y = 0; y + TH <= H; y += 4) for (let x = 0; x + TW <= W; x += 4) {
          let s = 0, n = 0;
          for (let ty = 0; ty < TH; ty += 3) { const g = (y + ty) * W + x, t = ty * TW; for (let tx = 0; tx < TW; tx += 3) { s += Math.abs(G[g + tx] - T[t + tx]); n++; } }
          s /= n; if (s < best) { best = s; bx = x; by = y; bk = k; }
        }
      }
      if (best > Math.max(22, 2.3 * this.good)) return false;
      this.k = bk; this.w = S / bk;
      this.cx = (bx + TW / 2) / bk; this.cy = (by + TH / 2) / bk;
      return true;
    }
    // While tracking, check now and then whether the rim got a little bigger or smaller (zoom).
    rescale(video) {
      const k0 = this.k; let best = this.search(video, this.T, 3).score, bk = k0;
      for (const z of [0.95, 1.05]) { this.k = k0 * z; const s = this.search(video, this.T, 3).score; if (s < best - 0.3) { best = s; bk = this.k; } }
      this.k = bk; this.w = S / bk;
    }
    // Returns true while the rim is found in this frame.
    track(video) {
      if (this.lost && ++this.lostCount % 5 === 0) this.reacquire(video);   // ~3 times a second
      const R = this.lost ? 2 * S : S;
      let m = this.search(video, this.T, R);
      if (this.lost) { const m0 = this.search(video, this.T0, R); if (m0.score < m.score) m = m0; }
      const limit = Math.max(22, 2.3 * this.good);
      this.score = m.score;
      if (m.score > limit) { this.lost = true; return false; }
      // A rim at the edge of the picture is half black padding: the match would start following
      // the frame edge instead. Call it lost until it comes back in.
      const nx = this.cx + m.dx / this.k, ny = this.cy + m.dy / this.k, mw = 0.75 * this.w;
      if (nx < mw || ny < 0.4 * this.w || nx > video.videoWidth - mw || ny > video.videoHeight - this.w) { this.lost = true; return false; }
      this.cx += m.dx / this.k; this.cy += m.dy / this.k;
      this.good = 0.9 * this.good + 0.1 * m.score;
      if (this.lost) this.T.set(this.T0);    // back after being lost: start again from the marked rim
      this.lost = false; this.lostCount = 0;
      if (++this.n % 5 === 0) this.rescale(video);
      // Let the template follow slow lighting / angle changes.
      const T = this.T, G = m.G, GW = m.GW, R2 = (GW - TW) / 2;
      for (let y = 0; y < TH; y++) for (let x = 0; x < TW; x++) {
        const i = y * TW + x; T[i] = 0.92 * T[i] + 0.08 * G[(y + R2 + m.dy) * GW + x + R2 + m.dx];
      }
      return true;
    }
  }

  // ---------- 2. ball and net in the box around the rim ----------
  const RW = (ROI_L + ROI_R) * S, RH = (ROI_T + ROI_B) * S;
  const OX = ROI_L * S, OY = ROI_T * S;          // rim centre inside the box
  const BALL_A = Math.PI * Math.pow(BALL_D * S / 2, 2);

  function isOrange(r, g, b) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (mx < 60 || mx !== r) return false;
    const s = (mx - mn) / mx; if (s < 0.28) return false;
    const h = 60 * (g - b) / (mx - mn);           // hue in degrees, red = 0
    return h >= 4 && h <= 38;
  }

  // Connected blobs of moving orange pixels; returns the one that looks most like a ball.
  function findBall(rgba, gray, prev, last) {
    const n = RW * RH, mask = new Uint8Array(n);
    for (let i = 0, j = 0; i < n; i++, j += 4) {
      if (isOrange(rgba[j], rgba[j + 1], rgba[j + 2]) && Math.abs(gray[i] - prev[i]) > 14) mask[i] = 1;
    }
    const seen = new Uint8Array(n), stack = new Int32Array(n);
    let best = null, bestScore = -1e9;
    for (let i = 0; i < n; i++) {
      if (!mask[i] || seen[i]) continue;
      let sp = 0, area = 0, sx = 0, sy = 0, x0 = 1e9, x1 = -1, y0 = 1e9, y1 = -1;
      stack[sp++] = i; seen[i] = 1;
      while (sp) {
        const p = stack[--sp], x = p % RW, y = (p / RW) | 0;
        area++; sx += x; sy += y; x < x0 && (x0 = x); x > x1 && (x1 = x); y < y0 && (y0 = y); y > y1 && (y1 = y);
        const nb = [p - 1, p + 1, p - RW, p + RW];
        for (let q = 0; q < 4; q++) {
          const z = nb[q]; if (z < 0 || z >= n || seen[z] || !mask[z]) continue;
          if ((q === 0 && x === 0) || (q === 1 && x === RW - 1)) continue;
          seen[z] = 1; stack[sp++] = z;
        }
      }
      if (area < 0.15 * BALL_A || area > 2.8 * BALL_A) continue;
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (Math.max(bw, bh) / Math.min(bw, bh) > 3.2) continue;
      const fill = area / (bw * bh);
      const bx = sx / area, by = sy / area;
      let score = fill - Math.abs(Math.log(area / BALL_A)) * 0.4;
      if (last) score -= Math.hypot(bx - last.px, by - last.py) / S * 0.5;
      if (score > bestScore) { bestScore = score; best = { px: bx, py: by, x: (bx - OX) / S, y: (by - OY) / S, area }; }
    }
    return best;
  }

  // How much the net moved since the last frame (net = just below the rim, one rim wide).
  function netEnergy(gray, prev) {
    let s = 0, n = 0;
    const xa = OX - 0.45 * S, xb = OX + 0.45 * S, ya = OY + 0.15 * S, yb = OY + 1.0 * S;
    for (let y = ya | 0; y < yb; y++) for (let x = xa | 0; x < xb; x++) { s += Math.abs(gray[y * RW + x] - prev[y * RW + x]); n++; }
    return s / n;
  }

  // ---------- 3. ball path -> shot candidates ----------
  // One candidate = one ball arriving at the rim from above.
  //   opens   when the ball is seen above the rim, close to it sideways
  //   arrives when the ball comes down to rim height within 1.5 rim widths of the centre
  //   ends    when the ball has not been near the rim for 1.2 s, 2.5 s after arriving, or 4 s
  //           without arriving. A ball that left the rim (fell below or wide) and comes back up
  //           above it is a new attempt (tip-in, putback), so it ends this one and opens the next.
  //           A ball bouncing on the rim never leaves it, so a rattle stays one attempt.
  const above = b => b.y < -0.3 && Math.abs(b.x) < 2.5;
  class ShotFinder {
    constructor() { this.cur = null; this.netIdle = []; }
    open(t, ball) {
      return { t0: t, last: t, ta: null, left: false, path: [{ t, x: ball.x, y: ball.y, ar: ball.area / BALL_A }], net: [], lostFrames: 0, netBase: median(this.netIdle) || 1 };
    }
    frame(t, ball, net, lost) {
      let c = this.cur, done = null;
      if (!c && net != null) { this.netIdle.push(net); if (this.netIdle.length > 90) this.netIdle.shift(); }
      const near = ball && Math.abs(ball.x) < 3 && ball.y > -3.5 && ball.y < 2;
      if (!c) { if (ball && above(ball)) this.cur = this.open(t, ball); return null; }
      if (c.ta != null && c.left && ball && above(ball)) {        // new attempt
        done = this.close(c); this.cur = this.open(t, ball); return done;
      }
      if (net != null) c.net.push({ t, v: net });
      if (lost) c.lostFrames++;
      if (near) {
        c.path.push({ t, x: ball.x, y: ball.y, ar: ball.area / BALL_A }); c.last = t;
        if (c.ta == null && ball.y > -0.3 && Math.abs(ball.x) < 1.5) c.ta = t;
        else if (c.ta != null && (ball.y > 0.8 || Math.abs(ball.x) > 1.6)) c.left = true;
      }
      if (t - c.last > 1.2 || (c.ta != null && t - c.ta > 2.5) || (c.ta == null && t - c.t0 > 4)) { this.cur = null; return this.close(c); }
      return null;
    }
    finish() { const c = this.cur; this.cur = null; return c ? this.close(c) : null; }
    close(c) {
      if (c.ta == null) return null;                    // never came down to the rim: not a shot
      c.t = c.ta;
      let dmin = 1e9; for (const p of c.path) dmin = Math.min(dmin, Math.hypot(p.x, p.y));
      c.closest = dmin;
      return c;
    }
  }

  // ---------- 4. judges ----------
  // The free judge: did the ball pass down through the hoop, and did the net jump?
  // Only the ball's path from arrival on counts, so a rebound or the next attempt can't decide it.
  //   through: a full-size ball seen below the rim and inside it (the orange rim itself shakes
  //            after a hit and shows up as small moving orange blobs, hence the size check)
  //   side:    seen beside the rim, or below it but outside it: it came off
  //   backUp:  bounced well above the rim after arriving
  function judgeLocal(c) {
    let through = false, side = false, backUp = false, after = 0;
    for (const p of c.path) {
      if (p.t < c.ta) continue;
      after++;
      if (p.y > 0.45 && p.y < 1.6 && Math.abs(p.x) < 0.35 && p.ar >= 0.35) through = true;
      if ((p.y > -0.6 && p.y < 1.4 && Math.abs(p.x) > 0.9) || (p.y > 0.5 && Math.abs(p.x) > 0.7)) side = true;
      if (p.y < -1.0) backUp = true;
    }
    let peak = 0;
    for (const n of c.net) if (n.t >= c.t - 0.2 && n.t <= c.t + 1.2) peak = Math.max(peak, n.v);
    const netJump = peak / Math.max(1, c.netBase);
    const score = (through ? 2 : 0) + (netJump > 3 ? 0.5 : 0) - (side ? 1.5 : 0) - (backUp && !through ? 0.5 : 0);
    const lostShare = c.lostFrames / Math.max(1, c.path.length + c.net.length);
    let result, confidence;
    if (score >= 1.5) { result = 'make'; confidence = Math.min(0.95, 0.6 + 0.12 * score); }
    else if (score <= -0.5 || (!through && after >= 4)) { result = 'miss'; confidence = Math.min(0.9, 0.55 + 0.15 * Math.max(0, -score)); }
    else { result = 'unsure'; confidence = 0.3; }
    if (lostShare > 0.3) confidence *= 0.6;
    return { result, confidence: +confidence.toFixed(2), why: { through, side, backUp, after, netJump: +netJump.toFixed(1) } };
  }
  const LocalJudge = { name: 'local', needsFrames: false, judge: async c => judgeLocal(c) };

  // The paid judge: same candidate, but a server function shows the rim close-ups to a vision
  // model and answers in the same shape. The API key lives only on the server.
  function ApiJudge(endpoint, headers) {
    return {
      name: 'api', needsFrames: true,
      async judge(c) {
        const r = await fetch(endpoint, {
          method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}),
          body: JSON.stringify({ t: c.t, frames: c.frames, wide: c.wide })
        });
        if (!r.ok) return { result: 'unsure', confidence: 0, error: 'judge ' + r.status };
        const j = await r.json();
        return { result: j.result, confidence: j.confidence, shooter: j.shooter };
      }
    };
  }

  // ---------- the scanner ----------
  // taps: [{ t, left:{x,y}, right:{x,y} }] in video pixels, sorted by t. The tracker restarts at
  // every tap (a coach taps again if the camera moved and the rim was lost).
  // A clip that shows both ends of the court has one mark per basket (tap.rim = 0, 1). Each basket
  // is scanned on its own pass and the shots are merged.
  async function scanClip(video, taps, opt) {
    const rims = [...new Set(taps.map(t => t.rim || 0))];
    const all = { events: [], frames: 0, lostFrames: 0, judge: null };
    for (const r of rims) {
      const res = await scanRim(video, taps.filter(t => (t.rim || 0) === r), opt);
      res.events.forEach(e => { e.rim = r; all.events.push(e); });
      all.frames = Math.max(all.frames, res.frames); all.lostFrames += res.lostFrames; all.judge = res.judge;
    }
    all.events = mergeRims(all.events);
    return all;
  }

  // Two baskets look alike, so each basket's pass can also lock onto the other one and report
  // the same shot. Shots from different passes within 0.7 s are one shot: keep the surer call.
  function mergeRims(evs) {
    evs = evs.slice().sort((a, b) => a.t - b.t);
    const out = [];
    for (const e of evs) {
      const d = out.find(o => o.rim !== e.rim && Math.abs(o.t - e.t) < 0.7);
      if (!d) { out.push(e); continue; }
      const rank = x => (x.result === 'unsure' ? 0 : 1) + x.confidence;
      if (rank(e) > rank(d)) out[out.indexOf(d)] = e;
    }
    return out;
  }

  // Plays the video and reads each decoded frame (opt.mode 'seek' steps frame by frame instead).
  async function scanRim(video, taps, opt) {
    opt = opt || {};
    const judge = opt.judge || LocalJudge, rate = opt.rate || 1, fpsCap = opt.fps || 30;
    const tracker = new RimTracker(), finder = new ShotFinder(), roi = canvas(RW, RH);
    const out = [], ring = [];
    let tapIdx = 0, prev = null, lastBall = null, lastT = -1, frames = 0, lostFrames = 0, started = false;
    const pending = [];

    function close(c) {
      if (!c) return;
      if (judge.needsFrames) { c.frames = ring.filter(f => f.t >= c.t - 1 && f.t <= c.t + 1.5).map(f => f.jpg); }
      pending.push(judge.judge(c).then(v => out.push({ t: +c.t.toFixed(2), t0: +c.t0.toFixed(2), closest: +c.closest.toFixed(2), ...v })));
    }

    function onFrame(t) {
      while (tapIdx < taps.length && t >= taps[tapIdx].t - 0.02) {
        tracker.init(video, taps[tapIdx].left, taps[tapIdx].right); started = true; prev = null; tapIdx++;
      }
      if (!started || t - lastT < 1 / fpsCap - 0.004) return;
      lastT = t; frames++;
      const ok = tracker.track(video);
      if (!ok) { lostFrames++; prev = null; close(finder.frame(t, null, null, true)); opt.onFrame && opt.onFrame({ t, lost: true, tracker }); return; }
      const rgba = grab(video, roi, tracker.cx + (ROI_R - ROI_L) / 2 / tracker.k * S, tracker.cy + (ROI_B - ROI_T) / 2 / tracker.k * S, tracker.k, RW, RH);
      const gray = toGray(rgba, RW * RH);
      let ball = null, net = null;
      if (prev) { ball = findBall(rgba, gray, prev, lastBall); net = netEnergy(gray, prev); }
      lastBall = ball; prev = gray;
      if (judge.needsFrames) { ring.push({ t, jpg: roi.c.toDataURL('image/jpeg', 0.7) }); while (ring.length && ring[0].t < t - 4) ring.shift(); }
      close(finder.frame(t, ball, net, false));
      opt.onFrame && opt.onFrame({ t, ball, net, tracker, roi: roi.c });
    }

    // The mark can be on any frame. Learn the basket's look there, then scan the whole clip from
    // the start with the rim "lost", so the whole-picture search finds it wherever it is.
    const seek = t => new Promise(ok => { const d = () => { video.removeEventListener('seeked', d); ok(); }; video.addEventListener('seeked', d); video.currentTime = t; });
    const t0 = 0;
    if (taps.length) {
      await seek(taps[0].t); tracker.init(video, taps[0].left, taps[0].right); tapIdx = 1; started = true;
      if (taps[0].t > 0.05) { tracker.lost = true; tracker.lostCount = 4; }
    }
    if (opt.mode === 'seek') {
      // Step through the clip frame by frame. Slower, but never skips frames, even in a background tab.
      video.pause();
      for (let t = t0; t < video.duration - 0.02; t += 1 / fpsCap) { if (opt.stop && opt.stop()) break; await seek(t); onFrame(t); }
    } else await (async () => {
    await seek(Math.max(0, t0 - 0.01));
    video.muted = true; video.playbackRate = rate;
    await new Promise((ok, bad) => {
      let stop = false;
      const tick = (now, meta) => { if (stop) return; try { onFrame(meta.mediaTime); } catch (e) { stop = true; bad(e); return; } video.requestVideoFrameCallback(tick); };
      video.requestVideoFrameCallback(tick);
      video.onended = () => { stop = true; ok(); };
      video.play().catch(bad);
    });
    })();
    close(finder.finish());
    await Promise.all(pending);
    out.sort((a, b) => a.t - b.t);
    return { events: out, frames, lostFrames, judge: judge.name };
  }

  global.ShotEngine = { scanClip, mergeRims, LocalJudge, ApiJudge, RimTracker, judgeLocal, S };
})(window);
