// カットの変わり目と、画面のどこを見せるとよいかを、絵の情報だけで決める
import { eachFrame } from "./media.js?v=2";
import { findSubjects } from "./detect.js?v=2";

const W = 96, H = 54;
export const MID = 1.7; // 「少し引く」は、アップの何倍の幅を見せるか
export const FILL = (m) => Math.min(1, (9 / 16) * (m.height / m.width)); // 縦いっぱいに見せるときの、横幅の割合

export async function analyze(movie, onProgress, onStatus = () => {}) {
  const small = new OffscreenCanvas(W, H);
  const sctx = small.getContext("2d", { willReadFrequently: true });
  sctx.imageSmoothingQuality = "medium";
  const n = movie.samples.length;
  const diff = new Float32Array(n), columns = [], motion = new Float32Array(n);
  const thumbs = [];
  const every = Math.max(1, Math.round(Math.max(0.3, movie.duration / 240) * movie.fps));
  let prev = null, prevHist = null, prevLum = null;

  await eachFrame(movie, async (frame, i) => {
    sctx.drawImage(frame, 0, 0, W, H);
    const px = sctx.getImageData(0, 0, W, H).data;
    const hist = new Float32Array(64);
    let d = 0;
    const lum = new Float32Array(W * H);
    for (let p = 0, o = 0; p < W * H; p++, o += 4) {
      lum[p] = 0.3 * px[o] + 0.59 * px[o + 1] + 0.11 * px[o + 2];
      hist[(px[o] >> 6) * 16 + (px[o + 1] >> 6) * 4 + (px[o + 2] >> 6)]++;
      if (prev) {
        d += (Math.abs(px[o] - prev[o]) + Math.abs(px[o + 1] - prev[o + 1]) + Math.abs(px[o + 2] - prev[o + 2])) / 3;
      }
    }
    if (prev) {
      let h = 0;
      for (let k = 0; k < 64; k++) h += Math.abs(hist[k] - prevHist[k]);
      motion[i] = d / (W * H);
      diff[i] = 0.5 * (h / 2 / (W * H)) + 0.5 * Math.min(1, motion[i] / 50);
    }
    const cam = prev ? camera(prevLum, lum) : { move: new Float32Array(W * H), zoom: 0, aim: 0.5 };
    columns.push({ ...saliency(px, lum, cam.move), zoom: cam.zoom, aim: cam.aim });
    prev = px; prevHist = hist; prevLum = lum;
    if (i % every === 0) thumbs.push({ i, img: await createImageBitmap(frame, { resizeWidth: 384, resizeHeight: Math.round(384 * movie.height / movie.width), resizeQuality: "medium" }) });
    if (i % 12 === 0) onProgress(i / n);
  });

  // columns に、その時刻に見つかった顔・人・動物を重ねておく。AIが読み込めないときは、色と動きだけで決める
  columns.subjects = [];
  onStatus("人・動物・人形をさがしています(初回はAIの部品も読み込みます)…");
  try { columns.subjects = await findSubjects(thumbs, onProgress); } catch (e) { console.warn(e); columns.failed = true; }

  const marks = findCuts(diff, movie.fps);
  const cuts = [];
  for (let k = 0; k < marks.length - 1; k++) cuts.push(makeCut(marks[k], marks[k + 1], columns, motion, movie));
  return { cuts, thumbs, columns, motion };
}

function findCuts(diff, fps) {
  const n = diff.length, r = Math.round(fps * 0.5), gap = Math.round(fps * 0.4);
  const marks = [0];
  for (let i = 1; i < n; i++) {
    if (diff[i] < 0.12) continue;
    const near = [];
    let peak = true;
    for (let j = Math.max(1, i - r); j <= Math.min(n - 1, i + r); j++) {
      if (j === i) continue;
      near.push(diff[j]);
      if (Math.abs(j - i) <= 3 && diff[j] > diff[i]) peak = false;
    }
    near.sort((a, b) => a - b);
    // まわりのコマの動きより、ひとつだけ飛びぬけて大きい変化をカットとみなす
    const usual = near[Math.floor(near.length * 0.8)] || 0;
    if (peak && diff[i] > usual * 2.5 + 0.05 && i - marks[marks.length - 1] >= gap && n - i >= gap) marks.push(i);
  }
  marks.push(n);
  return marks;
}

// 前のコマからのカメラの動き(横・縦・前進)を求めて差し引き、画面の中で別に動いているものだけを残す。
// zoom: 1コマで何倍に近づいたか、aim: カメラが進んでいく先の横位置(0〜1)
function camera(A, B) {
  let u = [0, 0, 0];
  const err = new Float32Array(W * H);
  for (let round = 0; round < 3; round++) {
    const m = [0, 0, 0, 0, 0, 0], v = [0, 0, 0]; // 3×3の対称行列と右辺
    for (let y = 1; y < H - 1; y++) for (let x = 1; x < W - 1; x++) {
      const p = y * W + x;
      const gx = (A[p + 1] - A[p - 1] + B[p + 1] - B[p - 1]) / 4, gy = (A[p + W] - A[p - W] + B[p + W] - B[p - W]) / 4;
      const gz = (gx * (x - W / 2) + gy * (y - H / 2)) / W, t = B[p] - A[p];
      const e = t + gx * u[0] + gy * u[1] + gz * u[2];
      err[p] = Math.abs(e);
      const k = round ? 1 / (1 + (e / 6) ** 2) : 1; // 全体の動きに合わない所は、2回目から軽く扱う
      m[0] += k * gx * gx; m[1] += k * gx * gy; m[2] += k * gx * gz; m[3] += k * gy * gy; m[4] += k * gy * gz; m[5] += k * gz * gz;
      v[0] -= k * gx * t; v[1] -= k * gy * t; v[2] -= k * gz * t;
    }
    const [a, b, c, d, e, f] = [m[0] + 1, m[1], m[2], m[3] + 1, m[4], m[5] + 1];
    const C = [d * f - e * e, c * e - b * f, b * e - c * d], det = a * C[0] + b * C[1] + c * C[2];
    if (!(Math.abs(det) > 1e-6)) break;
    u = [(C[0] * v[0] + C[1] * v[1] + C[2] * v[2]) / det,
      (C[1] * v[0] + (a * f - c * c) * v[1] + (b * c - a * e) * v[2]) / det,
      (C[2] * v[0] + (b * c - a * e) * v[1] + (a * d - b * b) * v[2]) / det];
  }
  const zoom = u[2] / W;
  return { move: err, zoom, aim: zoom > 0.001 ? Math.min(1, Math.max(0, 0.5 - u[0] / u[2])) : 0.5 };
}

// 横位置ごとの「目立ち具合」。細かさ・まわりと違う色・動きの3つを足す
function saliency(px, lum, move) {
  let r = 0, g = 0, b = 0, c = 0;
  for (let p = 0, o = 0; p < W * H; p++, o += 4) {
    const x = p % W;
    if (x < 6 || x >= W - 6 || p < W * 4) { r += px[o]; g += px[o + 1]; b += px[o + 2]; c++; }
  }
  r /= c; g /= c; b /= c;
  // カメラの動きなど、画面全体が動いている分は差し引く
  const sorted = Float32Array.from(move).sort();
  const base = sorted[Math.floor(sorted.length * 0.6)] * 1.3 + 2;
  const maps = [new Float32Array(W), new Float32Array(W), new Float32Array(W)];
  for (let y = 1; y < H - 1; y++) {
    const wy = 1 - 0.5 * Math.abs(y / H - 0.5) * 2; // 上下の端は弱めに見る
    for (let x = 1; x < W - 1; x++) {
      const p = y * W + x, o = p * 4;
      maps[0][x] += wy * Math.max(0, Math.abs(lum[p + 1] - lum[p - 1]) + Math.abs(lum[p + W] - lum[p - W]) - 12);
      maps[1][x] += wy * Math.max(0, Math.hypot(px[o] - r, px[o + 1] - g, px[o + 2] - b) - 35);
      maps[2][x] += wy * Math.max(0, move[p] - base);
    }
  }
  const still = new Float32Array(W);
  for (const m of maps.slice(0, 2)) {
    const sum = m.reduce((s, v) => s + v, 0);
    if (sum > 0) for (let x = 0; x < W; x++) still[x] += 0.5 * m[x] / sum;
  }
  return { still, moving: maps[2] };
}

// 横位置ごとの目立ち具合を、from〜to のコマで平均して合計1にそろえる。cutStart はそのカットの先頭のコマ
function energy(columns, from, to, a, b) {
  // 動きは区間全体で足してから比べる。静かなカットの小さな動き(寝返りなど)も主役の手がかりになる
  const e = new Float32Array(W), mv = new Float32Array(W), n = to - from;
  for (let i = from; i < to; i++) for (let x = 0; x < W; x++) {
    e[x] += columns[i].still[x] / n;
    if (i > a) mv[x] += columns[i].moving[x]; // 先頭のコマの動きは、前のカットとの差なので使わない
  }
  const moved = mv.reduce((s, v) => s + v, 0);
  const k = 0.65 * Math.min(1, moved / n / 150);
  for (let x = 0; x < W; x++) e[x] = (1 - k) * e[x] + (moved > 0 ? k * mv[x] / moved : 0);
  // 1.5乗して、うっすら広がった背景より、集まっている主役を強くする
  const q = e.map((v) => Math.pow(v, 1.5)), total = q.reduce((s, v) => s + v, 0) || 1;
  const base = q.map((v) => v / total);
  // 見つかった主役の位置に、山を足す。前後0.6秒ほどをならして、一瞬の見まちがいに振り回されないようにする
  const mid = (from + to) / 2, reach = Math.max(to - from, 1), hill = new Float32Array(W), seen = new Set();
  let sum = 0;
  // その場所に色や動きの手がかりもあるほど、AIの答えを信じる(植木などの見まちがいを弱める)
  const R = Math.round(W * 0.14), nearBy = (x) => { let v = 0; for (let j = Math.max(0, x - R); j <= Math.min(W - 1, x + R); j++) v += base[j]; return v; };
  let peak = 0;
  for (let x = 0; x < W; x++) peak = Math.max(peak, nearBy(x));
  for (const o of columns.subjects) {
    if (o.i < a || o.i >= b || Math.abs(o.i - mid) > reach) continue;
    seen.add(o.i);
    const agree = Math.min(1, nearBy(Math.min(W - 1, Math.floor(o.x * W))) / peak * 1.3) ** 2;
    const near = agree * (1 - 0.7 * Math.abs(o.i - mid) / reach), sd = Math.max(1.5, Math.min(o.w, 0.25) * W * 0.3);
    let area = 0;
    const g = Float32Array.from({ length: W }, (_, x) => { const v = Math.exp(-(((x + 0.5 - o.x * W) / sd) ** 2) / 2); area += v; return v; });
    for (let x = 0; x < W; x++) hill[x] += near * o.s * g[x] / area;
    sum += near * o.s;
  }
  if (!sum) return base;
  const trust = 0.8 * Math.min(1, sum / seen.size / 0.5);
  return base.map((v, x) => (1 - trust) * v + trust * hill[x] / sum);
}

// 主役を追うカメラの道すじ。0.5秒ごとに「どこに枠を置くと目立つものが入るか」を調べ、
// 動かすことにも損を持たせて全体でいちばん良い道を選ぶ。止まって待つ→すっと追う、の動きになる
// HOLD・FAR を大きくすると枠が落ち着き、小さくするとよく動く。DIVE: 前進する先を見る強さ、BORED: 目配りの強さ
const HOLD = 0.15, FAR = 0.3, DIVE = 0.7, BORED = 0.35;
export function makePath(a, b, columns, movie, width) {
  const n = b - a, fps = movie.fps, w = Math.min(W, Math.max(1, Math.round(width * W))), P = W - w + 1;
  const center = (x) => (x + w / 2) / W;
  const steps = Math.max(1, Math.round(n / fps / 0.5)), at = (k) => a + n * (k + 0.5) / steps;
  const shares = [], dive = [];
  for (let k = 0; k < steps; k++) {
    const e = energy(columns, Math.max(a, Math.floor(at(k) - fps * 0.5)), Math.min(b, Math.ceil(at(k) + fps * 0.5)), a, b);
    const row = new Float32Array(P);
    let sum = 0;
    for (let x = 0; x < W; x++) { sum += e[x]; if (x >= w) sum -= e[x - w]; if (x >= w - 1) row[x - w + 1] = sum; }
    shares.push(row);
    // カメラが速く前へ進んでいる間は、進む先(穴・窓など)を見る
    let zoom = 0, aim = 0, c = 0;
    for (let i = Math.max(a + 1, Math.floor(at(k) - fps * 0.4)); i < Math.min(b, at(k) + fps * 0.4); i++) {
      const z = Math.max(0, Math.min(0.03, columns[i].zoom)); zoom += z; aim += z * columns[i].aim; c++;
    }
    dive.push({ x: zoom ? aim / zoom : 0.5, k: DIVE * Math.min(1, Math.max(0, zoom / Math.max(1, c) * fps - 0.55) / 0.4) });
  }
  const gain = (k, x) => shares[k][x] * (1 - 0.35 * Math.abs(center(x) - 0.5) * 2)
    + dive[k].k * Math.exp(-(((center(x) - dive[k].x) / 0.12) ** 2));
  const solve = (gain) => {
    let best = Float32Array.from({ length: P }, (_, x) => gain(0, x));
    const back = [];
    for (let k = 1; k < steps; k++) {
      const next = new Float32Array(P), from = new Int16Array(P);
      for (let x = 0; x < P; x++) {
        let top = best[x], f = x;
        for (let y = 0; y < P; y++) {
          const v = best[y] - HOLD - FAR * Math.abs(x - y) / W;
          if (v > top) { top = v; f = y; }
        }
        next[x] = top + gain(k, x); from[x] = f;
      }
      back.push(from); best = next;
    }
    const line = new Array(steps);
    line[steps - 1] = best.indexOf(Math.max(...best));
    for (let k = steps - 1; k > 0; k--) line[k - 1] = back[k - 1][line[k]];
    return line;
  };
  let line = solve(gain);
  // 同じ所を2秒以上見続けるなら、ほかの主役にちょっと目を配って戻る。長いカットの最後は真ん中で締める
  const sec = n / fps, stay = new Float32Array(steps);
  for (let k = 1; k < steps; k++) stay[k] = Math.abs(line[k] - line[k - 1]) < 3 ? stay[k - 1] + sec / steps : 0;
  const first = line;
  line = solve((k, x) => {
    const left = sec * (1 - (k + 0.5) / steps);
    const bored = left > 2.5 ? BORED * (stay[k] % 5.5 > 2 && stay[k] % 5.5 < 4.2 ? 1 : 0) * Math.max(0, 1 - Math.abs(x - first[k]) / (w * 0.6)) : 0;
    const finish = sec > 8 && left < 3 ? 0.4 * Math.exp(-(((center(x) - 0.5) / 0.12) ** 2)) : 0;
    return gain(k, x) - bored + finish;
  });
  const share = line.reduce((s, x, k) => s + shares[k][x], 0) / steps;

  // keys: [カット先頭からのコマ数, 枠の中心]。遠くへ動くときほど時間をかける
  const keys = [[0, center(line[0])]];
  for (let k = 1; k < steps; k++) {
    if (line[k] === line[k - 1]) continue;
    const x0 = keys[keys.length - 1][1], x1 = center(line[k]);
    const mid = n * k / steps, d = fps * (0.7 + 2 * Math.abs(x1 - x0));
    const s = Math.max(keys[keys.length - 1][0], mid - d / 2);
    keys.push([s, x0], [Math.min(n - 1, Math.max(s + d * 0.7, mid + d / 2)), x1]);
  }
  return { keys, share };
}

export function makeCut(a, b, columns, motion, movie) {
  const width = FILL(movie), n = b - a;
  // 縦いっぱいでは入りきらなそうなら少し引き、それでも足りなければ全体を見せる
  const fill = makePath(a, b, columns, movie, width), mid = makePath(a, b, columns, movie, Math.min(1, width * MID));
  const view = fill.share >= 0.33 ? "fill" : mid.share >= 0.4 ? "mid" : "fit";
  const keys = (view === "mid" ? mid : fill).keys;
  let m = 0;
  for (let i = a + 1; i < b; i++) m += Math.min(motion[i], 25);
  return {
    a, b, use: true, view, pan: false,
    path: keys.length > 1 && view !== "fit" ? keys : null, // 主役を追う道すじ。なければ固定
    x0: keys[0][1], x1: keys[keys.length - 1][1],
    wide: view !== "fill", // 目立つものが横に広がっている
    score: m / Math.max(1, n - 1) + fill.share * 10,
  };
}

// 長さの目安に合わせて、動きのあるカットから選ぶ。最初と最後は必ず残す
export function pickCuts(cuts, movie, seconds) {
  const len = (c) => (c.b - c.a) / movie.fps;
  if (!seconds) { cuts.forEach((c) => { c.use = true; }); return; }
  cuts.forEach((c, i) => { c.use = i === 0 || i === cuts.length - 1; });
  let total = cuts.filter((c) => c.use).reduce((s, c) => s + len(c), 0);
  for (const c of cuts.filter((x) => !x.use).sort((p, q) => q.score - p.score)) {
    if (total + len(c) <= seconds + 1) { c.use = true; total += len(c); }
  }
}
